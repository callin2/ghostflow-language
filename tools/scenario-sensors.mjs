// Scenario transport for the existing Rust/WASM sensor conditioner and framed VM.
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { ControlRuntime, contextManifest, selectControlRuntimeEntry } from '../runtimes/wasm/control-runtime.mjs';
import { UNIFIED_FORMAT } from './runtime-features.mjs';
import { loadVerifiedArtifact, validateScenario } from './ghostsim.mjs';
import { SoftwareInputProducer } from './software-input-producer.mjs';

export const scenarioWasm = new URL('../target/wasm32-unknown-unknown/release/ghostflow_wasm.wasm', import.meta.url);

export async function runSensorScenario(wasm, artifact, scenario, observe) {
  validateScenario(scenario, artifact.manifest);
  return runScenario(artifact.manifest, scenario, observe, (legacy, options) => {
    const instantiate = legacy ? ControlRuntime.instantiate : ControlRuntime.instantiateFramed;
    return instantiate.call(ControlRuntime, wasm, artifact, options);
  });
}

// A verifier owns the compiled artifact and captured JSON for the duration
// of its session. Keep only the last activation per program and engine.
export function createSensorReplay(module, artifact) {
  let previous;
  async function activate(legacy, options) {
    const key = JSON.stringify([legacy, options]);
    if (previous?.key === key) return previous.start();
    const start = await ControlRuntime.prepareReplay(await module(), artifact, options, !legacy);
    previous = { key, start };
    return start();
  }
  return scenario => {
    const count = validateScenario(scenario, artifact.manifest);
    return { count, replay: observe => runScenario(artifact.manifest, scenario, observe, activate) };
  };
}

// The CLI and the verifier use the same activation, input producer and commit
// sequence. Observe a completed step while its conditioners are still alive.
async function runScenario(manifest, scenario, observe, start) {
  const certified = manifest.signals?.some(signal => signal.kind === 'true-for');
  const hasAfterEvent = manifest.signals?.some(signal => signal.kind === 'after-event');
  const hasSolar = manifest.schedules?.some(schedule => schedule.kind === 'solar');
  const hasDaily = manifest.schedules?.some(schedule => ['daily', 'daily-slots'].includes(schedule.kind));
  const hasContext = manifest.format === 'GhostFlow/control-v10';
  const hasObjective = (manifest.objectives?.length ?? 0) > 0;
  let runtime;
  try {
    const legacy = manifest.format === UNIFIED_FORMAT ? selectControlRuntimeEntry(manifest) === 'legacy'
      : certified || hasAfterEvent || hasSolar || hasDaily || hasContext || hasObjective;
    runtime = await start(legacy, {
      acceptSettings: true,
      ...(scenario.temporal === undefined ? {} : { temporal: scenario.temporal }),
      ...(scenario.afterEvent === undefined ? {} : { afterEvent: scenario.afterEvent }),
      ...(scenario.solar === undefined ? {} : { solar: scenario.solar }),
      ...(scenario.schedule === undefined ? {} : { schedule: scenario.schedule }),
      ...(scenario.context === undefined ? {} : { context: scenario.context }),
      ...(scenario.capabilities === undefined ? {} : { capabilities: scenario.capabilities }),
    });
  } catch (error) {
    throw new Error(`activation: ${error.message}`, { cause: error });
  }
  try {
    runSteps(runtime, manifest, scenario, observe);
  } finally {
    runtime.dispose();
  }
}

function runSteps(runtime, manifest, scenario, observe) {
  const inputs = Object.fromEntries(scenario.initialInputs.map(input => [input.name, input.value]));
  const softwareProducer = new SoftwareInputProducer(manifest);
  let pendingSoftware = { ...inputs };
  const kelvin = temperature => temperature.unit === 'K' ? temperature.value : temperature.value + 273.15;
  const displayTemperature = (valueK, unit) => ({ value: unit === 'K' ? valueK : valueK - 273.15, unit });
  const bindings = new Map(scenario.keyBindings.map(binding => [binding.key, binding.input]));
  let samples = {};
  const latestSamples = new Map();
  let intervals = {};
  let scanId = 0;
  const plantState = scenario.plant === undefined ? null : {
    temperatureK: kelvin(scenario.plant.initialTemperature), atMs: null, appliedPercent: 0, sampleId: 0,
  };
  for (const [index, action] of scenario.actions.entries()) {
    try {
      if (action.kind === 'input') {
        inputs[action.name] = action.value;
        pendingSoftware[action.name] = action.value;
      } else if (action.kind === 'key') {
        const name = bindings.get(action.key);
        inputs[name] = action.event === 'down';
        pendingSoftware[name] = inputs[name];
      }
      else if (action.kind === 'sample') {
        const { kind, name, ...sample } = action;
        samples[name] = sample;
        latestSamples.set(name, sample);
      } else if (action.kind === 'interval') {
        const { kind, name, ...interval } = action;
        intervals[name] = interval;
      }
      else if (action.kind === 'scan') {
        let plant;
        if (plantState !== null) {
          if (plantState.atMs !== null) {
            const seconds = (action.atMs - plantState.atMs) / 1000;
            const loss = scenario.plant.leakPerSecond
              + scenario.plant.ventilationPerSecond * plantState.appliedPercent / 100;
            const outsideK = kelvin(scenario.plant.outsideTemperature);
            plantState.temperatureK = loss === 0
              ? plantState.temperatureK + scenario.plant.heatingKPerSecond * seconds
              : outsideK + scenario.plant.heatingKPerSecond / loss
                + (plantState.temperatureK - outsideK - scenario.plant.heatingKPerSecond / loss)
                  * Math.exp(-loss * seconds);
          }
          plantState.atMs = action.atMs;
          const generated = {
            epoch: scenario.plant.epoch, id: ++plantState.sampleId, timestampMs: action.atMs,
            value: plantState.temperatureK, quality: 'Good',
          };
          samples[scenario.plant.sensor] = generated;
          latestSamples.set(scenario.plant.sensor, generated);
          const objective = manifest.objectives.find(item => item.measure === scenario.plant.sensor
            && item.bindings.output === scenario.actuatorBindings.find(binding => binding.actuator === scenario.plant.actuator).output);
          const displayUnit = manifest.configs.find(item => item.name === objective.target).displayUnit;
          plant = {
            kind: scenario.plant.kind, insideTemperature: displayTemperature(plantState.temperatureK, displayUnit),
            outsideTemperature: displayTemperature(kelvin(scenario.plant.outsideTemperature), displayUnit),
            priorAppliedPercent: plantState.appliedPercent,
            sampleProvenance: { epoch: generated.epoch, id: generated.id, timestampMs: generated.timestampMs },
          };
        }
        const produced = softwareProducer.stage(pendingSoftware, action.atMs);
        for (const name of Object.keys(produced.samples)) {
          if (Object.hasOwn(samples, name)) throw new Error(`duplicate software/sample observation ${name}`);
        }
        const rawInputs = Object.fromEntries(Object.entries(inputs).filter(([name]) => !softwareProducer.names.has(name)));
        const submitted = { ...produced.samples, ...samples };
        const outcome = runtime.step({ nowMs: action.atMs, inputs: rawInputs, samples: submitted, intervals,
          ...(action.events === undefined ? {} : { events: action.events }),
          objectiveSafeMax: Object.fromEntries((manifest.objectives ?? []).map(objective => {
            const binding = scenario.actuatorBindings?.find(item => item.output === objective.bindings.output);
            return [objective.name, binding?.max ?? objective.output.max];
          })),
          ...(action.solarFacts === undefined ? {} : { solarFacts: action.solarFacts }),
          ...(action.scheduleFacts === undefined ? {} : { scheduleFacts: action.scheduleFacts }),
          ...(action.contextFacts === undefined ? {} : { contextFacts: action.contextFacts }) });
        const virtualActuators = Object.fromEntries((scenario.actuatorBindings ?? []).map(binding => {
          const requested = outcome.vm.requested[binding.output];
          const safe = outcome.vm.safe[binding.output];
          if (typeof safe !== 'number' || !Number.isFinite(safe)) throw new Error(`virtual actuator ${binding.actuator} received a non-finite safe value`);
          if (safe < binding.min || safe > binding.max) {
            throw new RangeError(`virtual actuator ${binding.actuator} safe value ${safe} is outside ${binding.min}..${binding.max}`);
          }
          const reading = binding.feedbackSensor === undefined ? undefined : outcome.sensors[binding.feedbackSensor];
          const sample = binding.feedbackSensor === undefined ? undefined : latestSamples.get(binding.feedbackSensor);
          return [binding.actuator, {
            output: binding.output, type: binding.type, requested, safe, applied: safe,
            ...(reading === undefined ? {} : { feedback: {
              sensor: binding.feedbackSensor, type: binding.type,
              ok: reading.ok, value: reading.value, quality: reading.quality,
              ...(sample === undefined ? {} : { provenance: { epoch: sample.epoch, id: sample.id, timestampMs: sample.timestampMs } }),
            } }),
          }];
        }));
        if (plantState !== null) plantState.appliedPercent = virtualActuators[scenario.plant.actuator].applied;
        observe({ scanId: outcome.frame?.scanId ?? scanId, logicalTimeMs: action.atMs, trace: outcome.vm,
          ...(contextManifest(manifest) && manifest.configs.length ? { settingsState: runtime.contextSnapshot().state } : {}),
          ...(scenario.actuatorBindings === undefined ? {} : { virtualActuators }), ...(plant === undefined ? {} : { plant }) },
          { index, sensors: outcome.sensors, submitted, runtime });
        scanId += 1;
        produced.commit();
        pendingSoftware = {};
        samples = {};
        intervals = {};
      }
    } catch (error) {
      throw new Error(`action[${index}]: ${error.message}`, { cause: error });
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [artifactPath, scenarioPath] = process.argv.slice(2);
  const { artifactBytes, manifest, map } = loadVerifiedArtifact(artifactPath);
  const scenario = JSON.parse(fs.readFileSync(scenarioPath, 'utf8'));
  try {
    await runSensorScenario(fs.readFileSync(scenarioWasm), {
      bytes: artifactBytes, manifest, sourceDocument: map.sourceDocument,
      ...(map.sourceClosure === undefined ? {} : { sourceClosure: map.sourceClosure }),
    }, scenario, row => console.log(JSON.stringify(row)));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

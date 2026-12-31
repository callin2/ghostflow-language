import { readScanField } from '../scan-observations.mjs';
import { runSensorScenario } from '../scenario-sensors.mjs';
import { validateScenario } from '../ghostsim.mjs';
import { extractLiterate } from '../literate.mjs';
import { parseControl } from '../control.mjs';
import { digest, fail, same } from './common.mjs';

// A submitted sample may be a duplicate or rejected. Use the committed
// conditioner identity, never just the last action carrying this sensor name.
function readings({ runtime, sensors, submitted, index }, origins, pending) {
  const fields = [];
  for (const [name, { item, conditioner }] of runtime.sensors) {
    const source = item.sourceSensor ?? name;
    const identity = conditioner.sampleIdentity();
    const offer = Object.hasOwn(submitted, source) ? submitted[source] : null;
    const previous = origins.get(name);
    const observed = identity !== null && !same(identity, previous?.identity ?? null);
    if (observed) {
      if (!offer || !same(identity, { epoch: offer.epoch, id: offer.id, timestampMs: offer.timestampMs })) {
        fail(`sensor.${name}`, 'accepted sample has no matching source');
      }
      origins.set(name, { identity, source, sampleQuality: offer.quality,
        producer: pending.has(source) ? 'sample' : 'software', sourceAction: pending.get(source) ?? index });
    }
    if (identity === null) origins.delete(name);
    const reading = sensors[name];
    const origin = origins.get(name);
    fields.push([name, {
      ok: reading.ok, quality: reading.quality, observed,
      // The VM's invalid-value rail is a placeholder, not a measured zero.
      ...(reading.ok ? { value: reading.value } : {}),
      ...(origin ? { source: origin.source, ...origin.identity, producer: origin.producer,
        sampleQuality: origin.sampleQuality, sourceAction: origin.sourceAction } : {}),
      submitted: offer,
    }]);
  }
  return Object.fromEntries(fields);
}

export function checkScenarioScope(scenario) {
  if (!scenario || scenario.plant !== undefined || scenario.accounting !== undefined) {
    fail('scenario', 'requires an open-loop sensor scenario without accounting');
  }
  if (Buffer.byteLength(JSON.stringify(scenario)) > 256 * 1024) fail('scenario', 'byte limit exceeded');
}

export function validateTape(scenario, manifest) {
  const count = validateScenario(scenario, manifest);
  if (scenario.actions.at(-1).kind !== 'scan') fail('actions', 'unconsumed input after final scan');
  return count;
}

export async function observeScenario(wasm, compilation, scenario) {
  checkScenarioScope(scenario);
  const { bytes, manifest, sourceDocument, sourceClosure } = compilation;
  const artifact = { bytes, manifest, sourceDocument, ...(sourceClosure ? { sourceClosure } : {}) };
  const scans = [], origins = new Map(), pending = new Map();
  let cursor = 0;
  const runId = `run-${digest({ scenario, manifest })}`;
  await runSensorScenario(wasm, artifact, scenario, (row, context) => {
    for (; cursor < context.index; cursor++) {
      const action = scenario.actions[cursor];
      if (action.kind === 'sample') pending.set(action.name, cursor);
    }
    const sensor = readings(context, origins, pending);
    pending.clear();
    const { requested, safe, stateBefore, stateAfter, faults } = row.trace;
    scans.push({ runId, epoch: 0, scanId: row.scanId, logicalTimeMs: row.logicalTimeMs,
      actionIndex: context.index, sensor, requestedVirtualIntent: requested, safeVirtualIntent: safe,
      stateBefore, stateAfter, faults });
  });
  return scans;
}

export function fieldCatalog(compilation) {
  const { manifest, traceMetadata, sourceDocument, explanationArtifact } = compilation;
  // The explanation projection may omit a state after a candidate stops
  // reading it. Match the declaration by both node id and name instead.
  const { text, filename } = sourceDocument;
  const declarations = compilation.sourceClosure ? [] :
    parseControl(extractLiterate(text, { filename }).code, { filename }).body;
  const fields = new Map([['faults.count', { type: 'Int' }], ['scan.index', { type: 'Int' }],
    ['scan.timeMs', { type: 'ms' }]]);
  for (const sensor of [...manifest.sensors, ...(manifest.sensorInstances ?? [])]) {
    const declaration = declarations.find(n => n.kind === 'sensor' && n.name === sensor.name);
    const location = declaration && compilation.sourceMap.find(n => n.id === declaration.id);
    const binding = location ? { nodeId: declaration.id,
      source: { filename: location.filename, line: location.line, column: location.column } } : {};
    const attributes = { ok: 'Bool', observed: 'Bool', quality: 'Quality', sampleQuality: 'Quality',
      epoch: 'Int', id: 'Int', timestampMs: 'ms', value: sensor.type };
    for (const [key, type] of Object.entries(attributes)) {
      fields.set(`sensor.${sensor.name}.${key}`, { type, sensor: sensor.name, ...binding });
    }
  }
  for (const binding of traceMetadata?.bindings ?? []) {
    const { kind, name, nodeId, source } = binding;
    if (kind !== 'connection' && kind !== 'state') continue;
    const type = kind === 'connection' ? manifest.outputs.find(item => item.name === name)?.type
      : declarations.find(n => n.kind === 'state' && n.id === nodeId && n.name === name)?.type.name
        ?? explanationArtifact?.nodes.find(n => n.kind === 'state' && n.label === name
          && n.sources.some(s => s.sourceNode?.nodeId === nodeId))?.semanticType;
    for (const field of binding.fields) {
      // Some compositional states lack a source-level type in the projection.
      // Do not infer that type from one successful scan.
      if (type && !name.startsWith('__gf_')) fields.set(`${field}.${name}`, { type, nodeId, source });
    }
  }
  return fields;
}

export function valueAt(row, path) {
  const [field, name, key] = path.split('.');
  if (field === 'scan') return name === 'index' ? row.scanId : row.logicalTimeMs;
  if (field === 'sensor') return row.sensor?.[name]?.[key];
  if (field === 'faults') return Array.isArray(row.faults) ? row.faults.length : undefined;
  return readScanField(row, { field, name });
}

export const point = ({ scanId, logicalTimeMs, actionIndex }) => ({ scanId, logicalTimeMs, actionIndex });

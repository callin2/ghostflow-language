// Executable observations supplement the mathematical models. Run in the
// language host suite, which builds WASM before starting Node.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { example } from '../experiments/gfb30-safety/bridge.mjs';
import { compile } from '../experiments/gfb30-safety/controls.mjs';
import { example as timer } from '../experiments/gfb30-elapsed/example.mjs';
import { GhostFlowRuntime } from '../runtimes/wasm/ghostflow-runtime.mjs';
import { scenarioWasm } from '../tools/scenario-sensors.mjs';
import { ControlRuntime } from '../runtimes/wasm/control-runtime.mjs';
import { example as irrigation } from '../experiments/gfb30-irrigation/bridge.mjs';
import { compileSource } from '../tools/toolchain.mjs';

const wasm = await readFile(scenarioWasm);
async function activate(t, source, outputs) {
  const runtime = await GhostFlowRuntime.instantiate(wasm);
  t.after(() => runtime.dispose());
  runtime.load(await compile(source));
  for (const name of outputs) runtime.addCapability('actuator', name, 'bool');
  runtime.activate();
  return runtime;
}

function submit(runtime, name, sample) {
  runtime.setBool(`__gf_sensor_value_${name}`, sample !== 0);
  runtime.setBool(`__gf_sensor_ok_${name}`, sample !== 2);
  runtime.setNumber(`__gf_sensor_fault_${name}`, sample === 2 ? 1 : 0);
}

test('GFB30 safety: WASM logical requests, fixed point and separate fault evidence', async t => {
  const runtime = await activate(t, example, ['pump', 'valve', 'gate']);
  const pump = 'requires:pump:valve', valve = 'requires:valve:gate', conflict = 'mutex:pump,gate';
  // Bit order: pump, valve, gate (least significant bit first).
  const expected = [[0,[]],[0,[pump]],[0,[valve]],[0,[pump,valve]],
    [4,[]],[0,[conflict,pump]],[6,[]],[0,[conflict,valve]]];
  const values = mask => ({pump:!!(mask&1), valve:!!(mask&2), gate:!!(mask&4)});
  for (let tick = 0; tick < 27; tick++) {
    let mask = 0;
    for (const [i, name] of ['start','openValve','enable'].entries()) {
      const sample = Math.floor(tick / 3**i) % 3;
      if (sample === 1) mask |= 1 << i;
      submit(runtime, name, sample);
    }
    runtime.tickAt(tick);
    const { requested, safe, faults, safetyTrace } = runtime.trace;
    assert.deepEqual(requested, values(mask));
    assert.deepEqual(safe, values(expected[mask][0]));
    assert.deepEqual(faults, expected[mask][1]);
    assert.ok(safetyTrace.constraints.every(c => c.final.satisfied));
    if (mask === 3 || mask === 7) {
      assert.deepEqual(safetyTrace.constraints.map(c => c.firstViolation?.round ?? null),
        mask === 3 ? [1,0,null] : [null,1,0]);
    }
  }
});

test('GFB30 Bool: request observes the candidate after a toggle, including repeated faults', async t => {
  const source = await readFile(new URL('../experiments/gfb30-bool/toggle.ghost.md', import.meta.url), 'utf8');
  const runtime = await activate(t, source, ['lamp']);
  let held = false;
  for (const [tick, sample] of [0, 1, 2, 2, 0, 1, 1, 1, 2].entries()) {
    submit(runtime, 'trigger', sample);
    runtime.tickAt(tick);
    assert.equal(runtime.trace.stateBefore.held, held);
    if (sample === 1) held = !held;
    assert.equal(runtime.trace.stateAfter.held, held);
    assert.equal(runtime.trace.requested.lamp, held);
  }
});

test('GFB30 elapsed: WASM reads the previous interval on a transition and restarts in both directions', async t => {
  for (const [op, compare] of [
    ['>=', x => x >= 3000], ['>', x => x > 3000], ['==', x => x === 3000],
    ['!=', x => x !== 3000], ['<', x => x < 3000], ['<=', x => x <= 3000],
  ]) {
    const runtime = await activate(t, timer({ op }), ['relay', 'ready']);
    let held = false;
    for (const [now, sample, elapsed] of [
      [10,0,0], [3009,0,2999], [3010,1,3000], [3010,0,0], [6010,2,3000],
      [6011,1,3001], [6012,0,1], [9010,0,2999], [9011,0,3000], [9012,1,3001],
    ]) {
      submit(runtime, 'trigger', sample);
      runtime.tickAt(now);
      if (sample === 1) held = !held;
      assert.deepEqual(runtime.trace.requested, { relay: held, ready: compare(elapsed) }, `${op} at ${now}`);
    }
  }
});

test('GFB30 irrigation: both latch states, adjacent binary64 values and all paired sensor faults', async t => {
  const artifact = await compileSource(irrigation, { filename: 'pump.ghost.md' });
  const host = await ControlRuntime.instantiate(wasm, artifact);
  t.after(() => host.dispose());
  const faults = ['NotReady', 'Invalid', 'Stale', 'Disconnected'];
  const waters = [0, Number.MIN_VALUE, 1, 50, 100, ...faults];
  const moisture = [0, Number.MIN_VALUE, 29.999999999999996, 30, 30.000000000000004,
    44.99999999999999, 45, 45.00000000000001, 100, ...faults];
  let tick = 0;
  function scan(level, soil) {
    const nowMs = ++tick;
    const sample = x => ({ epoch: 1, id: tick, timestampMs: nowMs,
      value: typeof x === 'number' ? x : 0, quality: typeof x === 'number' ? 'Good' : x });
    const result = host.step({ nowMs, samples: { level: sample(level), soil: sample(soil) } });
    for (const [name, x] of Object.entries({ level, soil })) {
      assert.equal(result.sensors[name].quality, sample(x).quality);
      if (typeof x === 'number') assert.equal(result.sensors[name].value, x);
    }
    return result.vm;
  }
  for (const old of [true, false]) for (const level of waters) for (const soil of moisture) {
    assert.equal(scan(50, old ? 10 : 90).requested.pump, old);
    const row = scan(level, soil);
    const expected = typeof level === 'number' && level > 0 && typeof soil === 'number'
      && (soil < 30 || (soil < 45 && old));
    assert.equal(row.stateBefore.run, old);
    assert.equal(row.stateAfter.run, expected);
    assert.equal(row.requested.pump, expected);
    assert.equal(row.safe.pump, expected);
  }
  assert.equal(tick, 468);
});

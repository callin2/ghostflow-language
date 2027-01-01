import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ControlRuntime } from '../runtimes/wasm/control-runtime.mjs';
import { compileSource } from '../tools/toolchain.mjs';
import { compareRevisions } from '../tools/verification/benchmark.mjs';
import { createImageReader, loadRuntime } from '../tools/verification/runtime.mjs';
import { createVerificationSession, replayCounterexample, verifyProgram } from '../tools/verification/verify.mjs';
import { disconnectExample } from '../tools/verification/irrigation.mjs';
import { executionKey, newCache, verificationContext } from '../tools/verification/cache.mjs';

test('the WASM reader checks exact bytes on every access and retains in-flight images', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ghostverify-image-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'test.wasm');
  const read = createImageReader(file);
  const header = '0061736d01000000';
  function replace(hex) {
    const data = Buffer.from(hex, 'hex');
    writeFileSync(file, data);
    utimesSync(file, 1000, 1000);
    const image = read();
    assert.equal(image.wasmSha256, createHash('sha256').update(data).digest('hex'));
    return image;
  }
  const first = replace(header + '00020161'); // empty custom section "a"
  assert.equal(read(), first);
  const second = replace(header + '00020162');
  assert.notEqual(first, second);
  assert.equal(WebAssembly.Module.customSections(await first.module(), 'a').length, 1);
  assert.equal(WebAssembly.Module.customSections(await second.module(), 'b').length, 1);
  assert.equal(await read().module(), await second.module());
  await assert.rejects(replace(header + '0002016200').module(), WebAssembly.CompileError);
  await assert.rejects(read().module(), WebAssembly.CompileError);
  assert.ok(await replace(header).module() instanceof WebAssembly.Module);
  rmSync(file);
  assert.throws(read, { code: 'ENOENT' });
});

async function pumpArtifact() {
  const { program } = disconnectExample();
  const { bytes, manifest, sourceDocument } = await compileSource(program.source, { filename: program.filename });
  return { bytes, manifest, sourceDocument };
}

async function openReplay(t, start) {
  const replay = await start();
  t.after(() => replay.dispose());
  return replay;
}

const sample = (value, timestampMs = 0) => ({ epoch: 1, id: timestampMs + 1, timestampMs, quality: 'Good', value });
const pumpFrame = (soil, nowMs = 0) => ({ nowMs, samples: { level: sample(50, nowMs), soil: sample(soil, nowMs) } });

test('prepared replay binds source, GFB and sensor policy before caller mutation', async t => {
  const module = await loadRuntime().module();
  const original = await pumpArtifact();
  const caller = structuredClone(original);
  const preparing = ControlRuntime.prepareReplay(module, caller);
  caller.sourceDocument.text += '\n';
  caller.bytes[caller.bytes.length - 1] ^= 1;
  caller.manifest.sensors.find(s => s.name === 'level').staleMs = 4000;
  const start = await preparing;
  for (const [key, error] of [
    ['sourceDocument', /requires an exact source document/],
    ['bytes', /bytecode does not match canonical source/],
    ['manifest', /manifest does not match canonical source/],
  ]) {
    await assert.rejects(ControlRuntime.prepareReplay(module, { ...original, [key]: caller[key] }), error);
  }
  const replay = await openReplay(t, start);
  assert.equal(replay.step(pumpFrame(20)).vm.safe.pump, true);
  const expired = replay.step({ nowMs: 3000, samples: { soil: sample(20, 3000) } });
  assert.equal(expired.sensors.level.quality, 'Stale');
  assert.equal(expired.sensors.soil.quality, 'Good');
  assert.equal(expired.vm.stateAfter.run, false);
  assert.equal(expired.vm.safe.pump, false);
});

test('overlapping framed replays keep separate pump histories and restart cleanly after disposal', async t => {
  const start = await ControlRuntime.prepareReplay(await loadRuntime().module(), await pumpArtifact(), {}, true);
  function check({ frame, vm }, scanId, before, after) {
    assert.equal(frame.scanId, scanId);
    assert.equal(vm.stateBefore.run, before);
    assert.equal(vm.stateAfter.run, after);
    assert.equal(vm.requested.pump, after);
    assert.equal(vm.safe.pump, after);
    assert.deepEqual(vm.faults, []);
  }
  const running = await openReplay(t, start);
  check(running.step(pumpFrame(20, 1000)), 0, false, true);
  const stopped = await openReplay(t, start);
  assert.equal(stopped.sampleIdentity('level'), null);
  check(stopped.step(pumpFrame(35)), 0, false, false);
  // At 35% the pump holds its previous decision, using each run's own level sample.
  check(running.step({ nowMs: 2000, samples: { soil: sample(35, 2000) } }), 1, true, true);
  assert.deepEqual(running.sampleIdentity('level'), { epoch: 1, id: 1001, timestampMs: 1000 });
  running.dispose();
  const fresh = await openReplay(t, start);
  assert.throws(() => running.step(pumpFrame(20)), /disposed/);
  assert.throws(() => running.sampleIdentity('level'), /disposed/);
  assert.equal(fresh.sampleIdentity('level'), null);
  const empty = fresh.step({ nowMs: 0 });
  assert.equal(empty.sensors.level.quality, 'NotReady');
  check(empty, 0, false, false);
  assert.deepEqual(stopped.sampleIdentity('level'), { epoch: 1, id: 1, timestampMs: 0 });
  check(stopped.step({ nowMs: 1000, samples: { soil: sample(20, 1000) } }), 1, false, true);
});

test('prepared sensor capabilities survive caller edits and a failed VM scan leaves a fresh restart', async t => {
  const module = await loadRuntime().module();
  const artifact = await compileSource(`<!-- ghostflow:gfb30 -->
# Optional divisor

\`\`\`ghost
control Ratio {
  input divisor?: Number;
  output ratio: Number;
  adapt sensor_policy {
    strategy Installed priority 10 match (divisor: sensor<Number>) {
      ratio <- 12.0 / (divisor |> recover(1.0));
    }
    strategy Absent priority 0 match always { ratio <- 0.0; }
  }
}
\`\`\`
`, { filename: 'ratio.ghost.md' });
  const options = { capabilities: [{ kind: 'sensor', name: 'divisor', type: 'Number' }] };
  const installed = await ControlRuntime.prepareReplay(module, artifact, options, true);
  options.capabilities.length = 0;
  const absent = await ControlRuntime.prepareReplay(module, artifact, options, true);
  const withSensor = await openReplay(t, installed);
  const withoutSensor = await openReplay(t, absent);
  const initial = withSensor.step({ nowMs: 1, samples: { divisor: sample(4, 1) } });
  assert.equal(initial.vm.strategy, 'Installed');
  assert.equal(initial.vm.safe.ratio, 3);
  assert.throws(() => withSensor.step({ nowMs: 2, samples: { divisor: sample(0, 2) } }), /division by zero/);
  assert.deepEqual(withSensor.sampleIdentity('divisor'), { epoch: 1, id: 2, timestampMs: 1 });
  withSensor.dispose();
  const restarted = await openReplay(t, installed);
  assert.equal(restarted.sampleIdentity('divisor'), null);
  const retry = restarted.step({ nowMs: 0 });
  assert.equal(retry.frame.scanId, 0);
  assert.equal(retry.vm.strategy, 'Installed');
  assert.equal(retry.sensors.divisor.quality, 'NotReady');
  assert.equal(retry.vm.safe.ratio, 12);
  const missing = withoutSensor.step({ nowMs: 0 });
  assert.equal(missing.vm.strategy, 'Absent');
  assert.equal(missing.vm.safe.ratio, 0);
  assert.throws(() => withoutSensor.step({ nowMs: 1, samples: { divisor: sample(4, 1) } }), /absent sensor capability divisor/);
});

test('a compiled cache entry never pins the engine used for later execution', async () => {
  const cache = newCache();
  const { program, scenarios } = disconnectExample();
  const first = verificationContext(cache);
  const compiled = await first.build(program);
  const original = await first.execute(compiled, scenarios[0]);
  assert.equal(cache.traces.get(executionKey(first.engine, compiled, scenarios[0])), original);
  assert.equal(first.buildRecord.identity.repo, 'github.com/callin2/ghostflow-language');
  assert.ok(['verification-run', 'wasm-build'].includes(first.buildRecord.identityScope));
  const next = verificationContext(cache);
  assert.equal(await next.build(program), compiled);
  for (const field of ['wasmSha256', 'hostFilesSha256', 'node']) {
    const different = { ...next.engine, [field]: '0'.repeat(64) };
    assert.equal(cache.traces.get(executionKey(different, compiled, scenarios[0])), undefined);
  }
});

test('bounded caches cannot transfer approval, stale observations or mutable caller data', async () => {
  const session = createVerificationSession();
  const { program, plan, format, scenarios } = disconnectExample();
  const request = { program, plan, format, scenarios, includeScans: true };
  const first = await session.verify(request);
  assert.equal(first.status, 'satisfied');
  first.runs[0].scans.at(-1).sensor.level.ok = true;
  first.assessment.program.filename = 'bogus';
  first.assessment.rules[0].firstTrigger.scanId = 123;
  const next = await session.verify(request);
  assert.equal(next.work.compilation.reused, 1);
  assert.equal(next.work.execution.reused, 1);
  assert.equal(next.work.checks.reused, 1);
  assert.equal(next.work.reasons['identical-history'], 1);
  assert.equal(next.runs[0].scans.at(-1).sensor.level.ok, false);
  assert.equal(next.assessment.program.filename, program.filename);
  assert.equal(next.assessment.rules[0].firstTrigger.scanId, 2);
  plan.rules[0].minTriggers = 2;
  const missed = await session.verify(request);
  assert.equal(missed.status, 'unknown');
  assert.equal(missed.work.execution.reused, 1);
  assert.equal(missed.work.checks.evaluated, 1);
  assert.equal(missed.work.reasons['rule-changed'], 1);
  assert.equal((await session.verify(request)).status, 'unknown');
  scenarios[0].actions.at(-2).quality = 'Good';
  const noTrigger = await session.verify(request);
  assert.equal(noTrigger.assessment.rules[0].reason, 'no-trigger');
  assert.equal(noTrigger.work.execution.evaluated, 1);
  const pending = await session.verify(request);
  assert.equal(pending.work.checks.reused, 0);
  assert.equal(pending.work.reasons['prior-unknown'], 1);
});

test('dependency projection recomputes an affected earlier scan even if the final value is unchanged', async () => {
  const { program, format, scenarios, plan } = disconnectExample();
  const session = createVerificationSession();
  plan.rules = [
    { id: 'running', then: { op: 'same-scan', test: { field: 'safe.pump', eq: false } } },
    { id: 'quality', then: { op: 'same-scan', test: { field: 'sensor.level.observed', eq: true } } },
  ];
  const request = { format, program, scenarios, plan };
  const initial = await session.verify(request);
  assert.equal(initial.assessment.rules[0].firstViolation.at.scanId, 0);
  scenarios[0].actions[1].value = 55;
  const update = await session.verify(request);
  assert.equal(update.work.execution.evaluated, 1);
  assert.equal(update.assessment.rules[0].status, 'satisfied');
  assert.equal(update.assessment.rules[0].evaluated, 1);
  assert.equal(update.assessment.rules[1].reused, 1);
  assert.deepEqual(update.work.examples.find(e => e.id === 'running').changed, ['safe.pump']);
  scenarios[0].actions[2].atMs = 1;
  const time = await session.verify(request);
  assert.equal(time.work.checks.evaluated, 2);
  assert.equal(time.work.reasons['timeline-changed'], 2);
  program.source = `\n${program.source}`;
  const moved = await session.verify(request);
  assert.equal(moved.work.compilation.evaluated, 1);
  assert.notEqual(moved.assessment.program.sourceDocumentSha256, initial.assessment.program.sourceDocumentSha256);
  assert.equal(moved.assessment.rules[1].observations[0].source.line,
    initial.assessment.rules[1].observations[0].source.line + 1);
});

test('changing one producer invalidates a shared constraint in every affected safe output', async () => {
  const program = { filename: 'shared.ghost.md', source: `<!-- ghostflow:gfb30 -->
# Shared constraint

\`\`\`ghost
control Shared {
  input permit: Bool;
  output pump, valve, lamp: Bool;
  pump <- true;
  valve <- permit |> recover(false);
  lamp <- false;
  require pump => valve;
}
\`\`\`
` };
  const request = { format: 'GhostFlow/verification-request-v1', program,
    plan: { format: 'GhostFlow/verification-plan-v1', rules: ['pump', 'valve', 'lamp'].map(name =>
      ({ id: name, then: { op: 'same-scan', test: { field: `safe.${name}`, eq: false } } })) },
    scenarios: [{ format: 'GhostFlow/scenario-v1', id: 'shared', initialInputs: [
      { name: 'permit', type: 'Bool', value: false }], keyBindings: [], actions: [{ kind: 'scan', atMs: 0 }] }] };
  const session = createVerificationSession();
  assert.equal((await session.verify(request)).status, 'satisfied');
  request.scenarios[0].initialInputs[0].value = true;
  const update = await session.verify(request);
  assert.deepEqual(update.assessment.rules.map(r => [r.id, r.status, r.reused]),
    [['pump', 'violated', 0], ['valve', 'violated', 0], ['lamp', 'satisfied', 1]]);
});

test('the same sequence has identical full and incremental outcomes, first failures and unknown reasons', async () => {
  const result = await compareRevisions(64);
  assert.equal(result.programs, 64);
  assert.equal(result.manifests, 64);
  assert.equal(result.bytecodes, 32, 'stale_after is encoded in the manifest, not the GFB');
  assert.equal(result.mismatches, 0);
  assert.equal(result.executions, 64);
  assert.ok(result.reused > 0 && Object.values(result.counts).every(n => n > 0));
});

test('alternating programs on one module loads each policy and never retains a previous input', async () => {
  const module = await loadRuntime().module();
  const { program, candidate } = disconnectExample();
  const starts = [];
  for (const { source, filename } of [program, candidate]) {
    starts.push(await ControlRuntime.prepareReplay(module, await compileSource(source, { filename }), {}, true));
  }
  for (const index of [0, 1, 0]) {
    const host = await starts[index]();
    try {
      assert.equal(host.sampleIdentity('level'), null);
      const initial = host.step(pumpFrame(20));
      assert.equal(initial.frame.scanId, 0);
      assert.equal(initial.vm.stateBefore.run, false);
      assert.equal(initial.vm.safe.pump, true);
      const frame = pumpFrame(20, 1000);
      frame.samples.level.quality = 'Disconnected';
      const disconnected = host.step(frame);
      assert.equal(disconnected.vm.safe.pump, index === 1);
    } finally {
      host.dispose();
    }
  }
});

test('comparison checks both input schemas before running either VM', async () => {
  const { format, program, candidate, plan, scenarios } = disconnectExample();
  const renamed = { ...candidate, source: candidate.source.replaceAll('soil', 'moisture') };
  const result = await verifyProgram({ format, program, candidate: renamed, plan, scenarios });
  assert.equal(result.status, 'unknown');
  assert.equal(result.outcome, 'incomplete');
  assert.equal(result.coverage.rejected, 1);
  assert.equal(result.work.execution.evaluated, 0);
  assert.match(result.runs[0].diagnostic, /soil/);
});

test('same GFB with a new expiry policy invalidates execution and its dependent verdict', async () => {
  const { program, plan, format, scenarios } = disconnectExample();
  scenarios[0].actions.splice(5, 1);
  scenarios[0].actions.at(-1).atMs = 3000;
  const session = createVerificationSession();
  const request = { program, plan, format, scenarios, includeScans: true };
  const first = await session.verify(request);
  program.source = program.source.replace('3s;', '4s;');
  const next = await session.verify(request);
  assert.equal(first.assessment.program.bytecodeSha256, next.assessment.program.bytecodeSha256);
  assert.notEqual(first.assessment.program.manifestSha256, next.assessment.program.manifestSha256);
  assert.equal(first.runs[0].scans.at(-1).sensor.level.quality, 'Stale');
  assert.equal(next.runs[0].scans.at(-1).sensor.level.quality, 'Good');
  assert.equal(first.status, 'satisfied');
  assert.equal(next.status, 'unknown');
  assert.equal(next.work.execution.evaluated, 1);
  assert.equal(next.work.checks.evaluated, 1);
});

test('exact repetitions keep the full witness private and reflect later edits and eviction', async () => {
  const { format, candidate: program, plan, scenarios } = disconnectExample();
  const request = { format, program, plan, scenarios, includeScans: true };
  const session = createVerificationSession();
  const first = await session.verify(request);
  assert.equal(first.status, 'violated');
  const expected = await session.verify(request);
  assert.equal(expected.work.checks.reused, 1);
  assert.equal(expected.work.execution.reused, 1);
  const damaged = await session.verify(request);
  damaged.counterexample.replay.request.program.source = '';
  damaged.counterexample.replay.expected.violation.at.scanId = -1;
  damaged.counterexample.observations[0].sensor.soil.quality = 'Invalid';
  damaged.work.examples[0].reason = 'bad';
  damaged.assessment.rules[0].observations[0].source.line = 999;
  damaged.buildRecord.identity.buildNumber = 0;
  damaged.runs[0].scans[0].stateAfter.run = null;
  const clean = await session.verify(request);
  assert.deepEqual(clean, expected);
  assert.equal((await replayCounterexample(clean.counterexample.replay)).reproduced, true);
  assert.equal((await session.verify({ ...request, timeoutMs: 0 })).reason, 'time-limit');
  const changed = structuredClone(request);
  changed.scenarios[0].actions.at(-2).quality = 'Good';
  const [unknown, original] = await Promise.all([session.verify(changed), session.verify(request)]);
  assert.equal(unknown.status, 'unknown');
  assert.equal(original.status, 'violated');
  assert.equal((await session.verify(changed)).work.checks.evaluated, 1);
  for (let i = 0; i < 33; i++) {
    const revision = { ...program, source: program.source + `\nRevision ${i}\n` };
    assert.equal((await session.verify({ ...request, program: revision })).status, 'violated');
  }
  const restored = await session.verify(request);
  assert.equal(restored.work.compilation.evaluated, 1);
  assert.deepEqual(restored.counterexample, expected.counterexample);
});

test('a session captures a mutable request before its first await and keeps strict JSON limits', async () => {
  const { format, program, plan, scenarios } = disconnectExample();
  const request = { format, program, plan, scenarios };
  const fresh = await verifyProgram(request);
  const session = createVerificationSession();
  const pending = session.verify(request);
  scenarios[0].actions.at(-2).quality = 'Good';
  assert.deepEqual(await pending, fresh);
  assert.equal((await session.verify(request)).status, 'unknown');
  const initial = scenarios[0].actions[0];
  delete scenarios[0].actions[0];
  await assert.rejects(session.verify(request), /sparse arrays/);
  scenarios[0].actions[0] = initial;
  for (const [bad, error] of [[NaN, /non-finite/], [2 ** 53, /safe range/], ['\ud800', /well-formed/]]) {
    await assert.rejects(session.verify({ ...request, timeoutMs: bad }), error);
  }
  await assert.rejects(session.verify({ ...request, program: { ...program, source: 'a'.repeat(4 * 1024 ** 2) } }),
    /byte limit/);
});

test('an ordered batch pins its inputs before awaiting and keeps single-call evidence and work counts', async () => {
  const { format, program, candidate, plan, scenarios } = disconnectExample();
  const valid = { format, program, plan, scenarios };
  const pending = structuredClone(valid);
  pending.scenarios[0].actions.at(-2).quality = 'Good';
  const violation = { ...valid, program: candidate };
  const inputs = [valid, valid, pending, violation, violation];
  const ordered = createVerificationSession(), grouped = createVerificationSession();
  for (let i = 0; i < 2; i++) {
    const expected = [];
    for (const entry of inputs) expected.push(await ordered.verify(entry));
    const copy = structuredClone(inputs);
    const task = grouped.verifyBatch(copy);
    copy.at(-1).plan.rules.length = 0;
    const result = await task;
    assert.equal(result.status, 'violated');
    assert.deepEqual(result.revisions, expected);
    result.revisions.at(-1).counterexample.replay.request.program.source = '';
    assert.ok(result.revisions.at(-2).counterexample.replay.request.program.source);
  }
  await assert.rejects(grouped.verifyBatch([]), /integer/);
  await assert.rejects(grouped.verifyBatch(Array(1025).fill(valid)), /integer/);
  await assert.rejects(grouped.verifyBatch(Array(1)), /sparse/);
  const large = { ...valid, program: { ...program, source: 'a'.repeat(3 * 1024 ** 2) } };
  await assert.rejects(grouped.verifyBatch([large, large, large]), /batch: request byte limit/);
});

test('a batch that loses a violation during capture cannot report empty success', async () => {
  const session = createVerificationSession();
  const { format, candidate: program, plan, scenarios } = disconnectExample();
  const violation = { format, program, plan, scenarios };
  assert.equal((await session.verifyBatch([violation])).status, 'violated');
  const shrinking = new Proxy([violation], {
    get(target, key) {
      const value = target[key];
      if (key === 'length') target.length = 0;
      return value;
    },
  });
  await assert.rejects(session.verifyBatch(shrinking), /batch: sparse array/);
  const inputs = [violation, violation];
  Object.defineProperty(inputs, 0, { get() { inputs.length = 1; return violation; } });
  await assert.rejects(session.verifyBatch(inputs), /batch: sparse array/);
});

test('unchanged object identity cannot hide extra fields, getters or a change to the plan', async () => {
  const { format, program, plan, scenarios } = disconnectExample();
  const request = { format, program, plan, scenarios };
  const session = createVerificationSession();
  const initial = await session.verify(request);
  assert.equal((await session.verify(request)).work.execution.reused, 1);
  request.extra = 1;
  await assert.rejects(session.verify(request), /unexpected extra/);
  delete request.extra;
  let reads = 0;
  const rule = plan.rules[0];
  const original = rule.id;
  Object.defineProperty(rule, 'id', { enumerable: true, get() { reads++; return original + '-other'; } });
  const changed = await session.verify(request);
  assert.equal(reads, 1);
  assert.notEqual(changed.planSha256, initial.planSha256);
  assert.equal(changed.assessment.rules[0].id, original + '-other');
  assert.equal(changed.work.checks.evaluated, 1);
});

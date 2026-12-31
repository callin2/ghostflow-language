import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSource } from '../tools/toolchain.mjs';
import { bindPlan, monitor } from '../tools/verification/monitor.mjs';
import { replayCounterexample, verifyProgram } from '../tools/verification/verify.mjs';
import { disconnectExample, irrigationRequest } from '../tools/verification/irrigation.mjs';

const { program } = disconnectExample();
const artifact = await compileSource(program.source, { filename: program.filename });
const fault = { field: 'sensor.level.ok', eq: false };
const off = { field: 'safe.pump', eq: false };
const release = { field: 'stateAfter.run', eq: true };
const plan = then => ({ format: 'GhostFlow/verification-plan-v1', rules: [{ id: 'protect', when: fault, then }] });
const predicate = (op, rest = {}) => bindPlan(plan({ op, test: off, ...rest }), artifact)[0];
const rows = (...entries) => entries.map(([logicalTimeMs, hit, running, recovered = false], scanId) =>
  ({ runId: 'test', epoch: 0, scanId, actionIndex: scanId, logicalTimeMs,
    sensor: { level: { ok: !hit } }, safeVirtualIntent: { pump: running }, stateAfter: { run: recovered } }));
const deadline = predicate('within', { ms: 3000 });
const start = [0, true, true];

test('deadlines are inclusive, independent, and sealed only by a later timestamp', () => {
  for (const [name, input, status, reason] of [
    ['no trigger', rows([0, false, false]), 'unknown', 'no-trigger'],
    ['immediate', rows([0, true, false]), 'satisfied'],
    ['before', rows(start, [2999, false, false]), 'satisfied'],
    ['at', rows(start, [3000, false, false]), 'satisfied'],
    ['equal timestamps', rows(start, [3000, false, true], [3000, false, false]), 'satisfied'],
    ['open end', rows(start, [3000, false, true]), 'unknown', 'prefix-ended'],
    ['early end', rows(start, [2000, false, true]), 'unknown', 'prefix-ended'],
    ['late', rows(start, [3001, false, false]), 'violated', 'deadline-expired'],
    ['two obligations', rows(start, [1200, true, true], [2000, false, false]), 'satisfied'],
    ['no reset', rows(start, [2000, true, true], [3001, false, false]), 'violated', 'deadline-expired'],
    ['clock reversal', rows([50, true, true], [5, false, false]), 'unknown', 'incomplete-history'],
    ['bad value', rows(start, [2000, true, null]), 'unknown', 'missing-response'],
    ['known timely recovery', rows(start, [2000, true, null], [3000, false, false]), 'satisfied'],
    ['later observation missing', rows(start, [2000, false, null], [3001, false, true]), 'unknown', 'missing-response'],
    ['large clock', rows([Number.MAX_SAFE_INTEGER - 3000, true, true], [Number.MAX_SAFE_INTEGER, false, false]), 'satisfied'],
  ]) {
    const result = monitor(deadline, input);
    assert.equal(result.status, status, name);
    assert.equal(result.violation?.reason ?? result.reason, reason, name);
  }
  const result = monitor(deadline, rows(start, [2000, true, true], [3001, false, false]));
  assert.equal(result.triggers, 2);
  assert.equal(result.violation.trigger.logicalTimeMs, 0);
  assert.equal(result.violation.at.logicalTimeMs, 3001);
  const mixed = monitor(deadline, rows(start, [1000, false, null], [1500, true, true], [4501, false, false]));
  assert.equal(mixed.status, 'violated');
  assert.equal(mixed.violation.trigger.logicalTimeMs, 1500);
});

test('noncontiguous histories, resets and missing evidence cannot manufacture a timely response', () => {
  for (const change of [{ scanId: 2 }, { epoch: 1 }, { runId: 'next' }, { logicalTimeMs: null }]) {
    const input = rows(start, [3001, false, false]);
    Object.assign(input[1], change);
    assert.equal(monitor(deadline, input).reason, 'incomplete-history');
  }
  const input = rows(start);
  input[0].sensor = {};
  assert.equal(monitor(deadline, input).reason, 'missing-trigger-evidence');
  const noOutput = rows([0, true, undefined]);
  assert.equal(monitor(predicate('same-scan'), noOutput).reason, 'missing-evidence');
  assert.equal(monitor(deadline, []).status, 'unknown');
});

test('strict previous, resettable before and strong until use committed scan order', () => {
  const previous = predicate('previous'), before = predicate('before', { reset: release });
  const until = predicate('until', { release });
  assert.equal(monitor(previous, rows(start)).reason, 'missing-predecessor');
  assert.equal(monitor(previous, rows([0, false, false], start)).status, 'satisfied');
  assert.equal(monitor(previous, rows([0, false, true], [1, true, false])).status, 'violated');
  assert.equal(monitor(before, rows([0, true, false])).status, 'violated');
  assert.equal(monitor(before, rows([0, false, false], [1, false, true], [2, true, true])).status, 'satisfied');
  assert.equal(monitor(before, rows([0, false, false], [1, true, true, true])).status, 'violated');
  assert.equal(monitor(before, rows([0, false, false], [1, false, false, true], [2, true, false])).status, 'violated');
  assert.equal(monitor(until, rows([0, true, false])).reason, 'prefix-ended');
  assert.equal(monitor(until, rows([0, true, false], [1, false, false], [2, false, true, true])).status, 'satisfied');
  assert.equal(monitor(until, rows([0, true, true, true])).status, 'satisfied');
  assert.equal(monitor(until, rows([0, true, false], [1, false, true], [2, false, true, true])).status, 'violated');
});

test('before: the cancelled prerequisite and the disconnection that reset it survive reduction', async () => {
  const request = disconnectExample();
  delete request.candidate;
  const actions = request.scenarios[0].actions;
  actions[1].value = 50;
  actions[3] = { ...actions[5], timestampMs: 1000 };
  actions[5] = { ...actions[0], id: 3, timestampMs: 2000 };
  request.plan.rules = [{ id: 'before-reset', when: { field: 'scan.timeMs', eq: 2000, unit: 'ms' },
    then: { op: 'before', test: { field: 'sensor.level.ok', eq: true },
      reset: { field: 'sensor.level.quality', eq: 'Disconnected' } } }];
  const { counterexample: { reduction, replay, violation } } = await verifyProgram(request);
  assert.equal(violation.prerequisite.actionIndex, 2);
  assert.equal(violation.resetAt.actionIndex, 4);
  assert.equal(reduction.preserved.prerequisite.origins[0].quality, 'Good');
  assert.equal(reduction.preserved.resetAt.origins[0].quality, 'Disconnected');
  assert.equal(reduction.preserved.resetAt.origins[0].action, 3);
  assert.equal((await replayCounterexample(replay)).reproduced, true);
  delete replay.request.plan.rules[0].then.reset;
  assert.equal((await verifyProgram(replay.request)).status, 'satisfied');
});

test('typed predicates reject unsupported evidence, type mismatches and unused clauses', () => {
  for (const invalid of [
    { field: 'confirmed.pump', eq: true }, { field: 'applied.pump', eq: true },
    { field: 'requested.pump', eq: 0 }, { field: 'stateAfter.run', lt: 1 },
    { field: 'sensor.level.value', unit: 'ms', lt: 3 }, { field: 'sensor.level.value', lt: 3 },
    { field: 'sensor.level.quality', eq: 'Timeout' }, { field: 'safe.pump', eq: false, ne: true },
    { field: 'sensor.level.ok', eq: false, unit: 'Bool' }, { not: off, any: [off] }, { any: [] },
  ]) assert.throws(() => predicate('same-scan', { test: invalid }));
  for (const ms of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, null]) {
    assert.throws(() => predicate('within', { ms }), /integer/);
  }
  assert.throws(() => predicate('same-scan', { ms: 1 }), /unexpected/);
  assert.throws(() => predicate('within'), /missing ms/);
  assert.throws(() => predicate('until'), /missing release/);
  const input = rows([0, true, false]);
  const unavailable = { not: { field: 'sensor.level.value', eq: 0, unit: 'Percent' } };
  assert.equal(monitor(predicate('same-scan', { test: unavailable }), input).status, 'unknown');
  assert.equal(monitor(predicate('same-scan', { test: { any: [unavailable, off] } }), input).status, 'satisfied');
});

test('generated expiry grid exercises actual conditioned samples, retains the seed and honours budgets', async () => {
  const { format, plan, program, scenarios } = disconnectExample();
  const template = structuredClone(scenarios[0]);
  template.actions.splice(4, 2);
  const generate = { seed: 17, limit: 3, template, axes: [{ action: 4, field: 'atMs', expiryOf: 0 }] };
  const input = { format, program, plan, generate, includeScans: true };
  const result = await verifyProgram(input);
  assert.equal(result.coverage.grid.seed, 17);
  assert.equal(result.coverage.grid.completed, 3);
  assert.equal(result.coverage.grid.complete, true);
  assert.equal(result.assessment.rules[0].triggers, 2);
  assert.deepEqual(result.runs.map(r => r.scans.at(-1).logicalTimeMs).sort(), [2999, 3000, 3001]);
  assert.equal(result.status, 'satisfied');
  assert.deepEqual((await verifyProgram(input)).runs, result.runs);
  const partial = await verifyProgram({ ...input, generate: { ...generate, limit: 1 } });
  assert.equal(partial.status, 'unknown');
  assert.equal(partial.reason, 'case-limit');
  assert.equal(partial.coverage.grid.complete, false);
  const timed = await verifyProgram({ ...input, timeoutMs: 0 });
  assert.equal(timed.coverage.grid.selected, 3);
  assert.equal(timed.coverage.grid.completed, 0);
  assert.equal(timed.coverage.grid.complete, false);
  const rejected = await verifyProgram({ ...input, generate: { ...generate, axes: [
    { action: 4, field: 'atMs', values: [-1, -2] },
  ] } });
  assert.equal(rejected.status, 'unknown');
  assert.equal(rejected.coverage.rejected, 2);
  assert.equal(rejected.coverage.completed, 0);
  assert.equal(rejected.coverage.grid.rejected, 2);
  assert.equal(rejected.coverage.grid.complete, false);
  await assert.rejects(verifyProgram({ ...input, generate: { ...generate, axes: [
    { action: 1, field: 'value', around: [30], step: Number.MIN_VALUE },
  ] } }), /distinct values/);
  await assert.rejects(verifyProgram({ ...input, scenarios: [] }), /length/);
  await assert.rejects(verifyProgram({ ...input, generate: { ...generate, axes: [...generate.axes, ...generate.axes] } }), /duplicate axis/);
});

test('open obligations stay unknown across runs; a witnessed failure survives an exhausted reduction budget', async () => {
  const request = disconnectExample();
  request.shrink = { maxAttempts: 1 };
  const limited = await verifyProgram(request);
  assert.equal(limited.status, 'violated');
  assert.equal(limited.counterexample.reduction.status, 'attempt-limit');
  request.plan = plan({ op: 'within', ms: 3000, test: off });
  request.scenarios.push(irrigationRequest().scenarios[3]);
  const pending = await verifyProgram(request);
  assert.equal(pending.status, 'unknown');
  assert.equal(pending.assessment.rules[0].firstUnknown.reason, 'prefix-ended');
  request.scenarios[0].actions.push({ kind: 'scan', atMs: 5001 });
  request.shrink = { maxAttempts: 64, simplify: true };
  const expired = await verifyProgram(request);
  assert.equal(expired.status, 'violated');
  assert.equal(expired.counterexample.reduction.violation.trigger.logicalTimeMs, 2000);
  assert.equal(expired.counterexample.reduction.violation.at.logicalTimeMs, 5001);
});

test('expiry follows each generated timestamp regardless of axis order', async () => {
  const { format, plan, program, scenarios } = disconnectExample();
  const template = scenarios[0];
  template.actions.splice(2, 5, { kind: 'scan', atMs: 3000 });
  const axes = [{ action: 2, field: 'atMs', expiryOf: 0 }, { action: 0, field: 'timestampMs', values: [0, 1000] }];
  for (const order of [axes, axes.toReversed()]) {
    const report = await verifyProgram({ format, plan, program, includeScans: true,
      generate: { seed: 9, limit: 6, template, axes: order } });
    assert.equal(report.status, 'satisfied');
    assert.equal(report.coverage.completed, 6);
    const rows = report.runs.map(run => run.scans[0]);
    assert.deepEqual(report.coverage.grid.template, template);
    for (const run of report.runs) {
      assert.equal(run.values[order.findIndex(a => a.field === 'atMs')], run.scans[0].logicalTimeMs);
    }
    for (const ms of [0, 1000]) {
      assert.deepEqual(rows.filter(r => r.sensor.level.timestampMs === ms)
        .map(r => r.logicalTimeMs - ms).sort(), [2999, 3000, 3001]);
    }
  }
});

test('time limits and unconsumed final sensor/input actions leave the evidence incomplete', async () => {
  const request = disconnectExample();
  delete request.candidate;
  const limited = await verifyProgram({ ...request, timeoutMs: 0 });
  assert.equal(limited.status, 'unknown');
  assert.equal(limited.reason, 'time-limit');
  assert.equal(limited.coverage.completed, 0);
  await assert.rejects(verifyProgram({ ...request, timeoutMs: -1 }), /integer/);
  request.scenarios[0].actions.push({ ...request.scenarios[0].actions[0], id: 3, timestampMs: 2100 });
  const report = await verifyProgram(request);
  assert.equal(report.status, 'unknown');
  assert.equal(report.coverage.completed, 0);
  assert.match(report.runs[0].diagnostic, /unconsumed/);
});

test('a timely response can resolve multiple pending obligations after a missing sensor value', async () => {
  const { format, program, scenarios } = disconnectExample();
  const actions = scenarios[0].actions;
  actions.push({ kind: 'scan', atMs: 2500 }, { ...actions[0], id: 3, timestampMs: 3000 }, { kind: 'scan', atMs: 3000 });
  const result = await verifyProgram({ format, program, scenarios, plan: plan({ op: 'within', ms: 2000,
    test: { field: 'sensor.level.value', unit: 'Percent', gt: 0 } }) });
  assert.equal(result.assessment.rules[0].triggers, 2);
  assert.equal(result.status, 'satisfied');
});

test('previous and after preserve the actual predecessor scan and fault sample when reduced', async () => {
  const { format, program, scenarios, shrink } = disconnectExample();
  const actions = scenarios[0].actions;
  actions[1].value = 60;
  actions.splice(3, 2);
  actions.push({ ...actions[0], id: 3, timestampMs: 2500 }, { kind: 'scan', atMs: 2500 });
  for (const rule of [
    { then: { op: 'previous', test: { field: 'sensor.level.ok', eq: true } } },
    { after: fault, then: { op: 'same-scan', test: { field: 'safe.pump', eq: true } } },
  ]) {
    const request = { format, program, scenarios, shrink, plan: { format: 'GhostFlow/verification-plan-v1',
      rules: [{ id: 'history', when: { field: 'sensor.level.id', eq: 3 }, ...rule }] } };
    const result = await verifyProgram(request);
    assert.equal(result.status, 'violated');
    const { observations, reduction } = result.counterexample;
    assert.equal(observations[0].sensor.level.quality, 'Disconnected');
    assert.equal(observations[0].sensor.level.id, 2);
    assert.equal(reduction.preserved.predecessor.origins[0].sampleQuality, 'Disconnected');
    assert.equal(reduction.preserved.predecessor.origins[0].action, 3);
    assert.ok(reduction.originalActionIndices.includes(3));
  }
});

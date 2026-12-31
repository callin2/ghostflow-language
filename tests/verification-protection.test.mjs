import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compileSource, intentConditionDigest } from '../tools/toolchain.mjs';
import { digest } from '../tools/verification/common.mjs';
import { verifyProgram, replayCounterexample, createVerificationSession } from '../tools/verification/verify.mjs';
import { disconnectExample, irrigationPlan, irrigationRequest } from '../tools/verification/irrigation.mjs';

test('conditioned loss is visible without VM faults; original trigger survives deletion and replay', async () => {
  const input = disconnectExample();
  const snapshot = structuredClone(input);
  const promise = verifyProgram(input);
  input.scenarios[0].actions[5].quality = 'Good';
  const result = await promise;
  assert.equal(result.requestSha256, digest(snapshot));
  assert.equal(result.status, 'violated');
  assert.equal(result.baseline.status, 'satisfied');
  assert.equal(result.physicalEffects, false);
  assert.equal(result.baseline.program.bytecodeSha256, 'ca8fe61497793c86ce05b4e80a1ac9f82edd803976278a2ad0ca74cfb9e418c6');
  const { baselineScans, scans, differences } = result.runs[0];
  assert.deepEqual(baselineScans[2].faults, []);
  assert.deepEqual(scans[2].faults, []);
  assert.equal(baselineScans[2].safeVirtualIntent.pump, false);
  assert.equal(scans[2].safeVirtualIntent.pump, true);
  assert.equal(differences[0].from.scanId, 2);
  const { reduction, replay } = result.counterexample;
  assert.equal(reduction.status, 'single-deletion-fixed-point');
  assert.deepEqual(reduction.originalActionIndices, [0, 1, 4, 5, 6]);
  assert.equal(reduction.scenario.actions[3].quality, 'Disconnected');
  assert.equal(reduction.preserved.failure.trigger.origins[0].id, 2);
  assert.equal(reduction.preserved.failure.trigger.previousSafe.pump, true);
  assert.equal(reduction.violation.at.scanId, 1);
  assert.equal((await replayCounterexample(replay)).reproduced, true);
  const changed = structuredClone(replay);
  changed.expected.scanSha256 = '0'.repeat(64);
  assert.equal((await replayCounterexample(changed)).reproduced, false);
  changed.request.scenarios[0].actions.splice(3, 1);
  await assert.rejects(replayCounterexample(changed), /identity mismatch/);
  const missing = await verifyProgram(changed.request);
  assert.equal(missing.status, 'unknown');
  assert.equal(missing.assessment.rules[0].reason, 'no-trigger');
  assert.equal(missing.counterexample, undefined);
});

test('an output deadline cannot shrink away a simultaneous sensor fault absent from its predicate', async () => {
  const request = disconnectExample();
  request.program = request.candidate;
  delete request.candidate;
  request.plan.rules = [{ id: 'stop-by-time', when: { field: 'scan.timeMs', gte: 2000, unit: 'ms' },
    then: { op: 'same-scan', test: { field: 'safe.pump', eq: false } } }];
  const { counterexample } = await verifyProgram(request);
  const { reduction } = counterexample;
  assert.equal(reduction.preserved.at.origins[0].quality, 'Disconnected');
  assert.equal(reduction.preserved.at.origins[0].action, 5);
  assert.ok(reduction.originalActionIndices.includes(5));
  assert.equal((await replayCounterexample(counterexample.replay)).reproduced, true);
});

test('a maximum-depth admitted predicate survives the replay envelope', async () => {
  const request = disconnectExample();
  const then = request.plan.rules[0].then;
  for (let i = 0; i < 24; i++) then.test = { not: then.test };
  const { counterexample } = await verifyProgram(request);
  assert.equal((await replayCounterexample(counterexample.replay)).reproduced, true);
  then.test = { not: then.test };
  await assert.rejects(verifyProgram(request), /nesting exceeds 32/);
});

test('shrinking a new rule never evaluates candidate-only observations on the baseline', async () => {
  const request = disconnectExample();
  request.candidate = { ...request.program, source: request.program.source.replace(
    'control Pump {', 'control Pump {\n  input extra: Bool;') };
  request.candidatePlan = structuredClone(request.plan);
  request.candidatePlan.rules.push({ id: 'extra-check', then: { op: 'same-scan', test: { all: [
    { field: 'sensor.extra.ok', eq: true }, { field: 'safe.pump', eq: false },
  ] } } });
  const { counterexample, baseline } = await verifyProgram(request);
  assert.equal(baseline.status, 'satisfied');
  assert.equal(counterexample.id, 'extra-check');
  assert.deepEqual(counterexample.reduction.preserved.reference, { status: 'unknown', reason: 'candidate-only-rule' });
  assert.equal((await replayCounterexample(counterexample.replay)).reproduced, true);
});

test('the conditioner decides what was accepted; resubmitted identity cannot invent a disconnection', async () => {
  const request = disconnectExample();
  const actions = request.scenarios[0].actions;
  actions[5] = { ...actions[0], quality: 'Disconnected' };
  actions.push({ kind: 'scan', atMs: 3000 });
  const report = await verifyProgram(request);
  const rows = report.runs[0].scans;
  const reading = rows[2].sensor.level;
  assert.equal(reading.submitted.quality, 'Disconnected');
  assert.equal(reading.sampleQuality, 'Good');
  assert.equal(reading.observed, false);
  assert.equal(reading.quality, 'Good');
  assert.equal(reading.sourceAction, 0);
  assert.equal(rows[3].sensor.level.submitted, null);
  assert.equal(rows[3].sensor.level.quality, 'Stale');
  assert.equal('value' in rows[3].sensor.level, false);
  assert.equal(report.counterexample.violation.at.logicalTimeMs, 3000);
  assert.equal(report.counterexample.reduction.preserved.failure.at.origins[0].quality, 'Stale');
});

test('seven independent defects fail their intended rules; the baseline and an explicit threshold revision pass', async () => {
  const request = irrigationRequest();
  const session = createVerificationSession();
  const clean = await session.verify(request);
  assert.equal(clean.status, 'satisfied');
  assert.equal(clean.coverage.grid.complete, true);
  assert.equal(clean.coverage.grid.cells, 80);
  assert.equal(clean.coverage.completed, 84);
  assert.ok(clean.assessment.rules.every(r => r.triggers));
  for (const [needle, replacement, rule] of [
    ['    fault(_) => false;\n  };', '    fault(_) => run;\n  };', 'level-fault'],
    ['      fault(_) => false;', '      fault(_) => run;', 'soil-fault'],
    ['w > 0%', 'w >= 0%', 'empty'],
    ['v < 30%', 'v <= 30%', 'hold-off'],
    ['v >= 45%', 'v > 45%', 'stop'],
    ['false else run;', 'false else false;', 'hold-on'],
    ["pump <- run';", 'pump <- false;', 'start'],
  ]) {
    const candidate = { ...request.program, source: request.program.source.replace(needle, replacement) };
    const result = await session.verify({ ...request, candidate });
    assert.equal(result.baseline.status, 'satisfied');
    assert.equal(result.status, 'violated', needle);
    assert.equal(result.assessment.rules.find(check => check.id === rule).status, 'violated', needle);
    assert.equal(result.coverage.rejected, 0);
  }
  const candidate = { ...request.program, source: request.program.source.replaceAll('30%', '28%') };
  const candidatePlan = irrigationPlan(28);
  const proposed = await session.verify({ ...request, candidate, candidatePlan });
  assert.equal(proposed.status, 'violated');
  assert.equal(proposed.reviewRequired, true);
  const allowChanges = proposed.changes.filter(c => c.kind === 'modified').map(({ id, from, to }) => ({ id, from, to }));
  const allowed = await session.verify({ ...request, candidate, candidatePlan, allowChanges });
  assert.equal(allowed.status, 'satisfied');
  assert.equal(allowed.authority, 'not-authenticated');
  assert.ok(allowed.runs.some(run => run.differences.length > 0));
  allowChanges[0].from = '0'.repeat(64);
  await assert.rejects(session.verify({ ...request, candidate, candidatePlan, allowChanges }), /exact replacement/);
});

test('a candidate cannot make an inherited fault disappear by dropping a rule or relaxing its trigger', async () => {
  const request = disconnectExample();
  request.program = request.candidate;
  const hold = await verifyProgram(request);
  assert.deepEqual(hold.runs[0].differences, []);
  assert.equal(hold.baseline.status, 'violated');
  assert.equal(hold.status, 'violated');
  request.candidatePlan = structuredClone(request.plan);
  request.candidatePlan.rules[0].when = { field: 'sensor.level.quality', eq: 'Stale' };
  assert.equal((await verifyProgram(request)).status, 'violated');
  request.candidatePlan.rules[0].id = 'other';
  const removed = await verifyProgram(request);
  assert.equal(removed.changes[0].kind, 'deleted');
  assert.equal(removed.status, 'violated');
  const normal = disconnectExample();
  normal.candidate = normal.program;
  const change = await verifyProgram({ ...normal, candidatePlan: request.candidatePlan });
  assert.equal(change.reviewRequired, true);
  assert.equal(change.status, 'unknown');
});

test('irrigation checks the latch, initial state, loss during operation and recovery independently', async () => {
  const input = irrigationRequest();
  const source = input.program.source.replace("run' = case level", 'let demand = case level')
    .replace('  output pump:', "  run' = demand && (case soil { ok(v) => v < 28%; fault(_) => false; });\n  output pump:")
    .replace("pump <- run';", 'pump <- demand;');
  delete input.generate;
  input.scenarios = disconnectExample().scenarios;
  const broken = await verifyProgram({ ...input, candidate: { ...input.program, source } });
  assert.equal(broken.status, 'violated');
  assert.equal(broken.counterexample.id, 'start');
  assert.equal(broken.counterexample.violation.at.scanId, 0);
  assert.equal(broken.counterexample.observations[0].safe.pump, true);
  assert.equal(broken.counterexample.observations[0].values['stateAfter.run'], false);
  const initial = await verifyProgram({ ...input, candidate: { ...input.program,
    source: input.program.source.replace('state run: Bool = false;', 'state run: Bool = true;') } });
  assert.equal(initial.assessment.rules.find(r => r.id === 'initial-off').status, 'violated');
  input.scenarios[0].actions.splice(5, 1);
  const incomplete = await verifyProgram(input);
  assert.equal(incomplete.assessment.rules.find(r => r.id === 'running-disconnect').reason, 'no-trigger');
  assert.equal(incomplete.assessment.rules.find(r => r.id === 'recover-middle').reason, 'no-trigger');
});

test('empty candidate plan and deleted observations stay visible even on otherwise valid inputs', async () => {
  const request = disconnectExample();
  request.candidate = { ...request.program };
  request.candidatePlan = { format: request.plan.format, rules: [] };
  const empty = await verifyProgram(request);
  assert.equal(empty.changes[0].kind, 'deleted');
  assert.equal(empty.status, 'unknown');
  assert.equal(empty.assessment.rules[0].status, 'satisfied');
  request.candidatePlan = request.plan;
  request.candidate.source = request.program.source.replaceAll('pump', 'other');
  const deleted = await verifyProgram(request);
  assert.equal(deleted.status, 'unknown');
  assert.equal(deleted.assessment.rules[0].reason, 'unbound-observation');
  assert.deepEqual(deleted.changes.find(c => c.kind === 'unbound-observation').fields,
    ['requested.pump', 'safe.pump']);
});

test('dropping or reversing a require declaration needs review even when the supplied outputs agree', async () => {
  const { pair } = await import('../experiments/gfb30-safety/controls.mjs');
  const program = { filename: 'interlock.ghost.md', source: pair };
  const request = { format: 'GhostFlow/verification-request-v1', program,
    plan: { format: 'GhostFlow/verification-plan-v1', rules: [{ id: 'pump',
      then: { op: 'same-scan', test: { field: 'safe.pump', eq: true } } }] },
    scenarios: [{ format: 'GhostFlow/scenario-v1', id: 'open', initialInputs:
      ['start', 'permit'].map(name => ({ name, type: 'Bool', value: true })),
    keyBindings: [], actions: [{ kind: 'scan', atMs: 0 }] }] };
  for (const source of [pair.replace('  require pump => valve;\n', ''), pair.replace('pump => valve', 'valve => pump')]) {
    const report = await verifyProgram({ ...request, candidate: { ...program, source } });
    assert.deepEqual(report.runs[0].differences, []);
    assert.equal(report.status, 'unknown');
    assert.equal(report.reviewRequired, true);
    assert.equal(report.changes[0].kind, 'output-constraints');
    assert.deepEqual(report.changes[0].from, [{ kind: 'requires', names: ['pump', 'valve'] }]);
  }
});

test('sensor policy drift and expiry boundaries are reported even with equal output on selected scans', async () => {
  const input = disconnectExample();
  input.candidate = { ...input.program, source: input.program.source.replace('3s;', '4s;') };
  const result = await verifyProgram(input);
  assert.deepEqual(result.runs[0].differences, []);
  assert.equal(result.status, 'unknown');
  assert.equal(result.changes[0].kind, 'sensor-policy');
  delete input.candidate;
  input.scenarios = [irrigationRequest().scenarios[1]];
  const timed = await verifyProgram(input);
  assert.deepEqual(timed.runs[0].scans.slice(1, 4).map(r =>
    [r.logicalTimeMs, r.sensor.level.quality, r.safeVirtualIntent.pump]), [
    [2999, 'Good', true], [3000, 'Stale', false], [3001, 'Stale', false],
  ]);
});

test('a candidate cannot silently move or remove a baseline trigger even if another trigger survives', async () => {
  const request = disconnectExample();
  request.plan.rules[0].when = { all: [request.plan.rules[0].when, { field: 'stateBefore.run', eq: true }] };
  request.candidate = { ...request.program, source: request.program.source.replace('v < 30%', 'v < 27%') };
  const other = structuredClone(request.scenarios[0]);
  other.id = 'other';
  other.actions[1].value = 22;
  request.scenarios.push(other);
  const result = await verifyProgram(request);
  assert.equal(result.baseline.rules[0].triggers, 2);
  assert.equal(result.assessment.rules[0].triggers, 1);
  assert.equal(result.status, 'unknown');
  assert.equal(result.reviewRequired, true);
  assert.deepEqual(result.changes, [{ id: 'level-fault', kind: 'lost-trigger', disposition: 'review-required',
    count: 1, first: { caseIndex: 0, scanId: 2, logicalTimeMs: 2000, actionIndex: 6 } }]);
  const candidatePlan = structuredClone(request.plan);
  const old = request.plan.rules[0], next = candidatePlan.rules[0];
  next.minTriggers = 1;
  const allowChanges = [{ id: old.id, from: digest(old), to: digest(next) }];
  const approved = await verifyProgram({ ...request, candidatePlan, allowChanges });
  assert.equal(approved.status, 'unknown');
  assert.deepEqual(approved.changes.filter(c => c.kind === 'lost-trigger'), result.changes);
});

test('a longer approved deadline cannot conceal loss of the original transition', async () => {
  const request = disconnectExample();
  const source = request.program.source.replace("run' = case level", 'let demand = case level')
    .replace('    fault(_) => false;\n  };', '    fault(_) => !run;\n  };')
    .replace("pump <- run';", `run' = demand && (case soil {
    ok(v) => v < 28%;
    fault(_) => false;
  });
  pump <- demand;`);
  request.candidate = { ...request.program, source };
  const original = request.scenarios[0].actions;
  request.scenarios = [28, 27].map(value => ({ ...request.scenarios[0], id: `soil-${value}`, actions: [
    original[0], { ...original[1], value }, original[2], original[5], original[6], { kind: 'scan', atMs: 2501 },
  ] }));
  const rule = { id: 'stop-after-loss', after: { field: 'stateAfter.run', eq: true },
    when: { field: 'sensor.level.quality', eq: 'Disconnected' },
    then: { op: 'within', ms: 0, test: { field: 'safe.pump', eq: false } } };
  request.plan.rules = [rule];
  request.candidatePlan = structuredClone(request.plan);
  const next = request.candidatePlan.rules[0];
  next.then.ms = 500;
  request.allowChanges = [{ id: rule.id, from: digest(rule), to: digest(next) }];
  const report = await verifyProgram(request);
  assert.deepEqual(report.runs[0].scans.map(s => s.safeVirtualIntent.pump), [true,true,true]);
  assert.equal(report.baseline.rules[0].triggers, 2);
  assert.equal(report.assessment.rules[0].triggers, 1);
  assert.equal(report.status, 'unknown');
  assert.equal(report.reviewRequired, true);
  assert.deepEqual(report.changes.map(c => [c.kind,c.disposition]),
    [['modified','caller-allowed'],['lost-trigger','review-required']]);
});

test('reduction and replay keep the baseline trigger minimum and the reason when it was missed', async () => {
  const request = disconnectExample();
  const rule = { id: 'two-good-scans', minTriggers: 2, when: { field: 'sensor.level.ok', eq: true },
    then: { op: 'same-scan', test: { field: 'safe.pump', eq: true } } };
  request.plan.rules.push(rule);
  for (const minimum of [2, 3]) {
    rule.minTriggers = minimum;
    const { baseline, counterexample: { replay, reduction } } = await verifyProgram(request);
    assert.equal(baseline.status, minimum === 2 ? 'satisfied' : 'unknown');
    const result = await replayCounterexample(replay);
    assert.equal(result.reproduced, true);
    assert.equal(result.report.baseline.status, baseline.status);
    assert.equal(result.report.baseline.rules[1].triggers, 2);
    const evidence = reduction.preserved.referenceChecks[1];
    assert.equal(evidence.status, baseline.status);
    assert.equal(evidence.reason, baseline.rules[1].reason);
    replay.expected.baselineChecks[1].status = 'violated';
    assert.equal((await replayCounterexample(replay)).reproduced, false);
  }
});

test('reduction preserves the first failing rule across the entire plan and both replay identities', async () => {
  const request = disconnectExample();
  request.plan.rules.unshift({ id: 'soil-recent', when: request.plan.rules[0].when, then: {
    op: 'same-scan', test: { field: 'sensor.soil.timestampMs', unit: 'ms', eq: 1000 } } });
  const result = await verifyProgram(request);
  const { id, reduction, replay } = result.counterexample;
  assert.equal(id, 'level-fault');
  assert.ok(reduction.originalActionIndices.includes(3));
  assert.equal((await replayCounterexample(replay)).reproduced, true);
  for (const key of ['baseline', 'program']) {
    const changed = structuredClone(replay);
    changed.expected[key].manifestSha256 = '0'.repeat(64);
    assert.equal((await replayCounterexample(changed)).reproduced, false);
  }
  replay.expected.baselineScanSha256 = '0'.repeat(64);
  assert.equal((await replayCounterexample(replay)).reproduced, false);
});

test('source and condition binding stay separate from the unmodified 383-byte GFB and from approval', async () => {
  const { program, plan, scenarios, format } = disconnectExample();
  const original = await compileSource(program.source, { filename: program.filename });
  program.source = program.source.replace('수위가 0이거나',
    '<!-- ghostflow:anchor id=LEVEL kind=assumption status=unconfirmed origin=ai -->\n수위가 0이거나')
    .replace('  pump <-', '  // ghostflow:link id=LEVEL relation=assumes\n  pump <-');
  const annotated = await compileSource(program.source, { filename: program.filename });
  assert.deepEqual(annotated.bytes, original.bytes);
  assert.equal(annotated.bytes.length, 383);
  const nodeIds = annotated.traceMetadata.intentLinks.map(link => link.nodeId);
  const interpretation = { id: 'I', revision: 'r1', original: { id: 'E', revision: 'r1', reference: 'example:irrigation' },
    text: 'Guard the virtual pump.', anchorIds: ['LEVEL'],
    decision: { kind: 'assumption', actor: 'test', reason: 'Research example only.' } };
  const condition = { id: 'C', revision: 'r1', interpretation: { id: 'I', revision: 'r1' }, nodeIds,
    scope: 'safe.pump', statement: 'Stop on loss.' };
  const sourceDocumentSha256 = annotated.sourceDocument.sha256;
  program.intentEvidence = { format: 'GhostFlow/intent-evidence-v1', sourceDocumentSha256,
    interpretations: [interpretation], conditions: [condition], checks: [] };
  plan.binding = { sourceDocumentSha256, bytecodeSha256: annotated.manifest.bytecodeSha256 };
  plan.rules[0].condition = { id: 'C', revision: 'r1', sha256: intentConditionDigest(condition) };
  const input = { format, program, plan, scenarios };
  const result = await verifyProgram(input);
  assert.equal(result.status, 'satisfied');
  assert.equal(result.assessment.program.bytecodeSha256, original.manifest.bytecodeSha256);
  const { binding } = result.assessment.rules[0];
  assert.equal(binding.confirmation, 'unconfirmed');
  assert.equal(binding.authority, 'not-authenticated');
  assert.deepEqual(binding.nodeIds, nodeIds);
  const changedContext = structuredClone(program);
  changedContext.intentEvidence.interpretations[0].text = 'Protect a different system.';
  const drift = await verifyProgram({ ...input, candidate: changedContext });
  assert.equal(drift.status, 'unknown');
  assert.equal(drift.changes[0].kind, 'intent-context');
  assert.notEqual(drift.changes[0].from.interpretationSha256, drift.changes[0].to.interpretationSha256);
  const rebound = await verifyProgram({ ...input, candidate: { source: original.sourceDocument.text, filename: program.filename } });
  assert.equal(rebound.status, 'unknown');
  assert.equal(rebound.changes[0].kind, 'unbound-condition');
  condition.statement = 'Weaker condition.';
  await assert.rejects(verifyProgram(input), /condition digest/);
  plan.binding.bytecodeSha256 = '0'.repeat(64);
  await assert.rejects(verifyProgram(input), /revision mismatch/);
});

test('an observed conflict reports the incompatible requirements at the same scan', async () => {
  const { format, program, plan, scenarios } = disconnectExample();
  plan.rules.push({ id: 'force-on', when: { field: 'sensor.level.ok', eq: false },
    then: { op: 'same-scan', test: { field: 'safe.pump', eq: true } } });
  const result = await verifyProgram({ format, program, plan, scenarios });
  assert.equal(result.status, 'violated');
  assert.deepEqual(result.assessment.conflicts, [{ field: 'safe.pump',
    required: [{ id: 'level-fault', eq: false }, { id: 'force-on', eq: true }],
    caseIndex: 0, scanId: 2, actionIndex: 6, logicalTimeMs: 2000 }]);
});

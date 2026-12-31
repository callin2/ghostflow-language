import assert from 'node:assert/strict';
import test from 'node:test';
import { compareRevisions } from '../tools/verification/benchmark.mjs';
import { createVerificationSession } from '../tools/verification/verify.mjs';
import { disconnectExample } from '../tools/verification/irrigation.mjs';
import { executionKey, newCache, verificationContext } from '../tools/verification/cache.mjs';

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

import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { createVerificationSession, verifyProgram } from './verify.mjs';
import { disconnectExample } from './irrigation.mjs';

// Compare the complete public observation, including unknown reasons, source
// bindings, trace digests, first failure and the portable replay request.
function evidence(report) {
  const { work, ...value } = report;
  for (const side of [value.assessment, value.baseline]) {
    if (side) side.rules = side.rules.map(({ evaluated, reused, ...rule }) => rule);
  }
  return value;
}

export async function compareRevisions(count) {
  const session = createVerificationSession();
  const counts = { satisfied: 0, violated: 0, unknown: 0 };
  const sources = new Set(), modules = new Set(), manifests = new Set();
  let checks = 0, reused = 0, executions = 0;
  for (let i = 0; i < count; i++) {
    const { format, plan, scenarios, program: reference, candidate } = disconnectExample();
    const actions = scenarios[0].actions;
    // 250 threshold pairs × two fault policies × two expiry policies. The
    // last axis changes execution without changing a single GFB byte.
    const pair = Math.floor(i / 4);
    const low = 1 + (pair * 17) % 44, high = 45 + Math.floor(pair / 44);
    const source = (i % 2 ? candidate : reference).source.replaceAll('30%', `${low}%`)
      .replaceAll('45%', `${high}%`).replace('3s;', i % 4 < 2 ? '3s;' : '4s;');
    const program = { ...reference, source };
    actions[1].value = (Math.floor(i / 4) % 51);
    actions[3].value = 25 + Math.floor(i / 204);
    actions[5].quality = ['Disconnected', 'Invalid', 'Good', 'NotReady', 'Stale'][Math.floor(i / 8) % 5];
    actions[5].id = i + 2;
    if (i % 7 === 0) actions[6].atMs += 3000;
    if (i % 11 === 0) plan.rules[0].minTriggers = 2;
    if (i % 13 === 0) plan.rules[0].then = { ...plan.rules[0].then, op: 'within', ms: 1000 };
    const request = { format, program, plan, scenarios };
    const full = await verifyProgram(request);
    const incremental = await session.verify(request);
    assert.equal(full.outcome, 'completed');
    assert.deepEqual(evidence(incremental), evidence(full), `incremental mismatch at revision ${i}`);
    counts[full.status]++;
    sources.add(full.assessment.program.sourceDocumentSha256);
    modules.add(full.assessment.program.bytecodeSha256);
    manifests.add(full.assessment.program.manifestSha256);
    checks += incremental.work.checks.evaluated;
    reused += incremental.work.checks.reused;
    executions += incremental.work.execution.evaluated;
  }
  return { count, programs: sources.size, bytecodes: modules.size, manifests: manifests.size,
    counts, executions, checks, reused, mismatches: 0 };
}

// Four GFB30 controls so each stays within the 128-rail input budget.
function bank(index) {
  const channels = Array.from({ length: 25 }, (_, n) => index * 25 + n);
  const body = channels.map(n => `  input i${n}: Bool;\n  output o${n}: Bool;\n  o${n} <- (i${n} |> recover(false)) && available;`).join('\n');
  const source = `<!-- ghostflow:gfb30 -->\n# Channels ${index}\n\n\`\`\`ghost\ncontrol Bank${index} {
  input budget: Int;
  let available = (budget |> recover(0)) >= 25;
${body}
}
\`\`\`
`;
  return { format: 'GhostFlow/verification-request-v1', program: { filename: `bank${index}.ghost.md`, source },
    plan: { format: 'GhostFlow/verification-plan-v1', rules: channels.map(n => ({ id: `control-${n}`,
      when: { field: 'sensor.budget.value', gt: 0 },
      then: { op: 'same-scan', test: { field: `safe.o${n}`, eq: true } } })) },
    scenarios: [{ format: 'GhostFlow/scenario-v1', id: `bank-${index}`,
      initialInputs: [...channels.map(n => ({ name: `i${n}`, type: 'Bool', value: true })),
        { name: 'budget', type: 'Int', value: 25 }],
      keyBindings: [], actions: [{ kind: 'scan', atMs: 0 }] }] };
}

async function measure(iterations, kind, fresh = false) {
  const session = createVerificationSession(), requests = Array.from({ length: 4 }, (_, i) => bank(i));
  const times = [];
  let checks = 0, reused = 0, executions = 0;
  for (let step = -1; step < iterations; step++) {
    if (step >= 0) {
      // Local and shared changes are identical in the cold and warm runs.
      const changed = requests[step % 4];
      const channel = Math.floor(step / 4) % 25;
      if (kind === 'local') changed.scenarios[0].initialInputs[channel].value = false;
      if (kind === 'shared') for (const request of requests) {
        request.scenarios[0].initialInputs.at(-1).value = step % 2 ? 26 + step : 1 + step / 2;
      }
    }
    const started = performance.now();
    for (const request of requests) {
      const r = fresh ? await verifyProgram(request) : await session.verify(request);
      assert.equal(r.outcome, 'completed');
      const inputs = request.scenarios[0].initialInputs;
      const expected = inputs.at(-1).value < 25 ? 25 : inputs.filter(entry => !entry.value).length;
      assert.equal(r.assessment.rules.filter(rule => rule.status === 'violated').length, expected);
      assert.ok(r.assessment.rules.every(rule => rule.status !== 'unknown'));
      if (step >= 0) {
        checks += r.work.checks.evaluated;
        reused += r.work.checks.reused;
        executions += r.work.execution.evaluated;
      }
    }
    if (step >= 0) times.push(performance.now() - started);
  }
  times.sort((a, b) => a - b);
  const ms = p => Number(times[Math.ceil(times.length * p) - 1].toFixed(2));
  return { iterations, checks, reused, executions, medianMs: ms(0.5), p95Ms: ms(0.95) };
}

export async function benchmark() {
  const revisions = await compareRevisions(1000);
  assert.equal(revisions.programs, 1000);
  assert.equal(revisions.bytecodes, 500);
  assert.equal(revisions.manifests, 1000);
  const cold = await measure(30, 'local', true);
  const local = await measure(30, 'local');
  const coldShared = await measure(30, 'shared', true);
  const shared = await measure(30, 'shared');
  assert.equal(local.checks, 30);
  assert.equal(shared.checks, 3000);
  return { format: 'GhostFlow/verification-benchmark-v1', node: process.version,
    platform: `${process.platform}-${process.arch}`, revisions, rules: 100, cold, local, coldShared, shared,
    maxRssKiB: process.resourceUsage().maxRSS, physicalEffects: false };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(await benchmark(), null, 2));
}

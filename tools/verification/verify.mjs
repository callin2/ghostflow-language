import { performance } from 'node:perf_hooks';
import { isProxy } from 'node:util/types';
import { bounded, capture, digest, fail, list, same, sha256, shape, snapshot, validateProgram } from './common.mjs';
import { batchContexts, newCache, verificationContext } from './cache.mjs';
import { boundaryGrid, maxCases } from './generate.mjs';
import { ruleVerdict } from './monitor.mjs';
import { point, valueAt } from './observations.mjs';
import { comparePremises, compareScans, comparisonPlan } from './compare.mjs';
import { reduceWitness, referenceChecks } from './reduce.mjs';

const format = 'GhostFlow/verification-request-v1';
const maxScans = 8192;
const reportBytes = 8 * 1024 * 1024;

// Reports contain only plain data. Copy own properties (including keys like
// "__proto__") without serializing the report a second time or rounding -0.
function copyData(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(copyData);
  const result = { ...value };
  for (const key in result) {
    if (Object.hasOwn(result, key) && typeof result[key] === 'object') result[key] = copyData(result[key]);
  }
  return result;
}

// The high-volume parts of an assessment are flat records with a few
// nested positions. Copy those records directly and keep one copy of a
// scan's sensor history if trigger and failure name the same scan.
function copyRule(rule) {
  const result = { ...rule };
  result.binding = copyData(rule.binding);
  result.observations = rule.observations.map(item =>
    item.source ? { ...item, source: { ...item.source } } : { ...item });
  if (rule.firstTrigger) result.firstTrigger = { ...rule.firstTrigger };
  if (rule.shortestTrigger) result.shortestTrigger = { ...rule.shortestTrigger };
  if (rule.firstViolation) result.firstViolation = copyData(rule.firstViolation);
  if (rule.firstUnknown) result.firstUnknown = { ...rule.firstUnknown };
  return result;
}

function copyReport(report, repeated = false) {
  if (report.baseline || report.counterexample?.reduction) return copyData(report);
  const { assessment, counterexample, work, ...fields } = report;
  const result = copyData(fields);
  result.assessment = { ...assessment, program: { ...assessment.program }, rules: assessment.rules.map(copyRule) };
  if (assessment.conflicts) result.assessment.conflicts = copyData(assessment.conflicts);
  result.work = repeated ? undefined : copyData(work);
  if (counterexample) {
    const { replay, observations, ...failure } = counterexample;
    const sensors = new Map();
    result.counterexample = { ...copyData(failure), observations: observations.map(row => {
      if (!sensors.has(row.scanId)) sensors.set(row.scanId, copyData(row.sensor));
      return { ...row, values: { ...row.values }, sensor: sensors.get(row.scanId),
        stateBefore: { ...row.stateBefore }, requested: { ...row.requested }, safe: { ...row.safe },
        faults: copyData(row.faults) };
    }), replay: copyData(replay) };
  }
  return result;
}

function validate(request) {
  shape(request, 'request', ['format', 'program', 'plan'],
    ['candidate', 'candidatePlan', 'allowChanges', 'scenarios', 'generate', 'shrink', 'includeScans', 'timeoutMs']);
  if (request.format !== format) fail('request.format', 'unsupported version');
  validateProgram(request.program, 'program');
  if (Object.hasOwn(request, 'candidate')) validateProgram(request.candidate, 'candidate');
  else if ('candidatePlan' in request || 'allowChanges' in request) fail('candidate', 'missing candidate');
  if ('includeScans' in request && typeof request.includeScans !== 'boolean') fail('includeScans', 'expected Bool');
  if ('timeoutMs' in request) bounded(request.timeoutMs, 'timeoutMs', 0, 600000);
  if ('shrink' in request) {
    shape(request.shrink, 'shrink', ['maxAttempts'], ['simplify']);
    bounded(request.shrink.maxAttempts, 'shrink.maxAttempts', 1, 512);
    if ('simplify' in request.shrink && typeof request.shrink.simplify !== 'boolean') fail('shrink.simplify', 'expected Bool');
  }
  if (!('scenarios' in request || 'generate' in request)) fail('request', 'no scenarios');
  if ('scenarios' in request) list(request.scenarios, 'scenarios', 1, maxCases);
}

function createSide(program, rules, role) {
  return { program, rules, role, conflicts: new Map(), totals: rules.map(({ rule, ruleSha256, binding, observations }) => ({
    id: rule.id, ruleSha256, binding, observations, triggers: 0, minTriggers: rule.minTriggers ?? 1,
    evaluated: 0, reused: 0, violations: 0, unknowns: 0,
  })) };
}

// Only simultaneous, positive equality requirements are compared here.
// Disjunctions, priorities and temporal obligations require their own evidence.
function* equalities(test) {
  if ('eq' in test) yield test;
  for (const part of test.all ?? []) yield* equalities(part);
}

function record(context, side, trace, caseIndex, scenarioId) {
  const results = context.evaluate(side.rules, trace, [side.role, side.program.identity.filename, scenarioId]);
  const byId = new Map(), claims = new Map();
  const violations = [];
  for (const [index, { result, reused }] of results.entries()) {
    const total = side.totals[index];
    byId.set(total.id, result);
    total[reused ? 'reused' : 'evaluated']++;
    total.triggers += result.triggers;
    if (result.firstTrigger) {
      total.firstTrigger ??= { caseIndex, ...result.firstTrigger };
      if (!total.shortestTrigger || result.firstTrigger.actionIndex < total.shortestTrigger.actionIndex) {
        total.shortestTrigger = { caseIndex, ...result.firstTrigger };
      }
    }
    if (side.rules[index].op === 'same-scan' && side.conflicts.size < 256) {
      for (const { field, eq } of equalities(side.rules[index].rule.then.test)) {
        for (const i of result.triggerIndices ?? []) {
          const key = `${i}:${field}`, prior = claims.get(key);
          if (!prior) claims.set(key, { id: total.id, eq });
          else if (prior.eq !== eq && side.conflicts.size < 256) {
            const pair = JSON.stringify([field, prior.id, total.id]);
            if (!side.conflicts.has(pair)) side.conflicts.set(pair, {
              field, required: [prior, { id: total.id, eq }], caseIndex, ...point(trace.scans[i]),
            });
          }
        }
      }
    }
    if (result.status === 'violated') {
      total.violations++;
      total.firstViolation ??= { caseIndex, ...result.violation };
      violations.push({ rule: side.rules[index], violation: result.violation });
    } else if (result.status === 'unknown' && result.reason !== 'no-trigger') {
      total.unknowns++;
      total.firstUnknown ??= { caseIndex, reason: result.reason };
    }
  }
  violations.sort((a, b) => a.violation.at.scanId - b.violation.at.scanId);
  return { first: violations[0], byId };
}

function summarize(side, incomplete) {
  const rules = side.totals.map(total => Object.assign(total, ruleVerdict(total, incomplete)));
  const status = rules.some(r => r.status === 'violated') ? 'violated'
    : rules.some(r => r.status === 'unknown') ? 'unknown' : 'satisfied';
  return { program: side.program.identity, rules, status,
    ...(side.conflicts.size ? { conflicts: [...side.conflicts.values()] } : {}) };
}

function snapshots(rule, scans, violation) {
  const points = [violation.prerequisite, violation.resetAt, violation.predecessor, violation.trigger, violation.at];
  return points.filter(Boolean).map(({ scanId }) => {
    const row = scans[scanId];
    return { ...point(row), values: Object.fromEntries(rule.paths.map(key => [key, valueAt(row, key) ?? null])),
      sensor: row.sensor, stateBefore: row.stateBefore, requested: row.requestedVirtualIntent,
      safe: row.safeVirtualIntent, faults: row.faults };
  });
}

function* cases(request, grid) {
  for (const scenario of request.scenarios ?? []) yield { scenario };
  if (grid) yield* grid.cases();
}

function repeatedReport(saved) {
  const report = copyReport(saved, true);
  const rules = report.assessment.rules;
  for (const rule of rules) { rule.evaluated = 0; rule.reused = 1; }
  report.work = {
    compilation: { evaluated: 0, reused: 1 }, execution: { evaluated: 0, reused: 1 },
    checks: { evaluated: 0, reused: rules.length }, reasons: { 'identical-history': rules.length },
    examples: rules.slice(0, 64).map(({ id }) => ({
      side: 'reference', scenario: report.runs[0].id, id, reason: 'identical-history',
    })),
  };
  return report;
}

// An object reference is only a hint. Compare the complete data tree with
// the private validated snapshot; never invoke an accessor twice on a miss.
// The previous tree bounds recursion. Exotic inputs use canonical capture.
function matchesSnapshot(input, saved) {
  if (input === saved) return true;
  if (!input || !saved || typeof input !== 'object' || typeof saved !== 'object' || isProxy(input)) return false;
  if (Array.isArray(saved)) {
    if (!Array.isArray(input) || Object.getPrototypeOf(input) !== Array.prototype ||
        input.length !== saved.length || Object.hasOwn(input, 'map')) return false;
    for (let i = saved.length - 1; i >= 0; i--) {
      const item = Object.getOwnPropertyDescriptor(input, i);
      if (!item || !matchesSnapshot(item.value, saved[i])) return false;
    }
    return true;
  }
  if (Array.isArray(input) || Object.getPrototypeOf(input) !== Object.prototype) return false;
  const keys = Object.keys(input);
  if (keys.length !== Object.keys(saved).length) return false;
  for (let i = keys.length - 1; i >= 0; i--) {
    const key = keys[i];
    if (!Object.hasOwn(saved, key) ||
        !matchesSnapshot(Object.getOwnPropertyDescriptor(input, key).value, saved[key])) return false;
  }
  return true;
}

function captureRequest(input, cache) {
  const prior = cache.reports?.peek(cache.hints.get(input));
  if (prior && matchesSnapshot(input, prior.request)) {
    return { input, request: prior.request, requestSha256: prior.report.requestSha256, bytes: prior.requestBytes };
  }
  // Once an editable object diverges, don't walk an obsolete snapshot on
  // every revision. Only a newly retained report can supply a new hint.
  if (prior) cache.hints.delete(input);
  const text = snapshot(input);
  return { input, request: JSON.parse(text), requestSha256: sha256(text), bytes: Buffer.byteLength(text) };
}

async function run({ input, request, requestSha256, bytes: requestBytes }, cache, batch) {
  validate(request);
  const deadline = request.timeoutMs === undefined ? Infinity : performance.now() + request.timeoutMs;
  const expired = () => performance.now() >= deadline;
  const context = batch ? batch.next() : verificationContext(cache);
  if (cache.reports && request.scenarios?.length === 1 && !request.candidate && !request.generate &&
      !request.shrink && request.timeoutMs === undefined) {
    const saved = context.recall(requestSha256);
    if (saved) {
      const report = repeatedReport(saved.report);
      if (batch) {
        // Per-rule evaluated/reused counters swap two one-digit values.
        // Only `work` can change the length of this single-scenario report.
        saved.repeatBytes ??= saved.bytes + Buffer.byteLength(JSON.stringify(report.work)) -
          Buffer.byteLength(JSON.stringify(saved.report.work));
        batch.bytes += saved.repeatBytes;
      }
      return report;
    }
  }
  const base = await context.build(request.program);
  const { rules, planSha256 } = context.bindReference(base, request.plan);
  const baseline = createSide(base, rules, 'reference');
  let candidate, changes = [], preserved;
  const lost = new Map();
  if (request.candidate) {
    const program = await context.build(request.candidate);
    const comparison = comparisonPlan(request, base, rules, program);
    changes = comparison.changes;
    preserved = comparison.preserved;
    candidate = createSide(program, comparison.effective, 'candidate');
  }
  const subject = candidate ?? baseline;
  const grid = 'generate' in request ? boundaryGrid(request.generate, base.compilation.manifest) : undefined;
  const coverage = { selected: (request.scenarios?.length ?? 0) + (grid?.coverage.selected ?? 0),
    completed: 0, rejected: 0, scans: 0, ...(grid ? { grid: grid.coverage } : {}) };
  bounded(coverage.selected, 'cases', 1, maxCases);
  const identities = new Set(), runs = [];
  let failure, stop, bytes = 0;
  for (const { scenario, cell } of cases(request, grid)) {
    if (expired()) { stop = 'time-limit'; break; }
    const prepared = context.prepareScenario(scenario);
    if (identities.has(scenario.id)) fail('scenario', `duplicate scenario id ${scenario.id}`);
    identities.add(scenario.id);
    const entry = { id: scenario.id, scenarioSha256: prepared.scenarioSha256, ...(cell === undefined ? {} :
      { cell, values: grid.coverage.axes.map(({ action, field }) => scenario.actions[action][field]) }) };
    let trace, referenceTrace;
    try {
      const left = prepared.bind(base);
      const right = candidate && prepared.bind(candidate.program);
      if (coverage.scans + left.count > maxScans) { stop = 'scan-limit'; break; }
      coverage.scans += left.count;
      referenceTrace = await left.run();
      trace = right ? await right.run() : referenceTrace;
    } catch (error) {
      coverage.rejected++;
      if (cell !== undefined) coverage.grid.rejected++;
      runs.push({ ...entry, outcome: 'incomplete', diagnostic: String(error.message).slice(0, 512) });
      continue;
    }
    const caseIndex = runs.length;
    coverage.completed++;
    if (cell !== undefined) coverage.grid.completed++;
    const prior = record(context, baseline, referenceTrace, caseIndex, scenario.id);
    const current = candidate ? record(context, candidate, trace, caseIndex, scenario.id) : prior;
    if (candidate) comparePremises(preserved, prior.byId, current.byId, referenceTrace.scans, caseIndex, lost);
    const { first } = current;
    if (first && !failure) {
      const referenceRule = candidate && rules.find(r => r.rule.id === first.rule.rule.id);
      failure = { ...first, program: subject.program, rules: subject.rules, scenario, trace, caseIndex,
        ...(candidate ? { reference: base, referenceRule, referenceRules: rules, referenceTrace } : {}) };
    }
    const run = { ...entry, outcome: 'completed', scanSha256: trace.scanSha256,
      ...(candidate ? { baselineScanSha256: referenceTrace.scanSha256,
        differences: compareScans(referenceTrace.scans, trace.scans) } : {}),
      ...(request.includeScans ? { scans: trace.scans, ...(candidate ? { baselineScans: referenceTrace.scans } : {}) } : {}) };
    bytes += Buffer.byteLength(JSON.stringify(run));
    if (bytes > reportBytes) { stop = 'result-limit'; break; }
    runs.push(run);
  }
  if (!stop && expired()) stop = 'time-limit';
  if (grid) coverage.grid.complete = coverage.grid.completed === coverage.grid.cells;
  const incomplete = stop ?? (coverage.rejected ? 'incomplete-execution'
    : grid && !grid.coverage.complete ? 'case-limit' : undefined);
  const assessment = summarize(subject, incomplete);
  const reference = candidate && summarize(baseline, incomplete);
  changes.push(...lost.values());
  const review = changes.some(change => change.disposition === 'review-required');
  const status = assessment.status === 'violated' ? 'violated' :
    review || reference?.status === 'unknown' ? 'unknown' : assessment.status;
  const report = {
    format: 'GhostFlow/verification-result-v1', requestSha256, planSha256,
    method: grid ? 'boundary-grid' : 'scenario', scope: 'supplied-virtual-scans', physicalEffects: false,
    engine: context.engine, buildRecord: context.buildRecord, status, outcome: incomplete ? 'incomplete' : 'completed',
    ...(incomplete ? { reason: incomplete } : {}), coverage, runs, assessment,
    ...(candidate ? { baseline: reference, changes, reviewRequired: review, authority: 'not-authenticated' } : {}),
    work: context.stats,
  };
  if (failure) {
    const { caseIndex, trace, rule, scenario, violation } = failure;
    const reduction = request.shrink && await reduceWitness(context, failure, request.shrink, expired);
    report.counterexample = { caseIndex, id: rule.rule.id, ruleSha256: rule.ruleSha256, scenario,
      violation, observations: snapshots(rule, trace.scans, violation),
      ...(candidate ? { baseline: snapshots(rule, failure.referenceTrace.scans, violation) } : {}),
      ...(reduction ? { reduction } : {}) };
    const replay = { format, program: request.program, plan: request.plan, scenarios: [reduction?.scenario ?? scenario] };
    for (const key of ['candidate', 'candidatePlan', 'allowChanges']) if (key in request) replay[key] = request[key];
    // For a single, unmodified scenario the replay can be the entire request.
    // The copied keys are a subset of the validated original's own keys.
    const unchanged = request.scenarios?.length === 1 && request.scenarios[0] === replay.scenarios[0]
      && Object.keys(request).length === Object.keys(replay).length;
    report.counterexample.replay = { format: 'GhostFlow/counterexample-v1', request: replay,
      expected: { id: rule.rule.id, ruleSha256: rule.ruleSha256, engine: context.engine,
        program: subject.program.identity,
        ...(candidate ? { baseline: base.identity, baselineChecks: referenceChecks(rules, failure.referenceTrace.scans),
          baselineScanSha256: reduction?.baselineScanSha256 ?? failure.referenceTrace.scanSha256 } : {}),
        requestSha256: unchanged ? requestSha256 : digest(replay), scanSha256: reduction?.scanSha256 ?? trace.scanSha256,
        violation: reduction?.violation ?? violation } };
  }
  const size = Buffer.byteLength(JSON.stringify(report));
  if (stop === 'result-limit' || size > reportBytes) {
    const limited = { format: report.format, requestSha256: report.requestSha256, scope: report.scope,
      method: report.method, physicalEffects: false, status: 'unknown', outcome: 'incomplete',
      reason: 'result-limit', coverage, work: report.work };
    if (batch) batch.bytes += Buffer.byteLength(JSON.stringify(limited));
    return limited;
  }
  if (batch) batch.bytes += size;
  context.remember(report, size, input, request, requestBytes);
  // Do not let callers mutate a shared cached value.
  return copyReport(report);
}

export function createVerificationSession() {
  const cache = newCache();
  return Object.freeze({
    async verify(input) { return run(captureRequest(input, cache), cache); },
    async verifyBatch(input) {
      if (!Array.isArray(input)) fail('batch', 'expected array');
      // Capture the bound once. A proxy or an element getter can shrink the
      // array while it is being read; a missing revision must fail the batch.
      const count = bounded(input.length, 'batch.length', 1, 1024);
      const captured = [];
      let bytes = count + 1; // brackets and commas
      for (let i = 0; i < count; i++) {
        if (!Object.hasOwn(input, i)) fail('batch', 'sparse array');
        const item = captureRequest(input[i], cache);
        bytes += item.bytes;
        if (bytes > 8 * 1024 * 1024) fail('batch', 'request byte limit exceeded');
        captured.push(item);
      }
      const batch = { next: batchContexts(cache), bytes: 0 };
      const revisions = [];
      for (const item of captured) {
        const report = await run(item, cache, batch);
        if (batch.bytes > 32 * 1024 * 1024) fail('batch', 'result byte limit exceeded');
        revisions.push(report);
      }
      const status = revisions.some(r => r.status === 'violated') ? 'violated' :
        revisions.some(r => r.status === 'unknown') ? 'unknown' : 'satisfied';
      return { format: 'GhostFlow/verification-batch-v1', status, revisions, physicalEffects: false };
    },
  });
}

export async function verifyProgram(input) {
  const cache = newCache({ incremental: false });
  return run(captureRequest(input, cache), cache);
}

export async function replayCounterexample(input) {
  // The replay envelope adds one level. verifyProgram independently enforces
  // the original depth and byte limits on the nested request.
  const record = capture(input, reportBytes, 33);
  shape(record, 'counterexample', ['format', 'request', 'expected']);
  if (record.format !== 'GhostFlow/counterexample-v1' || digest(record.request) !== record.expected?.requestSha256) {
    fail('counterexample', 'request identity mismatch');
  }
  const report = await verifyProgram(record.request);
  const actual = report.counterexample?.replay.expected;
  const reproduced = actual !== undefined && same(actual, record.expected);
  return { format: 'GhostFlow/replay-result-v1', reproduced, status: reproduced ? 'violated' : 'unknown',
    physicalEffects: false, ...(reproduced ? {} : { reason: 'engine, observation or failure differs' }), report };
}

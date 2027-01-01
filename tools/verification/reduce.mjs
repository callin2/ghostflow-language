import { digest, same } from './common.mjs';
import { monitor, ruleVerdict } from './monitor.mjs';
import { valueAt } from './observations.mjs';

function caseVerdict(bound, result) {
  return ruleVerdict({ violations: result.violation, triggers: result.triggers, minTriggers: bound.rule.minTriggers ?? 1,
    firstUnknown: result.reason ? result : undefined });
}

export function referenceChecks(rules, rows, indices) {
  return rules.map(bound => {
    const result = monitor(bound, rows);
    // Another scenario may contribute the remaining triggers. Retain the
    // contribution up to the required minimum even on an incomplete case.
    const credit = Math.min(result.triggers, bound.rule.minTriggers ?? 1);
    return { id: bound.rule.id, ...caseVerdict(bound, result), credit,
      ...(result.violation ? { reason: result.violation.reason,
        ...(indices ? { at: indices[result.violation.at.actionIndex] } : {}) } : {}) };
  });
}

function witness(rule, rows, indices) {
  const result = monitor(rule, rows);
  if (!result.violation) return caseVerdict(rule, result);
  const { at, trigger, reason } = result.violation;
  const sensors = new Set(rule.observations.filter(item => item.sensor).map(item => item.sensor));
  function observation(position) {
    const row = rows[position.scanId];
    // A time or output predicate can fail during a fault without mentioning
    // the sensor itself. Removing that fault would change the incident.
    const observed = new Set(sensors);
    for (const [name, reading] of Object.entries(row.sensor)) if (!reading.ok) observed.add(name);
    const origins = [...observed].map(name => {
      const { source, producer, sourceAction, epoch, id, timestampMs, sampleQuality, quality } = row.sensor[name];
      return { name, quality, ...(source ? { source, producer, action: indices[sourceAction],
        epoch, id, timestampMs, sampleQuality } : {}) };
    });
    return { action: indices[row.actionIndex], logicalTimeMs: row.logicalTimeMs, origins,
      before: row.stateBefore, previousSafe: rows[position.scanId - 1]?.safeVirtualIntent ?? null,
      values: rule.paths.map(path => valueAt(row, path) ?? null) };
  }
  return { status: result.status, ruleSha256: rule.ruleSha256, reason,
    trigger: observation(trigger), at: observation(at),
    ...(result.violation.prerequisite ? { prerequisite: observation(result.violation.prerequisite) } : {}),
    ...(result.violation.resetAt ? { resetAt: observation(result.violation.resetAt) } : {}),
    ...(result.violation.predecessor ? { predecessor: observation(result.violation.predecessor) } : {}) };
}

function signature(target, rows, indices, referenceRows) {
  const failure = witness(target.rule, rows, indices);
  if (failure.status !== 'violated' || !referenceRows) return failure;
  // An additional candidate rule may refer to fields that do not exist in
  // the reference. Only evaluate the reference's own bound rules on its trace.
  const reference = target.referenceRule ? witness(target.referenceRule, referenceRows, indices)
    : { status: 'unknown', reason: 'candidate-only-rule' };
  const stop = indices.indexOf(failure.at.action);
  const equalBefore = rows.every((row, index) => row.actionIndex >= stop ||
    same(row.safeVirtualIntent, referenceRows[index].safeVirtualIntent));
  return { failure, reference, referenceChecks: referenceChecks(target.referenceRules, referenceRows, indices), equalBefore,
    referenceOutput: referenceRows.find(row => row.actionIndex === stop).safeVirtualIntent };
}

// A budget is a bound on fresh attempts, not permission to call an incomplete
// search minimal. Every candidate is evaluated with clean VM state on both sides.
export async function reduceWitness(context, target, options, expired) {
  const { program, reference, scenario, trace, referenceTrace } = target;
  let actions = scenario.actions, indices = actions.map((_, i) => i), current = trace;
  let baselineScanSha256 = referenceTrace?.scanSha256;
  const expected = signature(target, trace.scans, indices, referenceTrace?.scans);
  const original = expected.failure ?? expected;
  const locked = new Set([original.trigger.action, original.at.action]);
  for (const frame of [original.prerequisite, original.resetAt, original.predecessor, original.trigger, original.at].filter(Boolean)) {
    locked.add(frame.action);
    for (const origin of frame.origins) if (origin.action !== undefined) locked.add(origin.action);
  }
  const stats = { attempted: 0, accepted: 0, invalid: 0, incomplete: 0 };
  let exhausted;
  async function attempt(next, map) {
    if (expired()) { exhausted = 'time-limit'; return false; }
    if (stats.attempted >= options.maxAttempts) { exhausted = 'attempt-limit'; return false; }
    stats.attempted++;
    const candidate = { ...scenario, actions: next };
    let currentRun, referenceRun;
    try {
      const prepared = context.prepareScenario(candidate, true);
      currentRun = prepared.bind(program);
      referenceRun = reference && prepared.bind(reference);
    } catch { stats.invalid++; return false; }
    try {
      const fresh = await currentRun.run();
      const prior = referenceRun && await referenceRun.run();
      if (!same(signature(target, fresh.scans, map, prior?.scans), expected)) return false;
      // Replay selects the earliest failing scan, then plan order for ties.
      // A shortened history that exposes another failure first is a different
      // counterexample, even if the target rule still fails at the same action.
      const at = fresh.scans.findIndex(row => map[row.actionIndex] === original.at.action);
      for (const rule of target.rules) {
        if (rule === target.rule) continue;
        const other = monitor(rule, fresh.scans).violation;
        if (other && (other.at.scanId < at || (other.at.scanId === at &&
            target.rules.indexOf(rule) < target.rules.indexOf(target.rule)))) return false;
      }
      actions = next; indices = map; current = fresh;
      baselineScanSha256 = prior?.scanSha256;
      stats.accepted++;
      return true;
    } catch { stats.incomplete++; return false; }
  }
  async function removeBlocks(width) {
    for (let i = 0; i + width <= actions.length && !exhausted;) {
      if (indices.slice(i, i + width).some(index => locked.has(index))) { i++; continue; }
      const remove = array => [...array.slice(0, i), ...array.slice(i + width)];
      if (await attempt(remove(actions), remove(indices))) i = 0;
      else i++;
    }
  }
  for (let n = Math.floor(actions.length / 2); n > 0 && !exhausted; n = Math.floor(n / 2)) await removeBlocks(n);
  if (options.simplify && !exhausted) {
    for (let i = 0; i < actions.length && !exhausted; i++) {
      const action = actions[i];
      if (locked.has(indices[i])) continue;
      const field = action.kind === 'scan' ? 'atMs' : action.kind === 'sample' || action.kind === 'input' ? 'value' : null;
      if (!field) continue;
      const value = action[field];
      const simpler = typeof value === 'boolean' ? [false] : [0, Math.sign(value), Math.trunc(value / 2)];
      for (const replacement of new Set(simpler)) {
        if (exhausted || Math.abs(replacement) >= Math.abs(value)) continue;
        const next = actions.with(i, { ...action, [field]: replacement });
        if (await attempt(next, indices)) break;
      }
    }
    if (!exhausted) await removeBlocks(1);
  }
  const reduced = { ...scenario, actions };
  return {
    status: exhausted ?? (stats.incomplete ? 'incomplete' : 'single-deletion-fixed-point'),
    stats, originalActionIndices: indices, preserved: expected, scenario: reduced,
    scenarioSha256: digest(reduced), scanSha256: current.scanSha256,
    ...(reference ? { baselineScanSha256 } : {}),
    violation: monitor(target.rule, current.scans).violation,
  };
}

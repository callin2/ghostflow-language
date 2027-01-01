import { intentConditionDigest, intentInterpretationDigest } from '../intent-evidence.mjs';
import { bounded, digest, fail, hash, id, list, shape } from './common.mjs';
import { fieldCatalog, observationReader, point } from './observations.mjs';

const operators = new Map([
  ['eq', (a, b) => a === b], ['ne', (a, b) => a !== b],
  ['lt', (a, b) => a < b], ['lte', (a, b) => a <= b],
  ['gt', (a, b) => a > b], ['gte', (a, b) => a >= b],
]);
const qualities = ['Good', 'NotReady', 'Stale', 'Disconnected', 'Invalid'];

function atom(expr, at, fields, reads) {
  const [op] = Object.keys(expr).filter(k => operators.has(k));
  if (!op) fail(at, 'expected a comparison');
  shape(expr, at, ['field', op], ['unit']);
  const field = fields.get(expr.field);
  if (!field) fail(at, `unknown or untyped observation ${expr.field}`);
  reads.add(expr.field);
  const expected = expr[op];
  const { type } = field;
  const unit = ['Bool', 'Quality', 'Int', 'Number'].includes(type) ? undefined : type;
  if (expr.unit !== unit) fail(at, `expected unit ${unit ?? '(none)'}`);
  if (type === 'Quality' || type === 'Bool') {
    if (!['eq', 'ne'].includes(op) || (type === 'Bool' ? typeof expected !== 'boolean' : !qualities.includes(expected))) {
      fail(at, `invalid ${type} comparison`);
    }
  } else if (!Number.isFinite(expected) || (['ms', 'Int'].includes(type) && !Number.isSafeInteger(expected))) {
    fail(at, `expected ${type} scalar`);
  }
  const compare = operators.get(op);
  const read = observationReader(expr.field);
  return row => {
    const value = read(row);
    if (typeof value !== typeof expected || (type === 'Quality' && !qualities.includes(value))
      || (typeof value === 'number' && !Number.isFinite(value))) return null;
    return compare(value, expected);
  };
}

// Missing observations are neither false nor true. In particular,
// !unknown is unknown, while false AND unknown has a definite value.
function predicate(expr, at, fields, reads, budget) {
  if (--budget.left < 0) fail(at, 'predicate node limit exceeded');
  if (!expr || typeof expr !== 'object') fail(at, 'expected predicate');
  for (const op of ['all', 'any', 'not']) {
    if (!Object.hasOwn(expr, op)) continue;
    shape(expr, at, [op]);
    if (op === 'not') {
      const test = predicate(expr.not, `${at}.not`, fields, reads, budget);
      return row => { const value = test(row); return value === null ? null : !value; };
    }
    const tests = list(expr[op], at, 1, 32).map((e, i) => predicate(e, `${at}.${op}[${i}]`, fields, reads, budget));
    const decisive = op === 'any';
    return row => {
      let result = !decisive;
      for (const test of tests) {
        const value = test(row);
        if (value === decisive) return decisive;
        if (value === null) result = null;
      }
      return result;
    };
  }
  return atom(expr, at, fields, reads);
}

function conditionBinding(compilation, ref, at) {
  if (!ref) return { confirmation: 'unlinked', authority: 'not-authenticated' };
  shape(ref, at, ['id', 'revision', 'sha256']);
  const evidence = compilation.intentEvidence;
  const condition = evidence?.record.conditions.find(item => item.id === ref.id && item.revision === ref.revision);
  if (!condition || intentConditionDigest(condition) !== ref.sha256) fail(at, 'condition digest or revision mismatch');
  const { confirmation, nodeIds } = evidence.conditions.find(item => item.id === ref.id);
  const interpretation = evidence.record.interpretations.find(entry => entry.id === condition.interpretation.id);
  return { condition: ref, nodeIds, confirmation, authority: 'not-authenticated',
    interpretationSha256: intentInterpretationDigest(interpretation), decisionSha256: digest(interpretation.decision) };
}

export function bindPlan(plan, compilation, { candidateOf } = {}) {
  shape(plan, 'plan', ['format', 'rules'], ['binding']);
  if (plan.format !== 'GhostFlow/verification-plan-v1') fail('plan.format', 'unsupported version');
  if (Object.hasOwn(plan, 'binding')) {
    shape(plan.binding, 'plan.binding', ['sourceDocumentSha256', 'bytecodeSha256']);
    if (plan.binding.sourceDocumentSha256 !== compilation.sourceDocument.sha256 ||
      plan.binding.bytecodeSha256 !== compilation.manifest.bytecodeSha256) fail('plan.binding', 'source or GFB revision mismatch');
  }
  const fields = fieldCatalog(compilation), seen = new Set();
  return list(plan.rules, 'plan.rules', candidateOf ? 0 : 1, 256).map((rule, index) => {
    const at = `plan.rules[${index}]`;
    shape(rule, at, ['id', 'then'], ['when', 'after', 'condition', 'minTriggers']);
    id(rule.id, `${at}.id`);
    if (seen.has(rule.id)) fail(at, 'duplicate rule id');
    seen.add(rule.id);
    if (Object.hasOwn(rule, 'minTriggers')) bounded(rule.minTriggers, `${at}.minTriggers`, 1, 65536);
    if (Object.hasOwn(rule, 'condition')) hash(rule.condition?.sha256, `${at}.condition.sha256`);
    const ruleSha256 = digest(rule);
    const old = candidateOf?.find(prior => prior.rule.id === rule.id);
    const detached = old?.ruleSha256 === ruleSha256 && rule.condition &&
      !compilation.intentEvidence?.record.conditions.some(c => intentConditionDigest(c) === rule.condition.sha256);
    const binding = conditionBinding(compilation, detached ? undefined : rule.condition, `${at}.condition`);
    if (old && (ruleSha256 === old.ruleSha256 ||
        (!rule.condition && old.rule.condition && digest({ ...rule, condition: old.rule.condition }) === old.ruleSha256))) {
      const unbound = old.observations.filter(o => fields.get(o.field)?.type !== o.type).map(o => o.field);
      if (unbound.length) return { rule, ruleSha256, binding, unbound, observations: [], paths: [] };
    }
    const { op } = rule.then ?? {};
    if (!['same-scan', 'previous', 'before', 'within', 'until'].includes(op)) fail(at, 'unsupported temporal op');
    const required = ['op', 'test'];
    if (op === 'within') required.push('ms');
    if (op === 'until') required.push('release');
    shape(rule.then, `${at}.then`, required, op === 'before' ? ['reset'] : []);
    if (op === 'within') bounded(rule.then.ms, `${at}.then.ms`, 0, Number.MAX_SAFE_INTEGER);
    const reads = new Set(), budget = { left: 128 };
    const make = (expr, where) => predicate(expr, `${at}.${where}`, fields, reads, budget);
    const when = rule.when === undefined ? () => true : make(rule.when, 'when');
    const after = rule.after === undefined ? undefined : make(rule.after, 'after');
    const test = make(rule.then.test, 'then.test');
    const release = op === 'until' ? make(rule.then.release, 'then.release') : undefined;
    const reset = rule.then.reset === undefined ? undefined : make(rule.then.reset, 'then.reset');
    const paths = [...reads].sort();
    const observations = paths.map(field => ({ field, ...fields.get(field) }));
    return { rule, op, when, after, test, reset, release, paths, binding, observations, ruleSha256 };
  });
}

// `after` selects transitions. Scan zero has no incoming transition; a
// `previous` obligation triggered on scan zero still lacks its evidence.
export function triggerAt(bound, rows, i) {
  if (!bound.after) return bound.when(rows[i]);
  if (!i) return false;
  const previous = bound.after(rows[i - 1]), current = bound.when(rows[i]);
  if (previous === false || current === false) return false;
  return previous === null || current === null ? null : true;
}

function validHistory(rows) {
  return rows.length > 0 && rows.every((row, i) => row && row.runId && row.runId === rows[0].runId
    && Number.isSafeInteger(row.epoch) && row.epoch === rows[0].epoch && row.scanId === i
    && Number.isSafeInteger(row.logicalTimeMs) && row.logicalTimeMs >= (rows[i - 1]?.logicalTimeMs ?? 0));
}

// Use the same minimum and precedence for a whole plan and for the single
// scenario that will become a standalone counterexample.
export function ruleVerdict({ violations, triggers, minTriggers, firstUnknown }, incomplete) {
  if (violations) return { status: 'violated' };
  const reason = incomplete ?? firstUnknown?.reason ??
    (triggers < minTriggers ? (triggers ? 'insufficient-triggers' : 'no-trigger') : null);
  return reason ? { status: 'unknown', reason } : { status: 'satisfied' };
}

// The return value references scan positions, never the concrete history or
// caller-owned data. It can be reused only for exactly the same observations.
export function monitor(bound, rows) {
  if (bound.unbound) return { status: 'unknown', triggers: 0, reason: 'unbound-observation' };
  if (!validHistory(rows)) return { status: 'unknown', triggers: 0, reason: 'incomplete-history' };
  const { rule, op, test, release, reset } = bound;
  let triggers = 0, firstTrigger, issue, violation;
  const triggerIndices = [];
  let pending, seen = false, prerequisite, resetAt;
  const waiting = [];
  let head = 0, lastMissing = -1;
  function unknown(reason) { issue ??= reason; }
  function check(value, from, at, reason) {
    if (value === null) unknown('missing-evidence');
    else if (!value) violation ??= { trigger: point(from), at: point(at), reason,
      ...(resetAt ? { resetAt, ...(prerequisite ? { prerequisite } : {}) } : {}),
      ...(op === 'previous' || bound.after ? { predecessor: point(rows[from.scanId - 1]) } : {}) };
  }
  for (const [i, row] of rows.entries()) {
    const hit = triggerAt(bound, rows, i);
    if (hit === null) unknown('missing-trigger-evidence');
    if (hit) {
      triggers++;
      triggerIndices.push(i);
      firstTrigger ??= point(row);
    }
    if (op === 'before') {
      // Reset on this scan invalidates an earlier witness. Test on this scan
      // can be a witness only for a later scan.
      const cancel = reset?.(row);
      if (cancel) {
        // Retain the reset that actually revoked a prior witness. Subsequent
        // resets while nothing is outstanding cannot replace that cause.
        resetAt ??= point(row);
        seen = false;
      } else if (cancel === null && seen !== false) seen = null;
      if (hit) check(seen, row, row, 'missing-prerequisite');
      const witness = test(row);
      if (witness && (cancel === false || !reset)) {
        seen = true;
        prerequisite = point(row);
        resetAt = undefined;
      } else if (cancel !== true && witness !== false && seen !== true) seen = null;
    } else if (op === 'previous' && hit) {
      if (i === 0) unknown('missing-predecessor');
      else check(test(rows[i - 1]), row, row, 'previous-scan');
    } else if (op === 'same-scan' && hit) {
      check(test(row), row, row, 'same-scan');
    } else if (op === 'within') {
      // Missing responses only matter for obligations that expire without
      // a known timely response. Later triggers cannot extend an older one.
      if (hit) waiting.push(row);
      while (head < waiting.length && row.logicalTimeMs - waiting[head].logicalTimeMs > rule.then.ms) {
        const trigger = waiting[head++];
        if (lastMissing >= trigger.scanId) unknown('missing-response');
        else check(false, trigger, row, 'deadline-expired');
      }
      if (head === waiting.length) continue;
      const response = test(row);
      if (response === null) lastMissing = i;
      else if (response) head = waiting.length;
    } else if (op === 'until') {
      if (hit) pending ??= row;
      if (!pending) continue;
      const done = release(row);
      if (done === null) unknown('missing-release');
      if (done !== false) pending = undefined;
      else check(test(row), pending, row, 'until-release');
    }
  }
  if (pending) unknown('prefix-ended');
  if (head < waiting.length) unknown(lastMissing >= waiting[head].scanId ? 'missing-response' : 'prefix-ended');
  if (!triggers) unknown('no-trigger');
  const status = violation ? 'violated' : issue ? 'unknown' : 'satisfied';
  return { status, triggers, triggerIndices, ...(firstTrigger ? { firstTrigger } : {}),
    ...(violation ? { violation } : issue ? { reason: issue } : {}) };
}

import { digest, fail, hash, id, list, same, shape } from './common.mjs';
import { bindPlan } from './monitor.mjs';
import { point } from './observations.mjs';

// Candidate assertions cannot replace the reference oracle. An intentional
// change names BOTH complete rule digests in the caller's separate decision.
export function comparisonPlan(request, baseline, rules, candidate) {
  const proposed = request.candidatePlan === undefined ? undefined :
    bindPlan(request.candidatePlan, candidate.compilation, { candidateOf: rules });
  const allowed = new Map();
  for (const item of list(request.allowChanges === undefined ? [] : request.allowChanges, 'allowChanges', 0, 256)) {
    shape(item, 'allowChanges', ['id', 'from', 'to']);
    id(item.id, 'allowChanges.id');
    hash(item.from, 'allowChanges.from'); hash(item.to, 'allowChanges.to');
    if (allowed.has(item.id)) fail('allowChanges', 'duplicate id');
    allowed.set(item.id, item);
  }
  const changes = [], selected = [];
  for (const old of rules) {
    const { id: key } = old.rule;
    const replacement = proposed?.find(r => r.rule.id === key);
    const permission = allowed.get(key);
    const from = old.ruleSha256, to = replacement?.ruleSha256;
    if (permission && (!replacement || from === to || permission.from !== from || permission.to !== to)) {
      fail(`allowChanges.${key}`, 'does not identify an exact replacement');
    }
    if (permission) allowed.delete(key);
    if (proposed && from !== to) {
      changes.push({ id: key, kind: !replacement ? 'deleted' : 'modified', from, to: to ?? null,
        disposition: permission ? 'caller-allowed' : 'review-required' });
    }
    if (permission) selected.push(replacement.rule);
    else {
      const preserved = { ...old.rule };
      if (preserved.condition) {
        const condition = candidate.compilation.intentEvidence?.record.conditions.find(c => c.id === preserved.condition.id);
        if (!condition || digest(condition) !== preserved.condition.sha256) {
          delete preserved.condition;
          changes.push({ id: key, kind: 'unbound-condition', disposition: 'review-required' });
        }
      }
      selected.push(preserved);
    }
  }
  if (allowed.size) fail('allowChanges', 'unknown rule');
  for (const entry of proposed ?? []) {
    if (rules.some(old => old.rule.id === entry.rule.id)) continue;
    changes.push({ id: entry.rule.id, kind: 'added', to: entry.ruleSha256, disposition: 'additional-check' });
    selected.push(entry.rule);
  }
  const effective = bindPlan({ format: request.plan.format, rules: selected }, candidate.compilation, { candidateOf: rules });
  for (const item of effective) {
    if (item.unbound) changes.push({ id: item.rule.id, kind: 'unbound-observation', fields: item.unbound,
      disposition: 'review-required' });
    const old = rules.find(bound => bound.rule.id === item.rule.id);
    if (old?.binding.condition && item.binding.condition && same(old.binding.condition, item.binding.condition)
        && !same(old.binding, item.binding)) {
      changes.push({ id: item.rule.id, kind: 'intent-context', disposition: 'review-required',
        from: old.binding, to: item.binding });
    }
  }
  const constraints = side => side.compilation.traceMetadata.constraints.map(({ kind, names }) => ({ kind, names }));
  const from = constraints(baseline), to = constraints(candidate);
  if (!same(from, to)) changes.push({ kind: 'output-constraints', from, to, disposition: 'review-required' });
  // A changed sampling policy can hide the very trigger under test. Surface
  // it even if the supplied traces never reach the changed boundary.
  const sensorNames = new Set(rules.flatMap(rule => rule.observations.map(o => o.sensor)).filter(Boolean));
  function inputs(program, name) {
    const { sensors, sensorInstances = [] } = program.compilation.manifest;
    const found = [...sensors, ...sensorInstances].find(item => item.name === name);
    return [found ?? null, sensors.find(s => s.name === found?.sourceSensor) ?? null];
  }
  for (const name of sensorNames) {
    if (!same(inputs(baseline, name), inputs(candidate, name))) {
      changes.push({ sensor: name, kind: 'sensor-policy', disposition: 'review-required' });
    }
  }
  // A reviewed change to the response or minimum does not release an
  // unchanged premise. Compare the predicates actually selected for execution.
  const preserved = rules.filter(({ rule }) => {
    if (rule.when === undefined && rule.after === undefined) return false;
    const next = effective.find(item => item.rule.id === rule.id).rule;
    return same(rule.when ?? null, next.when ?? null) && same(rule.after ?? null, next.after ?? null);
  });
  return { effective, changes, preserved };
}

// The protected trigger can include program state or an earlier output. The
// candidate may make it false without editing the rule. Counts alone also
// miss a lost trigger replaced by a new one on a different scan.
export function comparePremises(rules, reference, candidate, rows, caseIndex, lost) {
  for (const bound of rules) {
    const { rule } = bound;
    const actual = new Set(candidate.get(rule.id)?.triggerIndices);
    for (const i of reference.get(rule.id).triggerIndices ?? []) {
      if (actual.has(i)) continue;
      if (!lost.has(rule.id)) lost.set(rule.id, { id: rule.id, kind: 'lost-trigger',
        disposition: 'review-required', first: { caseIndex, ...point(rows[i]) }, count: 0 });
      lost.get(rule.id).count++;
    }
  }
}

export function compareScans(reference, candidate) {
  const spans = [];
  let open;
  if (reference.length !== candidate.length) fail('comparison', 'scan count mismatch');
  for (const [i, a] of reference.entries()) {
    const b = candidate[i];
    if (!same(point(a), point(b))) fail('comparison', 'scan identity mismatch');
    const fields = ['sensor', 'requestedVirtualIntent', 'safeVirtualIntent', 'faults', 'stateBefore', 'stateAfter']
      .filter(field => !same(a[field], b[field]));
    if (!fields.length) { open = undefined; continue; }
    if (!open || !same(open.fields, fields)) {
      open = { from: point(a), fields };
      spans.push(open);
    }
    open.to = point(a);
  }
  return spans;
}

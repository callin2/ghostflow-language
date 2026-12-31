import {explore, pathTo, progress} from './model-graph.mjs';
import {controlExample} from './model-examples.mjs';
import {compareVm} from './model-vm.mjs';
import {capture, digest, shape} from './common.mjs';

function requireThat(ok, message) {
  if (!ok) throw new TypeError(message);
}

function fields(value, names) {
  shape(value, 'model request', [], names);
}

function ids(values, domain) {
  requireThat(Array.isArray(values) && values.length && values.every(id =>
    typeof id === 'string' && id.trim() && Buffer.byteLength(JSON.stringify(id)) <= 130 &&
    (!domain || domain.has(id))), 'Invalid or unknown identifier (128 byte maximum)');
  const set = new Set(values);
  requireThat(set.size === values.length, 'Duplicate identifier');
  return set;
}

function validate(model, fairness) {
  fields(model, ['states', 'actions', 'initial', 'transitions', 'safety', 'progress']);
  const states = ids(model.states), actions = ids(model.actions);
  requireThat(states.size * actions.size <= 100_000, 'State/action matrix exceeds 100000 cells');
  requireThat(states.has(model.initial), 'Invalid initial state');
  requireThat(Array.isArray(model.transitions), 'Expected transitions');
  for (const edge of model.transitions) {
    fields(edge, ['from', 'action', 'to', 'reject']);
    requireThat(states.has(edge.from) && actions.has(edge.action), 'Invalid transition');
    requireThat(edge.reject === true ? !Object.hasOwn(edge, 'to') :
      !Object.hasOwn(edge, 'reject') && states.has(edge.to), 'Use either to or reject:true');
  }
  const names = new Set();
  for (const kind of ['safety', 'progress']) {
    if (model[kind] === undefined) continue;
    requireThat(Array.isArray(model[kind]), `Expected ${kind} array`);
    for (const rule of model[kind]) {
      fields(rule, kind === 'progress' ? ['id', 'when', 'goal'] : ['id', 'when', 'action', 'allActions', 'forbid']);
      ids([rule.id]);
      requireThat(!names.has(rule.id), 'Duplicate property');
      names.add(rule.id);
      if (kind === 'progress' || rule.when !== undefined) ids(rule.when, states);
      if (rule.action !== undefined) ids([rule.action], actions);
      if (rule.allActions !== undefined) {
        requireThat(rule.allActions === true && rule.action === undefined, 'Use action or allActions:true');
      }
      ids(kind === 'progress' ? rule.goal : rule.forbid, states);
    }
  }
  requireThat(Array.isArray(fairness), 'Expected fairness array');
  // SCC pruning removes at least one remaining strong obligation per
  // nested search. Also bound repeated witness construction across rules.
  requireThat(names.size <= 64 && fairness.length <= 16, 'Property or fairness limit exceeded');
  const work = (model.safety?.length ?? 0) + (model.progress?.length ?? 0) * (1 + fairness.length) ** 2;
  requireThat(states.size * actions.size * work <= 1_000_000, 'Model analysis work limit exceeded');
  const unique = new Set();
  for (const item of fairness) {
    fields(item, ['kind', 'action']);
    requireThat(['weak', 'strong'].includes(item.kind) && actions.has(item.action)
      && !unique.has(item.action), 'Invalid fairness assumption');
    unique.add(item.action);
  }
}

function safety({parent, legal}, rule) {
  const forbidden = new Set(rule.forbid);
  const when = new Set(rule.when ?? parent.keys());
  const premises = [...parent.keys()].filter(id => when.has(id));
  if (rule.action !== undefined || rule.allActions) {
    const edges = legal.filter(e => when.has(e.from) && (rule.allActions || e.action === rule.action));
    const bad = edges.find(e => forbidden.has(e.to));
    return verdict(edges.length, bad && pathTo(parent, bad.from).concat(bad));
  }
  const bad = premises.find(id => forbidden.has(id));
  return verdict(premises.length, bad && pathTo(parent, bad));
}

function verdict(premises, prefix) {
  if (!premises) return {status: 'unknown', reason: 'unreached-premise', premises};
  return prefix ? {status: 'fail', premises, counterexample: {prefix}} : {status: 'pass', premises};
}

export async function checkModel(input) {
  const request = capture(input);
  fields(request, ['model', 'example', 'variant', 'fairness', 'maxDepth', 'maxStates']);
  const {example, variant = 'normal', maxDepth, maxStates} = request;
  requireThat(example !== undefined || request.model !== undefined, 'Select model or example');
  requireThat(example !== undefined || request.variant === undefined, 'variant requires example');
  for (const [value, min] of [[maxDepth, 0], [maxStates, 1]]) {
    requireThat(value === undefined || (Number.isSafeInteger(value) && value >= min), 'Invalid bound');
  }
  const preset = example === undefined ? null : controlExample(example, variant);
  const model = request.model === undefined ? preset.model : request.model;
  const fairness = request.fairness === undefined ? preset?.fairness ?? [] : request.fairness;
  validate(model, fairness);
  if (preset && request.model !== undefined) {
    const fixed = preset.model;
    requireThat(model.initial === fixed.initial && model.states.length === fixed.states.length &&
      model.states.every((id, i) => fixed.states[i] === id) &&
      model.actions.length === fixed.actions.length && model.actions.every(id => fixed.actions.includes(id)),
    'Replay requires the example state order, initial state and complete action alphabet');
  }
  const graph = explore(model, request);
  const {parent, legal, rejected, missing, deadlocks} = graph;
  const bounded = maxDepth !== undefined || maxStates !== undefined;
  const complete = !bounded && !missing.length;
  const reason = bounded ? 'bounded' : 'missing-transitions';
  const checks = [
    {kind: 'deadlock', ...verdict(parent.size, deadlocks.length ? pathTo(parent, deadlocks[0]) : undefined)},
    ...(model.safety ?? []).map(rule => ({kind: 'safety', id: rule.id, ...safety(graph, rule)})),
    ...(model.progress ?? []).map(rule => ({
      kind: 'progress', id: rule.id, premises: rule.when.filter(id => parent.has(id)).length,
      ...(complete ? progress(graph, rule, fairness) : {status: 'unknown', reason}),
    })),
  ];
  let witnessEdges = 0;
  for (const check of checks) {
    const witness = check.counterexample;
    if (witness) witnessEdges += witness.prefix.length + (witness.loop?.length ?? 0);
    requireThat(witnessEdges <= 100_000, 'Combined witness length exceeds 100000 edges');
    if (!complete && check.status === 'pass') Object.assign(check, {status: 'unknown', reason});
    check.result = {pass: 'satisfied', fail: 'violated', unknown: 'unknown'}[check.status];
  }
  const status = !complete ? 'unknown' : checks.some(c => c.status === 'fail') ? 'fail'
    : checks.some(c => c.status === 'unknown') ? 'unknown' : 'pass';
  const result = {
    format: 'GhostFlow/model-result-v1', requestSha256: digest(request), modelSha256: digest(model),
    physicalEffects: false,
    status, complete, ...(!complete && {reason}), scope: 'explicit-model', fairness, checks,
    ...(bounded && {bounds: {...(maxDepth !== undefined && {maxDepth}), ...(maxStates !== undefined && {maxStates})}}),
    initial: model.initial, reachable: [...parent.keys()], predecessors: [...parent.values()].slice(1),
    ...(complete && {unreachable: model.states.filter(id => !parent.has(id))}),
    legal, rejected, missing, deadlocks,
  };
  if (preset) {
    result.example = example;
    result.variant = variant;
    result.modelStatus = status;
    result.vm = complete ? await compareVm({...preset, model, fairness}, graph, checks) : {status: 'unknown', reason};
    if (result.vm.status === 'fail' || status === 'pass') result.status = result.vm.status;
  }
  return result;
}

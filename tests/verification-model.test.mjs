import test from 'node:test';
import assert from 'node:assert/strict';
import {checkModel} from '../tools/verification/model.mjs';
import {controlExample} from '../tools/verification/model-examples.mjs';

function table(rows, actions = ['tick', 'serve']) {
  const states = Object.keys(rows);
  return {states, actions, initial: states[0],
    transitions: states.flatMap(from => rows[from].map((to, i) =>
      ({from, action: actions[i], ...(to === null ? {reject: true} : {to})}))),
    progress: [{id: 'service', when: ['a'], goal: ['done']}]};
}

function verifyLoop(model, result) {
  const check = result.checks.find(c => c.kind === 'progress');
  const {prefix, loop} = check.counterexample;
  const rule = model.progress[0];
  let state = model.initial, pending = false;
  function follow(edge) {
    assert.equal(edge.from, state);
    assert.ok(!edge.reject && model.transitions.some(e => e.from === state &&
      e.action === edge.action && e.to === edge.to));
    if (rule.when.includes(state)) pending = true;
    if (rule.goal.includes(state)) pending = false;
    state = edge.to;
  }
  prefix.forEach(follow);
  const start = state;
  assert.ok(loop.length);
  loop.forEach(e => {
    follow(e);
    assert.ok(pending && !rule.goal.includes(state));
  });
  assert.equal(state, start);
  for (const {action, kind} of result.fairness) {
    const enabled = loop.map(e => model.transitions.some(t =>
      t.from === e.from && !t.reject && t.action === action));
    if (kind === 'weak' ? enabled.every(Boolean) : enabled.some(Boolean)) {
      assert.ok(loop.some(e => e.action === action));
    }
  }
}

test('BFS shortest path, unreachable state, deadlock and explicit refusal', async () => {
  const model = table({a: ['b', 'done'], b: ['done', 'done'], done: [null, null], lost: [null, null]});
  model.safety = [{id: 'avoid', forbid: ['done']}, {id: 'absent', when: ['lost'], forbid: ['a']}];
  const result = await checkModel({model});
  assert.equal(result.status, 'fail');
  assert.deepEqual(result.unreachable, ['lost']);
  assert.deepEqual(result.deadlocks, ['done']);
  assert.equal(result.rejected.length, 2);
  for (const check of result.checks.slice(0, 2)) {
    assert.deepEqual(check.counterexample.prefix, [{from: 'a', action: 'serve', to: 'done'}]);
  }
  assert.equal(result.checks[2].reason, 'unreached-premise');
  assert.equal(result.checks[3].reason, 'no-fair-continuation');
  model.transitions.splice(4, 1);
  const incomplete = await checkModel({model});
  assert.equal(incomplete.status, 'unknown');
  assert.deepEqual(incomplete.deadlocks, []);
  assert.deepEqual(incomplete.missing, [{from: 'done', action: 'tick'}]);
  assert.equal(incomplete.rejected.length, 1);
});

test('bounds never establish completeness, including oversized bounds', async () => {
  const model = table({a: ['b', 'done'], b: ['done', 'done'], done: ['done', null]});
  for (const bounds of [{maxDepth: 0}, {maxStates: 1}, {maxDepth: 12}, {maxStates: 12}]) {
    const result = await checkModel({model, ...bounds});
    assert.equal(result.complete, false);
    assert.equal(result.status, 'unknown');
    assert.ok(!('unreachable' in result));
    assert.ok(result.checks.every(c => c.result === 'unknown'));
    if (bounds.maxDepth === 0 || bounds.maxStates === 1) {
      assert.deepEqual(result.reachable, ['a']);
      assert.deepEqual(result.legal, []);
    }
  }
});

test('unreached trigger and edge premise do not pass; goal at trigger counts', async () => {
  const model = table({a: ['done', null], done: ['done', null], lost: ['lost', null]});
  model.progress[0].when = ['lost'];
  model.safety = [{id: 'absent', action: 'serve', forbid: ['a']}];
  const result = await checkModel({model});
  assert.equal(result.status, 'unknown');
  assert.ok(result.checks.slice(1).every(c => c.reason === 'unreached-premise'));
  model.progress[0].when = ['done'];
  assert.equal((await checkModel({model})).checks.at(-1).status, 'pass');
});

test('intermittent enabling distinguishes weak and strong fairness', async () => {
  const model = table({a: ['b', 'done'], b: ['a', null], done: ['done', null]});
  const weak = await checkModel({model, fairness: [{action: 'serve', kind: 'weak'}]});
  verifyLoop(model, weak);
  const strong = await checkModel({model, fairness: [{action: 'serve', kind: 'strong'}]});
  assert.equal(strong.status, 'pass');
});

test('strong fairness searches subcycles and follows obligation beyond trigger', async () => {
  const model = table({a: ['b', 'done'], b: ['a', null, 'b'], done: ['done', null, null]},
    ['tick', 'serve', 'idle']);
  model.transitions.push({from: 'a', action: 'idle', reject: true});
  const result = await checkModel({model, fairness: [{action: 'serve', kind: 'strong'}]});
  verifyLoop(model, result);
  assert.equal(result.checks.at(-1).counterexample.loop[0].from, 'b');
});

test('closed walk covers distinct fairness witnesses in one component', async () => {
  const model = table({a: ['b', 'a', null], b: ['a', null, 'b'], done: ['done', null, null]},
    ['tick', 'left', 'right']);
  const fairness = ['tick', 'left', 'right'].map(action => ({action, kind: 'strong'}));
  const result = await checkModel({model, fairness});
  verifyLoop(model, result);
  assert.equal(new Set(result.checks.at(-1).counterexample.loop.map(e => e.action)).size, 3);
});

test('schema rejects contradictory or executable requests', async () => {
  const model = table({a: ['done', null], done: ['done', null]});
  for (const request of [
    {model, maxStates: 0}, {model, maxDepth: 0.5}, {example: 'constructor'},
    {model, source: 'arbitrary'}, {model, fairness: [{kind: 'weak', action: 'other'}]},
    {model: {...model, transitions: [...model.transitions, model.transitions[0]]}},
    {model: {...model, transitions: [{...model.transitions[0], reject: true}]}},
    {model: {...model, safety: [{id: 'ambiguous', action: 'serve', allActions: true, forbid: ['a']}]}},
    {model: {...model, safety: [{id: 'empty', allActions: false, forbid: ['a']}]}},
  ]) await assert.rejects(checkModel(request));
});

test('large tables, analysis, and repeated long counterexamples fail closed', async () => {
  const states = Array.from({length: 2000}, (_, i) => String(i));
  const model = {
    states, initial: '0', actions: ['step'],
    transitions: states.map((from, i) => ({from, action: 'step', to: states[i + 1] ?? from})),
  };
  const actions = Array.from({length: 51}, (_, i) => `a${i}`);
  await assert.rejects(checkModel({model: {...model, actions}}), /matrix/);
  await assert.rejects(checkModel({model: {...model, states: ['a'.repeat(129)]}}), /identifier/);
  const safety = Array.from({length: 64}, (_, i) => ({id: `s${i}`, forbid: ['1999']}));
  await assert.rejects(checkModel({model: {...model, safety}}), /witness length/);
  await assert.rejects(checkModel({model: {...model, safety: [...safety, {id: 'extra', forbid: ['0']}]}}),
    /Property or fairness/);
  const progress = [{id: 'p', when: ['0'], goal: ['1999']}];
  const fairness = actions.slice(0, 16).map(action => ({kind: 'strong', action}));
  await assert.rejects(checkModel({model: {...model, actions: ['step', ...actions.slice(0, 16)], progress},
    fairness}), /work limit/);
  const result = await checkModel({model: {...model, safety: safety.slice(0, 1)}});
  assert.equal(result.checks.at(-1).counterexample.prefix.length, 1999);
});

test('an abstract failure can disappear on the actual controller', async () => {
  const {model} = controlExample('valve');
  const close = model.transitions.find(e => e.from === 'open' && e.action === 'close');
  close.to = 'open';
  const result = await checkModel({example: 'valve', model});
  assert.equal(result.modelStatus, 'fail');
  assert.equal(result.vm.status, 'fail');
  assert.ok(result.vm.witnesses.some(w => w.id === 'eventually:closed' && !w.matched));
  await assert.rejects(checkModel({example: 'valve', model: {...model, states: ['open', 'closed']}}));
  model.transitions.pop();
  const incomplete = await checkModel({example: 'valve', model});
  assert.equal(incomplete.vm.status, 'unknown');
});

test('motor checks reject both direct direction changes regardless of action', async () => {
  for (const [from, to] of [['forward', 'reverse'], ['reverse', 'forward']]) {
    const {model} = controlExample('motor');
    const edge = model.transitions.find(e => e.from === from && e.action === to);
    assert.equal(edge.reject, true);
    delete edge.reject;
    edge.to = to;
    const r = await checkModel({example: 'motor', model});
    assert.equal(r.modelStatus, 'fail');
    assert.equal(r.vm.status, 'fail');
    const check = r.checks.find(c => c.kind === 'safety' && c.status === 'fail');
    assert.deepEqual(check.counterexample.prefix.at(-1), edge);
    assert.equal(r.vm.witnesses.find(w => w.id === check.id).pathMatched, false);
  }
});

for (const kind of ['weak', 'strong', 'deadlock']) {
  test(`valve ${kind}: a matching path alone cannot reproduce a witness`, async () => {
    const {model} = controlExample('valve');
    for (const edge of model.transitions) {
      if (edge.from !== 'open' || (kind !== 'deadlock' && edge.action !== 'close')) continue;
      delete edge.to;
      edge.reject = true;
    }
    const fairness = kind === 'deadlock' ? [] : [{action: 'close', kind}];
    const r = await checkModel({example: 'valve', model, fairness});
    const w = r.vm.witnesses[0];
    assert.equal(w.matched, false);
    assert.equal(w.pathMatched, true);
    assert.equal(w.kind, kind === 'deadlock' ? 'deadlock' : 'progress');
    assert.ok(w.probes.some(p => p.action === 'close' && p.enabled === true));
    if (kind === 'deadlock') assert.equal(w.probes.length, model.actions.length);
    assert.equal(r.vm.status, 'fail');
  });
}

test('a disabled fair action is probed in both loop repetitions', async () => {
  const r = await checkModel({example: 'valve', fairness: [{kind: 'strong', action: 'lockedOpen'}]});
  const w = r.vm.witnesses[0];
  assert.equal(r.vm.status, 'pass');
  assert.equal(r.modelStatus, 'fail');
  assert.equal(w.pathMatched, true);
  assert.equal(w.matched, true);
  assert.equal(w.probes.length, 2);
  assert.ok(w.probes.every(p => p.action === 'lockedOpen' && p.enabled === false && p.matched));
});

test('excessive branch replay preserves model failures and cannot report VM success', async () => {
  const {model} = controlExample('irrigation');
  model.safety = [];
  model.progress = Array.from({length: 64}, (_, i) => ({id: `p${i}`, when: ['off'], goal: ['on']}));
  const fairness = model.actions.filter(action => action !== 'full-dry')
    .map(action => ({kind: 'strong', action}));
  const r = await checkModel({example: 'irrigation', model, fairness});
  assert.equal(r.status, 'fail');
  assert.equal(r.modelStatus, 'fail');
  assert.equal(r.vm.status, 'unknown');
  assert.equal(r.vm.reason, 'witness-replay-limit');
  assert.ok(r.vm.witnessPaths > 512);
  assert.deepEqual(r.vm.witnesses, []);
  assert.equal(r.vm.trials.length, 26);
});

for (const [example, legal, rejected] of [
  ['irrigation', 24, 2], ['valve', 6, 2], ['motor', 10, 2], ['pump', 13, 3], ['sequence', 6, 3],
]) {
  test(`${example}: GFB30 transitions, refusals, mutations and lasso replay`, async () => {
    const result = await checkModel({example});
    assert.equal(result.status, 'pass');
    assert.equal(result.legal.length, legal);
    assert.equal(result.rejected.length, rejected);
    assert.equal(result.vm.trials.length, legal + rejected);
    assert.ok(result.vm.trials.every(t => t.paths.length === 2 && t.paths.every(p => p.matched)));
    for (const variant of ['defect', 'accept-rejected']) {
      const mutant = await checkModel({example, variant});
      assert.equal(mutant.status, 'fail');
      assert.equal(mutant.modelStatus, 'pass');
      assert.equal(mutant.vm.status, 'fail');
      assert.notEqual(mutant.vm.gfbSha256, result.vm.gfbSha256);
      const mismatch = mutant.vm.mismatches[0];
      assert.ok(mismatch);
      if (variant === 'accept-rejected') {
        assert.equal(mismatch.path.at(-1).reject, true);
        assert.equal(mismatch.actual.safe.denied, false);
      } else if (example === 'irrigation') {
        assert.equal(mismatch.expected.safe.pump, false);
        assert.equal(mismatch.actual.safe.pump, true);
        assert.ok(mismatch.path.at(-1).action.startsWith('lost-'));
      }
    }
    const unfair = await checkModel({example, fairness: []});
    verifyLoop(controlExample(example).model, unfair);
    assert.equal(unfair.status, 'fail');
    assert.equal(unfair.vm.status, 'pass');
    assert.equal(unfair.vm.witnesses[0].repetitions, 2);
    assert.equal(unfair.vm.witnesses[0].matched, true);
  });
}

test('sequential and concurrent calls isolate example outputs, states and safety', async () => {
  const sample = controlExample('motor');
  sample.outputs[1].ccw = true;
  const defect = {example: 'motor', variant: 'defect'};
  assert.equal((await checkModel(defect)).status, 'fail');
  const calls = [checkModel(defect), checkModel({example: 'motor'})];
  const other = controlExample('motor');
  other.outputs[1].ccw = true;
  other.model.states[1] = 'broken';
  other.model.safety[0].forbid.length = 0;
  const [mutant, normal] = await Promise.all(calls);
  assert.equal(mutant.status, 'fail');
  assert.equal(normal.status, 'pass');
  const fresh = controlExample('motor');
  assert.equal(fresh.outputs[1].ccw, false);
  assert.equal(fresh.model.states[1], 'forward');
  assert.deepEqual(fresh.model.safety[0].forbid, ['forward', 'reverse']);
});

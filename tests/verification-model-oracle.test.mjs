import assert from 'node:assert/strict';
import test from 'node:test';
import {checkModel} from '../tools/verification/model.mjs';

const actions = ['x', 'y'];
const kinds = [null, 'weak', 'strong'];
const policies = kinds.flatMap(x => kinds.map(y => [x, y].flatMap((kind, i) =>
  kind ? [{action: actions[i], kind}] : [])));

// Each base-(n+1) digit is a destination, with n denoting refusal.
// Least significant first: ax, ay, bx, by, then cx, cy.
function decode(n, code) {
  return Array.from({length: n}, () => actions.map(() => {
    const destination = code % (n + 1);
    code = Math.floor(code / (n + 1));
    return destination === n ? -1 : destination;
  }));
}

function requestModel(rows) {
  const states = ['a', 'b', 'c'].slice(0, rows.length);
  const transitions = states.flatMap((from, i) => actions.map((action, j) => {
    const to = rows[i][j];
    return to < 0 ? {from, action, reject: true} : {from, action, to: states[to]};
  }));
  return {
    states, actions, initial: 'a', transitions,
    progress: [
      {id: 'from-a', when: ['a'], goal: [states.at(-1)]},
      {id: 'from-b', when: ['b'], goal: [states.length === 2 ? 'a' : 'c']},
    ],
  };
}

// Enumerate simple prefixes directly. Any repeated part can be cut out
// without changing the endpoint or introducing a forbidden state.
function distances(rows, start, avoid = -1) {
  const distance = rows.map(() => Infinity);
  function visit(s, visited, length) {
    if (s === avoid || (visited & (1 << s))) return;
    distance[s] = Math.min(distance[s], length);
    for (const next of rows[s]) if (next >= 0) visit(next, visited | (1 << s), length + 1);
  }
  visit(start, 0, 0);
  return distance;
}

// A fair infinite suffix needs at most two witnesses, one per action:
// a recurring occurrence or, for omitted weak actions, a recurring disabled
// state. Omitted strong actions are disabled everywhere on the recurrent
// suffix. Join the witnesses there by simple paths of at most n-1 steps
// each, plus at most two witnessed steps. A lone state can use a shortest
// nonempty return path. Hence 2n suffices, including non-simple walks.
function closedWalks(rows) {
  const enabled = rows.map(([x, y]) => Number(x >= 0) + 2 * Number(y >= 0));
  const walks = [];
  for (let root = 0; root < rows.length; root++) {
    function extend(s, length, visited, taken, always, sometimes) {
      if (length && s === root) walks.push({root, visited, taken, always, sometimes});
      if (length === 2 * rows.length) return;
      for (let action = 0; action < 2; action++) {
        const to = rows[s][action];
        if (to >= 0) extend(to, length + 1, visited | (1 << s), taken | (1 << action),
          always & enabled[s], sometimes | enabled[s]);
      }
    }
    extend(root, 0, 0, 0, 3, 0);
  }
  return walks;
}

function oracle(rows, model) {
  const initial = distances(rows, 0);
  const reachable = model.states.filter((_, i) => Number.isFinite(initial[i]));
  const deadlocks = model.states.filter((_, i) => Number.isFinite(initial[i]) && rows[i].every(t => t < 0));
  const walks = closedWalks(rows);
  const rules = model.progress.map(rule => {
    const trigger = model.states.indexOf(rule.when[0]);
    const goal = model.states.indexOf(rule.goal[0]);
    const any = distances(rows, trigger);
    const avoiding = distances(rows, trigger, goal);
    return {trigger, goal, any, avoiding};
  });
  function predict(fairness) {
    let weak = 0, strong = 0;
    for (const {kind, action} of fairness) {
      const bit = 1 << actions.indexOf(action);
      if (kind === 'weak') weak |= bit;
      else strong |= bit;
    }
    const fair = walks.filter(w => !(((weak & w.always) | (strong & w.sometimes)) & ~w.taken));
    return rules.map(({trigger, goal, any, avoiding}) => {
      if (!Number.isFinite(initial[trigger])) return 'unreached-premise';
      if (fair.some(w => Number.isFinite(avoiding[w.root]) && !(w.visited & (1 << goal)))) return 'fail';
      return fair.some(w => Number.isFinite(any[w.root])) ? 'pass' : 'no-fair-continuation';
    });
  }
  return {initial, reachable, deadlocks, predict};
}

// Verify the actual returned edges against the original numeric table,
// independently of the oracle's walk-length bound and fairness bit masks.
function replay(rows, model, fairness, check, rule, expected) {
  const {prefix, loop} = check.counterexample;
  let state = 0;
  const trace = ['a'];
  function step(edge) {
    assert.equal(edge.from, model.states[state]);
    const action = actions.indexOf(edge.action);
    assert.ok(action >= 0 && rows[state][action] >= 0);
    state = rows[state][action];
    assert.equal(edge.to, model.states[state]);
    assert.equal(edge.reject, undefined);
    trace.push(edge.to);
  }
  prefix.forEach(step);
  if (!rule) {
    assert.equal(loop, undefined);
    assert.ok(rows[state].every(t => t < 0));
    assert.equal(prefix.length, Math.min(...expected.deadlocks.map(s => expected.initial[model.states.indexOf(s)])));
    return;
  }
  assert.equal(check.trigger, rule.when[0]);
  const trigger = trace.lastIndexOf(check.trigger);
  assert.ok(trigger >= 0 && loop.length > 0);
  const start = state;
  loop.forEach(step);
  assert.equal(state, start);
  assert.ok(!trace.slice(trigger).includes(rule.goal[0]));
  for (const {kind, action} of fairness) {
    if (loop.some(e => e.action === action)) continue;
    const disabled = e => rows[model.states.indexOf(e.from)][actions.indexOf(action)] < 0;
    assert.ok(kind === 'weak' ? loop.some(disabled) : loop.every(disabled));
  }
}

function sameStates(actual, expected) {
  assert.equal(actual.length, expected.length);
  for (const state of expected) assert.ok(actual.includes(state));
}

function compare(rows, model, fairness, expected, result) {
  assert.equal(result.complete, true);
  sameStates(result.reachable, expected.reachable);
  sameStates(result.unreachable, model.states.filter(s => !expected.reachable.includes(s)));
  sameStates(result.deadlocks, expected.deadlocks);
  const outcomes = [expected.deadlocks.length ? 'fail' : 'pass', ...expected.predict(fairness)];
  assert.equal(result.checks.length, outcomes.length);
  const statuses = outcomes.map(value => ['pass', 'fail'].includes(value) ? value : 'unknown');
  assert.equal(result.status, statuses.includes('fail') ? 'fail' : statuses.includes('unknown') ? 'unknown' : 'pass');
  for (const [i, outcome] of outcomes.entries()) {
    const rule = model.progress[i - 1];
    const check = result.checks.find(c => rule ? c.kind === 'progress' && c.id === rule.id : c.kind === 'deadlock');
    assert.equal(check.status, statuses[i]);
    assert.equal(check.result, {pass: 'satisfied', fail: 'violated', unknown: 'unknown'}[statuses[i]]);
    if (statuses[i] === 'unknown') assert.equal(check.reason, outcome);
    if (rule) assert.equal(check.premises, Number(outcome !== 'unreached-premise'));
    if (outcome === 'fail') replay(rows, model, fairness, check, rule, expected);
    else assert.equal(check.counterexample, undefined);
  }
}

for (const n of [2, 3]) {
  test(`${n} states: every deterministic table including refusals × nine fairness policies`, async () => {
    const count = (n + 1) ** (n * 2);
    let checked = 0;
    let intermittent = 0, nonSimple = 0;
    for (let code = 0; code < count; code++) {
      const rows = decode(n, code);
      const model = requestModel(rows);
      const expected = oracle(rows, model);
      for (const fairness of policies) {
        try {
          const result = await checkModel({model, fairness});
          compare(rows, model, fairness, expected, result);
          checked++;
          if (n !== 3) continue;
          const first = result.checks.find(c => c.id === 'from-a');
          // a --x--> b --x--> a, y reaches c only at a. Vary c's
          // outgoing rules, retaining an infinite continuation there.
          if (rows[0][0] === 1 && rows[0][1] === 2 && rows[1][0] === 0 && rows[1][1] < 0 &&
              rows[2][0] === 2 && fairness.length === 1 && fairness[0].action === 'y') {
            assert.equal(first.status, fairness[0].kind === 'weak' ? 'fail' : 'pass');
            intermittent++;
          }
          // x shuttles a-b, y self-loops only at a. Neither simple cycle
          // satisfies strong fairness for both actions, but their union does.
          if (rows[0][0] === 1 && rows[0][1] === 0 && rows[1][0] === 0 && rows[1][1] < 0 &&
              fairness.length === 2 && fairness.every(f => f.kind === 'strong')) {
            const {loop} = first.counterexample;
            assert.ok(loop.length > new Set(loop.map(e => e.from)).size);
            nonSimple++;
          }
        } catch (error) {
          throw new Error(`n=${n} code=${code} rows=${JSON.stringify(rows)} fairness=${JSON.stringify(fairness)}`,
            {cause: error});
        }
      }
    }
    assert.equal(checked, n === 2 ? 729 : 36_864);
    if (n === 3) {
      assert.equal(intermittent, 8);
      assert.equal(nonSimple, 16);
    }
  });
}

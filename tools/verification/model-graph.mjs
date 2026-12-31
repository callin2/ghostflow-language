// Paths are encoded as predecessor edges so even a long chain costs O(V).
export function pathTo(parent, state) {
  const path = [];
  while (parent.get(state)) {
    const edge = parent.get(state);
    path.push(edge);
    state = edge.from;
  }
  return path.reverse();
}

function bfs(roots, outgoing, allowed, limit = Infinity, depth = Infinity, frontier = new Set()) {
  const parent = new Map(roots.map(state => [state, null]));
  const queue = [...roots];
  const distance = new Map(roots.map(state => [state, 0]));
  for (const state of queue) {
    const d = distance.get(state);
    if (d >= depth) {
      frontier.add(state);
      continue;
    }
    for (const edge of outgoing.get(state)) {
      if (parent.size >= limit) break;
      if (parent.has(edge.to) || !allowed.has(edge.to)) continue;
      queue.push(edge.to);
      parent.set(edge.to, edge);
      distance.set(edge.to, d + 1);
    }
  }
  return parent;
}

export function explore({initial, states, actions, transitions}, {maxStates, maxDepth}) {
  const outgoing = new Map(states.map(id => [id, []]));
  const rows = new Map(states.map(id => [id, new Map()]));
  for (const edge of transitions) {
    const row = rows.get(edge.from);
    if (row.has(edge.action)) throw Error('Duplicate state/action');
    row.set(edge.action, edge);
    if (!edge.reject) outgoing.get(edge.from).push(edge);
  }
  const frontier = new Set();
  const parent = bfs([initial], outgoing, new Set(states), maxStates, maxDepth, frontier);
  const missing = [], legal = [], rejected = [], deadlocks = [];
  for (const state of parent.keys()) {
    if (frontier.has(state)) continue;
    const row = rows.get(state);
    if (row.size === actions.length && !outgoing.get(state).length) deadlocks.push(state);
    for (const action of actions) {
      const edge = row.get(action);
      if (!edge) missing.push({from: state, action});
      else if (edge.reject) rejected.push(edge);
      else if (parent.has(edge.to)) legal.push(edge);
    }
  }
  return {outgoing, parent, missing, legal, rejected, deadlocks};
}

// Iterative Kosaraju, restricted to an induced subgraph.
function* components(states, outgoing) {
  const incoming = new Map([...states].map(id => [id, []]));
  for (const id of states) {
    for (const {to} of outgoing.get(id)) incoming.get(to)?.push(id);
  }
  const seen = new Set(), order = [];
  for (const root of states) {
    if (seen.has(root)) continue;
    const stack = [{id: root, i: 0}];
    seen.add(root);
    while (stack.length) {
      const top = stack.at(-1);
      const edge = outgoing.get(top.id)[top.i++];
      if (!edge) order.push(stack.pop().id);
      else if (states.has(edge.to) && !seen.has(edge.to)) {
        seen.add(edge.to);
        stack.push({id: edge.to, i: 0});
      }
    }
  }
  seen.clear();
  for (const id of order.reverse()) {
    if (seen.has(id)) continue;
    const group = new Set([id]);
    for (const state of group) {
      seen.add(state);
      for (const from of incoming.get(state)) if (!seen.has(from)) group.add(from);
    }
    yield group;
  }
}

function fairCycle(states, outgoing, fairness) {
  const pending = [states];
  while (pending.length) {
    groups: for (const group of components(pending.pop(), outgoing)) {
      const edges = [], enabled = new Map();
      for (const id of group) {
        enabled.set(id, new Set(outgoing.get(id).map(e => e.action)));
        for (const edge of outgoing.get(id)) if (group.has(edge.to)) edges.push(edge);
      }
      if (!edges.length) continue;
      const stops = [];
      for (const {action, kind} of fairness) {
        const taken = edges.find(e => e.action === action);
        if (taken) {
          stops.push({id: taken.from, taken});
          continue;
        }
        // Enabledness includes exits (even edges to the excluded goal).
        const disabled = [...group].filter(id => !enabled.get(id).has(action));
        if (!disabled.length) continue groups;
        if (disabled.length < group.size) {
          if (kind === 'strong') {
            // With no internal occurrence, a fair recurrent set must
            // exclude every enabling state. Search the remaining SCCs.
            pending.push(new Set(disabled));
            continue groups;
          }
          stops.push({id: disabled[0]});
        }
      }
      // A closed walk can visit multiple cycles to satisfy all obligations.
      const start = edges[0].from, loop = [edges[0]];
      for (const {id, taken} of [...stops, {id: start}]) {
        const here = loop.at(-1).to;
        if (here !== id) {
          for (const e of pathTo(bfs([here], outgoing, group), id)) loop.push(e);
        }
        if (taken) loop.push(taken);
      }
      return {start, loop};
    }
  }
}

export function progress({parent, outgoing}, {when, goal}, fairness) {
  const triggers = when.filter(id => parent.has(id));
  if (!triggers.length) return {status: 'unknown', reason: 'unreached-premise'};
  const allowed = new Set(parent.keys());
  for (const id of goal) allowed.delete(id);
  const suffix = bfs(triggers.filter(id => allowed.has(id)), outgoing, allowed);
  const cycle = fairCycle(new Set(suffix.keys()), outgoing, fairness);
  if (cycle) {
    const tail = pathTo(suffix, cycle.start);
    const trigger = tail[0]?.from ?? cycle.start;
    const prefix = pathTo(parent, trigger).concat(tail);
    return {status: 'fail', trigger, counterexample: {prefix, loop: cycle.loop}};
  }
  const reachable = bfs(triggers, outgoing, new Set(parent.keys()));
  if (!fairCycle(new Set(reachable.keys()), outgoing, fairness)) {
    return {status: 'unknown', reason: 'no-fair-continuation'};
  }
  return {status: 'pass'};
}

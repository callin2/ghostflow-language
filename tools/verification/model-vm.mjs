import {isDeepStrictEqual} from 'node:util';
import {compileSource} from '../toolchain.mjs';
import {ControlRuntime} from '../../runtimes/wasm/control-runtime.mjs';
import {pathTo} from './model-graph.mjs';
import {assertControl, sha256 as sha} from './common.mjs';
import {loadRuntime} from './runtime.mjs';

// Compare each step, including arrival at the state under test. A wrong
// prefix cannot establish coverage for its final transition.
export async function compareVm({model, source, samples, outputs, fairness}, graph, checks) {
  const runtime = loadRuntime();
  const artifact = await compileSource(source, {filename: 'model.ghost.md'});
  assertControl(artifact);
  const start = await ControlRuntime.prepareReplay(await runtime.module(), artifact);
  const mismatches = [], trials = [], witnesses = [];
  async function replay(path, probe) {
    const host = await start();
    try {
      for (const [index, edge] of path.entries()) {
        const nowMs = index * 1000;
        const frame = Object.fromEntries(Object.entries(samples[edge.action]).map(([name, value]) =>
          [name, {...value, id: index + 1, epoch: 1, timestampMs: nowMs}]));
        const {stateBefore, stateAfter, requested, safe, faults} = host.step({nowMs, samples: frame}).vm;
        const phase = model.states.indexOf(edge.to ?? edge.from);
        const intent = {...outputs[phase], denied: edge.reject === true};
        const expected = {stateBefore: {phase: model.states.indexOf(edge.from)},
          stateAfter: {phase}, requested: intent, safe: intent, faults: []};
        const actual = {stateBefore, stateAfter, requested, safe, faults};
        if (probe && index === path.length - 1 && !faults.length &&
            typeof safe.denied === 'boolean' && requested.denied === safe.denied) {
          probe.enabled = !safe.denied;
        }
        if (!isDeepStrictEqual(expected, actual)) {
          mismatches.push({path: path.slice(0, index + 1), expected, actual});
          return false;
        }
      }
      return true;
    } finally {
      host.dispose();
    }
  }
  const edges = [...graph.legal, ...graph.rejected];
  for (const state of graph.parent.keys()) {
    const shortest = pathTo(graph.parent, state);
    const alternate = edges.find(e => e.to === state && e !== graph.parent.get(state));
    const histories = [shortest];
    if (alternate) histories.push(pathTo(graph.parent, alternate.from).concat(alternate));
    for (const edge of edges.filter(e => e.from === state)) {
      const paths = [];
      for (const history of histories) {
        const matched = await replay(history.concat(edge));
        paths.push({history: history.map(e => e.action), matched});
      }
      trials.push({edge, paths});
    }
  }
  const rows = new Map(model.states.map(state => [state, new Map()]));
  for (const edge of edges) rows.get(edge.from).set(edge.action, edge);
  const plan = checks.filter(c => c.counterexample).map(({kind, id, counterexample}) => {
    const {prefix, loop = []} = counterexample;
    const omitted = fairness.filter(f => !loop.some(e => e.action === f.action));
    const required = kind === 'deadlock' ? model.actions.length : 2 * loop.length * omitted.length;
    return {kind, id, prefix, loop, omitted, paths: required + 1};
  });
  const witnessPaths = plan.reduce((sum, item) => sum + item.paths, 0);
  const limited = witnessPaths > 512;
  for (const {kind, id, prefix, loop, omitted} of limited ? [] : plan) {
    const path = prefix.concat(loop, loop);
    const pathMatched = await replay(path);
    const probes = [];
    async function probeAt(index, action) {
      const state = index === 0 ? model.initial : path[index - 1].to;
      const edge = rows.get(state).get(action);
      const probe = {index, state, action, expectedEnabled: !edge.reject, enabled: null};
      probe.matched = await replay(path.slice(0, index).concat(edge), probe);
      probes.push(probe);
    }
    if (pathMatched && kind === 'deadlock') {
      for (const action of model.actions) await probeAt(prefix.length, action);
    }
    if (pathMatched && kind === 'progress') {
      // Taken actions already have occurrence evidence on the loop. Probe
      // each omitted action even on repeated visits to one abstract state.
      for (let index = prefix.length; index < path.length; index++) {
        for (const {action} of omitted) await probeAt(index, action);
      }
    }
    // Conservative finite agreement: even a changed response with the
    // same enabledness is recorded as a discrepancy.
    const matched = pathMatched && probes.every(p => p.matched && p.enabled === p.expectedEnabled);
    witnesses.push({kind, ...(id && {id}), pathMatched, matched, probes, repetitions: loop.length ? 2 : 0});
  }
  return {
    status: mismatches.length || witnesses.some(w => !w.matched) ? 'fail' : limited ? 'unknown' : 'pass',
    ...(limited && {reason: 'witness-replay-limit', witnessPaths}), scope: 'GFB30-WASM-finite-replay',
    sourceSha256: sha(source), gfbSha256: sha(artifact.bytes),
    identity: runtime.identity, identityScope: runtime.identityScope, wasmSha256: runtime.wasmSha256,
    samples, trials, mismatches, witnesses,
  };
}

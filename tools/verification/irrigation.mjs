import { example } from '../../experiments/gfb30-irrigation/bridge.mjs';

// Independent expectations for the virtual pump. These rules are never
// derived from a candidate's program, its thresholds or its reported faults.
export function irrigationPlan(start = 30) {
  const eq = (field, value) => ({ field, eq: value });
  const percent = (name, comparison) => ({ field: `sensor.${name}.value`, unit: 'Percent', ...comparison });
  const available = [eq('sensor.level.ok', true), eq('sensor.soil.ok', true), percent('level', { gt: 0 })];
  const soil = comparison => percent('soil', comparison);
  // Include the initial state and every committed next state in the invariant:
  // a candidate cannot output the right request while forgetting to latch it.
  const expect = (id, when, value) => ({ id, when, then: { op: 'same-scan',
    test: { all: ['stateAfter.run', 'requested.pump', 'safe.pump'].map(field => eq(field, value)) } } });
  return { format: 'GhostFlow/verification-plan-v1', rules: [
    expect('level-fault', eq('sensor.level.ok', false), false),
    expect('soil-fault', eq('sensor.soil.ok', false), false),
    expect('empty', { all: [eq('sensor.level.ok', true), percent('level', { eq: 0 })] }, false),
    expect('start', { all: [...available, soil({ lt: start })] }, true),
    expect('stop', { all: [...available, soil({ gte: 45 })] }, false),
    ...[false, true].map(running => expect(running ? 'hold-on' : 'hold-off',
      { all: [...available, soil({ gte: start }), soil({ lt: 45 }), eq('stateBefore.run', running)] }, running)),
    { id: 'initial-off', when: eq('scan.index', 0), then: { op: 'same-scan', test: eq('stateBefore.run', false) } },
    { ...expect('running-disconnect', eq('sensor.level.quality', 'Disconnected'), false),
      after: eq('safe.pump', true) },
    { ...expect('recover-middle', { all: [...available, soil({ gte: start }), soil({ lt: 45 })] }, false),
      after: eq('sensor.level.ok', false) },
  ] };
}

const sample = (name, id, timestampMs, value, quality = 'Good') => ({
  kind: 'sample', name, id, epoch: 1, timestampMs, value, quality,
});
const scan = atMs => ({ kind: 'scan', atMs });
const tape = (id, ...actions) => ({ format: 'GhostFlow/scenario-v1', id, initialInputs: [], keyBindings: [], actions });

export function irrigationRequest() {
  const initial = [sample('level', 1, 0, 50), sample('soil', 1, 0, 27), scan(0)];
  const plan = irrigationPlan();
  return {
    format: 'GhostFlow/verification-request-v1',
    program: { filename: 'pump.ghost.md', source: example }, plan,
    scenarios: [
      tape('loss', ...initial, sample('soil', 2, 1000, 35), scan(1000),
        sample('level', 2, 2000, 50, 'Disconnected'), scan(2000)),
      tape('expiry', ...initial, sample('soil', 2, 2000, 27), scan(2999), scan(3000), scan(3001),
        sample('level', 2, 4000, 50), sample('soil', 3, 4000, 35), scan(4000)),
      tape('soil-fault', ...initial, sample('soil', 2, 1000, 28, 'Invalid'), scan(1000)),
      tape('no-water', ...initial, sample('level', 2, 1000, 0), scan(1000)),
    ],
    generate: {
      seed: 20270101, limit: 120,
      template: tape('grid', sample('level', 1, 0, 50), sample('soil', 1, 0, 27), scan(0),
        sample('level', 2, 1000, 50), sample('soil', 2, 1000, 30), scan(1000)),
      axes: [
        { action: 1, field: 'value', values: [27, 65] },
        { action: 3, field: 'quality' },
        { action: 4, field: 'value', around: [28, 30, 45] },
      ],
    },
  };
}

export function disconnectExample() {
  const { format, program, plan, scenarios } = irrigationRequest();
  scenarios[0].actions[1].value = 28;
  const source = program.source.replace('    fault(_) => false;\n  };', '    fault(_) => run;\n  };');
  return { format, program, candidate: { ...program, source }, plan: { ...plan, rules: [plan.rules[0]] },
    scenarios: [scenarios[0]], shrink: { maxAttempts: 128 }, includeScans: true };
}

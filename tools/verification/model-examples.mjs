// These tables are specifications. The compiler only sees the separate
// literate programs below; it never receives the expected transition table.
const controls = {
  valve: {
    states: ['closed', 'open'],
    rows: {wait: [0, 1], open: [1, 1], close: [0, 0], lockedOpen: [null, null]},
    safety: [{id: 'closed-on-stop', action: 'close', forbid: ['open']}],
    advance: 'close', when: 'open', goal: 'closed',
    outputs: [{valve: false}, {valve: true}],
    next: 'if v == 1 then 1 else if v == 2 then 0 else phase',
    bindings: "valve <- phase' == 1;",
    defect: ["phase' == 1", "phase' == 1 || deniedFlag"],
  },
  motor: {
    states: ['idle', 'forward', 'reverse'],
    rows: {wait: [0, 1, 2], forward: [1, 1, null], reverse: [2, null, 2], stop: [0, 0, 0]},
    safety: [
      {id: 'stop-both', action: 'stop', forbid: ['forward', 'reverse']},
      {id: 'no-direct-reverse', when: ['forward'], allActions: true, forbid: ['reverse']},
      {id: 'no-direct-forward', when: ['reverse'], allActions: true, forbid: ['forward']},
    ],
    advance: 'stop', when: 'forward', goal: 'idle',
    outputs: [{cw: false, ccw: false}, {cw: true, ccw: false}, {cw: false, ccw: true}],
    reject: '(v == 1 && phase == 2) || (v == 2 && phase == 1)',
    next: 'if v == 3 then 0 else if v == 0 then phase else v',
    bindings: "cw <- phase' == 1; ccw <- phase' == 2;",
    defect: ["ccw <- phase' == 2", "ccw <- phase' != 0"],
  },
  pump: {
    states: ['idle', 'zoneA', 'waitingB', 'zoneB'],
    rows: {
      wait: [0, 1, 2, 3], requestA: [1, 1, null, null],
      requestB: [3, 2, 2, 3], release: [null, 0, 3, 0],
    },
    advance: 'release', when: 'waitingB', goal: 'zoneB',
    safety: [
      {id: 'retain-owner', when: ['zoneA'], action: 'requestB', forbid: ['zoneB', 'idle']},
      {id: 'handover', when: ['waitingB'], action: 'release', forbid: ['zoneA', 'waitingB', 'idle']},
    ],
    outputs: [
      {pump: false, a: false, b: false}, {pump: true, a: true, b: false},
      {pump: true, a: true, b: false}, {pump: true, a: false, b: true},
    ],
    reject: '(v == 1 && phase >= 2) || (v == 3 && phase == 0)',
    next: `if v == 1 then 1 else if v == 2 then (if phase == 1 || phase == 2 then 2 else 3)
      else if v == 3 then (if phase == 2 then 3 else 0) else phase`,
    bindings: "pump <- phase' != 0; a <- phase' == 1 || phase' == 2; b <- phase' == 3;",
    defect: ["b <- phase' == 3", "b <- phase' >= 2"],
  },
  sequence: {
    states: ['idle', 'first', 'second'],
    rows: {wait: [0, 1, 2], start: [1, null, null], advance: [null, 2, 0]},
    advance: 'advance', when: 'first', goal: 'idle',
    safety: [
      {id: 'start-first', action: 'start', forbid: ['idle', 'second']},
      {id: 'no-skipping', when: ['first'], action: 'advance', forbid: ['idle']},
    ],
    outputs: [{first: false, second: false}, {first: true, second: false}, {first: false, second: true}],
    reject: '(v == 1 && phase != 0) || (v == 2 && phase == 0)',
    next: 'if v == 1 then 1 else if v == 2 then (if phase == 1 then 2 else 0) else phase',
    bindings: "first <- phase' == 1; second <- phase' == 2;",
    defect: ['phase == 1 then 2', 'phase == 1 then 0'],
  },
};

function irrigation() {
  const rows = {}, samples = {};
  for (const water of ['full', 'empty', 'lost']) {
    for (const soil of ['dry', 'middle', 'wet', 'lost']) {
      const key = `${water}-${soil}`;
      rows[key] = water !== 'full' || soil === 'lost' || soil === 'wet'
        ? [0, 0] : soil === 'dry' ? [1, 1] : [0, 1];
      samples[key] = {level: {value: water === 'full' ? 1 : 0, quality: quality(water)},
        soil: {value: {dry: 28, middle: 35, wet: 45, lost: 0}[soil], quality: quality(soil)}};
    }
  }
  // An out-of-domain manual override is refused separately from the 24
  // automatic decisions, including successful fail-closed fault scans.
  rows.override = [null, null];
  samples.override = {level: {value: -1, quality: 'Good'}, soil: {value: 28, quality: 'Good'}};
  return {
    rows, samples, states: ['off', 'on'], advance: 'full-dry', when: 'off', goal: 'on',
    safety: Object.keys(samples).filter(key => /^(empty-|lost-)|-(wet|lost)$/.test(key))
      .map(action => ({id: `stop:${action}`, action, forbid: ['on']})),
    outputs: [{pump: false}, {pump: true}],
    program: `input level: Int; input soil: Int;
    let deniedFlag = case level { ok(w) => w < 0; fault(_) => false; };
    phase' = if deniedFlag then phase else case level {
      ok(w) => if w == 0 then 0 else case soil {
        ok(m) => if m < 30 then 1 else if m >= 45 then 0 else phase;
        fault(_) => 0;
      };
      fault(_) => 0;
    };
    pump <- phase' == 1;`,
    defect: ['fault(_) => 0;\n    };', 'fault(_) => phase;\n    };'],
  };
}

function quality(value) {
  return value === 'lost' ? 'Disconnected' : 'Good';
}

export function controlExample(name, variant = 'normal') {
  if (typeof name !== 'string' || (name !== 'irrigation' && !Object.hasOwn(controls, name))) {
    throw Error('Unknown example');
  }
  if (!['normal', 'defect', 'accept-rejected'].includes(variant)) throw Error('Unknown variant');
  const spec = name === 'irrigation' ? irrigation() : structuredClone(controls[name]);
  const {states, rows, outputs, advance, when, goal, safety} = spec;
  const actions = Object.keys(rows);
  const transitions = [];
  for (const [index, from] of states.entries()) {
    for (const action of actions) {
      const target = rows[action][index];
      if (target === null) transitions.push({from, action, reject: true});
      else transitions.push({from, action, to: states[target]});
    }
  }
  const samples = spec.samples ?? Object.fromEntries(actions.map((action, value) =>
    [action, {cmd: {value, quality: 'Good'}}]));
  const program = spec.program ?? `input cmd: Int;
    let deniedFlag = case cmd { ok(v) => ${spec.reject ?? 'v == 3'}; fault(_) => true; };
    phase' = if deniedFlag then phase else case cmd { ok(v) => ${spec.next}; fault(_) => phase; };
    ${spec.bindings}`;
  const body = variant === 'defect' ? program.replace(...spec.defect) : program;
  const source = `<!-- ghostflow:gfb30 -->
# Finite control: ${name}

\`\`\`ghost
control Example {
    state phase: Int = 0;
    output denied, ${Object.keys(outputs[0]).join(', ')}: Bool;
    ${body}
    denied <- ${variant === 'accept-rejected' ? 'false' : 'deniedFlag'};
}
\`\`\`
`;
  return {
    source, samples, outputs, fairness: [{kind: 'weak', action: advance}],
    model: {states, initial: states[0], actions, transitions, safety,
      progress: [{id: `eventually:${goal}`, when: [when], goal: [goal]}]},
  };
}

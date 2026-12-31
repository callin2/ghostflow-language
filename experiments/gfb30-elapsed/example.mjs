export const filename = 'elapsed.ghost.md';

export function stateFirst() {
  return example().replace(/(  input trigger: Bool;\n)(  state held: Bool = false;\n)/,'$2$1');
}

export function example({sensor = true, initial = false, relay = true, ready = true,
  op = '>=', threshold = '3000ms'} = {}) {
  const cmp = `age ${op} ${threshold}`;
  const lines = [
    sensor && 'input trigger: Bool;',
    `state held: Bool = ${initial};`,
    relay && 'output relay: Bool;',
    !sensor && 'timer age = elapsed(held);',
    `held' = if ${sensor ? '(trigger |> recover(false))' : cmp} then !held else held;`,
    relay && "relay <- held';",
    sensor && 'timer age = elapsed(held);',
    ready && 'output ready: Bool;',
    ready && `ready <- ${cmp};`,
  ];
  return `<!-- ghostflow:gfb30 -->
# Elapsed threshold

\`\`\`ghost
control Elapsed {
  ${lines.filter(Boolean).join('\n  ')}
}
\`\`\`
`;
}

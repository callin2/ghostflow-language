import {compileSource} from '../../tools/toolchain.mjs';
import {example} from './bridge.mjs';

export const filename = 'interlock.ghost.md';
export const pair = `<!-- ghostflow:gfb30 -->
\`\`\`ghost
control Guard {
  input start, permit: Bool;
  output pump, valve: Bool;
  pump <- start |> recover(false);
  valve <- permit |> recover(false);
  require pump => valve;
}
\`\`\`
`;
export const chain = example.replace('  require !(pump && gate);\n', '');
export const mutex = pair.replace('pump => valve', '!(pump && valve)');
export const compile = async source => (await compileSource(source, {filename})).bytes;
const requires = 'pump => valve', excludes = '!(pump && valve)';
const withRules = (...rules) => pair.replace(`  require ${requires};`,
  rules.map(rule => `  require ${rule};`).join('\n'));
export const duplicate = withRules(requires, requires);
export const duplicateMutex = withRules(excludes, excludes);
export const separated = withRules(requires, excludes, requires);
export const reversed = withRules(requires, 'valve => pump');
export const reversedMutex = withRules(excludes, '!(valve && pump)');
export const contextual = pair.replace('Guard','import');
export const twoRuns = withRules(requires, requires, excludes, excludes);

// The pair's two names occupy 13 bytes with lengths; tag + arity add 3.
// Forge a structurally complete but noncanonical two-entry constraint tail.
export function retainDuplicate(bytes) {
  assertSingle(bytes);
  return Uint8Array.of(...bytes.slice(0,-18),2,0,...bytes.slice(-16),...bytes.slice(-16));
}

function assertSingle(bytes) {
  if (bytes.length !== 369 || bytes.at(-18) !== 1 || bytes.at(-17) !== 0)
    throw new Error('expected a single pair constraint');
}

// These are valid, separately compiled modules, paired with the wrong document.
export async function mismatches() {
  const variants = [
    pair.replace('  require pump => valve;\n', ''),
    pair.replace('pump => valve', 'valve => pump'),
    pair.replace('pump <- start', 'pump <- permit'),
    pair.replaceAll('valve', 'spare'),
    mutex,
  ];
  const bytes = await compile(pair);
  const flags = Uint8Array.from(bytes);
  flags[6] ^= 1;
  return [...await Promise.all(variants.map(compile)), flags,
    bytes.slice(0,-1), Uint8Array.of(...bytes,0)];
}

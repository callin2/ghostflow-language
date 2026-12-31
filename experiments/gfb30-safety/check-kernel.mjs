import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {proofDependencies} from '../../tools/verification/proof.mjs';
import {example, prepareProof} from './bridge.mjs';
import {compile, contextual, duplicate, duplicateMutex, filename, mismatches, mutex, pair,
  retainDuplicate, reversed, reversedMutex, separated, twoRuns} from './controls.mjs';

function check(input, count = 0) {
  const result = spawnSync('lean', ['--stdin'], {input, encoding:'utf8', timeout:180000});
  if (result.error) throw result.error;
  const log = result.stdout + result.stderr;
  assert.equal(result.status, count ? 1 : 0, log);
  assert.doesNotMatch(log, /sorry|timeout|heartbeat|recursion depth|unknown identifier/i);
  assert.equal((log.match(/error:/g) ?? []).length, count, log);
  assert.equal((log.match(/is false/g) ?? []).length, count, log);
  return log;
}

let failures = 0;
const collapsed = new Map([[separated,twoRuns],[reversed,pair],[reversedMutex,mutex]]);
for (const source of [example, pair, contextual, duplicate, duplicateMutex, separated, reversed, reversedMutex, twoRuns]) {
  const bytes = await compile(source);
  const {lean,theorems} = await prepareProof({source,filename,bytes});
  const log = check(lean);
  proofDependencies(log, theorems);
  console.log(`${bytes.length} bytes\n${log.trim()}`);
  const prelude = lean.slice(0,lean.indexOf('theorem parsed :'));
  if (source !== pair) {
    const wrong = source === duplicate || source === duplicateMutex ? retainDuplicate(bytes)
      : collapsed.has(source) ? await compile(collapsed.get(source)) : null;
    if (wrong) {
      check(`${prelude}
example : [${[...wrong]}] = moduleBytes program code := by decide
end GFB30Safety
`,1);
      failures++;
    }
    continue;
  }
  const wrong = await mismatches();
  const reversedSource = pair.replace('pump => valve', 'valve => pump');
  const forbidden = ['adapt','enum','Number','median','__gf_x','_x','A'.repeat(25)];
  const negative = `${prelude}
example : [${[...Buffer.from(reversedSource)]}] = document program := by decide
example : valid { program with outputs := [ascii "parameter", ascii "valve"] } = true := by decide
${forbidden.map(s => `example : validName [${[...Buffer.from(s)]}] = true := by decide`).join('\n')}
${wrong.map(b => `example : [${[...b]}] = moduleBytes program code := by decide`).join('\n')}
-- A changed expression witness cannot rescue a matching changed module.
example : targetStep program (code.set 0 ((code.headD []).set 7 3)) (.high,.low,.low) =
    some (sourceStep program (.high,.low,.low)) := by decide
example : safeScan program ⟨[true,false],[true,false]⟩ = true := by decide
example : safeScan program ⟨[false,false],[true,true]⟩ = true := by decide
end GFB30Safety
`;
  check(negative,wrong.length + forbidden.length + 5);
  failures += wrong.length + forbidden.length + 5;
}
console.log(`kernel rejected ${failures} false claims`);

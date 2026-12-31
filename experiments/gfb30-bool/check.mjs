// Optional standalone kernel regression. Ordinary Node tests need no Lean installation.
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import {compileSource} from '../../tools/toolchain.mjs';
import {proofDependencies} from '../../tools/verification/proof.mjs';
import {prepareProof} from './bridge.mjs';

const filename = 'toggle.ghost.md';
const toggle = await readFile(new URL(filename, import.meta.url), 'utf8');
const programs = [
  toggle,
  toggle.replace('  input trigger: Bool;\n', '')
    .replace('if (trigger |> recover(false)) then !held else held', '!held')
    .replace("lamp <- held';", "lamp <- held && !held' || false;"),
  toggle.replace('# Latching request', '# 요청').replace('= false;', '= true;')
    .replace('recover(false)', 'recover(true)')
    .replace("lamp <- held';", "lamp <- (held && !held') || (trigger |> recover(false));"),
  toggle.replaceAll('trigger', 'x'.repeat(96)).replaceAll('held', 'import'),
];

function check(input, expectedFailures = 0) {
  const result = spawnSync('lean', ['--stdin'], {input, encoding: 'utf8', timeout: 180000});
  if (result.error) throw result.error;
  const log = result.stdout + result.stderr;
  assert.equal(result.signal, null, log);
  assert.equal(result.status, expectedFailures ? 1 : 0, log);
  assert.doesNotMatch(log, /sorryAx|sorry'|timeout|heartbeat|recursion depth|unknown identifier/i);
  assert.equal((log.match(/error:/g) ?? []).length, expectedFailures, log);
  if (expectedFailures) assert.equal((log.match(/is false/g) ?? []).length, expectedFailures, log);
  return log;
}

for (const [index, source] of programs.entries()) {
  const {bytes} = await compileSource(source, {filename});
  const {lean, theorems} = await prepareProof({source, filename, bytes});
  const log = check(lean);
  proofDependencies(log, theorems);
  console.log(`program ${index + 1}: ${bytes.length} bytes\n${log.trim()}`);
  if (!index) {
    const corrupt = [...bytes];
    corrupt[6] = 1;
    const wrongSource = source.replace('= false;', '= true;');
    const negative = lean.slice(0, lean.indexOf('theorem parsed :')) + `
example : readSource [${[...Buffer.from(wrongSource)]}] = some program := by decide
example : load [${corrupt}] = some target := by decide
example : { target with request := [4,0,0] } = expected program := by decide
example : targetStep { target with request := [4,0,0] } false (.healthy true, false) =
    some (sourceStep program false (.healthy true, false)) := by decide
end GFB30Bool
`;
    check(negative, 4);
    console.log('kernel rejected changed source, flags, certificate and candidate read');
    // Use length-preserving substitutions in actual compiled modules. Test each
    // reader on its own so that a later equality cannot mask a permissive reader.
    const rejected = [];
    for (const [slot, bad] of [['Toggle','timer'], ['trigger','timer'], ['held','timer'],
      ['lamp','timer'], ['trigger','and'], ['trigger','_'], ['trigger','x'.repeat(97)],
      ['held','parameter'], ['lamp','resource_policy']]) {
      const good = 'Z'.repeat(bad.length);
      const legal = source.replaceAll(slot, good);
      const {bytes: valid} = await compileSource(legal, {filename});
      const invalid = Buffer.from(Buffer.from(valid).toString('latin1').replaceAll(good, bad), 'latin1');
      assert.notDeepEqual(invalid, Buffer.from(valid));
      rejected.push(`example : readSource [${[...Buffer.from(legal.replaceAll(good, bad))]}] = none := by decide`,
        `example : load [${[...invalid]}] = none := by decide`);
    }
    check(lean.slice(0, lean.indexOf('def original :')) + rejected.join('\n') + '\nend GFB30Bool\n');
    console.log(`kernel checked ${rejected.length} independent name rejections`);
  }
}

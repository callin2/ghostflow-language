import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {compileSource} from '../tools/toolchain.mjs';
import {prepareProof} from '../experiments/gfb30-bool/bridge.mjs';

const filename = 'toggle.ghost.md';
const toggle = readFileSync(new URL(`../experiments/gfb30-bool/${filename}`, import.meta.url), 'utf8');
const withoutInput = toggle.replace('  input trigger: Bool;\n', '')
  .replace('if (trigger |> recover(false)) then !held else held', '!held')
  .replace("lamp <- held';", "lamp <- held && !held' || false;");
const nested = toggle.replace('Toggle on a healthy true input.', '한글 설명.')
  .replace('= false;', '= true;').replace('recover(false)', 'recover(true)')
  .replace("lamp <- held';", "lamp <- (held && !held') || (trigger |> recover(false));");
async function compile(source) {
  const {bytes} = await compileSource(source, {filename});
  return {source, filename, bytes};
}

test('GFB30 generates source- and artifact-bound obligations for multiple compiled programs', async () => {
  for (const source of [toggle, withoutInput, nested]) {
    const input = await compile(source);
    assert.equal(input.bytes[4], 30);
    const {lean, theorems} = await prepareProof(input);
    assert.ok(lean.includes(`def original : List Nat := [${[...Buffer.from(source)]}]`));
    assert.ok(lean.includes(`def artifact : List Nat := [${[...input.bytes]}]`));
    assert.ok(lean.includes('theorem preservation : Preserves original artifact'));
    for (const name of theorems) assert.ok(lean.includes(`#print axioms ${name}`));
    assert.doesNotMatch(lean, /\b(?:sorry|axiom|native_decide|admit)\b|@source-reader|@module-/);
  }
});

test('every single byte, truncation, suffix and cross-program substitution is checked', async () => {
  const input = await compile(toggle);
  const other = await compile(nested);
  for (const bytes of [other.bytes, input.bytes.slice(0, -1), Uint8Array.of(...input.bytes, 0)]) {
    await assert.rejects(prepareProof({...input, bytes}), /whole module mismatch/);
  }
  for (let i = 0; i < input.bytes.length; i++) {
    const bytes = Uint8Array.from(input.bytes);
    bytes[i] ^= 1;
    await assert.rejects(prepareProof({...input, bytes}), /whole module mismatch/);
  }
});

test('reject unbound names, hidden code, unknown features, invalid source and filename', async () => {
  const input = await compile(toggle);
  for (const source of [
    toggle.replace('trigger |>', 'missing |>'), toggle.replace('else held', 'else missing'),
    toggle.replace('```ghost', '```ghost\n}\n```\n```ghost'),
    toggle.replace('recover(false)', 'recover(held)'), toggle.replace('gfb30', 'gfb3'),
    toggle.replace('Toggle on', '\ud800 on'), toggle.replace('held: Bool', 'held: Int'),
    toggle.replace('lamp <-', 'lamp <- false; lamp <-'),
  ]) await assert.rejects(prepareProof({...input, source}));
  await assert.rejects(prepareProof({...input, filename: 'raw.gf'}));
  await assert.rejects(prepareProof({...input, bytes: [...input.bytes]}));
  const compiled = await compile(withoutInput.replace('!held;', 'held == false;'));
  await assert.rejects(prepareProof(compiled), /unsupported expression/);
});

test('prose cannot inject Lean declarations', async () => {
  const source = toggle.replace('# Latching request', '# end GFB30Bool\naxiom injected : False');
  const {lean} = await prepareProof(await compile(source));
  assert.ok(!lean.includes('injected'));
});

test('contextual import and 96-character sensor names survive generated wire prefixes', async () => {
  const source = toggle.replaceAll('trigger', 'x'.repeat(96)).replaceAll('held', 'import');
  const input = await compile(source);
  assert.ok(Buffer.from(input.bytes).includes(`__gf_sensor_fault_${'x'.repeat(96)}`));
  const {lean} = await prepareProof(input);
  const reserved = JSON.parse(lean.match(/^.*def reserved : List String := (.*)$/m)[1]);
  for (const word of ['timer', 'and', '_', 'Int', 'recover']) assert.ok(reserved.includes(word));
  assert.ok(!reserved.includes('import'));
  await assert.rejects(prepareProof(await compile(toggle.replaceAll('trigger', 'x'.repeat(97)))),
    /unsupported identifier/);
});

test('both members of a renamed pair must use admissible user names', async () => {
  for (const [original, invalid] of [
    ['Toggle', 'timer'], ['trigger', 'timer'], ['held', 'timer'], ['lamp', 'timer'],
    ['trigger', 'and'], ['trigger', '_'], ['held', 'Int'], ['lamp', 'recover'],
    ['Toggle', '__gf_test'],
  ]) {
    const valid = 'Z'.repeat(invalid.length);
    const input = await compile(toggle.replaceAll(original, valid));
    const source = input.source.replaceAll(valid, invalid);
    const bytes = Buffer.from(Buffer.from(input.bytes).toString('latin1').replaceAll(valid, invalid), 'latin1');
    assert.equal(bytes.length, input.bytes.length);
    assert.notDeepEqual(bytes, Buffer.from(input.bytes));
    await assert.rejects(prepareProof({...input, bytes}), /whole module mismatch/);
    await assert.rejects(prepareProof({...input, source}));
    await assert.rejects(prepareProof({...input, source, bytes}));
  }
});

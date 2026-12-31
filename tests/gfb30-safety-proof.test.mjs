import assert from 'node:assert/strict';
import test from 'node:test';
import {example, prepareProof} from '../experiments/gfb30-safety/bridge.mjs';
import {chain, compile, contextual, duplicate, duplicateMutex, filename, mismatches,
  mutex, pair, retainDuplicate, reversed, reversedMutex, separated, twoRuns} from '../experiments/gfb30-safety/controls.mjs';

test('GFB30 safety: complete source, module and finite-history statement', async () => {
  for (const source of [pair, mutex, chain, example, example.replace('}\n', '  require gate => valve;\n}\n')]) {
    const bytes = await compile(source);
    const {lean,theorems} = await prepareProof({source,filename,bytes});
    assert.ok(lean.includes(`def original : Bytes := [${[...Buffer.from(source)]}]`));
    assert.ok(lean.includes(`def artifact : Bytes := [${[...bytes]}]`));
    assert.match(lean, /Preserves original artifact program code/);
    assert.doesNotMatch(lean, /sorry|native_decide|\baxiom\b|Interlock|pump/);
    for (const name of theorems) assert.ok(lean.includes(`#print axioms ${name}`));
  }
});

test('GFB30 safety: only exact adjacent ordered duplicates share an encoded rule', async () => {
  for (const [source,single] of [[duplicate,pair],[duplicateMutex,mutex]]) {
    const bytes = await compile(source);
    assert.equal(bytes.length,369);
    assert.deepEqual(bytes,await compile(single));
    const {lean} = await prepareProof({source,filename,bytes});
    assert.ok(lean.includes(`def original : Bytes := [${[...Buffer.from(source)]}]`));
    const retained = retainDuplicate(bytes);
    assert.equal(retained.length,385);
    await assert.rejects(prepareProof({source,filename,bytes:retained}), /whole module mismatch/);
    const line = single.split('\n').find(s => s.startsWith('  require ')) + '\n';
    const run = n => single.replace(line,line.repeat(n));
    assert.deepEqual(await compile(run(4)),bytes);
    await prepareProof({source:run(4),filename,bytes});
    await assert.rejects(prepareProof({source:run(5),filename,bytes}), /constraint count/);
  }
  for (const [source,count,wrong] of [
    [separated,3,twoRuns], [reversed,2,pair], [reversedMutex,2,mutex], [twoRuns,2,pair],
  ]) {
    const bytes = await compile(source);
    assert.equal(bytes.length,353 + count*16);
    await prepareProof({source,filename,bytes});
    await assert.rejects(prepareProof({source,filename,bytes:await compile(wrong)}), /whole module mismatch/);
  }
});

test('GFB30 safety: contextual names and stricter profile bounds under Reference §1.3', async () => {
  for (const source of [contextual, pair.replaceAll('start','import'), pair.replace('Guard','A'.repeat(24))]) {
    await prepareProof({source,filename,bytes:await compile(source)});
  }
  const bytes = await compile(pair);
  for (const name of ['adapt','enum','Number','Temperature','median','recover','__gf_x','_','_x','A'.repeat(25)]) {
    for (const id of ['Guard','start','pump']) {
      await assert.rejects(prepareProof({source:pair.replaceAll(id,name),filename,bytes}), /identifier/);
    }
  }
});

test('GFB30 safety: reject dropped, reversed, redirected, renamed and partial modules', async () => {
  const reject = (source,bytes) => assert.rejects(prepareProof({source,filename,bytes}), /GFB30 safety/);
  for (const bytes of await mismatches()) await reject(pair,bytes);
  await reject(example,await compile(chain));
  const bytes = await compile(pair);
  for (const source of [
    pair.replace('  require pump => valve;\n',''),
    pair.replace('pump => valve','valve => pump'),
    pair.replace('pump => valve','pump => pump'),
    pair.replace('start |>','permit |>'),
    pair.replace('false','true'),
    pair.replaceAll('valve','pump'),
    pair.replace('Guard','Guard\n#eval 1'),
    pair + '```ghost\n```\n',
  ]) await reject(source,bytes);
  for (let i = 0; i < bytes.length; i++) {
    const corrupt = Uint8Array.from(bytes);
    corrupt[i] ^= 1;
    await reject(pair,corrupt);
  }
});

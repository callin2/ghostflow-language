import test from 'node:test';
import assert from 'node:assert/strict';
import { compileSource } from '../tools/toolchain.mjs';
import { example, prepareProof } from '../experiments/gfb30-irrigation/bridge.mjs';

const filename = 'pump.ghost.md';
async function input(source = example) {
  const { bytes } = await compileSource(source, { filename });
  return { source, bytes, filename };
}
const variant = (l, h) => example.replace(/30%|45%/g, x => `${x === '30%' ? l : h}%`);
const pairs = [[30,45], [28,45], [1,15], [15,16], [45,100]];

test('accept exact canonical documents and corresponding full GFB30', async () => {
  for (const [l,h] of pairs) {
    const data = await input(variant(l,h));
    const { lean, theorems, scope } = await prepareProof(data);
    assert.ok(lean.includes(JSON.stringify(Array.from(data.bytes))));
    assert.ok(lean.includes(JSON.stringify(Array.from(Buffer.from(data.source)))));
    assert.ok(scope.includes(`${l}/${h}`));
    assert.ok(theorems.includes('Pump.oneStep'));
    assert.doesNotMatch(lean, /\b(sorry|native_decide|axiom)\b/);
  }
});

test('reject wrong text, operators, bounds, injected commands and stale artifacts', async () => {
  const data = await input();
  for (const source of [example + '\n#eval 0', example.replace('v <', 'v <='),
    example.replace('w >', 'w >='), example.replace('30%', '28%'),
    variant(0,1), variant(45,45), variant(46,45), variant(30,101), variant(28,45)]) {
    await assert.rejects(prepareProof({ ...data, source }));
  }
  await assert.rejects(prepareProof({ ...data, filename: 'pump.gfb' }));
  const mutant = await input(example.replace('v <', 'v <='));
  await assert.rejects(prepareProof(mutant));
  await assert.rejects(prepareProof({ ...data, bytes: mutant.bytes }));
});

test('reject mutations at every byte offset, truncation and trailing data', async () => {
  const data = await input();
  for (let i = 0; i < data.bytes.length; i++) {
    const bytes = Uint8Array.from(data.bytes);
    bytes[i] ^= 1;
    await assert.rejects(prepareProof({ ...data, bytes }), /GFB30/);
  }
  for (const bytes of [data.bytes.slice(0,-1), Uint8Array.from([...data.bytes,0])]) {
    await assert.rejects(prepareProof({ ...data, bytes }), /GFB30/);
  }
});

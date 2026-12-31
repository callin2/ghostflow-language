import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { compileSource } from '../../tools/toolchain.mjs';
import { proofDependencies } from '../../tools/verification/proof.mjs';
import { example, prepareProof } from './bridge.mjs';

async function input(source) {
  const filename = 'pump.ghost.md';
  const { bytes } = await compileSource(source, { filename });
  return prepareProof({ source, bytes, filename });
}

function check(lean, theorems, failure) {
  const { status, signal, stdout, stderr, error } = spawnSync('lean', ['-j1', '-s65536', '--stdin'], {
    input: lean, encoding: 'utf8', timeout: 120000,
  });
  assert.ifError(error);
  assert.equal(signal, null, stderr);
  if (failure) {
    assert.equal(status, 1, stdout + stderr);
    assert.doesNotMatch(stdout + stderr, /heartbeat|timeout|out of memory|unknown identifier|recursion depth/i);
    assert.match(stdout, failure);
  } else {
    assert.equal(status, 0, stdout + stderr);
    proofDependencies(stdout + stderr, theorems);
  }
}

const base = await input(example);
for (const [l, h] of [[30,45], [28,45], [1,15], [15,16], [45,100]]) {
  const { lean, theorems } = await input(example.replace(/30%|45%/g, x => `${x === '30%' ? l : h}%`));
  check(lean, theorems);
}
check(base.lean.replace('document : Bytes := [35', 'document : Bytes := [36'), null, /sourceAccepted.*sorryAx/);
check(base.lean.replace(',62,64,14,30,', ',62,64,15,30,'), null, /targetAccepted.*sorryAx/);
check(base.lean.replace('v.val < bits l then', 'v.val ≤ bits l then'), null, /oneStep.*sorryAx/);
console.log('GFB30 irrigation: 5 kernel passes, 3 targeted kernel rejections');

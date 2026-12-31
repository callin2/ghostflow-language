// CI and local evidence use the public prover, followed by a fresh recheck
// process with no compiler result or previous verification session in memory.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { digest, sha256 } from '../../tools/verification/common.mjs';
import { compileSource } from '../../tools/toolchain.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const cli = join(root, 'tools/ghostverify.mjs');
const { values } = parseArgs({ options: {
  lean: { type: 'string' }, 'evidence-dir': { type: 'string', default: 'build/gfb30-profiles' },
} });
const directory = resolve(values['evidence-dir']);
mkdirSync(directory, { recursive: true });
const env = { ...process.env };
if (values.lean) {
  const bin = realpathSync(values.lean);
  assert.equal(bin, join(dirname(bin), 'lean'), 'expected the Lean executable');
  env.PATH = [dirname(bin), env.PATH].join(delimiter);
}
function run(args, input, code = 0) {
  const r = spawnSync(process.execPath, args, { env, cwd: root, encoding: 'utf8', maxBuffer: 2 ** 21,
    timeout: 900000, input: input === undefined ? '' : JSON.stringify(input) });
  assert.ifError(r.error);
  assert.equal(r.signal, null);
  assert.equal(r.status, code, (r.stderr || r.stdout).slice(0, 2048));
  return r.stdout;
}
const save = (file, data) => writeFileSync(join(directory, file), data);
const suites = [
  ['bool', 5, 'GFB30Bool.preservation', 'check.mjs'],
  ['elapsed', 15, 'GFB30Elapsed.actualHistory', 'check-kernel.mjs'],
  ['irrigation', 11, 'Pump.anyFiniteTrace', 'check-kernel.mjs'],
  ['safety', 4, 'GFB30Safety.preservation', 'check-kernel.mjs'],
];
for (const [name, count, required, check] of suites) {
  const input = JSON.parse(run([cli, 'example', name]));
  const { filename, source } = input.program;
  const { bytes } = await compileSource(source, { filename });
  input.gfbBase64 = Buffer.from(bytes).toString('base64');
  const { certificate, ...receipt } = JSON.parse(run([cli, 'prove'], input));
  assert.equal(receipt.status, 'proved');
  assert.equal(receipt.target.profile, name);
  assert.equal(receipt.target.sourceDocumentSha256, sha256(source));
  assert.equal(receipt.target.bytecodeSha256, sha256(bytes));
  assert.equal(receipt.target.proofSha256, sha256(certificate.lean));
  assert.equal(receipt.certificateSha256, digest(certificate));
  assert.equal(receipt.kernel.obligations.length, count);
  assert.ok(receipt.kernel.obligations.some(o => o.theorem === required));
  const request = { format: 'GhostFlow/proof-recheck-v1', expected: receipt.target, certificate };
  const file = `${name}.recheck.json`;
  save(file, JSON.stringify(request));
  const rechecked = JSON.parse(run([cli, 'recheck', join(directory, file)]));
  assert.equal(receipt.compilerAdmission, 'compiled-and-matched');
  assert.equal(rechecked.compilerAdmission, 'not-repeated');
  assert.deepEqual(rechecked, { ...receipt, compilerAdmission: 'not-repeated' });
  save(`${name}.lean`, certificate.lean);
  save(`${name}.receipt.json`, JSON.stringify(receipt, null, 2));
  save(`${name}.rechecked.json`, JSON.stringify(rechecked, null, 2));
  const damaged = [
    { source: `${source} ` }, { gfbBase64: Buffer.from(bytes).subarray(0, -1).toString('base64') },
    { lean: `${certificate.lean}\n#eval 1\n` }, { theorems: certificate.theorems.slice(1) },
    { filename: 'other.ghost.md' }, { scope: 'unrestricted' },
    { policy: { ...certificate.policy, allowedAxioms: ['sorryAx'] } },
  ];
  for (const edit of damaged) {
    const changed = { ...certificate, ...edit };
    const refusal = JSON.parse(run([cli, 'recheck'], { ...request, certificate: changed }, 2));
    assert.equal(refusal.status, 'unknown');
    assert.equal(refusal.stage, 'binding');
  }
  const log = run([join(root, `experiments/gfb30-${name}`, check)]);
  save(`${name}.controls.log`, log);
  console.log(`${name}: ${count} obligations rechecked, ${damaged.length} corruptions refused; ${log.trim().split('\n').at(-1)}`);
}

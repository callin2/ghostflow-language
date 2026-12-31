import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { compileSource } from '../tools/toolchain.mjs';
import { example } from '../experiments/gfb30-irrigation/bridge.mjs';
import { example as timed } from '../experiments/gfb30-elapsed/example.mjs';
import { example as interlocked } from '../experiments/gfb30-safety/bridge.mjs';
import { proofDependencies, proveProgram, recheckProof } from '../tools/verification/proof.mjs';
import { sha256 } from '../tools/verification/common.mjs';
import { isAssignmentName, isProfileName, reservedNamesLean } from '../experiments/gfb30-profiles/identifiers.mjs';

const format = 'GhostFlow/proof-request-v1';
const filename = 'pump.ghost.md';
const request = { format, profile: 'irrigation', program: { filename, source: example } };
const absent = { lean: new URL('../build/nonexistent-lean-executable', import.meta.url).pathname };

test('profile identifiers include contextual words but exclude protected and generated names', () => {
  const words = JSON.parse(reservedNamesLean);
  assert.equal(new Set(words).size, words.length);
  for (const word of ['timer', '_', 'and', 'Int', 'Pressure', 'recover', 'OutputCompleted', 'ClockUnknown']) {
    assert.ok(words.includes(word));
  }
  for (const word of [...words, 'a'.repeat(97), '__gf_timer_since_age', '1input', 'x.y']) {
    assert.equal(isProfileName(word), false, word);
  }
  for (const word of ['import', 'from', 'when', 'sample', 'a'.repeat(96)]) assert.ok(isProfileName(word));
});

test('contextual declaration heads remain legal in inputs, but cannot start assignments', async () => {
  const elapsed = await import('../experiments/gfb30-elapsed/bridge.mjs');
  const safety = await import('../experiments/gfb30-safety/bridge.mjs');
  const compile = async source => (await compileSource(source, { filename })).bytes;
  for (const word of ['parameter', 'resource', 'resource_policy', 'account', 'objective', 'degraded', 'adapt_setting']) {
    assert.ok(isProfileName(word));
    assert.equal(isAssignmentName(word), false);
    for (const [profile, template, input, assignments] of [
      [elapsed, timed(), 'trigger', ['held', 'relay', 'ready']], [safety, interlocked, 'start', ['pump']],
    ]) {
      const valid = template.replaceAll(input, word);
      await profile.prepareProof({ source: valid, filename, bytes: await compile(valid) });
      for (const slot of assignments) {
        const good = 'Z'.repeat(word.length);
        const bytes = await compile(template.replaceAll(slot, good));
        const forged = Buffer.from(Buffer.from(bytes).toString('latin1').replaceAll(good, word), 'latin1');
        const source = template.replaceAll(slot, word);
        await assert.rejects(compile(source));
        await assert.rejects(profile.prepareProof({ source, filename, bytes: forged }), /invalid assignment name/);
      }
    }
  }
  assert.ok(isAssignmentName('import'));
});

test('kernel results require a complete, unique list of dependencies with no omitted obligations', () => {
  const theorems = ['Test.step', 'Test.history'];
  const log = "'Test.step' does not depend on any axioms\n'Test.history' depends on axioms: [propext, Quot.sound]\n";
  assert.deepEqual(proofDependencies(log, theorems).map(row => row.axioms), [[], ['propext', 'Quot.sound']]);
  for (const changed of [log + log, '', log.split('\n')[0], log.replace('Test.step', 'Test.other'),
    log.replace('Quot.sound', 'sorryAx'), log.replace('propext', 'arbitrary'), `${log}warning: test`]) {
    assert.throws(() => proofDependencies(changed, theorems), /kernel/);
  }
  assert.throws(() => proofDependencies('', []), /obligations/);
});

test('a missing kernel cannot pass an accepted profile or produce a certificate', async () => {
  const toggle = readFileSync(new URL('../experiments/gfb30-bool/toggle.ghost.md', import.meta.url), 'utf8');
  for (const [profile, source] of [['bool', toggle], ['elapsed', timed()], ['irrigation', example], ['safety', interlocked]]) {
    const result = await proveProgram({ format, profile, program: { filename, source } }, absent);
    assert.equal(result.status, 'unknown');
    assert.equal(result.stage, 'kernel');
    assert.match(result.diagnostic, /Lean 4.19.0/);
    assert.equal('certificate' in result, false);
  }
});

test('unsupported programs, mismatched artifacts, unknown profiles and extra executable arguments are never run', async () => {
  const compilation = await compileSource(example, { filename });
  const other = Buffer.from(compilation.bytes);
  other[other.length - 1] ^= 1;
  for (const changed of [
    { ...request, program: { filename, source: example.replace('    fault(_) => false;\n  };', '    fault(_) => run;\n  };') } },
    { ...request, profile: '../other' }, { ...request, gfbBase64: other.toString('base64') },
    { ...request, executable: 'never' }, { ...request, gfbBase64: 'not base64' },
  ]) {
    const result = await proveProgram(changed, absent);
    assert.equal(result.status, 'unknown');
    assert.notEqual(result.stage, 'kernel');
  }
});

test('recheck regenerates the proof before execution and rejects self-consistently rehashed foreign content', async () => {
  const compilation = await compileSource(example, { filename });
  const malicious = 'theorem notTheClaim : True := by trivial';
  const expected = { profile: 'irrigation', filename, sourceDocumentSha256: sha256(example),
    bytecodeSha256: sha256(compilation.bytes), proofSha256: sha256(malicious) };
  const certificate = { ...expected, format: 'GhostFlow/gfb30-certificate-v1', source: example,
    gfbBase64: compilation.bytes.toString('base64'), lean: malicious, theorems: ['Test.empty'], scope: 'everything' };
  const check = { format: 'GhostFlow/proof-recheck-v1', expected, certificate };
  const result = await recheckProof(check, absent);
  assert.equal(result.status, 'unknown');
  assert.equal(result.stage, 'binding');
  assert.match(result.diagnostic, /regeneration mismatch/);
  expected.bytecodeSha256 = '0'.repeat(64);
  assert.match((await recheckProof(check, absent)).diagnostic, /target mismatch/);
});

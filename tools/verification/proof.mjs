import { spawnSync } from 'node:child_process';
import { leanOutcomeMatches } from '../../experiments/lean-outcome.mjs';
import { compileSource } from '../toolchain.mjs';
import { assertControl, capture, digest, fail, hash, same, sha256, shape } from './common.mjs';

// Fixed modules only. Neither the proof request nor the certificate chooses
// a path, an executable, a tactic, a theorem statement or an axiom policy.
const profiles = new Map([
  ['bool', () => import('../../experiments/gfb30-bool/bridge.mjs')],
  ['elapsed', () => import('../../experiments/gfb30-elapsed/bridge.mjs')],
  ['irrigation', () => import('../../experiments/gfb30-irrigation/bridge.mjs')],
  ['safety', () => import('../../experiments/gfb30-safety/bridge.mjs')],
]);
// This list is intentionally independent of the bridges and #print output.
// A missing final theorem must not silently shrink the checked proposition.
const names = (ns, text) => text.split(' ').map(name => `${ns}.${name}`);
const obligations = {
  bool: names('GFB30Bool', 'parsed loaded encoding stepAgreement preservation'),
  elapsed: names('GFB30Elapsed', 'readsOriginal readsArtifact binding representable scaled_exact nearest_exact subtraction compare_scaled predicate_correct deadline step_correct scan_bounds history actualStep actualHistory'),
  irrigation: names('Pump', 'sourceAccepted targetAccepted ordered oneStep anyFiniteTrace levelFault soilFault empty start hold stop'),
  safety: names('GFB30Safety', 'parsed loaded stepAgreement preservation'),
};
const allowed = new Set(['propext', 'Quot.sound', 'Classical.choice']);
const policy = { leanVersion: '4.19.0', commit: '6caaee842e94', allowedAxioms: [...allowed] };
const versionPattern = /^Lean \(version 4\.19\.0, [^,\n]+, commit 6caaee842e94, Release\)$/;
const theoremName = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)+$/;
const limits = { maxBuffer: 1024 * 1024, encoding: 'utf8', timeout: 180000, killSignal: 'SIGKILL' };

function checkSource(source, filename) {
  if (typeof source !== 'string' || Buffer.byteLength(source) > 4096 || Buffer.from(source).toString() !== source ||
    typeof filename !== 'string' || !/^.+\.ghost\.md$/u.test(filename) || filename.includes('\0')) {
    fail('proof', 'expected a bounded canonical .ghost.md document');
  }
}

export function proofDependencies(log, theorems) {
  const remaining = new Set(theorems);
  if (!remaining.size || remaining.size !== theorems.length || theorems.some(t => !theoremName.test(t))) {
    fail('kernel', 'invalid proof obligations');
  }
  const dependencies = [];
  for (const line of log.trim().split(/\r?\n/u)) {
    const found = /^'([^']+)' (?:does not depend on any axioms|depends on axioms: \[([^\]]+)\])$/u.exec(line);
    if (!found || !remaining.delete(found[1])) fail('kernel', `unexpected diagnostic: ${line.slice(0, 256)}`);
    const axioms = found[2] ? found[2].split(', ') : [];
    if (axioms.some(name => !allowed.has(name))) fail('kernel', 'unapproved dependency');
    dependencies.push({ theorem: found[1], axioms });
  }
  if (remaining.size) fail('kernel', 'missing proof obligations');
  return dependencies;
}

function kernel(prepared, executable) {
  const version = spawnSync(executable, ['--version'], { ...limits, timeout: 15000 });
  if (version.error || version.status !== 0 || !versionPattern.test(version.stdout.trim())) {
    fail('kernel', 'requires official Lean 4.19.0 (6caaee842e94)');
  }
  const result = spawnSync(executable, ['-j1', '-s65536', '--stdin'], { ...limits, input: prepared.lean });
  const log = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  if (!leanOutcomeMatches(result, log, true)) {
    fail('kernel', `proof failed: ${result.error?.message ?? result.signal ?? log.slice(0, 512)}`);
  }
  return { version: version.stdout.trim(), obligations: proofDependencies(log, prepared.theorems) };
}

async function generate(profile, source, filename, bytes) {
  checkSource(source, filename);
  if (!profiles.has(profile)) fail('profile', 'unsupported proof profile');
  const { prepareProof } = await profiles.get(profile)();
  const { lean, scope, theorems } = await prepareProof({ source, filename, bytes });
  if (!same(theorems, obligations[profile])) fail('proof', 'required theorem list mismatch');
  if (typeof lean !== 'string' || !lean.length || Buffer.byteLength(lean) > 1024 * 1024 ||
      /\b(?:sorry|admit|sorryAx|axiom|native_decide|unsafe)\b/u.test(lean)) {
    fail('proof', 'unsupported proof source');
  }
  return {
    format: 'GhostFlow/gfb30-certificate-v1', profile, filename, source,
    sourceDocumentSha256: sha256(source), bytecodeSha256: sha256(bytes), gfbBase64: Buffer.from(bytes).toString('base64'),
    proofSha256: sha256(lean), policy: structuredClone(policy), lean, scope, theorems,
  };
}

function decode(text) {
  if (typeof text !== 'string' || !text.length || text.length > 65536) fail('gfbBase64', 'expected bounded GFB bytes');
  const bytes = Buffer.from(text, 'base64');
  if (bytes.toString('base64') !== text || bytes.length < 6 || !bytes.subarray(0, 6).equals(Buffer.from('GFB1\x1e\0'))) {
    fail('gfbBase64', 'expected canonical base64 of GFB30 bytes');
  }
  return bytes;
}

function receipt(certificate, executable, compilerAdmission) {
  const { profile, filename, sourceDocumentSha256, bytecodeSha256, proofSha256, scope } = certificate;
  return { format: 'GhostFlow/proof-result-v1', status: 'proved', method: 'lean-kernel',
    physicalEffects: false, compilerAdmission, scope,
    target: { profile, filename, sourceDocumentSha256, bytecodeSha256, proofSha256 },
    certificateSha256: digest(certificate), kernel: kernel(certificate, executable) };
}

function unknown(stage, error) {
  return { format: 'GhostFlow/proof-result-v1', physicalEffects: false, method: 'lean-kernel',
    status: 'unknown', stage, diagnostic: String(error.message).slice(0, 1024) };
}

export async function proveProgram(input, { lean = 'lean' } = {}) {
  let stage = 'admission';
  try {
    const request = capture(input);
    shape(request, 'request', ['format', 'profile', 'program'], ['gfbBase64']);
    if (request.format !== 'GhostFlow/proof-request-v1') fail('format', 'unsupported proof request');
    shape(request.program, 'program', ['filename', 'source']);
    const { filename, source } = request.program;
    checkSource(source, filename);
    const compilation = await compileSource(source, { filename });
    assertControl(compilation);
    if ('gfbBase64' in request && !decode(request.gfbBase64).equals(compilation.bytes)) {
      fail('gfbBase64', 'not the artifact of this source');
    }
    stage = 'translation';
    const certificate = await generate(request.profile, source, filename, compilation.bytes);
    stage = 'kernel';
    const result = receipt(certificate, lean, 'compiled-and-matched');
    return { ...result, certificate };
  } catch (error) { return unknown(stage, error); }
}

// This path does not call compileSource, and never executes a caller's Lean
// file. Rebuild the entire proof from the checked-in profile and compare it
// before invoking the kernel. The caller pins the intended subject separately.
export async function recheckProof(input, { lean = 'lean' } = {}) {
  let stage = 'binding';
  try {
    const { format, expected, certificate, ...extra } = capture(input);
    shape(extra, 'request', []);
    if (format !== 'GhostFlow/proof-recheck-v1') fail('format', 'unsupported recheck request');
    shape(expected, 'expected', ['profile', 'filename', 'sourceDocumentSha256', 'bytecodeSha256', 'proofSha256']);
    for (const field of ['sourceDocumentSha256', 'bytecodeSha256', 'proofSha256']) hash(expected[field], field);
    for (const [key, value] of Object.entries(expected)) if (certificate?.[key] !== value) fail(key, 'target mismatch');
    const { profile, source, filename, gfbBase64 } = certificate;
    const regenerated = await generate(profile, source, filename, decode(gfbBase64));
    if (!same(regenerated, certificate)) fail('certificate', 'regeneration mismatch');
    stage = 'kernel';
    return receipt(regenerated, lean, 'not-repeated');
  } catch (error) { return unknown(stage, error); }
}

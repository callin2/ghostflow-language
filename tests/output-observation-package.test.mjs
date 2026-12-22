import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalJson } from '../tools/canonical-json.mjs';
import { readFileSync } from 'node:fs';
import { verifyPortablePackage } from '../tools/portable-package.mjs';

const encoder = new TextEncoder();
const digest = async bytes => Buffer.from(await crypto.subtle.digest('SHA-256', bytes)).toString('hex');
const privateKey = await crypto.subtle.importKey('jwk', { kty: 'OKP', crv: 'Ed25519', x: Buffer.from('d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a','hex').toString('base64url'), d: Buffer.from('9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60','hex').toString('base64url') }, 'Ed25519', false, ['sign']);
  const publicKey = await crypto.subtle.importKey('raw', Buffer.from('d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a','hex'), 'Ed25519', false, ['verify']);
const key = { publicKey, privateKey };
const identity = {
  compilerRevision: 'observation-test', runtimeSemantics: 'GhostFlow/runtime-semantics-v1',
  runtimeAbi: 'GhostFlow/framed-scan-abi-v1', bindingRevision: 'test-binding',
  requiredCapabilities: ['alarm', 'pump'].map(name => ({ kind: 'actuator', name, type: 'bool' })),
};
const packageValue = JSON.parse(readFileSync(new URL('./fixtures/history/output-observation-v22.json', import.meta.url), 'utf8'));
function options(verifyBytecode = () => true) {
  return {
    trustedKeys: [{ keyId: 'test', publicKey: key.publicKey }],
    revokedKeyIds: [],
    expectedCompilerRevision: identity.compilerRevision,
    supportedRuntimeSemantics: [identity.runtimeSemantics], supportedRuntimeAbis: [identity.runtimeAbi],
    supportedManifestFormats: ['GhostFlow/control-v22', 'GhostFlow/control-v1'],
    availableCapabilities: identity.requiredCapabilities, expectedBindingRevision: identity.bindingRevision,
    verifyBytecode,
  };
}
async function tamperManifest(change) {
  const candidate = structuredClone(packageValue);
  const manifest = JSON.parse(Buffer.from(candidate.payload.manifest.contentBase64, 'base64'));
  change(manifest);
  candidate.payload.manifest.format = manifest.format;
  const bytes = encoder.encode(canonicalJson(manifest));
  candidate.payload.manifest.sha256 = await digest(bytes);
  candidate.payload.manifest.contentBase64 = Buffer.from(bytes).toString('base64');
  const payload = encoder.encode(canonicalJson(candidate.payload));
  candidate.payloadSha256 = await digest(payload);
  candidate.signatures[0].signatureBase64 = Buffer.from(await crypto.subtle.sign('Ed25519', key.privateKey, payload)).toString('base64');
  return candidate;
}

test('output observation packages require explicit host admission and preserve scalar bytecode', async () => {
  let accepted = 0;
  const verified = await verifyPortablePackage(packageValue, options(() => { accepted++; return true; }));
  assert.equal(accepted, 1);
  assert.equal(verified.manifest.format, 'GhostFlow/control-v22');
  assert.ok([1, 2, 3, 4].includes(Number(packageValue.payload.bytecode.version)));
  assert.ok(!identity.requiredCapabilities.some(capability => capability.name.startsWith('__gf_output_')));
  await assert.rejects(verifyPortablePackage(packageValue, { ...options(), supportedManifestFormats: ['GhostFlow/control-v1'] }), { code: 'unsupported-manifest-format' });
});

test('resigned output observation substitutions and manifest downgrades fail before target admission', async () => {
  const changes = [
    manifest => { delete manifest.outputObservations; },
    manifest => { manifest.outputObservations = []; },
    manifest => { manifest.outputObservations.push({ ...manifest.outputObservations[0] }); },
    manifest => { manifest.outputObservations[0].extra = true; },
    manifest => { manifest.outputObservations[0].faultInput = 'forged'; },
    manifest => { manifest.outputObservations[0].output = 'missing'; },
    manifest => { manifest.inputs.push({ name: '__gf_output_pump_status', type: 'Number' }); },
    manifest => { manifest.format = 'GhostFlow/control-v1'; delete manifest.outputObservations; },
    manifest => {
      const descriptor = manifest.outputObservations[0];
      descriptor.output = 'alarm';
      for (const role of ['status', 'health', 'completion', 'fault']) descriptor[`${role}Input`] = `__gf_output_alarm_${role}`;
    },
  ];
  for (const change of changes) {
    let loaded = false;
    const candidate = await tamperManifest(change);
    await assert.rejects(verifyPortablePackage(candidate, options(() => { loaded = true; return true; })), error => ['manifest-mismatch', 'source-map-mismatch', 'unknown-or-missing-field'].includes(error.code));
    assert.equal(loaded, false);
  }
});

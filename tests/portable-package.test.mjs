import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { canonicalJson } from '../tools/canonical-json.mjs';
import {
  buildPortablePackage,
  PortablePackageError,
  serializePortablePackage,
  verifyPortablePackage,
} from '../tools/portable-package.mjs';
import { compileSource } from '../tools/toolchain.mjs';
import { GhostFlowRuntime } from '../runtimes/wasm/ghostflow-runtime.mjs';
import { moduleFingerprint } from '../tools/source-trace.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const nativePath = path.join(root, 'target/release/examples/run' + (process.platform === 'win32' ? '.exe' : ''));
const wasmPath = path.join(root, 'target/wasm32-unknown-unknown/release/ghostflow_wasm.wasm');
const encoder = new TextEncoder();
test('package fixture migration preserves the independently pinned pre-input source revision', () => {
  const bytes = fs.readFileSync(path.join(root, 'tests/fixtures/history/package-before-input-531.json'));
  assert.equal(createHash('sha256').update(bytes).digest('hex'), 'c55172cf43cc258a0a4b6441b9ad780f9adc6cd04d12f67e88c6feeeabe42d2b');
  const snapshot = JSON.parse(bytes);
  assert.equal(snapshot.revision, '76501ff238694fe0e2979bc4f5b05366fc739426');
  assert.equal(snapshot.sources.length, 3);
  for (const source of snapshot.sources) assert.equal(createHash('sha256').update(source.text).digest('hex'), source.sha256);
});
const identity = Object.freeze({
  compilerRevision: 'c0bef0e',
  runtimeSemantics: 'GhostFlow/runtime-semantics-v1',
  runtimeAbi: 'GhostFlow/framed-scan-abi-v1',
  requiredCapabilities: [
    { kind: 'actuator', name: 'pump', type: 'bool' },
    { kind: 'actuator', name: 'valve', type: 'bool' },
    { kind: 'sensor', name: 'start', type: 'bool' },
    { kind: 'sensor', name: 'stop', type: 'bool' },
  ],
  bindingRevision: 'virtual-two-output-v1',
});

function hexBytes(value) {
  return Uint8Array.from(value.match(/../g), byte => Number.parseInt(byte, 16));
}

function concat(...parts) {
  const bytes = new Uint8Array(parts.reduce((size, part) => size + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  return bytes;
}

async function testKey(keyId, seedHex, publicHex) {
  // RFC 8032 seeds/public keys wrapped in the minimal PKCS#8/SPKI DER prefixes.
  const privateDer = concat(hexBytes('302e020100300506032b657004220420'), hexBytes(seedHex));
  const publicDer = concat(hexBytes('302a300506032b6570032100'), hexBytes(publicHex));
  return {
    keyId,
    privateKey: await crypto.subtle.importKey('pkcs8', privateDer, 'Ed25519', false, ['sign']),
    publicKey: await crypto.subtle.importKey('spki', publicDer, 'Ed25519', false, ['verify']),
  };
}

const currentKeyPromise = testKey(
  'test-current-2026',
  '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60',
  'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a',
);
const nextKeyPromise = testKey(
  'test-next-2027',
  '4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb',
  '3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c',
);

async function fixture({ prefix = '' } = {}) {
  const source = prefix + '<!-- ghostflow:gfb30 -->\n' + fs.readFileSync(path.join(root, 'examples/tutorial/01-latch.ghost.md'), 'utf8');
  const compilation = await compileSource(source, { filename: '01-latch.ghost.md' });
  const current = await currentKeyPromise;
  const packageValue = await buildPortablePackage(source, {...identity, runtimeAbi:'GhostFlow/unified-scan-v1'}, {
    signers: [{ keyId: current.keyId, privateKey: current.privateKey }],
    filename: '01-latch.ghost.md',
  });
  return { compilation, current, packageValue };
}

test('GFB30 source-only issuance preserves the submitted lamp and rejects compiled input', async () => {
  const source = '<!-- ghostflow:gfb30 -->\n```ghost\ncontrol Lamp { input DI1: Bool; output RO1: Bool; RO1 <- DI1 |> recover(false); }\n```\n';
  const filename = 'lamp.ghost.md';
  const key = await currentKeyPromise;
  const options = {filename, signers:[{keyId:key.keyId, privateKey:key.privateKey}], onDiagnostic() {}};
  const target = {...identity, runtimeAbi:'GhostFlow/unified-scan-v1', requiredCapabilities:[]};
  const compiled = await compileSource(source, {filename});
  const saved = JSON.parse(serializePortablePackage(await buildPortablePackage(source, target, options)));
  assert.equal(Buffer.from(saved.payload.source.contentBase64, 'base64').toString('utf8'), source);
  assert.deepEqual(Buffer.from(saved.payload.bytecode.contentBase64, 'base64'), Buffer.from(compiled.bytes));
  assert.equal(await crypto.subtle.verify('Ed25519', key.publicKey,
    Buffer.from(saved.signatures[0].signatureBase64, 'base64'), encoder.encode(canonicalJson(saved.payload))), true);
  await assert.rejects(buildPortablePackage(compiled, target, options), {code:'invalid-source'});
});

test('fresh packaging with compact hardware bindings requires the pinned profile on both passes', async () => {
  const source = ['---', 'profile: test-board@1', 'bindings:', '  lamp: board.RO1', '---',
    '<!-- ghostflow:gfb30 -->', '```ghost', 'control Lighting { output lamp: Bool; lamp <- false; }', '```', ''].join('\n');
  const definition = { kind:'board', connections:{}, defaults:{}, channels:{RO1:{role:'output', type:'Bool'}} };
  const profile = {ref:'test-board@1', definition, sha256:await digestHex(encoder.encode(canonicalJson(definition)))};
  const key = await currentKeyPromise;
  const options = {filename:'profile.ghost.md', signers:[{keyId:key.keyId, privateKey:key.privateKey}]};
  const target = {...identity, runtimeAbi:'GhostFlow/unified-scan-v1', requiredCapabilities:[{kind:'actuator',name:'lamp',type:'bool'}]};
  const hardwareProfiles = [profile];
  const admitted = await compileSource(source, {...options, hardwareProfiles});
  await assert.rejects(buildPortablePackage(source, target, options), /supply hardwareProfiles/);
  await assert.rejects(buildPortablePackage(source, target, {...options, hardwareProfiles:[{...profile, sha256:'0'.repeat(64)}]}), /digest|SHA-256/);
  const issued = await buildPortablePackage(source, manifest => {
    assert.deepEqual(manifest, admitted.manifest);
    return target;
  }, {...options, hardwareProfiles});
  const verify = {...verifierOptions(key), availableCapabilities:target.requiredCapabilities};
  await assert.rejects(verifyPortablePackage(issued, verify), {code:'source-map-mismatch'});
  const reopened = await verifyPortablePackage(issued, {...verify, hardwareProfiles});
  assert.equal(reopened.source.text, source);
  assert.deepEqual(Buffer.from(reopened.bytecode.copy()), Buffer.from(admitted.bytes));
});

test('a signed package reopens a canonical UTF-8 source with its leading BOM intact', async () => {
  const { compilation, current, packageValue } = await fixture({ prefix: '\ufeff' });
  assert.equal(compilation.sourceDocument.text.codePointAt(0), 0xfeff);
  const verified = await verifyPortablePackage(packageValue, verifierOptions(current));
  assert.equal(verified.source.text, compilation.sourceDocument.text);
  assert.equal(verified.source.sha256, compilation.sourceDocument.sha256);
  assert.equal(createHash('sha256').update(verified.source.text).digest('hex'), verified.source.sha256);
});

function verifierOptions(current, verifyBytecode = async () => true) {
  return {
    trustedKeys: [{ keyId: current.keyId, publicKey: current.publicKey }],
    revokedKeyIds: [],
    expectedCompilerRevision: identity.compilerRevision,
    supportedRuntimeSemantics: [identity.runtimeSemantics],
    supportedRuntimeAbis: [identity.runtimeAbi, 'GhostFlow/unified-scan-v1'],
    supportedManifestFormats: ['GhostFlow/control-v1', 'GhostFlow/control-v30'],
    availableCapabilities: identity.requiredCapabilities,
    expectedBindingRevision: identity.bindingRevision,
    verifyBytecode,
  };
}

function buildOptions(signers) {
  return {
    signers,
    verifyCompilation: (text, { filename }) => compileSource(text, { filename }),
  };
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function historicalPackage(compilation) {
  const bytes = fs.readFileSync(path.join(root, 'tests/fixtures/history/portable-10de6332.json.gz.b64'), 'utf8');
  const pkg = JSON.parse(gunzipSync(Buffer.from(bytes, 'base64')))[compilation.sourceDocument.filename];
  assert.equal(pkg.payload.source.sha256, compilation.sourceDocument.sha256);
  assert.deepEqual(Buffer.from(pkg.payload.bytecode.contentBase64, 'base64'), Buffer.from(compilation.bytes));
  return pkg;
}

async function digestHex(bytes) {
  const result = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(result, byte => byte.toString(16).padStart(2, '0')).join('');
}

function base64(bytes) {
  return Buffer.from(bytes).toString('base64');
}

async function resign(packageValue, key) {
  const payloadBytes = encoder.encode(canonicalJson(packageValue.payload));
  packageValue.payloadSha256 = await digestHex(payloadBytes);
  const signature = await crypto.subtle.sign('Ed25519', key.privateKey, payloadBytes);
  packageValue.signatures = [{ algorithm: 'Ed25519', keyId: key.keyId, signatureBase64: base64(signature) }];
  return packageValue;
}

async function expectsCode(action, code) {
  await assert.rejects(action, error => error instanceof PortablePackageError && error.code === code, code);
}

test('GF-TEST-portable-package: deterministic package preserves exact literate, GFB, manifest and source-map identities', async () => {
  const { compilation, current, packageValue } = await fixture();
  const again = await buildPortablePackage(compilation.sourceDocument.text, {...identity, runtimeAbi:'GhostFlow/unified-scan-v1'}, {
    signers: [{ keyId: current.keyId, privateKey: current.privateKey }],
    filename: compilation.sourceDocument.filename,
  });
  assert.equal(serializePortablePackage(packageValue), serializePortablePackage(again));

  let verifiedBytes;
  const verified = await verifyPortablePackage(packageValue, verifierOptions(current, bytes => {
    verifiedBytes = bytes;
    return true;
  }));
  assert.deepEqual([...verified.bytecode.copy()], [...compilation.bytes]);
  assert.deepEqual([...verifiedBytes], [...compilation.bytes]);
  assert.equal(verified.source.text, compilation.sourceDocument.text);
  assert.equal(verified.source.sha256, compilation.sourceDocument.sha256);
  assert.equal(verified.manifest.bytecodeSha256, packageValue.payload.bytecode.sha256);
  assert.equal(verified.sourceMap.sourceDocument.text, compilation.sourceDocument.text);
  assert.deepEqual(verified.acceptedKeyIds, [current.keyId]);
  const changed = verified.bytecode.copy();
  changed[0] = 0;
  assert.equal(verified.bytecode.copy()[0], 0x47, 'each bytecode copy is detached from verified state');
});

test('source-only package creation reports compiler warnings without changing the signed envelope', async () => {
  const source = '<!-- ghostflow:gfb30 -->\n```ghost\ncontrol Unlinked { output pump: Bool; pump <- true; }\n```\n';
  const compilation = await compileSource(source, { filename: 'unlinked.ghost.md' });
  const current = await currentKeyPromise;
  const target = {...identity, runtimeAbi:'GhostFlow/unified-scan-v1'};
  const options = {
    filename: 'unlinked.ghost.md',
    signers: [{ keyId: current.keyId, privateKey: current.privateKey }],
  };
  const reported = [];
  const packageValue = await buildPortablePackage(source, target, {
    ...options, onDiagnostic: diagnostic => reported.push(diagnostic),
  });
  assert.deepEqual(reported, compilation.warnings);
  assert.ok(reported.some(item => item.code === 'GF_INTENT_LINK_MISSING'));
  const messages = [];
  const originalWarn = console.warn;
  let defaultPackage;
  try {
    console.warn = message => messages.push(message);
    defaultPackage = await buildPortablePackage(source, target, options);
  } finally { console.warn = originalWarn; }
  assert.ok(messages.some(message => /unlinked\.ghost\.md:3:\d+: warning GF_INTENT_LINK_MISSING:/.test(message)));
  assert.ok(messages.some(message => /ghostflow:anchor id=/.test(message) && /ghostflow:link id=/.test(message)));
  assert.equal(serializePortablePackage(packageValue), serializePortablePackage(defaultPackage));
  assert.deepEqual(Object.keys(packageValue).sort(), ['format', 'payload', 'payloadSha256', 'signatures']);
  assert.equal('warnings' in packageValue.payload, false);
  assert.equal('diagnostics' in packageValue.payload, false);
  assert.deepEqual(Buffer.from(packageValue.payload.bytecode.contentBase64, 'base64'), Buffer.from(compilation.bytes));
});

test('GF-TEST-portable-package-intent-map: a re-signed replacement source map still fails strict intent provenance recovery', async () => {
  const source = `<!-- ghostflow:gfb30 -->\n<!-- ghostflow:anchor id=GF-INT-PUMP-001 kind=intent status=confirmed origin=user -->
펌프를 켜 주세요.

\`\`\`ghost
control IntentPackage {
  input request: Bool;
  // ghostflow:link id=GF-INT-PUMP-001 relation=implements
  output pump: Bool;
  pump <- request |> recover(false);
}
\`\`\`
`;
  const compilation = await compileSource(source, { filename: 'intent-package.ghost.md' });
  const current = await currentKeyPromise;
  const packageValue = await buildPortablePackage(source, {...identity,runtimeAbi:'GhostFlow/unified-scan-v1'}, buildOptions([
    { keyId: current.keyId, privateKey: current.privateKey },
  ]));
  const candidate = clone(packageValue);
  const map = JSON.parse(Buffer.from(candidate.payload.sourceMap.contentBase64, 'base64').toString('utf8'));
  map.traceMetadata.intentLinks[0].source.line = 999999;
  const mapBytes = encoder.encode(canonicalJson(map));
  candidate.payload.sourceMap.contentBase64 = base64(mapBytes);
  candidate.payload.sourceMap.sha256 = await digestHex(mapBytes);
  await resign(candidate, current);
  await expectsCode(() => verifyPortablePackage(candidate, verifierOptions(current)), 'source-map-mismatch');
});

test('GF-TEST-portable-package-derivations: signed records cannot lose origins or assert semantic proof', async () => {
  const { compilation, current, packageValue } = await fixture();
  assert.equal(compilation.traceMetadata.derivations.length, 1);
  const verified = await verifyPortablePackage(packageValue, verifierOptions(current));
  assert.deepEqual(verified.sourceMap.traceMetadata.derivations, compilation.traceMetadata.derivations);
  for (const mutate of [
    trace => { delete trace.derivations; },
    trace => { trace.derivations[0].originNodeIds.pop(); },
    trace => { trace.derivations[0].semanticVerification = 'proven'; },
    trace => { trace.derivations[0].rule = 'unverified-optimizer-proof'; },
  ]) {
    const candidate = clone(packageValue);
    const map = JSON.parse(Buffer.from(candidate.payload.sourceMap.contentBase64, 'base64').toString('utf8'));
    mutate(map.traceMetadata);
    const mapBytes = encoder.encode(canonicalJson(map));
    candidate.payload.sourceMap.contentBase64 = base64(mapBytes);
    candidate.payload.sourceMap.sha256 = await digestHex(mapBytes);
    await resign(candidate, current);
    await expectsCode(() => verifyPortablePackage(candidate, verifierOptions(current)), 'source-map-mismatch');
  }
});

test('GF-TEST-portable-package-constraint-proof: checked eliminated origins survive signing and re-signed tampering fails', async () => {
  const source = '<!-- ghostflow:gfb30 -->\n```ghost\ncontrol ProofPackage { input start, stop: Bool; output pump, valve: Bool; pump <- start |> recover(false); valve <- stop |> recover(false); require pump => valve; require pump => valve; }\n```';
  const compilation = await compileSource(source, { filename: 'proof-package.ghost.md' });
  const current = await currentKeyPromise;
  const packageValue = await buildPortablePackage(source, {...identity,runtimeAbi:'GhostFlow/unified-scan-v1'}, buildOptions([{ keyId: current.keyId, privateKey: current.privateKey }]));
  const verified = await verifyPortablePackage(packageValue, verifierOptions(current));
  assert.equal(compilation.traceMetadata.format, 'GhostFlow/source-trace-v2');
  assert.ok(verified);
  for (const mutate of [m => delete m.constraintProof,
    m => m.constraintProof.sourceToCompiled[1] = 1,
    m => m.constraintProof.status = 'unverified',
    m => m.constraintProof.certificateSha256 = '0'.repeat(64),
    m => m.constraints.pop(),
    m => m.derivations[1].originNodeIds.pop(),
    m => m.format = 'GhostFlow/source-trace-v1']) {
    const candidate = clone(packageValue);
    const map = JSON.parse(Buffer.from(candidate.payload.sourceMap.contentBase64, 'base64').toString('utf8'));
    mutate(map.traceMetadata);
    const bytes = encoder.encode(canonicalJson(map));
    candidate.payload.sourceMap.contentBase64 = base64(bytes);
    candidate.payload.sourceMap.sha256 = await digestHex(bytes);
    await resign(candidate, current);
    await expectsCode(() => verifyPortablePackage(candidate, verifierOptions(current)), 'source-map-mismatch');
  }
});

test('GF-TEST-portable-package-trust: key rotation accepts a new active signer and rejects a solely revoked signer', async () => {
  const { compilation, current } = await fixture();
  const next = await nextKeyPromise;
  const source = compilation.sourceDocument.text;
  const target = {...identity, runtimeAbi:'GhostFlow/unified-scan-v1'};
  const rotated = await buildPortablePackage(source, target, buildOptions([
      { keyId: current.keyId, privateKey: current.privateKey },
      { keyId: next.keyId, privateKey: next.privateKey },
  ]));
  const options = {
    ...verifierOptions(current),
    trustedKeys: [
      { keyId: current.keyId, publicKey: current.publicKey },
      { keyId: next.keyId, publicKey: next.publicKey },
    ],
    revokedKeyIds: [current.keyId],
  };
  const verified = await verifyPortablePackage(rotated, options);
  assert.deepEqual(verified.acceptedKeyIds, [next.keyId]);

  const oldOnly = await buildPortablePackage(source, target, buildOptions([
    { keyId: current.keyId, privateKey: current.privateKey },
  ]));
  await expectsCode(() => verifyPortablePackage(oldOnly, { ...options, trustedKeys: options.trustedKeys }), 'signing-key-revoked');
  await expectsCode(() => verifyPortablePackage(oldOnly, { ...verifierOptions(current), revokedKeyIds: undefined }), 'invalid-trust-store');
});

test('GF-TEST-portable-package-build: issuance rejects external compilation and mixed source artifacts', async () => {
  const { compilation, current } = await fixture();
  await expectsCode(() => buildPortablePackage(compilation, identity, {
    signers: [{ keyId: current.keyId, privateKey: current.privateKey }],
  }), 'invalid-source');

  const otherSource = fs.readFileSync(path.join(root, 'examples/scheduled-watering.ghost.md'), 'utf8');
  const other = await compileSource(otherSource, { filename: 'scheduled-watering.ghost.md' });
  const mixed = { ...compilation, sourceDocument: other.sourceDocument };
  await expectsCode(() => buildPortablePackage(mixed, identity, buildOptions([
    { keyId: current.keyId, privateKey: current.privateKey },
  ])), 'invalid-source');
});

test('GF-TEST-portable-package-rejection: structure, integrity, trust and host compatibility fail closed before GFB loading', async () => {
  const { current, packageValue } = await fixture();
  const cases = [
    ['unknown package field', 'unknown-or-missing-field', async value => { value.extra = true; }, {}],
    ['unsupported package', 'unsupported-package-format', async value => { value.format = 'GhostFlow/portable-package-v2'; }, {}],
    ['payload tamper', 'digest-mismatch', async value => { value.payload.identity.bindingRevision = 'forged-binding'; }, {}],
    ['signature tamper', 'untrusted-signature', async value => { value.signatures[0].signatureBase64 = `${value.signatures[0].signatureBase64.slice(0, -4)}AAAA`; }, {}],
    ['algorithm negotiation', 'unsupported-signature-algorithm', async value => { value.signatures[0].algorithm = 'ECDSA'; }, {}],
    ['runtime semantics', 'unsupported-runtime-semantics', async () => {}, { supportedRuntimeSemantics: ['GhostFlow/runtime-semantics-v2'] }],
    ['runtime ABI', 'unsupported-runtime-abi', async () => {}, { supportedRuntimeAbis: ['GhostFlow/framed-scan-abi-v2'] }],
    ['binding', 'binding-revision-mismatch', async () => {}, { expectedBindingRevision: 'other-binding' }],
    ['capability', 'missing-capability', async () => {}, { availableCapabilities: [identity.requiredCapabilities[0]] }],
    ['manifest format', 'unsupported-manifest-format', async () => {}, { supportedManifestFormats: ['GhostFlow/control-v2'] }],
    ['bytecode verifier absent', 'bytecode-verifier-required', async () => {}, { verifyBytecode: undefined }],
  ];
  for (const [label, code, mutate, optionChanges] of cases) {
    const candidate = clone(packageValue);
    await mutate(candidate);
    let reachedBytecode = false;
    const options = { ...verifierOptions(current, async () => { reachedBytecode = true; return true; }), ...optionChanges };
    await expectsCode(() => verifyPortablePackage(candidate, options), code);
    assert.equal(reachedBytecode, false, `${label} must fail before the target loader`);
  }

  const changedSource = clone(packageValue);
  const changedSourceBytes = encoder.encode(`${Buffer.from(changedSource.payload.source.contentBase64, 'base64').toString('utf8')}\n`);
  changedSource.payload.source.contentBase64 = base64(changedSourceBytes);
  await resign(changedSource, current);
  await expectsCode(() => verifyPortablePackage(changedSource, verifierOptions(current)), 'source-digest-mismatch');

  const invalidBase64 = clone(packageValue);
  invalidBase64.payload.source.contentBase64 = '***';
  await resign(invalidBase64, current);
  await expectsCode(() => verifyPortablePackage(invalidBase64, verifierOptions(current)), 'invalid-base64');

  const unsupportedBytecode = clone(packageValue);
  unsupportedBytecode.payload.bytecode.version = '5';
  await resign(unsupportedBytecode, current);
  await expectsCode(() => verifyPortablePackage(unsupportedBytecode, verifierOptions(current)), 'unsupported-bytecode-version');
  const unsupportedHeader = clone(packageValue);
  const unsupportedBytes = Buffer.from(unsupportedHeader.payload.bytecode.contentBase64, 'base64');
  unsupportedBytes.writeUInt16LE(5, 4);
  unsupportedHeader.payload.bytecode.contentBase64 = base64(unsupportedBytes);
  unsupportedHeader.payload.bytecode.sha256 = await digestHex(unsupportedBytes);
  await resign(unsupportedHeader, current);
  await expectsCode(() => verifyPortablePackage(unsupportedHeader, verifierOptions(current, () => assert.fail('unsupported header must reject before loader'))), 'unsupported-bytecode-version');

  const noncanonicalManifest = clone(packageValue);
  const manifest = JSON.parse(Buffer.from(noncanonicalManifest.payload.manifest.contentBase64, 'base64').toString('utf8'));
  const prettyBytes = encoder.encode(`${JSON.stringify(manifest, null, 2)}\n`);
  noncanonicalManifest.payload.manifest.contentBase64 = base64(prettyBytes);
  noncanonicalManifest.payload.manifest.sha256 = await digestHex(prettyBytes);
  await resign(noncanonicalManifest, current);
  await expectsCode(() => verifyPortablePackage(noncanonicalManifest, verifierOptions(current)), 'noncanonical-json');

  const missingManifestCapability = clone(packageValue);
  missingManifestCapability.payload.identity.requiredCapabilities.pop();
  await resign(missingManifestCapability, current);
  await expectsCode(() => verifyPortablePackage(missingManifestCapability, verifierOptions(current)), 'capability-manifest-mismatch');

  const invalidManifest = clone(packageValue);
  const invalidManifestValue = JSON.parse(Buffer.from(invalidManifest.payload.manifest.contentBase64, 'base64').toString('utf8'));
  invalidManifestValue.outputs = 'not-an-array';
  const invalidManifestBytes = encoder.encode(canonicalJson(invalidManifestValue));
  invalidManifest.payload.manifest.contentBase64 = base64(invalidManifestBytes);
  invalidManifest.payload.manifest.sha256 = await digestHex(invalidManifestBytes);
  await resign(invalidManifest, current);
  await expectsCode(() => verifyPortablePackage(invalidManifest, verifierOptions(current)), 'manifest-mismatch');

  const invalidTrace = clone(packageValue);
  const invalidTraceValue = JSON.parse(Buffer.from(invalidTrace.payload.sourceMap.contentBase64, 'base64').toString('utf8'));
  invalidTraceValue.traceMetadata.moduleFingerprint = '0'.repeat(16);
  const invalidTraceBytes = encoder.encode(canonicalJson(invalidTraceValue));
  invalidTrace.payload.sourceMap.contentBase64 = base64(invalidTraceBytes);
  invalidTrace.payload.sourceMap.sha256 = await digestHex(invalidTraceBytes);
  await resign(invalidTrace, current);
  await expectsCode(() => verifyPortablePackage(invalidTrace, verifierOptions(current)), 'source-map-mismatch');
});

test('GF-TEST-portable-package-loader-result: target verification must explicitly return true', async () => {
  const { current, packageValue } = await fixture();
  for (const result of [false, undefined, null, 0, {}]) {
    await expectsCode(
      () => verifyPortablePackage(packageValue, verifierOptions(current, async () => result)),
      'bytecode-rejected',
    );
  }
});

test('GF-TEST-portable-package-loader-context: target verifier cannot mutate signed metadata', async () => {
  const { current, packageValue } = await fixture();
  const verified = await verifyPortablePackage(packageValue, verifierOptions(current, async (_bytes, context) => {
    assert.equal(Object.isFrozen(context.manifest), true);
    assert.equal(Object.isFrozen(context.manifest.outputs), true);
    assert.equal(Object.isFrozen(context.sourceMap), true);
    assert.equal(Object.isFrozen(context.identity), true);
    assert.equal(Object.isFrozen(context.identity.requiredCapabilities), true);
    assert.equal(Reflect.set(context.identity, 'bindingRevision', 'forged-binding'), false);
    assert.equal(Reflect.set(context.manifest.outputs[0], 'name', 'forged-output'), false);
    return true;
  }));
  assert.equal(verified.identity.bindingRevision, identity.bindingRevision);
  assert.equal(verified.manifest.outputs[0].name, 'pump');
});

test('GF-TEST-portable-package-manifest-capabilities: input and required sensor omissions fail closed', async () => {
  const source = `<!-- ghostflow:gfb30 -->\n# Required moisture sensor\n\n\`\`\`ghost\ncontrol SensorPump {\n  input enabled: Bool;\n  input moisture: Percent;\n  output pump: Bool;\n  let dry = case moisture { ok(value) => value < 30%; fault(_) => false; };\n  pump <- (enabled |> recover(false)) && dry;\n}\n\`\`\`\n`;
  const compilation = await compileSource(source, { filename: 'sensor-pump.ghost.md' });
  const current = await currentKeyPromise;
  const incompleteIdentity = {
    ...identity,
    requiredCapabilities: [{ kind: 'actuator', name: 'pump', type: 'bool' }],
    bindingRevision: 'virtual-sensor-pump-v1',
  };
  const packageValue = await buildPortablePackage(source, {...incompleteIdentity,runtimeAbi:'GhostFlow/unified-scan-v1'}, buildOptions([
    { keyId: current.keyId, privateKey: current.privateKey },
  ]));
  await expectsCode(() => verifyPortablePackage(packageValue, {
    ...verifierOptions(current),
    expectedBindingRevision: incompleteIdentity.bindingRevision,
    availableCapabilities: incompleteIdentity.requiredCapabilities,
  }), 'capability-manifest-mismatch');
});

test('GF-TEST-canonical-json-boundaries: sparse arrays and unsafe integers are rejected deterministically', () => {
  const sparse = [];
  sparse.length = 1;
  const strict = { rejectSparseArrays: true, rejectUnsafeIntegers: true };
  assert.throws(() => canonicalJson(sparse, strict), /sparse arrays/);
  assert.throws(() => canonicalJson({ count: Number.MAX_SAFE_INTEGER + 1 }, strict), /safe range/);
  assert.equal(canonicalJson({ negativeZero: -0 }), '{"negativeZero":0}');
  assert.equal(canonicalJson({ '😄': 'ok', a: '한글' }), '{"a":"한글","😄":"ok"}');
});

test('GF-TEST-portable-package-hosts: one verified package feeds byte-identical GFB1 to native Rust and release WASM', async t => {
  assert.ok(fs.existsSync(nativePath), 'release native loader is required; run npm test first');
  assert.ok(fs.existsSync(wasmPath), 'release WASM loader is required; run npm test first');
  const { compilation, current, packageValue } = await fixture();
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'ghostflow-portable-package-'));
  t.after(() => fs.rmSync(temporary, { recursive: true, force: true }));

  const native = await verifyPortablePackage(packageValue, verifierOptions(current, bytes => {
    const modulePath = path.join(temporary, 'program.gfb');
    const inputPath = path.join(temporary, 'inputs.csv');
    fs.writeFileSync(modulePath, bytes);
    const sensors = compilation.manifest.sensors;
    const headers = sensors.flatMap(sensor => [sensor.valueInput, sensor.okInput, sensor.faultInput]);
    const values = sensors.flatMap(sensor => [sensor.name === 'start' ? 'true' : 'false', 'true', '0']);
    fs.writeFileSync(inputPath, headers.join(',') + '\n' + values.join(',') + '\n');
    const output = execFileSync(nativePath, [modulePath, inputPath, '--outcomes'], { encoding: 'utf8' }).trim();
    const outcome = JSON.parse(output);
    assert.equal(outcome.status, 'OK');
    return true;
  }));

  const wasmBytes = fs.readFileSync(wasmPath);
  const wasm = await verifyPortablePackage(packageValue, verifierOptions(current, async bytes => {
    const runtime = await GhostFlowRuntime.instantiate(wasmBytes);
    try {
      runtime.load(bytes);
      runtime.addCapability('actuator', 'pump', 'bool');
      runtime.addCapability('actuator', 'valve', 'bool');
      runtime.activate();
      return true;
    } finally {
      runtime.dispose();
    }
  }));
  assert.deepEqual([...native.bytecode.copy()], [...compilation.bytes]);
  assert.deepEqual([...wasm.bytecode.copy()], [...compilation.bytes]);
  assert.deepEqual([...native.bytecode.copy()], [...wasm.bytecode.copy()]);
});

test('GF-TEST-portable-package-profiles: signed packages preserve profiles 1, 2 and 3 with Int capabilities', async t => {
  const current = await currentKeyPromise;
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'ghostflow-package-profiles-'));
  t.after(() => fs.rmSync(temporary, { recursive: true, force: true }));
  for (const [version, type, expression] of [[1, 'Number', 'value'], [2, 'Int', 'value'], [3, 'Int', 'if guard then value else 0']]) {
    const compilation = await compileSource(`# Codec profile ${version}: authored healthy constants, no acquisition ports\n\n\`\`\`ghost\ncontrol Profile${version} { let guard = true; let value = ${type === 'Number' ? '7.0' : '7'}; output result: ${type}; result <- ${expression}; }\n\`\`\`\n`, { filename: `codec-profile-${version}-input-v1.ghost.md` });
    const capabilities = [{ kind: 'actuator', name: 'result', type: type.toLowerCase() }];
    const packageValue = historicalPackage(compilation);
    assert.equal(packageValue.payload.bytecode.version, String(version));
    await expectsCode(() => verifyPortablePackage(packageValue, {
      ...verifierOptions(current, () => assert.fail('compiler mismatch reached the loader')),
      expectedCompilerRevision: 'other-compiler', availableCapabilities: capabilities,
    }), 'compiler-revision-mismatch');
    const options = { ...verifierOptions(current), availableCapabilities: capabilities,
      supportedManifestFormats: [compilation.manifest.format], verifyBytecode: async bytes => {
        const modulePath = path.join(temporary, 'profile.gfb'), inputPath = path.join(temporary, 'profile.csv');
        // Empty diagnostic cells omit inputs; this codec fixture has no acquisition ports.
        fs.writeFileSync(modulePath, bytes); fs.writeFileSync(inputPath, 'unused,alsoUnused\n,\n');
        const native = JSON.parse(execFileSync(nativePath, [modulePath, inputPath, '--outcomes'], { encoding: 'utf8' }).trim());
        assert.equal(native.trace.safe.result, 7);
        const runtime = await GhostFlowRuntime.instantiate(fs.readFileSync(wasmPath));
        try { runtime.load(bytes); runtime.addCapability('actuator', 'result', type.toLowerCase()); runtime.activate(); }
        finally { runtime.dispose(); }
        return true;
      } };
    const verified = await verifyPortablePackage(packageValue, options);
    assert.deepEqual([...verified.bytecode.copy()], [...compilation.bytes]);
    for (const mismatch of [1, 2, 3].filter(value => value !== version)) {
      const candidate = clone(packageValue);
      candidate.payload.bytecode.version = String(mismatch);
      await resign(candidate, current);
      await expectsCode(() => verifyPortablePackage(candidate, { ...options, verifyBytecode: () => assert.fail('mismatch must reject before loader') }), 'bytecode-version-mismatch');
    }
  }
});

test('GF-TEST-portable-package-restart-lifecycle: real source trace remains bound to the GFB30 restart program', async () => {
  const current = await currentKeyPromise;
  const source = `<!-- ghostflow:gfb30 -->
# Restart lifecycle package

\`\`\`ghost
control RestartPackage {
  type RestartReason = PowerOn | Brownout | Watchdog | Software | Unknown;
  input start, stop: Bool;
  input restart_reason: RestartReason;
  input restart_event: Bool;
  output pump, valve: Bool;
  // This fixture explicitly chooses false on acquisition fault for both ports.
  pump <- if restart_event then (start |> recover(false)) else false;
  valve <- stop |> recover(false);
}
\`\`\`
`;
  const compilation = await compileSource(source, { filename: 'restart-package.ghost.md' });
  const capabilities = [
    { kind: 'actuator', name: 'pump', type: 'bool' },
    { kind: 'actuator', name: 'valve', type: 'bool' },
    { kind: 'sensor', name: 'start', type: 'bool' },
    { kind: 'sensor', name: 'stop', type: 'bool' },
  ];
  assert.equal(compilation.traceMetadata.moduleFingerprint, moduleFingerprint(compilation.bytes));
  const packageValue = await buildPortablePackage(source, { ...identity, runtimeAbi:'GhostFlow/unified-scan-v1', requiredCapabilities: capabilities },
    {filename:'restart-package.ghost.md', signers:[{ keyId: current.keyId, privateKey: current.privateKey }]});
  const verified = await verifyPortablePackage(packageValue, {
    ...verifierOptions(current), supportedManifestFormats: [compilation.manifest.format],
    availableCapabilities: capabilities,
  });
  assert.equal(verified.sourceMap.traceMetadata.moduleFingerprint, moduleFingerprint(verified.bytecode.copy()));
});

test('GF-TEST-portable-package-quantities: signed quantity ports map to number and preserve canonical units', async () => {
  const current = await currentKeyPromise;
  const source = `<!-- ghostflow:gfb30 -->\n# Quantity package\n\n\`\`\`ghost\ncontrol QuantityPackage { input target: Temperature; output echoed: Temperature; echoed <- target |> recover(0K); }\n\`\`\`\n`;
  const capabilities = [
    { kind: 'actuator', name: 'echoed', type: 'number' },
    { kind: 'sensor', name: 'target', type: 'number' },
  ];
  const packageValue = await buildPortablePackage(
    source,
    { ...identity, runtimeAbi:'GhostFlow/unified-scan-v1', requiredCapabilities: capabilities },
    {filename:'quantity-package.ghost.md', signers:[{ keyId: current.keyId, privateKey: current.privateKey }]},
  );
  const options = {
    ...verifierOptions(current),
    availableCapabilities: capabilities,
    verifyBytecode: () => true,
  };
  const verified = await verifyPortablePackage(packageValue, options);
  assert.equal(verified.manifest.sensors[0].canonicalUnit, 'K');
  assert.equal(verified.manifest.outputs[0].canonicalUnit, 'K');

  for (const [label, mutate, code] of [
    ['missing unit', manifest => { delete manifest.sensors[0].canonicalUnit; }, 'manifest-mismatch'],
    ['wrong unit', manifest => { manifest.sensors[0].canonicalUnit = '°C'; }, 'manifest-mismatch'],
    ['unit on nonquantity', manifest => { manifest.sensors[0].type = 'Number'; }, 'manifest-mismatch'],
  ]) {
    const candidate = clone(packageValue);
    const manifest = JSON.parse(Buffer.from(candidate.payload.manifest.contentBase64, 'base64').toString('utf8'));
    mutate(manifest);
    const manifestBytes = encoder.encode(canonicalJson(manifest));
    candidate.payload.manifest.contentBase64 = base64(manifestBytes);
    candidate.payload.manifest.sha256 = await digestHex(manifestBytes);
    await resign(candidate, current);
    await expectsCode(() => verifyPortablePackage(candidate, options), code, label);
  }
});

test('GF-TEST-portable-package-browser: signed package verification does not require Buffer', async () => {
  const { current, packageValue } = await fixture();
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'Buffer');
  Object.defineProperty(globalThis, 'Buffer', { configurable: true, value: undefined });
  try {
    const verified = await verifyPortablePackage(packageValue, verifierOptions(current));
    assert.equal(verified.source.filename, '01-latch.ghost.md');
    assert.equal(serializePortablePackage(packageValue).endsWith('\n'), true);
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'Buffer', descriptor);
    else delete globalThis.Buffer;
  }
});

test('GF-TEST-portable-package-adapt: canonical Bool strategy package retains optional presence and rejects resigned descriptor changes',async()=>{
 const current=await currentKeyPromise;
 const source='# Explicit feedback\n```ghost\ncontrol Feedback { input door?: Bool; output pump: Bool; adapt policy { strategy WithDoor priority 100 match (door: sensor) where door.type == Bool { pump <- case door { ok(value) => value; fault(_) => false; }; } strategy Baseline priority 0 match always { pump <- false; } } }\n```';
 await assert.rejects(compileSource(source.replace('strategy WithDoor','strategy control'),{filename:'feedback.ghost.md'}),/strategy name control is reserved/);
 const compilation=await compileSource(source,{filename:'feedback.ghost.md'});const required=[{kind:'actuator',name:'pump',type:'bool'}];
 const packaged=historicalPackage(compilation);
 const options={...verifierOptions(current),supportedManifestFormats:[compilation.manifest.format],availableCapabilities:required};
 const verified=await verifyPortablePackage(packaged,options);assert.equal(verified.manifest.sensors[0].optional,true);assert.equal(verified.manifest.strategies.length,2);assert.equal(verified.manifest.strategies[0].where,true);
 const verifiedWithOptional=await verifyPortablePackage(packaged,{...options,availableCapabilities:[...required,{kind:'sensor',name:'door',type:'bool'}]});
 assert.equal(verifiedWithOptional.manifest.sensors[0].name,'door');
 for(const mutate of [m=>m.strategies[0].where=false,m=>m.strategies[0].priority++,m=>m.strategies[0].name='Forged',m=>m.strategies[0].match[0].role='other',m=>m.strategies[0].outputNames[0]='other',m=>m.adaptPolicy.selection='first',m=>{delete m.strategies;}]){
  const changed=clone(packaged);const manifest=JSON.parse(Buffer.from(changed.payload.manifest.contentBase64,'base64'));mutate(manifest);const bytes=encoder.encode(canonicalJson(manifest));changed.payload.manifest.contentBase64=base64(bytes);changed.payload.manifest.sha256=await digestHex(bytes);await resign(changed,current);
  await assert.rejects(verifyPortablePackage(changed,{...options,verifyBytecode:()=>assert.fail('tamper must reject before loader')}),PortablePackageError);
 }
 const wasm=fs.readFileSync(wasmPath);
 for(const present of [false,true]){
  const runtime=await GhostFlowRuntime.instantiate(wasm);try{runtime.load(present ? verifiedWithOptional.bytecode.copy() : verified.bytecode.copy());runtime.addCapability('actuator','pump','bool');if(present)runtime.addCapability('sensor','door','bool');runtime.activate();const sensor=verified.manifest.sensors[0];runtime.setBool(sensor.valueInput,true);runtime.setBool(sensor.okInput,true);runtime.setNumber(sensor.faultInput,0);runtime.tick();assert.equal(runtime.trace.requested.pump,present);}finally{runtime.dispose();}
 }
});

test('signed Solar v15 rejects re-signed descriptor and predicate changes before loading', async () => {
  const key = await currentKeyPromise;
  // GFB15 is read-only: these exact signed scenarios were issued by Language 10de6332.
  const encoded = fs.readFileSync(path.join(root, 'tests/fixtures/history/solar-v15-packages.json.gz.b64'), 'utf8');
  const historical = JSON.parse(gunzipSync(Buffer.from(encoded, 'base64')));
  const fixture = scenario => historical[scenario];
  let called = false;
  const options = {
    ...verifierOptions(key, async () => { called = true; return true; }),
    supportedRuntimeAbis: ['GhostFlow/context-scan-abi-v5'],
    supportedManifestFormats: ['GhostFlow/control-v15'],
  };
  await verifyPortablePackage(fixture('solar-pulse-valid'), options);
  assert.ok(called);
  called = false;
  for (const scenario of ['solar-pulse-extended-valid', 'solar-pulse-multi-valid']) {
    await verifyPortablePackage(fixture(scenario), options);
    assert.ok(called);
    called = false;
  }
  called = false;
  for (const scenario of ['solar-pulse-descriptor', 'solar-pulse-predicate',
    'solar-pulse-extended-clock', 'solar-pulse-extended-fallback']) {
    await assert.rejects(verifyPortablePackage(fixture(scenario), options), error => error.code === 'source-map-mismatch' && /context schedule manifest/.test(error.cause?.message));
    assert.equal(called, false);
  }
});

test('signed calendar Result preserves the Seoul date and rejects rewritten bindings with a leading BOM', async () => {
  const { ControlRuntime } = await import('../runtimes/wasm/control-runtime.mjs');
  const { createKoreanHolidayCalendar } = await import('../runtimes/node/calendar.mjs');
  const current = await currentKeyPromise;
  const source = [
    '\uFEFF---', 'profile: test-board@1', 'bindings:', '  permitted: board.RO1', '---',
    '# Calendar decision', '```ghost', 'control HolidayCheck {', ' calendar holidays: HolidayCalendar;',
    ' let holiday = calendar_is(holidays, day`holiday`, timezone: "Asia/Seoul");',
    ' output permitted: Bool;', ' permitted <- case holiday { ok(value) => !value; fault(_) => false; };',
    '}', '```',
  ].join('\n');
  const definition = { kind: 'board', connections: {}, defaults: {}, channels: { RO1: { role: 'output', type: 'Bool' } } };
  const hardwareProfiles = [{ ref: 'test-board@1', definition, sha256: await digestHex(encoder.encode(canonicalJson(definition))) }];
  const compilation = await compileSource(source, { filename: 'calendar.ghost.md', hardwareProfiles });
  const contextIdentity = { ...identity, runtimeAbi: 'GhostFlow/context-scan-abi-v5',
    requiredCapabilities: [{ kind: 'actuator', name: 'permitted', type: 'bool' }] };
  const packaged = historicalPackage(compilation);
  const snapshot = createKoreanHolidayCalendar({ calendarId: 'holidays', nowMs: Date.parse('2026-11-11T00:00:00Z') }).snapshot;
  const options = { ...verifierOptions(current), supportedRuntimeAbis: [contextIdentity.runtimeAbi],
    supportedManifestFormats: [compilation.manifest.format], availableCapabilities: contextIdentity.requiredCapabilities };
  const rejectBeforeLoad = { ...options, verifyBytecode: () => assert.fail('invalid profile reached the bytecode loader') };
  await assert.rejects(verifyPortablePackage(packaged, rejectBeforeLoad),
    error => error.code === 'source-map-mismatch' && /supply hardwareProfiles/.test(error.cause?.message));
  await assert.rejects(verifyPortablePackage(packaged, {
    ...rejectBeforeLoad,
    hardwareProfiles: [{ ...hardwareProfiles[0], sha256: '0'.repeat(64) }],
  }), error => error.code === 'source-map-mismatch' && /digest|SHA-256/.test(error.cause?.message));
  const pinnedOptions = { ...options, hardwareProfiles };
  const verified = await verifyPortablePackage(packaged, pinnedOptions);
  assert.equal(verified.source.text, source);
  assert.equal(verified.source.sha256, compilation.sourceDocument.sha256);
  const { site } = verified.manifest.calendarConditions[0];
  const wasm = fs.readFileSync(wasmPath);
  const context = { bootEpoch: 1, terminalCapacity: 64, bindings: [{ kind: 'calendar', provider: 'holidays',
    namespace: 'calendar-replay', station: 'virtual', bindingRevision: 'calendar-v1',
    location: 'virtual', timezone: 'Asia/Seoul', criteria: 'calendar', maxUncertaintyMs: 0 }] };
  for (const instantiate of [ControlRuntime.instantiate, ControlRuntime.instantiateFramed]) {
    const runtime = await instantiate(wasm, { ...compilation, manifest: verified.manifest, bytes: verified.bytecode.copy() }, { context, hardwareProfiles });
    try {
      const midnight = Date.parse('2027-01-01T00:00:00+09:00');
      function step(monotonicMs, wallMs, uncertaintyMs = 0, calendar = snapshot) {
        return runtime.step({ nowMs: monotonicMs, contextFacts: {
          clock: { monotonicMs, wallMs, uncertaintyMs, bootEpoch: 1, trusted: true, unknownReason: null, sourceRevision: 'test-clock' },
          natural: [], schedules: [{ site, coverageStartMs: 0, coverageEndMs: 253402300800000,
            provider: null, calendar, rows: [] }], settings: null,
        } }).vm.safe.permitted;
      }
      assert.equal(step(0, midnight - 1000), true);
      assert.equal(step(1, midnight - 1, 2), false, 'uncertainty over midnight cannot permit an output');
      assert.equal(step(2, midnight), false, 'Seoul New Year starts while UTC is still Dec 31');
      assert.equal(step(3, midnight + 86_400_000, 0, null), false, 'missing calendar cannot permit an output');
    } finally { runtime.dispose(); }
  }
  const forged = clone(packaged);
  const manifest = JSON.parse(Buffer.from(forged.payload.manifest.contentBase64, 'base64'));
  manifest.calendarConditions[0].timezone = 'UTC';
  const bytes = encoder.encode(canonicalJson(manifest));
  forged.payload.manifest.contentBase64 = base64(bytes);
  forged.payload.manifest.sha256 = await digestHex(bytes);
  await resign(forged, current);
  await assert.rejects(verifyPortablePackage(forged, pinnedOptions),
    error => error.code === 'source-map-mismatch' && /context schedule manifest/.test(error.cause?.message));
});

test('#96 signed GFB29 requires an owner ABI and rejects replaced policy metadata', async () => {
  const current = await currentKeyPromise;
  const { RollingOutputRuntime } = await import('../runtimes/wasm/rolling-output-runtime.mjs');
  const source = '# Rolling output\n\n```ghost\ncontrol Watering {\n'
    + 'resource irrigation: BoolActuator;\n'
    + 'account applied = on_time(irrigation, stage: applied, persistence: durable, output: pump);\n'
    + 'constraints Budget { limit used(applied, rolling(60s)) <= 30s { reserve = 5s; on_unknown = block; } }\n'
    + 'output pump: Bool; pump <- true;\n}\n```\n';
  const artifact = await compileSource(source, { filename: 'rolling-package.ghost.md' });
  const requiredCapabilities = [{ kind: 'actuator', name: 'pump', type: 'bool' }];
  const ownerAbi = 'GhostFlow/rolling-output-owner-abi-v1';
  const packageIdentity = { ...identity, runtimeAbi: ownerAbi, requiredCapabilities };
  const packaged = historicalPackage(artifact);
  const wrongAbi = clone(packaged);
  wrongAbi.payload.identity.runtimeAbi = identity.runtimeAbi;
  await resign(wrongAbi, current);
  await expectsCode(() => verifyPortablePackage(wrongAbi, {...verifierOptions(current),
    supportedManifestFormats:[artifact.manifest.format], availableCapabilities:requiredCapabilities}), 'unsupported-runtime-abi');
  const unsupported = { ...verifierOptions(current), supportedManifestFormats: ['GhostFlow/control-v29'],
    availableCapabilities: requiredCapabilities };
  await expectsCode(() => verifyPortablePackage(packaged, unsupported), 'unsupported-runtime-abi');
  const target = { ...unsupported, supportedRuntimeAbis: [ownerAbi],
    verifyBytecode: async (bytes, context) => {
      assert.deepEqual(Buffer.from(bytes), artifact.bytes);
      const runtime = await RollingOutputRuntime.createValidationRuntime(fs.readFileSync(wasmPath), bytes, context);
      try {
        assert.equal(runtime.step({ nowMs: 0 }).vm.safe.pump, true);
        assert.equal(typeof runtime.requestOn, 'undefined');
        return true;
      } finally {
        runtime.dispose();
      }
    } };
  await verifyPortablePackage(packaged, target);
  const anchored = fs.readFileSync(path.join(root, 'tests/fixtures/rolling-intent-package.ghost.md.txt'), 'utf8');
  const ref = 'waveshare-esp32-s3-eth-8di-8ro-r8n16@1';
  const channels = Object.fromEntries(Array.from({ length: 8 }, (_, index) => index + 1).flatMap(channel => [
    [`DI${channel}`, { role: 'input', type: 'Bool' }],
    [`RO${channel}`, { role: 'output', type: 'Bool' }],
  ]));
  const definition = { kind: 'board', connections: {}, defaults: {}, channels };
  const hardwareProfiles = [{ ref, definition, sha256: await digestHex(encoder.encode(canonicalJson(definition))) }];
  const anchoredArtifact = await compileSource(anchored, { filename: 'conversation-control.ghost.md', hardwareProfiles });
  const anchoredPackage = historicalPackage(anchoredArtifact);
  await verifyPortablePackage(anchoredPackage, {
    ...target, hardwareProfiles,
    verifyBytecode: async (bytes, context) => {
      assert.deepEqual(Buffer.from(bytes), anchoredArtifact.bytes);
      assert.equal(context.sourceMap.traceMetadata.intentLinks[0].anchorId, 'GF-ASSUME-HIL-ROLLING');
      const runtime = await RollingOutputRuntime.createValidationRuntime(fs.readFileSync(wasmPath), bytes, context, { hardwareProfiles });
      try {
        assert.deepEqual(runtime.step({ nowMs: 0 }).vm.safe, { pump: true });
        return true;
      } finally {
        runtime.dispose();
      }
    },
  });
  const alteredLink = clone(anchoredPackage);
  const sourceMap = JSON.parse(Buffer.from(alteredLink.payload.sourceMap.contentBase64, 'base64'));
  sourceMap.traceMetadata.intentLinks[0].source.line++;
  const sourceMapBytes = encoder.encode(canonicalJson(sourceMap));
  alteredLink.payload.sourceMap.contentBase64 = base64(sourceMapBytes);
  alteredLink.payload.sourceMap.sha256 = await digestHex(sourceMapBytes);
  await resign(alteredLink, current);
  await expectsCode(() => verifyPortablePackage(alteredLink, { ...target, hardwareProfiles }), 'source-map-mismatch');
  const altered = clone(packaged);
  const manifest = JSON.parse(Buffer.from(altered.payload.manifest.contentBase64, 'base64'));
  manifest.rollingOutput.limitMs = 25_000;
  const encoded = encoder.encode(canonicalJson(manifest));
  altered.payload.manifest.contentBase64 = base64(encoded);
  altered.payload.manifest.sha256 = await digestHex(encoded);
  await resign(altered, current);
  await expectsCode(() => verifyPortablePackage(altered, target), 'source-map-mismatch');
});

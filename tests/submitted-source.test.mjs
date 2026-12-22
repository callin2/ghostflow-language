import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { compileSource, compileSubmittedSource } from '../tools/toolchain.mjs';
import { compileSubmittedSource as browserSubmit } from '../tools/browser-toolchain.mjs';
import { buildPortablePackage, verifyPortablePackage } from '../tools/portable-package.mjs';
import { GhostFlowRuntime } from '../runtimes/wasm/ghostflow-runtime.mjs';
import profile from '../contracts/runtime-profile.json' with { type: 'json' };

const fixture = name => readFileSync(new URL(`fixtures/submitted-source/${name}.ghost.md`, import.meta.url));
const marked = fixture('marked'), unmarked = fixture('unmarked');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const filename = 'virtual-control.ghost.md';
const marker = '<!-- ghostflow:gfb30 -->';

for (const [name, submit] of [['Node', compileSubmittedSource], ['browser', browserSubmit]]) {
  test(`${name}: refused submissions never reach the control parser or encoder`, async () => {
    assert.equal(sha(unmarked), 'ce98552c075a6fcfc93dc0a6d21cbff6c585c7ee0c4b75add28f61d79344e130');
    for (const [source, expected] of [
      [unmarked.toString(), /requires a standalone/],
      [marked.toString().replace(marker, '> ' + marker), /requires a standalone/],
      [marked.toString().replace('gfb30', 'gfb31'), /unsupported.*gfb31/],
      [marked.toString().replace('gfb30', 'gfb3'), /unsupported.*gfb3/],
      [marked.toString().replace('gfb30', 'gfbx'), /malformed/],
      [marked.toString().replace(marker, marker + '\r\n' + marker), /duplicate/],
    ]) {
      const phases = [];
      await assert.rejects(submit(source, { filename, onTelemetry: event => {
        if (event.event === 'compiler.phase') phases.push(event.phase);
      } }), error => {
        assert.match(error.message, expected);
        assert.equal(error.diagnosticEnvelope.diagnostics[0].code, 'GF_LITERATE');
        assert.equal(error.diagnosticEnvelope.source.sha256, sha(source));
        return true;
      });
      assert.deepEqual(phases, ['extract']);
    }
    const accepted = await submit(marked.toString(), { filename });
    assert.equal(accepted.sourceDocument.sha256, '59be9de048447fa0df137c8b143ecf4c8e5c455af2377930c438a6a5ad7e69d6');
    assert.deepEqual(Buffer.from(accepted.sourceDocument.text), marked);
    assert.equal(accepted.bytes[4], 30);
    assert.equal(sha(accepted.bytes), '4d0ea434d84e2d9e263adc30f14af6c3f3404a9492a67f7b9ed93ab1843edb78');
  });
}

test('new issuance preserves signed submission bytes; historical replay still verifies GFB3', async t => {
  const { privateKey, publicKey } = await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify']);
  const requiredCapabilities = [{ kind: 'actuator', name: 'lamp', type: 'bool' }, { kind: 'sensor', name: 'permit', type: 'bool' }];
  const vm = await GhostFlowRuntime.instantiate(readFileSync(new URL('../target/wasm32-unknown-unknown/release/ghostflow_wasm.wasm', import.meta.url)));
  t.after(() => vm.dispose());
  for (const [compile, raw, runtimeAbi, version] of [[compileSubmittedSource, marked, profile.runtimeAbi, 30],
    [compileSource, unmarked, 'GhostFlow/framed-scan-abi-v1', 3]]) {
    const artifact = await compile(raw.toString(), { filename });
    assert.equal(artifact.bytes[4], version);
    const identity = { compilerRevision: 'test', bindingRevision: 'fixture', runtimeSemantics: profile.runtimeSemantics, runtimeAbi, requiredCapabilities };
    let pkg, verificationKey;
    if (version === 30) {
      pkg = await buildPortablePackage(raw.toString(), identity, { filename, signers: [{ keyId: 'fixture', privateKey }] });
      verificationKey = publicKey;
    } else {
      const historical = JSON.parse(readFileSync(new URL('./fixtures/history/submitted-unmarked-10de6332.json', import.meta.url), 'utf8'));
      pkg = historical.pkg;
      verificationKey = await crypto.subtle.importKey('raw', Buffer.from(historical.publicKey, 'base64'), 'Ed25519', false, ['verify']);
    }
    assert.deepEqual(Buffer.from(pkg.payload.source.contentBase64, 'base64'), raw);
    await verifyPortablePackage(pkg, { trustedKeys: [{ keyId: 'fixture', publicKey: verificationKey }], revokedKeyIds: [],
      expectedCompilerRevision: identity.compilerRevision, expectedBindingRevision: identity.bindingRevision,
      supportedRuntimeSemantics: [identity.runtimeSemantics], supportedRuntimeAbis: [runtimeAbi], supportedManifestFormats: [artifact.manifest.format],
      availableCapabilities: requiredCapabilities, verifyBytecode: bytes => { vm.load(bytes); return true; } });
  }
});

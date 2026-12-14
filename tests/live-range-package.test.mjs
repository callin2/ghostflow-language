import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { ControlRuntime } from '../runtimes/wasm/control-runtime.mjs';
import { verifyPortablePackage } from '../tools/portable-package.mjs';
import { build, fixtures, identity, key } from './live-range-package-fixture.mjs';

test('signed UTC Range binds editable start and companion configs before target loading', async () => {
  const wasm = readFileSync(new URL('../target/wasm32-unknown-unknown/release/ghostflow_wasm.wasm', import.meta.url));
  for (const [name, candidate] of Object.entries(await fixtures())) {
    let reached = false;
    const verify = () => verifyPortablePackage(candidate, {
      trustedKeys: [key], revokedKeyIds: [], expectedCompilerRevision: identity.compilerRevision,
      supportedRuntimeSemantics: [identity.runtimeSemantics], availableCapabilities: identity.requiredCapabilities,
      supportedRuntimeAbis: [identity.runtimeAbi, 'GhostFlow/framed-scan-abi-v1'],
      supportedManifestFormats: ['GhostFlow/control-v19', 'GhostFlow/control-v20'],
      expectedBindingRevision: identity.bindingRevision,
      verifyBytecode: async (bytes, { manifest }) => {
        reached = true;
        const runtime = await ControlRuntime.instantiateFramed(wasm, { bytes, manifest }, {
          context: { bootEpoch: 1, terminalCapacity: 64, bindings: [] },
        });
        runtime.dispose();
        return true;
      },
    });
    const valid = name.startsWith('valid-') || name === 'empty';
    if (valid) await verify();
    else await assert.rejects(verify, undefined, name);
    assert.equal(reached, valid, name);
  }
  await assert.rejects(build(20, 9), /bounded TimeSlots/);
});

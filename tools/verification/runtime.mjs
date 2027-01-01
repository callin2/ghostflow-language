import { execFileSync } from 'node:child_process';
import { closeSync, openSync, readFileSync, readSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { assertSameExecution } from '../resolve-dev-wasm.mjs';
import { sha256 } from './common.mjs';

const cwd = fileURLToPath(new URL('../../', import.meta.url));
const wasmFile = fileURLToPath(new URL('../../target/wasm32-unknown-unknown/release/ghostflow_wasm.wasm', import.meta.url));
const buildFile = fileURLToPath(new URL('../../build/build-identity.json', import.meta.url));
let context, revision;

// Reopen the file for every request. Matching size, mtime or build number
// cannot establish byte identity. Keep just one private, immutable snapshot;
// a replacement cannot change the engine of an in-flight verification.
export function createImageReader(file) {
  let image, bytes, scratch, comparison;
  return () => {
    const fd = openSync(file, 'r');
    try {
      if (image) {
        // Probe one byte past the end. Positional reads leave the descriptor
        // at zero for the changed-file path, including short reads.
        let offset = 0;
        while (offset < scratch.length) {
          const count = readSync(fd, scratch, offset, scratch.length - offset, offset);
          if (!count) break;
          offset += count;
        }
        if (offset === bytes.length && bytes.equals(comparison)) return image;
      }
      const snapshot = readFileSync(fd);
      scratch = Buffer.allocUnsafe(snapshot.length + 1);
      comparison = scratch.subarray(0, snapshot.length);
      bytes = snapshot;
      let compiled;
      image = Object.freeze({ wasmSha256: sha256(snapshot), module: () =>
        compiled ??= WebAssembly.compile(snapshot).catch(error => { compiled = undefined; throw error; }) });
      return image;
    } finally {
      closeSync(fd);
    }
  };
}
const wasmImage = createImageReader(wasmFile);

// The official verifier publishes an artifact receipt only after its last
// gate. A live issued identity describes the verification run, never a claim
// that its WASM has already passed (especially for --node-only).
export function loadRuntime() {
  const active = Boolean(process.env.FARM_BUILD_CONTEXT || process.env.FARM_BUILD_IDENTITY_FILE);
  const file = active ? process.env.FARM_BUILD_IDENTITY_FILE : buildFile;
  const record = readFileSync(file, 'utf8');
  if (active) {
    const key = sha256(JSON.stringify([process.env.FARM_BUILD_CONTEXT, file, record]));
    if (key !== context) {
      execFileSync(process.execPath, ['scripts/require-build-context.mjs'], { cwd });
      context = key;
    }
  }
  const receipt = JSON.parse(record);
  const identity = active ? receipt : receipt.identity;
  const { wasmSha256, module } = wasmImage();
  revision ??= execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim();
  assertSameExecution(cwd, revision, identity.sourceSHA);
  if ((!active && receipt.wasmSha256 !== wasmSha256) || identity.schema !== 1 ||
      identity.repo !== 'github.com/callin2/ghostflow-language' ||
      !Number.isSafeInteger(identity.buildNumber) || identity.buildNumber < 1 ||
      identity.buildVersion !== `${identity.baseVersion}-build.${identity.buildNumber}`) {
    throw Error('Verification requires the matching identified WASM build');
  }
  return { module, identity, identityScope: active ? 'verification-run' : 'wasm-build', wasmSha256 };
}

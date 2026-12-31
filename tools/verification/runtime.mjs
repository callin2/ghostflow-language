import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { assertSameExecution } from '../resolve-dev-wasm.mjs';
import { sha256 } from './common.mjs';

const cwd = fileURLToPath(new URL('../../', import.meta.url));
const wasmFile = new URL('../../target/wasm32-unknown-unknown/release/ghostflow_wasm.wasm', import.meta.url);
const buildFile = new URL('../../build/build-identity.json', import.meta.url);
let context, revision;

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
  const bytes = readFileSync(wasmFile);
  const wasmSha256 = sha256(bytes);
  revision ??= execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim();
  assertSameExecution(cwd, revision, identity.sourceSHA);
  if ((!active && receipt.wasmSha256 !== wasmSha256) || identity.schema !== 1 ||
      identity.repo !== 'github.com/callin2/ghostflow-language' ||
      !Number.isSafeInteger(identity.buildNumber) || identity.buildNumber < 1 ||
      identity.buildVersion !== `${identity.baseVersion}-build.${identity.buildNumber}`) {
    throw Error('Verification requires the matching identified WASM build');
  }
  return { bytes, identity, identityScope: active ? 'verification-run' : 'wasm-build', wasmSha256 };
}

import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';

// Installation/build time only. Read both objects from the same fetched commit;
// do not mutate the checkout, consult CI, or fall back to a cached release.
export function resolveDevWasm(checkout) {
  const git = (...args) => execFileSync('git', ['-C', checkout, ...args], {maxBuffer: 32 * 1024 * 1024});
  const origin = git('config', '--get', 'remote.origin.url').toString().trim();
  if (!/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)callin2\/ghostflow-language(?:\.git)?$/.test(origin)) throw Error('Unexpected Language origin');
  const advertised = git('ls-remote', '--exit-code', origin, 'refs/heads/dev').toString().trim();
  const revision = /^([a-f0-9]{40})\s+refs\/heads\/dev$/.exec(advertised)?.[1];
  if (!revision) throw Error('Language dev revision unavailable');
  git('fetch', '--no-tags', '--no-write-fetch-head', origin, revision);
  const member = name => git('show', `${revision}:artifacts/wasm/${name}`);
  const record = member('build-identity.json');
  const {identity, wasmSha256} = JSON.parse(record);
  const wasm = member('ghostflow_wasm.wasm');
  if (identity?.schema !== 1 || identity.repo !== 'github.com/callin2/ghostflow-language' ||
      !/^[0-9a-f]{40}$/.test(identity.sourceSHA) || !Number.isSafeInteger(identity.buildNumber) || identity.buildNumber < 1 ||
      identity.buildVersion !== `${identity.baseVersion}-build.${identity.buildNumber}` ||
      createHash('sha256').update(wasm).digest('hex') !== wasmSha256 || !WebAssembly.validate(wasm)) throw Error('Invalid Language dev WASM or build identity');
  return {revision, identity, wasmSha256, record, wasm};
}

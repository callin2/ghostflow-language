import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {realpathSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import {isDeepStrictEqual} from 'node:util';

// Compare the complete execution inputs, including JS adapters and data, not
// just the WASM. Unknown inputs are significant until classified here.
export function assertSameExecution(checkout, selected, built) {
  if (![selected,built].every(id => /^[a-f0-9]{40}$/.test(id))) throw Error('Invalid Language revision');
  if (selected === built) return;
  const changes = execFileSync('git', ['-C',checkout,'diff','--no-renames','--name-only','-z',built,selected,'--'], {encoding:'utf8'});
  const changed = changes.split('\0').find(path => path &&
    !/^(?:(?:docs|tests)\/|\.github\/pull_request_template(?:\.\w+)?\.md$|(?:AGENTS|README|CONTRIBUTING|CHANGELOG)(?:\.\w+)?\.md$|tools\/(?:verify-language|resolve-dev-wasm)\.mjs$)/.test(path));
  if (changed) throw Error(`Language execution input differs: ${changed}`);
}

// Offline consumers use the selected checkout and the original Simulator
// receipt. Never rewrite the revision at which the Simulator was built.
export function verifyInstalledRuntime(checkout, runtime, bytes) {
  const git = (...args) => execFileSync('git',['-C',checkout,...args],{encoding:'utf8'}).trim();
  const revision = git('rev-parse','HEAD');
  if (realpathSync(git('rev-parse','--show-toplevel')) !== realpathSync(checkout) || git('status','--porcelain','--untracked-files=no')) throw Error('Unclean Language checkout');
  const record = readFileSync(join(checkout,'artifacts/wasm/build-identity.json'));
  const {identity,wasmSha256} = JSON.parse(record);
  const sha = data => createHash('sha256').update(data).digest('hex');
  if (identity?.repo !== 'github.com/callin2/ghostflow-language' || runtime.development !== undefined ||
      runtime.languageDev?.manifestSha256 !== sha(record) || !isDeepStrictEqual(identity,runtime.languageDev.buildIdentity) ||
      runtime.wasmSha256 !== wasmSha256 || sha(bytes) !== wasmSha256 ||
      sha(readFileSync(join(checkout,'artifacts/wasm/ghostflow_wasm.wasm'))) !== wasmSha256 || !WebAssembly.validate(bytes))
    throw Error('Language runtime or build record differs');
  assertSameExecution(checkout,revision,runtime.revision);
  return {revision,identity,wasmSha256};
}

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

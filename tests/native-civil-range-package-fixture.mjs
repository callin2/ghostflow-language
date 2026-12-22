import { historicalTransport } from './fixtures/history/read-transport.mjs';
import { pathToFileURL } from 'node:url';
export const publicKeyBytes = Buffer.from('d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a', 'hex');
export const rangeIdentity = {
  compilerRevision: 'c0bef0e', runtimeSemantics: 'GhostFlow/runtime-semantics-v1',
  runtimeAbi: 'GhostFlow/context-scan-abi-v5',
  requiredCapabilities: [{ kind: 'actuator', name: 'pump', type: 'bool' }],
  bindingRevision: 'virtual-two-output-v1',
};

export async function civilRangeFixture(scenario = 'valid') {
  return JSON.parse(historicalTransport('native-civil-range-package-fixture-10de6332.gz.b64', scenario));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.stdout.write(historicalTransport('native-civil-range-package-fixture-10de6332.gz.b64', process.argv[2] ?? 'valid'));
}

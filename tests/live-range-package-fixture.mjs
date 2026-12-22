import { historicalTransport } from './fixtures/history/read-transport.mjs';
import { pathToFileURL } from 'node:url';
import { buildPortablePackage } from '../tools/portable-package.mjs';

const stored = JSON.parse(historicalTransport('live-range-package-fixture-10de6332.gz.b64', 'valid'));
const publicKey = await crypto.subtle.importKey('raw', Uint8Array.from(stored.publicKey), 'Ed25519', false, ['verify']);
export const key = { keyId: 'live-range-test', publicKey };
export const identity = {
  compilerRevision: 'c0bef0e', runtimeSemantics: 'GhostFlow/runtime-semantics-v1',
  runtimeAbi: 'GhostFlow/context-scan-abi-v5', bindingRevision: 'virtual-two-output-v1',
  requiredCapabilities: [{ kind: 'actuator', name: 'pump', type: 'bool' }],
};

export async function build(version, capacity = 8, initial = '[time`06:00`, time`06:15`]') {
  const slots = version === 20;
  const source = `<!-- ghostflow:gfb30 -->
# Live UTC Range

<!-- ghostflow:anchor id=GF-ASSUME-RANGE kind=assumption status=unconfirmed origin=ai -->
> Test the signed UTC start by exposing the ten-minute interval on the pump output.

\`\`\`ghost
control Water {
  config enabled: Bool = true { access = operator; }
  config start: ${slots ? `TimeSlots<1min, ${capacity}> = ${initial} { access = operator; }`
    : 'TimeOfDay = time`06:00` { min = time`05:00`; max = time`07:00`; step = 1min; access = operator; }'}
  // ghostflow:link id=GF-ASSUME-RANGE relation=assumes
  schedule watering: ${slots ? 'DailySlots<1min>' : 'Daily'} {
    timezone = "UTC";
    ${slots ? 'selected' : 'at'} = start;
    dst_missing = skip;
    dst_repeated = first;
    basis = range(10min);
    when = true;
    cancel_when = false;
    clock = trusted_only;
    gap = skip_after(60s);
    recovery = baseline;
    fallback = skip;
  }
  output pump: Bool;
  // ghostflow:link id=GF-ASSUME-RANGE relation=assumes
  pump <- watering.active;
}
\`\`\`
`;
  const { privateKey } = await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify']);
  return buildPortablePackage(source, { ...identity, runtimeAbi: 'GhostFlow/unified-scan-v1' }, {
    filename: 'live.ghost.md', signers: [{ keyId: key.keyId, privateKey }],
  });
}

export async function fixtures() {
  return Object.fromEntries(stored.cases.map(([name, text]) => [name, JSON.parse(text)]));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.stdout.write(historicalTransport('live-range-package-fixture-10de6332.gz.b64', process.argv[2] ?? 'valid'));
}

import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { compileSource } from '../tools/toolchain.mjs';
import { buildPortablePackage, serializePortablePackage } from '../tools/portable-package.mjs';
import { canonicalJson } from '../tools/canonical-json.mjs';

const { publicKey, privateKey } = await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify']);
export const key = { keyId: 'live-range-test', publicKey };
export const identity = {
  compilerRevision: 'c0bef0e', runtimeSemantics: 'GhostFlow/runtime-semantics-v1',
  runtimeAbi: 'GhostFlow/context-scan-abi-v5', bindingRevision: 'virtual-two-output-v1',
  requiredCapabilities: [{ kind: 'actuator', name: 'pump', type: 'bool' }],
};
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

export async function build(version, capacity = 8, initial = '[time`06:00`, time`06:15`]') {
  const slots = version === 20;
  const source = `# Live UTC Range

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
  const compilation = await compileSource(source, { filename: 'live.ghost.md' });
  return buildPortablePackage(compilation, identity, {
    signers: [{ keyId: key.keyId, privateKey }], verifyCompilation: compileSource,
  });
}

export async function fixtures() {
  const cases = { empty: await build(20, 1, '[]') };
  for (const version of [19, 20]) {
    const valid = await build(version);
    cases[`valid-${version}`] = valid;
    const damaged = structuredClone(valid);
    damaged.signatures[0].signatureBase64 = Buffer.alloc(64).toString('base64');
    cases[`signature-${version}`] = damaged;
    const mutations = {
      zone: s => s.timezone = 'Asia/Seoul', site: s => s.site++, gap: s => s.policy.gapMs++,
      duration: s => s.policy.basis.durationMs++, clock: s => s.policy.clock = 'other',
      extra: s => s.dueInput = 'fake', when: s => s.policy.when = 'false',
      access: (_, c) => c.settings.access = 'designer', id: (_, c) => c.id++,
      companion: (_, c, m) => m.configs[0].value = false,
      metadata: (_, c) => c.settings.extra = true,
      format: (_, c, m, p) => p.manifest.format = m.format = `GhostFlow/control-v${39 - version}`,
      abi: (_, c, m, p) => p.identity.runtimeAbi = 'GhostFlow/framed-scan-abi-v1',
      ...(version === 19 ? {
        start: s => s.policy.basis.startConfig = 'enabled', startId: s => s.policy.basis.startConfigId++,
        initial: (s, c) => c.value = s.atMs += 60000, max: (_, c) => c.settings.max -= 60000,
        step: (_, c) => c.settings.step *= 2, stepType: (_, c) => c.settings.stepType = 'Int',
        fraction: (_, c) => c.value += 0.1,
      } : {
        selected: s => s.selectedConfig = 'enabled', grid: (s, c) => s.gridMs = c.gridMs = 120000,
        capacity: (_, c) => c.capacity = 9, duplicate: s => s.slots[1] = s.slots[0],
        initial: (s, c) => { s.slots[0]--; c.value[0] -= 60000; },
        string: (_, c) => c.value[0] = String(c.value[0]), type: (_, c) => c.type = 'Number',
      }),
    };
    for (const [name, mutate] of Object.entries(mutations)) {
      const candidate = structuredClone(valid);
      const { payload } = candidate;
      const m = JSON.parse(Buffer.from(payload.manifest.contentBase64, 'base64'));
      mutate(m.schedules[0], m.configs[1], m, payload);
      const manifest = Buffer.from(canonicalJson(m));
      payload.manifest.contentBase64 = manifest.toString('base64');
      payload.manifest.sha256 = hash(manifest);
      const bytes = Buffer.from(canonicalJson(payload));
      candidate.payloadSha256 = hash(bytes);
      candidate.signatures[0].signatureBase64 = Buffer.from(await crypto.subtle.sign('Ed25519', privateKey, bytes)).toString('base64');
      cases[`${name}-${version}`] = candidate;
    }
  }
  return cases;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const raw = Buffer.from(await crypto.subtle.exportKey('raw', publicKey));
  process.stdout.write(JSON.stringify({ publicKey: [...raw], cases: Object.entries(await fixtures()).map(([name, p]) => [name, serializePortablePackage(p)]) }));
}

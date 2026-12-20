import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { encode } from '@toon-format/toon';
import profile from '../contracts/runtime-profile.json' with { type: 'json' };
import vector from './fixtures/runtime-parity/frames.json' with { type: 'json' };
import { compileSource, writeArtifact } from '../tools/toolchain.mjs';
import { compileSource as browserCompile } from '../tools/browser-toolchain.mjs';
import { requireUnifiedProfile } from '../tools/runtime-features.mjs';
import { ControlRuntime } from '../runtimes/wasm/control-runtime.mjs';
import { runScenario } from '../tools/ghostsim.mjs';
import { createLiveSession } from '../tools/ghostsim-live.mjs';
import { buildPortablePackage, verifyPortablePackage } from '../tools/portable-package.mjs';
import { GhostFlowRuntime } from '../runtimes/wasm/ghostflow-runtime.mjs';

const filename = 'program.ghost.md';
const text = readFileSync(new URL(`fixtures/runtime-parity/${filename}`, import.meta.url), 'utf8');
const artifact = await compileSource(text, { filename });
const { manifest, bytes } = artifact;
const wasm = readFileSync(new URL('../target/wasm32-unknown-unknown/release/ghostflow_wasm.wasm', import.meta.url));
const context = { bootEpoch: 7, terminalCapacity: 32, bindings: [] };
const { frames, permit } = vector;
const wallStart = frames[0].wallMs;
const coverage = { coverageStartMs: wallStart - 1, coverageEndMs: frames.at(-1).wallMs + 1 };
const day = ms => Math.floor((ms + 9 * 3600000) / 86400000);

function facts({ wallMs, event, enabled }, programFingerprint, position) {
  const [visit, ...solar] = manifest.schedules;
  const revisions = { providerRevision: 'fixture', contextRevision: vector.timezone };
  return {
    clock: { monotonicMs: wallMs - wallStart, wallMs, bootEpoch: context.bootEpoch, uncertaintyMs: 0,
      trusted: true, unknownReason: null, sourceRevision: 'rtc' },
    natural: [],
    settings: enabled === undefined ? null : { programFingerprint, eventId: 'operator-0', baseRevision: 0,
      position, origin: 'operatorEdit', changes: [{ configId: manifest.configs[0].id,
        result: { ok: true, type: 'Bool', value: enabled } }] },
    schedules: [{ site: visit.site, ...coverage, calendar: null, provider: null,
      rows: event !== 'visit' ? [] : [{ sourceDay: day(wallMs), slotKey: 0, minuteOfDay: 1, fold: 0,
        eventId: '', eventKind: 'civil', instantMs: wallMs, withdrawn: false, ...revisions }] }],
    solars: solar.map(({ site, timezone, latitude, longitude, event, offsetMs }) => {
      const instant = frames.find(f => f.event === event).wallMs;
      return { site, timezone, latitude, longitude, event: event === 'rise' ? 0 : 1, offsetMs, ...coverage,
        rows: [{ sourceDay: day(instant), scheduledWallMs: instant, availability: 0,
          fallbackWallMs: null, unavailableReason: null, ...revisions }] };
    }),
  };
}

test('browser and Node compile the same shared profile; bad targets and requirements fail closed', async () => {
  const browser = await browserCompile(text, { filename });
  assert.deepEqual([...browser.bytes], [...bytes]);
  assert.deepEqual(browser.manifest, manifest);
  await assert.rejects(compileSource(`<!-- ghostflow:gfb30 -->\n${text}`, { filename }), /duplicate/);
  const documented = await browserCompile(`\uFEFF~~~text\n<!-- ghostflow:gfb31 -->\n~~~\n${text}`, { filename });
  assert.deepEqual(documented.bytes, browser.bytes);
  assert.equal(artifact.sourceDocument.format, profile.sourceDocument);
  assert.equal(bytes.subarray(0, 4).toString(), profile.bytecodeFormat);
  assert.equal(bytes[6], profile.featureBits.settings | profile.featureBits.context);
  const request = { ...profile, version: bytes.readUInt16LE(4), manifest };
  requireUnifiedProfile(request);
  for (const version of [29, 31, 286]) {
    assert.throws(() => requireUnifiedProfile({ ...request, version }), /mismatch/);
    await assert.rejects(compileSource(text.replace('gfb30', `gfb${version}`), { filename }), /target/);
  }
  assert.throws(() => requireUnifiedProfile({ ...request, runtimeSemantics: 'GhostFlow/runtime-semantics-v2' }), /semantics/);
  assert.throws(() => requireUnifiedProfile({ ...request, runtimeAbi: profile.budgetAbi }), /ABI/);
  await assert.rejects(ControlRuntime.instantiateFramed(wasm, { ...artifact,
    manifest: { ...manifest, requiredRuntimeFeatures: ['future-control'] } }, { context }), /unsupported required runtime feature/);
  const future = Buffer.from(bytes);
  future.writeUInt16LE(31, 4);
  await assert.rejects(ControlRuntime.instantiateFramed(wasm, { ...artifact, bytes: future }, { context }), /mismatch|format/);
});

test('target selection does not rewrite a mixed-newline source document', async () => {
  const unmarked = '# 한글 원문\r\n\r\n```ghost\ncontrol Check { output lamp: Bool; lamp <- true; }\n```\n';
  const marked = unmarked.replace('\r\n', '\r\n<!-- ghostflow:gfb30 -->\r\n');
  for (const [source, version] of [[unmarked, 1], [marked, 30]]) {
    const compiled = await compileSource(source, { filename });
    assert.equal(compiled.bytes.readUInt16LE(4), version);
    assert.equal(compiled.sourceDocument.text, source);
  }
});

test('signed unified package admits a different compiler build but requires the exact execution profile', async t => {
  const { publicKey, privateKey } = await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify']);
  const { runtimeAbi, runtimeSemantics, manifestFormat } = profile;
  const requiredCapabilities = [
    { kind: 'actuator', name: 'lamp', type: 'bool' },
    ...manifest.sensors.map(({ name }) => ({ kind: 'sensor', name, type: 'bool' })),
  ];
  const pkg = await buildPortablePackage(artifact, { compilerRevision: 'producer', runtimeAbi, runtimeSemantics,
    requiredCapabilities, bindingRevision: 'virtual' }, { signers: [{ keyId: 'test', privateKey }],
    verifyCompilation: compileSource, onDiagnostic() {} });
  const vm = await GhostFlowRuntime.instantiate(wasm);
  t.after(() => vm.dispose());
  const options = { trustedKeys: [{ keyId: 'test', publicKey }], revokedKeyIds: [],
    expectedCompilerRevision: 'another-build', supportedRuntimeSemantics: [runtimeSemantics],
    supportedRuntimeAbis: [runtimeAbi], supportedManifestFormats: [manifestFormat],
    availableCapabilities: requiredCapabilities, expectedBindingRevision: 'virtual',
    verifyBytecode: code => { vm.load(code); return true; } };
  await verifyPortablePackage(pkg, options);
  await assert.rejects(verifyPortablePackage(pkg, { ...options, supportedRuntimeAbis: [profile.budgetAbi] }), /unsupported runtime ABI/);
  await assert.rejects(verifyPortablePackage(pkg, { ...options, availableCapabilities: [] }), /missing required capability/);
});

test('ghostsim, browser WASM and PC native agree on settings, logical buttons and Seoul schedule edges', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'runtime-parity-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const module = join(dir, 'lamp.gfb'), tape = join(dir, 'frames.json'), scenario = join(dir, 'scenario.toon');
  writeArtifact(artifact, module);
  const live = await createLiveSession(module, { context });
  t.after(() => live.dispose());
  const runtime = await ControlRuntime.instantiateFramed(wasm, artifact, { context });
  t.after(() => runtime.dispose());
  const { programFingerprint } = runtime.contextSnapshot().state;
  const actions = [], steps = [], expected = [];
  for (const [scanId, frame] of frames.entries()) {
    const nowMs = frame.wallMs - wallStart;
    const contextFacts = facts(frame, programFingerprint, scanId + 1);
    const samples = {}, inputs = [];
    for (const sensor of manifest.sensors) {
      const value = sensor.name === 'permit' ? permit : frame.button;
      samples[sensor.name] = { value, quality: 'Good', epoch: 1, id: scanId + 1, timestampMs: nowMs };
      actions.push({ kind: 'sample', name: sensor.name, ...samples[sensor.name] });
      inputs.push({ name: sensor.name, value, staleMs: sensor.staleMs, recoverSamples: sensor.recoverSamples });
    }
    actions.push({ kind: 'scan', atMs: nowMs, contextFacts });
    steps.push({ scanId, logicalTimeMs: nowMs, inputs, ...contextFacts });
    const { vm } = runtime.step({ nowMs, samples, contextFacts });
    const row = live.scan(nowMs, inputs.map(({ name, value }) => ({ name, value, type: 'Bool' })), contextFacts);
    assert.deepEqual(row.requestedVirtualIntent, vm.requested);
    assert.deepEqual(row.safeVirtualIntent, vm.safe);
    assert.equal(vm.safe.lamp, frame.lamp, `scan ${scanId}`);
    assert.equal(vm.requested.lamp, frame.lamp);
    expected.push({ requested: vm.requested, safe: vm.safe, settings: runtime.contextSnapshot().state.settings });
  }
  writeFileSync(tape, JSON.stringify({ profile: 'context-unified-v1', activation: context, steps }));
  const native = execFileSync('target/release/examples/context_tape', [module, tape], { encoding: 'utf8' })
    .trim().split('\n').map(row => JSON.parse(row));
  assert.deepEqual(native.map(row => {
    assert.ok(row.accepted, row.error);
    const { requested, safe } = row.outcome.trace;
    return { requested, safe, settings: row.settings.settings };
  }), expected);
  writeFileSync(scenario, encode({ format: 'GhostFlow/scenario-v1', id: 'parity', context,
    initialInputs: [], keyBindings: [], actions }));
  const result = runScenario(module, scenario, { format: 'json' });
  const { scans, error } = JSON.parse(result.encoded);
  assert.ok(result.success, error?.message);
  assert.deepEqual(scans.map(row => ({ requested: row.requestedVirtualIntent, safe: row.safeVirtualIntent,
    settings: row.settingsState.settings })), expected);
});

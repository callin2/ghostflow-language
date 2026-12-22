import assert from 'node:assert/strict';
import test from 'node:test';
import { buildPortablePackage, verifyPortablePackage } from '../tools/portable-package.mjs';

test('the GFB30 reader accepts the calendar manifest issued for the submitted source', async () => {
  const source = ['# Holiday gate', '<!-- ghostflow:gfb30 -->', '```ghost', 'control HolidayGate {',
    ' input permit: Bool; output lamp: Bool; calendar kr_public: HolidayCalendar;',
    ' let holiday = calendar_is(kr_public, day`holiday`, timezone: "Asia/Seoul");',
    ' lamp <- (permit |> recover(false)) && case holiday { ok(value) => !value; fault(_) => false; };', '}', '```'].join('\n');
  const keys = await crypto.subtle.generateKey('Ed25519', false, ['sign','verify']);
  const identity = {compilerRevision:'calendar-test', bindingRevision:'holiday-gate',
    runtimeAbi:'GhostFlow/unified-scan-v1', runtimeSemantics:'GhostFlow/runtime-semantics-v1',
    requiredCapabilities:[{kind:'sensor',name:'permit',type:'bool'},{kind:'actuator',name:'lamp',type:'bool'}]};
  const pkg = await buildPortablePackage(source, identity, {filename:'calendar.ghost.md',signers:[{keyId:'test',privateKey:keys.privateKey}]});
  const verified = await verifyPortablePackage(pkg,{trustedKeys:[{keyId:'test',publicKey:keys.publicKey}],revokedKeyIds:[],
    expectedCompilerRevision:identity.compilerRevision,expectedBindingRevision:identity.bindingRevision,
    supportedRuntimeAbis:[identity.runtimeAbi],supportedRuntimeSemantics:[identity.runtimeSemantics],
    supportedManifestFormats:['GhostFlow/control-v30'],availableCapabilities:identity.requiredCapabilities,
    verifyBytecode(bytes){return new DataView(bytes.buffer,bytes.byteOffset).getUint16(4,true)===30;}});
  assert.equal(verified.source.text,source);
  assert.equal(verified.manifest.calendarConditions.length,1);
});

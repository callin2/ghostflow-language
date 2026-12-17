import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {compileSource} from '../tools/toolchain.mjs';
import {ControlRuntime} from '../runtimes/wasm/control-runtime.mjs';
import {GhostFlowRuntime} from '../runtimes/wasm/ghostflow-runtime.mjs';
import {pidActivation,pidSaturationSource,pidSaturationSteps} from './helpers/pid-saturation-input-vectors.mjs';
import {atSource} from './helpers/at-source.mjs';
import {calendarPacket,exampleCalendars,profile} from '../tools/examples/korean-calendar.mjs';

const filename='issue-90-settings-periodic.ghost.md';
const original=readFileSync(new URL(`fixtures/${filename}`,import.meta.url),'utf8');
const compile=text=>compileSource(text,{filename});
const unified=text=>compile('<!-- ghostflow:gfb30 -->\n'+text);
const fence=body=>'# Program\n\n```ghost\n'+body+'\n```\n';
const wasmFile=new URL('../target/wasm32-unknown-unknown/release/ghostflow_wasm.wasm',import.meta.url);
const timeCases=JSON.parse(readFileSync(new URL('reference/cases/02-time-control.json',import.meta.url))).cases;
for (const [id,minute,slotKey] of [['024',390,0],['032',0,1],['038',360,0],['057',360,1]]) {
  test(`GFB30 civil crossing and rollback REF-03-${id}`,async t=>{
    const c=await unified(timeCases.find(e=>e.id===`REF-03-${id}`).source);
    const vm=await ControlRuntime.instantiateFramed(readFileSync(wasmFile),c,{context:pidActivation});
    t.after(()=>vm.dispose());
    const sourceDay=Date.UTC(2026,8,25)/86400000, instantMs=sourceDay*86400000+(minute-540)*60000;
    const rows=[{sourceDay,minuteOfDay:minute,slotKey,fold:0,eventId:'',eventKind:'civil',instantMs,withdrawn:false,providerRevision:'iana-2026',contextRevision:'seoul'}];
    const step=(delta,nowMs)=>vm.step({nowMs,contextFacts:{clock:{monotonicMs:nowMs,wallMs:instantMs+delta,bootEpoch:7,uncertaintyMs:0,trusted:true,unknownReason:null,sourceRevision:'clock'},natural:[],settings:null,
      schedules:[{site:c.manifest.schedules[0].site,coverageStartMs:instantMs-10,coverageEndMs:instantMs+10,provider:null,calendar:null,rows}]}}).vm.safe.due;
    assert.deepEqual([-1,0,-1,0].map(step),[false,true,false,false]);
  });
}
test('GFB30 separates public holiday and farm working day',async t=>{
  const c=await unified(readFileSync(new URL('../examples/korean-calendar.ghost.md',import.meta.url),'utf8'));
  const vm=await ControlRuntime.instantiate(readFileSync(wasmFile),c,profile);
  t.after(()=>vm.dispose());
  const calendars=exampleCalendars();
  const step=(time,offset)=>vm.step(calendarPacket(c,calendars,'2026-10-09',time,offset)).vm.safe;
  assert.equal(step(0,-1).public_holiday,false);
  const due=step(1,0);
  assert.deepEqual([due.public_holiday,due.farm_work,due.farm_rest],[true,true,false]);
  assert.equal(step(2,0).public_holiday,false);
});
for(const kind of ['pulse','window','run']) test(`GFB30 exact boundary ${kind}`,async t=>{
  let source=atSource({declarations:'',when:'true'});
  if(kind==='window') source=source.replace('basis = pulse;', 'basis = window(10ms);').replace('appointment.due','appointment.open');
  if(kind==='run') source=source.replace('appointment: At','appointment: Daily')
    .replace(/at = datetime[^;]+;/,'timezone = "UTC"; at = time`08:00`; dst_missing = skip; dst_repeated = first;')
    .replace('basis = pulse;','basis = run(10ms, on_time); cancel_when = false;').replace('appointment.due','appointment.active');
  const c=await unified(source);
  const vm=await ControlRuntime.instantiateFramed(readFileSync(wasmFile),c,{context:pidActivation});
  t.after(()=>vm.dispose());
  const step=nowMs=>vm.step({nowMs,contextFacts:{clock:{monotonicMs:nowMs,wallMs:Date.UTC(2026,0,1,8)-1+nowMs,bootEpoch:7,uncertaintyMs:0,trusted:true,unknownReason:null,sourceRevision:'clock'},natural:[],settings:null,schedules:[]}}).vm.safe.alarm;
  assert.deepEqual([0,1,10,11].map(step),[false,true,kind!=='pulse',false]);
});
test('restart is delivered exactly once without a nested module',async t=>{
  const c=await unified(fence(`control Restart {
    type RestartReason = PowerOn | Brownout | Watchdog | Software | Unknown;
    input restart_reason: RestartReason; input restart_event: Bool;
    output lamp: Bool; lamp <- restart_event && restart_reason == Watchdog;
  }`));
  assert.equal(c.bytes[4],30);
  const vm=await ControlRuntime.instantiateFramed(readFileSync(wasmFile),c,{restart:{reasonOrdinal:2,eventPending:true}});
  t.after(()=>vm.dispose());
  assert.throws(()=>vm.step({nowMs:0,inputs:{restart_event:false}}));
  assert.equal(vm.step({nowMs:1}).vm.safe.lamp,true);
  assert.equal(vm.step({nowMs:2}).vm.safe.lamp,false);
});
test('GFB30 scalar executes without a clock provider',async t=>{
  const artifact=await unified(fence('control Scalar { state i: Int = 0; i\' = i + 1; output lamp: Bool; lamp <- i == 1; }'));
  assert.equal(artifact.bytes[6],0);
  const runtime=await ControlRuntime.instantiate(readFileSync(wasmFile),artifact);
  t.after(()=>runtime.dispose());
  assert.equal(runtime.step({nowMs:0}).vm.safe.lamp,false);
  assert.equal(runtime.step({nowMs:1}).vm.safe.lamp,true);
});
test('GFB30 PID does not accumulate hidden demand while clamped',async t=>{
  const c=await unified(fence(pidSaturationSource));
  const runtime=await ControlRuntime.instantiate(readFileSync(wasmFile),c,{context:pidActivation});
  t.after(()=>runtime.dispose());
  assert.deepEqual(pidSaturationSteps().map(step=>{
    const {requested,safe}=runtime.step(step).vm;
    return [requested['roof_vent.position'],safe['roof_vent.position']];
  }),[[92,20],[92,20],[92,20],[92,20],[92,20],[97,97]]);
});
test('Rust WASM loader checks interval, window and PID descriptors',async t=>{
  const vm=await GhostFlowRuntime.instantiate(readFileSync(wasmFile));
  t.after(()=>vm.dispose());
  for(const [text,bit] of [[readFileSync(new URL('fixtures/true-for-certified.input-v1.ghost.md',import.meta.url),'utf8'),32],
    [fence(`control WindowAverageTemperature { input temperature: Temperature;
      signal mean = window_average(temperature, over: 10min, quality: measured, max_age: 2min);
      output cold: Bool; cold <- mean |> map(below(280K)) |> recover(false); }`),16],
    [fence(pidSaturationSource),65]]) {
    const c=await unified(text);
    assert.equal(c.bytes[6],bit);
    vm.load(c.bytes);
    const wrong=c.bytes.slice(); wrong[6]=0;
    assert.throws(()=>vm.load(wrong));
  }
});
test('WASM executes a source-bound GFB30 Periodic edge',async t=>{
  const c=await unified(original);
  const wasm=readFileSync(new URL('../target/wasm32-unknown-unknown/release/ghostflow_wasm.wasm',import.meta.url));
  const runtime=await ControlRuntime.instantiate(wasm,c,{context:{bootEpoch:7,terminalCapacity:16,bindings:[]}});
  t.after(()=>runtime.dispose());
  const scan=monotonicMs=>{
    const wallMs=1790816399999+monotonicMs;
    return runtime.step({nowMs:monotonicMs,contextFacts:{clock:{monotonicMs,wallMs,bootEpoch:7,uncertaintyMs:0,trusted:true,unknownReason:null,sourceRevision:'clock'},natural:[],settings:null,
      schedules:[{site:c.manifest.schedules[0].site,coverageStartMs:wallMs-1,coverageEndMs:wallMs+1,provider:null,calendar:null,rows:[]}]}}).vm.safe.active;
  };
  assert.equal(scan(0),false);
  assert.equal(scan(1),true);
  assert.equal(scan(600001),false);
});
test('single-stream settings and Periodic opt in without changing old output',async()=>{
  const legacy=await compile(original);
  const current=await unified(original);
  assert.equal(legacy.bytes[4],11);
  assert.equal(current.manifest.format,'GhostFlow/control-v30');
  assert.deepEqual([...current.bytes.slice(4,7)],[30,0,3]);
  assert.deepEqual(current.manifest.configs,legacy.manifest.configs);
  assert.deepEqual(current.manifest.schedules,legacy.manifest.schedules);
  assert.ok(current.bytes.length<legacy.bytes.length);
  assert.deepEqual((await compile(original)).bytes,legacy.bytes);
});
test('mandatory unsupported accounting never falls back to ordinary execution',async()=>{
  await assert.rejects(unified(original.replace('control LiveSettingsPeriodic {',`control LiveSettingsPeriodic {
    resource water: BoolActuator;
    account used_time = on_time(water, stage: applied, persistence: durable);`)),/explicit output binding/);
});

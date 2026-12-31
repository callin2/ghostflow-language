import { readFile } from 'node:fs/promises';
import { extractLiterate } from '../../tools/literate.mjs';
import { declarationHeadsLean, isAssignmentName, isProfileName, reservedNamesLean } from '../gfb30-profiles/identifiers.mjs';

const ops = ['==', '<', '<=', '>', '>=', '!='];
const units = ['ms', 's', 'min', 'h'];
const scales = [1, 1000, 60000, 3600000];
const data = s => [...Buffer.from(s)];
const list = xs => JSON.stringify([...xs]);
const name = s => list(data(s));
function check(ok, reason) {
  if (!ok) throw new Error(`GFB30 elapsed: ${reason}`);
}

function checkNames(control,sensor,state,timer,relay,ready) {
  const names = [control,state,timer,...[sensor,relay,ready].filter(Boolean)];
  check(names.every(x => isProfileName(x)), 'invalid profile name');
  check([state,relay,ready].filter(Boolean).every(isAssignmentName), 'invalid assignment name');
  const generated = ['__gf_now_ms',`__gf_timer_since_${timer}`,`__gf_timer_initialized_${timer}`];
  if (sensor) for (const rail of ['value','ok','fault']) generated.push(`__gf_sensor_${rail}_${sensor}`);
  check(new Set([...names,...generated]).size === names.length + generated.length, 'duplicate names');
}

// Witness search only. Lean re-lexes the original bytes, checks the layout
// and regenerates all required statement tokens including repeated names.
function readSource(source, filename) {
  check(typeof filename === 'string' && filename.endsWith('.ghost.md'), 'expected .ghost.md');
  check(typeof source === 'string' && Buffer.byteLength(source) <= 4096 &&
    Buffer.from(source).toString() === source, 'source size or UTF-8');
  const parts = /^<!-- ghostflow:gfb30 -->\n([^`~]*?)```ghost\n([^`]+?\n)```([^`~]*)$/.exec(source);
  check(parts && (!parts[1] || parts[1].endsWith('\n')) && (!parts[3] || parts[3].startsWith('\n')),
    'expected one LF ghost fence');
  const [, pre, body, post] = parts;
  const extracted = extractLiterate(source, { filename });
  check(extracted.bytecodeTarget === '30' && extracted.code === body, 'literate extraction mismatch');
  const tokens = body.match(/[A-Za-z0-9_]+|<-|\|>|[=!<>]=|[^ \t\r\n]/gu);
  const take = () => tokens.shift();
  const expect = x => check(take() === x, `expected ${x}`);
  const id = () => {
    const x = take();
    check(typeof x === 'string' && isProfileName(x), 'identifier');
    return x;
  };
  expect('control');
  const control = id();
  expect('{');
  let state, initial, timer, sensor = '', relay = '', ready = '', condition, test;
  const order = [], declarations = [], connections = [];
  const bool = () => { expect(':'); expect('Bool'); };
  const comparison = () => {
    const ref = id(), op = ops.indexOf(take());
    const literal = /^(0|[1-9]\d*)(ms|s|min|h)$/.exec(take());
    check(op >= 0 && literal, 'expected Duration comparison');
    const count = Number(literal[1]), unit = units.indexOf(literal[2]);
    const ms = count * scales[unit];
    check(Number.isSafeInteger(ms), 'unsafe millisecond threshold');
    return { ref, op: op+13, count, unit, ms };
  };
  while (tokens.length && tokens[0] !== '}') {
    const key = ['input','state','timer','output'].includes(tokens[0]) ? take() : id();
    if (key === 'input') {
      sensor = id(); bool(); order.push(0);
    } else if (key === 'state') {
      state = id(); bool(); expect('=');
      const v = take(); check(['true', 'false'].includes(v), 'Bool initial value');
      initial = v === 'true'; order.push(1);
    } else if (key === 'timer') {
      timer = id(); check(timer !== state, 'duplicate names');
      expect('='); expect('elapsed'); expect('('); expect(state); expect(')'); order.push(2);
    } else if (key === 'output') {
      const out = id(); bool(); declarations.push(out); order.push(out);
    } else if (key === state) {
      expect("'"); expect('='); expect('if');
      if (tokens[0] === '(') {
        check(sensor, 'missing sensor');
        for (const x of ['(',sensor,'|>','recover','(','false',')',')']) expect(x);
      } else condition = comparison();
      for (const x of ['then','!',state,'else',state]) expect(x);
      order.push(3);
    } else {
      expect('<-'); connections.push(key);
      if (tokens[0] === state) {
        expect(state); expect("'"); relay = key; order.push(5);
      } else {
        test = comparison(); ready = key; order.push(7);
      }
    }
    expect(';');
  }
  expect('}');
  const cmp = condition ?? test;
  check(!tokens.length && state && timer && cmp && cmp.ref === timer &&
    Boolean(sensor) !== Boolean(condition) && (!condition || !test ||
      JSON.stringify(condition) === JSON.stringify(test)), 'unsupported transition or threshold');
  const outputs = [relay,ready].filter(Boolean);
  check(outputs.length && [declarations, connections].every(xs => list(xs) === list(outputs)),
    'expected candidate then comparison outputs');
  checkNames(control,sensor,state,timer,relay,ready);
  const layout = order.map(x => typeof x === 'number' ? x : x === relay ? 4 : 6);
  check(layout.length === 3 + Number(Boolean(sensor)) + 2*outputs.length &&
    new Set(layout).size === layout.length && layout.includes(3), 'statement set');
  const prior = layout.slice(0,layout.indexOf(3));
  check(!prior.includes(5) && !prior.includes(7), 'transition must precede connections');
  const before = tag => layout.slice(0,layout.indexOf(tag))
    .reduce((n,i) => n + (i === 1 ? 2 : i === 2 ? 3 : 1),0);
  const site = sensor ? before(3)+3 : 0;
  const origin = sensor ? before(0)+1 : 0;
  return { control, sensor, state, initial, timer, relay, ready, site, origin, ...cmp,
    layout: `⟨${name(pre)},${name(body)},${name(post)},${list(layout)}⟩` };
}

// The target reader has no source parameter. Check every slot, length,
// branch displacement, recovery site copy and the end of the module.
function readTarget(bytes) {
  check(bytes instanceof Uint8Array && bytes.length <= 16384, 'expected bounded Uint8Array');
  const b = Buffer.from(bytes);
  let pos = 0;
  function take(n) {
    check(pos+n <= b.length, 'truncated GFB');
    const v = b.subarray(pos,pos+n); pos += n; return v;
  }
  const expect = (...xs) => check(take(xs.length).equals(Buffer.from(xs)), `GFB mismatch at ${pos-xs.length}`);
  const u16 = () => take(2).readUInt16LE();
  const blob = () => take(take(4).readUInt32LE());
  const text = (prefix = '') => {
    const s = take(u16()).toString();
    check(s.startsWith(prefix) && /^[a-zA-Z_]\w*$/.test(s), 'GFB name');
    return s.slice(prefix.length);
  };
  expect(71,70,66,49,30,0,0);
  const control = text();
  expect(1,0,0,0);
  const inputs = u16();
  check(inputs === 1 || inputs === 4, 'GFB inputs');
  let sensor = '';
  if (inputs === 4) {
    sensor = text('__gf_sensor_value_'); expect(1);
    check(sensor && text('__gf_sensor_ok_') === sensor, 'ok rail'); expect(1);
    check(text('__gf_sensor_fault_') === sensor, 'fault rail'); expect(2);
  }
  check(text() === '__gf_now_ms', 'clock'); expect(2,3,0);
  const state = text(); expect(1);
  const init = take(1)[0]; check(init <= 1, 'GFB initial');
  const timer = text('__gf_timer_since_'); expect(2,...Array(8).fill(0));
  check(text('__gf_timer_initialized_') === timer, 'initialized rail'); expect(1,0,1,0);
  check(text() === 'control', 'task'); expect(0,0,0,0);
  const caps = blob();
  expect(3,0,0,0);
  const transition = blob(); expect(1,0);
  const since = blob(); expect(2,0,2,0,0,0,1,1);
  const n = u16();
  check(n === 1 || n === 2, 'output count');
  const outputs = [], expectedCaps = [];
  for (let j=0; j<n; j++) {
    const out = text(); expect(1);
    outputs.push([out,blob()]);
    expectedCaps.push(1,8,0,...data('actuator'),out.length%256,out.length>>8,...data(out),1);
  }
  expect(0,0);
  check(pos === b.length && caps.equals(Buffer.from([...expectedCaps,2,n,0])), 'capabilities or trailing bytes');
  const clock = inputs-1;
  const toggle = [30,7,0,4,0,0,10,31,3,0,4,0,0];
  let site = 0, origin = 0;
  if (sensor) {
    check(transition.length === 58, 'toggle length');
    site = transition.readUInt32LE(41);
    origin = transition[39]-32;
    check(site > 0 && origin > 0 && origin < 16 && transition.equals(Buffer.from([
      3,1,0,30,6,0,3,0,0,31,2,0,1,0,3,1,0,30,4,0,32,31,5,0,3,2,0,33,19,
      3,1,0,30,4,0,32,31,1,0,32+origin,56,...transition.subarray(41,45),...toggle])), 'recovery');
  } else check(transition.subarray(-13).equals(Buffer.from(toggle)), 'timer toggle');
  check(since.equals(Buffer.from([4,2,0,10,30,6,0,3,clock,0,31,transition.length+16,0,
    ...transition,4,0,0,13,30,6,0,4,1,0,31,3,0,3,clock,0])), 'epoch transition');
  let relay = '';
  if (outputs[0][1].equals(Buffer.from([5,0,0]))) relay = outputs.shift()[0];
  check(outputs.length <= 1 && (!sensor || outputs.length), 'comparison output');
  const [ready = '', output] = outputs[0] ?? [];
  checkNames(control,sensor,state,timer,relay,ready);
  const cmp = sensor ? output : transition.subarray(0,-13);
  check((!output || output.equals(cmp)) && cmp.subarray(0,17).equals(Buffer.from(
    [4,2,0,30,10,0,3,clock,0,4,1,0,20,31,1,0,32])), 'duration instructions');
  let ms, exponent = 0, fraction = 0, at = 18;
  if (cmp[17] === 2) {
    check(cmp.length >= 27, 'truncated literal');
    const bits = cmp.readBigUInt64LE(18);
    exponent = Number(bits >> 52n); fraction = Number(bits % (1n<<52n));
    ms = cmp.readDoubleLE(18); at += 8;
    check(Number.isSafeInteger(ms) && ms >= 16, 'noncanonical f64');
  } else {
    ms = cmp[17]-32; check(ms >= 0 && ms < 16, 'small constant');
  }
  const op = cmp[at] === 13 && cmp[at+1] === 10 ? 18 : cmp[at];
  check(cmp[at] >= 13 && cmp[at] <= 17 && cmp.length === at+(op === 18 ? 2 : 1), 'comparison opcode');
  return { control,sensor,state,initial:init === 1,timer,relay,ready,op,ms,exponent,fraction,site,origin };
}

const theorems = ['readsOriginal','readsArtifact','binding','representable','scaled_exact',
  'nearest_exact','subtraction','compare_scaled','predicate_correct','deadline',
  'step_correct','scan_bounds','history','actualStep','actualHistory'].map(x => `GFB30Elapsed.${x}`);
const scope = 'GFB30 (zero feature byte): one Bool toggle (healthy sensor with recover(false) or elapsed comparison), ' +
  'one elapsed timer, optional candidate and comparison requested outputs. All finite accepted nondecreasing ' +
  'integer-ms histories through 2^53-1. Structured bytecode semantics, exact representability; excludes Rust/JS ' +
  'execution, metadata, diagnostics, commit failures and physical effects.';

export async function prepareProof({source, filename, bytes}) {
  const p = readSource(source,filename);
  check(bytes instanceof Uint8Array && bytes.length <= 16384, 'expected bounded Uint8Array');
  const raw = Buffer.from(bytes);
  const t = readTarget(raw);
  for (const k of ['control','sensor','state','initial','timer','relay','ready','op','ms','site','origin'])
    check(p[k] === t[k], `source/GFB mismatch: ${k}`);
  const fields = x => [name(x.control),name(x.sensor),name(x.state),x.initial,name(x.timer),
    name(x.relay),name(x.ready)].join(',');
  const rel = ['eq','lt','le','gt','ge','ne'][p.op-13];
  const base = await readFile(new URL('Elapsed.lean',import.meta.url),'utf8');
  const marker = '/- PROFILE_NAMES -/ []';
  const heads = '/- DECLARATION_HEADS -/ []';
  check(base.split(marker).length === 2, 'profile name marker');
  check(base.split(heads).length === 2, 'declaration heads marker');
  const lean = base.replace(marker,() => reservedNamesLean).replace(heads,() => declarationHeadsLean) + `
namespace GFB30Elapsed
set_option maxRecDepth 32768
set_option maxHeartbeats 8000000
def original : Bytes := ${name(source)}
def layout : Layout := ${p.layout}
def src : Source := ⟨${fields(p)},.${rel},${p.count},${p.unit}⟩
def artifact : Bytes := ${list(raw)}
def tgt : Target := ⟨${fields(t)},${t.op},⟨${t.ms},${t.exponent},${t.fraction}⟩,${t.site},${t.origin}⟩
theorem readsOriginal : readsSource original layout src = true := by decide
theorem readsArtifact : readsTarget artifact tgt = true := by decide
theorem binding : Matches src tgt ∧ Exact src.ms ∧
    (tgt.site = recoverySite layout src ∧ tgt.origin = inputOrigin layout src) := by
  exact ⟨by decide, representable _ (by decide), by decide⟩
theorem actualStep (s : State) (i : Scan) (lo : s.since ≤ i.now) (hi : i.now ≤ limit) :
    readsSource original layout src = true ∧ readsTarget artifact tgt = true ∧
    targetStep tgt s i = sourceStep src s i ∧ SafeStep s i (targetStep tgt s i) := by
  have eq := step_correct src tgt binding.1 s i
  exact ⟨readsOriginal,readsArtifact,eq,eq.symm ▸ scan_bounds src s i lo hi⟩
theorem actualHistory (xs : List Scan) (h : Accepted 0 xs) :
    readsSource original layout src = true ∧ readsTarget artifact tgt = true ∧
    Matches src tgt ∧ Exact src.ms ∧ (tgt.site = recoverySite layout src ∧ tgt.origin = inputOrigin layout src) ∧
    run (targetStep tgt) ⟨tgt.init,0,false⟩ xs = run (sourceStep src) ⟨src.initial,0,false⟩ xs ∧
    Safe ⟨tgt.init,0,false⟩ xs (run (targetStep tgt) ⟨tgt.init,0,false⟩ xs) := by
  refine ⟨readsOriginal,readsArtifact,binding.1,binding.2.1,binding.2.2,?_⟩
  rw [show tgt.init = src.initial by decide]
  exact history src tgt binding.1 ⟨src.initial,0,false⟩ 0 xs (by decide) h
end GFB30Elapsed
${theorems.map(x => `#print axioms ${x}`).join('\n')}
`;
  return {lean,scope,theorems:[...theorems]};
}

import {readFile} from 'node:fs/promises';
import {parseControl} from '../../tools/control.mjs';
import {extractLiterate} from '../../tools/literate.mjs';
import {declarationHeadsLean, isAssignmentName, isProfileName, reservedNamesLean} from '../gfb30-profiles/identifiers.mjs';

const read = path => readFile(new URL(path, import.meta.url), 'utf8');
const requireProfile = (ok, detail) => {
  if (!ok) throw new Error(`GFB30 Bool profile: ${detail}`);
};

// Include named sections verbatim, so the standalone file needs no local oleans.
function section(text, start, end) {
  const first = text.indexOf(start);
  const last = text.indexOf(end, first + start.length);
  requireProfile(first >= 0 && last > first, `missing Lean section ${start}`);
  return text.slice(first, last);
}

async function kernelSource() {
  const [profile, source, envelope, loader, machine, recovery, state] = await Promise.all([
    'Profile.lean', '../bool-translation-validation/SourceReader.lean',
    '../bool-translation-validation/ModuleEnvelope.lean', '../bool-translation-validation/ModuleLoader.lean',
    '../bool-sensor-validation/SensorMachine.lean', '../bool-sensor-state-validation/SensorStateRecovery.lean',
    '../bool-sensor-state-validation/SensorStateMachine.lean',
  ].map(read));
  const reader = section(source, 'def continuation', '  | literal (value : Bool)') +
    '  | recovered (sensor : String) (fallback : Bool)\n' +
    section(source, '  | literal (value : Bool)', 'def reserved') +
    `def reserved : List String := ${reservedNamesLean}
def declarationHeads : List String := ${declarationHeadsLean}
def isName (s : String) : Bool :=
  match ascii s with
  | b :: rest => rest.length < 96 && letter b && rest.all nameTail &&
      (b :: rest).take 5 != [95,95,103,102,95] && s != "_" && !reserved.contains s
  | [] => false

` + section(source, 'abbrev Parser', '    | "(" :: rest') +
    `    | "(" :: s :: "|>" :: "recover" :: "(" :: b :: ")" :: ")" :: rest =>
      if isName s && (b == "true" || b == "false") then
        some (.recovered s (b == "true"), rest) else none
` + section(source, '    | "(" :: rest', 'inductive Declaration');
  return profile
    .replace('-- @source-reader', reader)
    .replace('-- @module-primitives', section(envelope, 'def u16', 'def code') +
      section(envelope, 'def letter', 'def branching'))
    .replace('-- @module-reader', section(loader, 'abbrev Reader', 'def readExpression'))
    .replace('-- @machine-types', section(machine, 'structure NumberOps', 'def step'))
    .replace('-- @readings', section(machine, 'inductive Fault', 'def expected'))
    .replace('-- @step', section(recovery, 'def step', 'def recoverCode'))
    .replace('-- @execute', section(state, 'def execute', 'theorem steps_execute'))
    // No executable is needed: keep the transparent definitions for kernel
    // reduction, without compiling nested StateT readers to native code.
    .replace(/^def /gm, 'noncomputable def ');
}

const octets = text => [...Buffer.from(text)];
const u16 = n => [n & 255, n >>> 8];
const u32 = n => [...u16(n & 65535), ...u16(n >>> 16)];
const str = s => [...u16(s.length), ...octets(s)];
const blob = bytes => [...u32(bytes.length), ...bytes];
const literal = b => [1, Number(b)];
const branch = (c, y, n) => [...c, 30, ...u16(y.length + 3), ...y, 31, ...u16(n.length), ...n];
const bool = e => {
  requireProfile(e?.kind === 'literal' && ['true', 'false'].includes(e.raw), 'expected Bool literal');
  return e.raw === 'true';
};
const name = s => {
  requireProfile(isProfileName(s), 'unsupported identifier');
  return s;
};

// Produce untrusted witnesses. Only fixed constructors, booleans and numeric lists
// enter the Lean file; even validated names and prose are represented as bytes.
function witnesses(source, filename) {
  const lines = source.split('\n');
  requireProfile(Buffer.byteLength(source) <= 4096 && !source.includes('\r') &&
    Buffer.from(source).toString() === source && lines.shift() === '<!-- ghostflow:gfb30 -->', 'source or marker');
  const start = lines.indexOf('```ghost'), end = lines.indexOf('```');
  requireProfile(start >= 0 && end > start &&
    [...lines.slice(0, start), ...lines.slice(end + 1)].every(line =>
      !line || /^(# |[A-Za-z_\u0080-\uFFFF])/.test(line) && !/[\x00-\x1f<>`~]/.test(line)), 'literate envelope');
  const {code} = extractLiterate(source, {filename});
  requireProfile(!/[^A-Za-z0-9_ \t\n{}():;='!&|<>-]/.test(code), 'unsupported token');
  const ast = parseControl(code, {filename});
  const body = [...ast.body];
  const sensor = body[0]?.kind === 'sensor' ? body.shift() : null;
  const [state, output, update, request] = body;
  requireProfile(!ast.imports.length && body.length === 4 &&
    (!sensor || (!sensor.optional && !Object.keys(sensor.options).length && sensor.type.name === 'Bool')) &&
    state.kind === 'state' && state.type.name === 'Bool' &&
    output.kind === 'output' && output.type.name === 'Bool' && output.names.length === 1 && !output.initial &&
    update.kind === 'next' && update.name === state.name &&
    request.kind === 'connection' && request.name === output.names[0], 'declarations or order');
  const s = name(state.name), o = name(output.names[0]), x = sensor && name(sensor.name);
  requireProfile(isAssignmentName(s) && isAssignmentName(o), 'invalid assignment name');
  const control = name(ast.name), initial = bool(state.initial);
  requireProfile(new Set([s, o, x]).size === 3, 'duplicate declaration');
  let nodes = 0;
  function expr(e, next) {
    requireProfile(++nodes <= 32, 'expression size');
    const child = v => expr(v, next);
    if (e.kind === 'literal') return [`.lit ${bool(e)}`, literal(bool(e))];
    if (e.kind === 'reference' && e.name === s) return ['.old', [4,0,0]];
    if (next && e.kind === 'nextReference' && e.name === s) return ['.candidate', [5,0,0]];
    if (e.kind === 'unary' && e.op === '!') {
      const [v, bytes] = child(e.value);
      return [`.neg (${v})`, [...bytes, 10]];
    }
    if (e.kind === 'binary' && e.op === '|>' && e.parenthesized && x &&
        e.left.kind === 'reference' && e.left.name === x && e.right.kind === 'call' &&
        e.right.name === 'recover' && !e.right.named.length && e.right.args.length === 1) {
      const b = bool(e.right.args[0]);
      return [`.sample ${b}`, [...branch([3,1,0], [3,0,0], literal(b)),
        ...branch([3,1,0], [32], [3,2,0,33,19]), ...branch([3,1,0], [32], [33]), 56, ...u32(e.right.id)]];
    }
    if (e.kind === 'binary' && ['&&','||'].includes(e.op)) {
      const [l, a] = child(e.left), [r, b] = child(e.right);
      return e.op === '&&' ? [`.both (${l}) (${r})`, branch(a, b, literal(false))]
        : [`.either (${l}) (${r})`, branch(a, literal(true), b)];
    }
    if (e.kind === 'if') {
      const [c, a] = child(e.test), [y, b] = child(e.yes), [n, d] = child(e.no);
      return [`.branch (${c}) (${y}) (${n})`, branch(a, b, d)];
    }
    throw new Error('GFB30 Bool profile: unknown reference or unsupported expression');
  }
  const [u, a] = expr(update.value, false), [r, b] = expr(request.value, true);
  const fields = x ? [3,0,...str(`__gf_sensor_value_${x}`),1,...str(`__gf_sensor_ok_${x}`),1,
    ...str(`__gf_sensor_fault_${x}`),2] : [0,0];
  const query = [1,...str('actuator'),...str(o),1,2,1,0];
  const expected = [71,70,66,49,30,0,0,...str(control),...u32(1),...fields,1,0,...str(s),1,+initial,
    1,0,...str('control'),...u32(0),...blob(query),1,0,0,0,...blob(a),1,0,...str(o),1,...blob(b),0,0];
  const ports = `⟨[${octets(control)}], ${x ? `some [${octets(x)}]` : 'none'}, [${octets(s)}], ${initial}, [${octets(o)}]⟩`;
  return {expected, ports, u, r, a, b};
}

export async function prepareProof({source, filename, bytes}) {
  requireProfile(typeof source === 'string' && typeof filename === 'string' &&
    filename.endsWith('.ghost.md') && bytes instanceof Uint8Array, 'invalid arguments');
  const {expected, ports, u, r, a, b} = witnesses(source, filename);
  const actual = [...bytes];
  requireProfile(actual.length === expected.length && expected.every((v,i) => v === actual[i]),
    'whole module mismatch');
  const theorems = ['parsed','loaded','encoding','stepAgreement','preservation'].map(n => `GFB30Bool.${n}`);
  const lean = `${await kernelSource()}
namespace GFB30Bool
open Wire
set_option maxRecDepth 32768
set_option maxHeartbeats 8000000
def original : List Nat := [${octets(source)}]
def artifact : List Nat := [${actual}]
def program : Source := ⟨${ports}, ${u}, ${r}⟩
def target : Target := ⟨${ports}, [${a}], [${b}]⟩
theorem parsed : readSource original = some program := by decide
theorem loaded : load artifact = some target := by decide
theorem encoding : target = expected program := by decide
theorem stepAgreement : ∀ old x, targetStep target old x = some (sourceStep program old x) := by
  intro old x
  obtain ⟨reading, payload⟩ := x
  cases reading with
  | healthy b => cases old <;> cases b <;> cases payload <;> decide
  | fault f => cases old <;> cases f <;> cases payload <;> decide
theorem preservation : Preserves original artifact := certify parsed loaded encoding stepAgreement
end GFB30Bool
${theorems.map(n => `#print axioms ${n}`).join('\n')}
`;
  return {lean, theorems, scope: 'GFB30 Bool: one state, optional Bool sensor, one requested output; updated state and request for every finite reading history in the Lean byte VM. Excludes Rust, metadata and physical effects.'};
}

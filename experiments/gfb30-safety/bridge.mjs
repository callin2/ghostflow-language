import {readFile} from 'node:fs/promises';
import {declarationHeadsLean, isAssignmentName, isProfileName, reservedNamesLean} from '../gfb30-profiles/identifiers.mjs';

export const example = `<!-- ghostflow:gfb30 -->
\`\`\`ghost
control Interlock {
  input start, openValve, enable: Bool;
  output pump, valve, gate: Bool;
  pump <- start |> recover(false);
  valve <- openValve |> recover(false);
  gate <- enable |> recover(false);
  require pump => valve;
  require valve => gate;
  require !(pump && gate);
}
\`\`\`
`;

function check(ok, reason) {
  if (!ok) throw new Error(`GFB30 safety: ${reason}`);
}

function parse(source) {
  const lines = source.split('\n');
  const take = line => check(lines.shift() === line, 'noncanonical document');
  take('<!-- ghostflow:gfb30 -->');
  take('```ghost');
  const name = /^control (.+) \{$/.exec(lines.shift())?.[1];
  const inputs = /^  input (.+): Bool;$/.exec(lines.shift())?.[1].split(', ');
  const outputs = /^  output (.+): Bool;$/.exec(lines.shift())?.[1].split(', ');
  check(name && [2,3].includes(inputs?.length) && inputs.length === outputs?.length, 'ports');
  const names = inputs.concat(outputs);
  check(new Set(names).size === names.length && [name,...names].every(s =>
    /^[a-zA-Z][a-zA-Z0-9_]{0,23}$/.test(s) && isProfileName(s)), 'identifier');
  check(outputs.every(isAssignmentName), 'invalid assignment name');
  outputs.forEach((o,i) => take(`  ${o} <- ${inputs[i]} |> recover(false);`));
  const rules = [];
  while (lines[0]?.startsWith('  require ')) {
    const line = lines.shift();
    const mutex = /^  require !\((\w+) && (\w+)\);$/.exec(line);
    const pair = mutex ?? /^  require (\w+) => (\w+);$/.exec(line);
    const a = outputs.indexOf(pair?.[1]), b = outputs.indexOf(pair?.[2]);
    check(a >= 0 && b >= 0 && a !== b, 'constraint');
    rules.push({tag: mutex ? 2 : 1, a, b});
  }
  check(rules.length >= 1 && rules.length <= 4, 'constraint count');
  take('}');
  take('```');
  take('');
  check(!lines.length, 'trailing source');
  return {name, inputs, outputs, rules};
}

const octets = s => [...Buffer.from(s)];
const u16 = n => [n & 255, n >>> 8];
const field = s => [...u16(s.length), ...octets(s)];
const blob = b => [...u16(b.length),0,0,...b];

// Preflight only. Lean checks both complete byte strings independently.
function encode({name,inputs,outputs,rules:original}) {
  const rules = original.filter(({tag,a,b},i) => {
    const prev = original[i-1];
    return !prev || tag !== prev.tag || a !== prev.a || b !== prev.b;
  });
  const n = inputs.length;
  const fields = inputs.flatMap(s => [...field(`__gf_sensor_value_${s}`),1,
    ...field(`__gf_sensor_ok_${s}`),1,...field(`__gf_sensor_fault_${s}`),2]);
  const caps = outputs.flatMap(o => [1,...field('actuator'),...field(o),1]);
  const blocks = inputs.map((_,i) => {
    const v = 3*i, ok = v+1;
    return [3,ok,0,30,6,0,3,v,0,31,2,0,1,0,
      3,ok,0,30,4,0,32,31,5,0,3,v+2,0,33,19,
      3,ok,0,30,4,0,32,31,1,0,33+i,56,n+4+5*i,0,0,0];
  });
  const expected = [71,70,66,49,30,0,0,...field(name),1,0,0,0,...u16(n*3),...fields,
    0,0,1,0,...field('control'),0,0,0,0,...blob([...caps,2,n,0]),0,0,n,0,
    ...outputs.flatMap((o,i) => [...field(o),1,...blob(blocks[i])]),...u16(rules.length),
    ...rules.flatMap(({tag,a,b}) => [tag,2,0,...field(outputs[a]),...field(outputs[b])])];
  return {expected, blocks};
}

export async function prepareProof({source,filename,bytes}) {
  check(typeof filename === 'string' && filename.endsWith('.ghost.md') &&
    typeof source === 'string' && source.length <= 2048 && !/[^\x20-\x7e\n]/.test(source) &&
    bytes instanceof Uint8Array, 'invalid arguments');
  const p = parse(source);
  const {expected, blocks} = encode(p);
  const actual = new Uint8Array(bytes);
  check(actual.length === expected.length && expected.every((b,i) => actual[i] === b), 'whole module mismatch');
  const profile = (await readFile(new URL('Profile.lean', import.meta.url), 'utf8'))
    .replace('@RESERVED_NAMES@', () => reservedNamesLean)
    .replace('@DECLARATION_HEADS@', () => declarationHeadsLean);
  const theorems = ['parsed','loaded','stepAgreement','preservation'].map(s => `GFB30Safety.${s}`);
  const names = xs => JSON.stringify(xs.map(octets));
  const rules = p.rules.map(({tag,a,b}) => `⟨${tag === 2},${a},${b}⟩`);
  const lean = `${profile}
namespace GFB30Safety
set_option maxRecDepth 32768
set_option maxHeartbeats 8000000
def original : Bytes := [${octets(source)}]
def artifact : Bytes := [${[...actual]}]
def program : Program := ⟨[${octets(p.name)}],${names(p.inputs)},${names(p.outputs)},[${rules}]⟩
def code : List Bytes := ${JSON.stringify(blocks)}
theorem parsed : valid program = true ∧ original = document program := by decide
theorem loaded : code.length = program.outputs.length ∧ artifact = moduleBytes program code := by decide
theorem stepAgreement : ∀ x, targetStep program code x = some (sourceStep program x) ∧
    safeScan program (sourceStep program x) = true := by
  rintro ⟨a,b,c⟩
  cases a <;> cases b <;> cases c <;> decide
theorem preservation : Preserves original artifact program code :=
  ⟨parsed.1, parsed.2, loaded.1, loaded.2, all_encoded program.rules, histories program code stepAgreement⟩
end GFB30Safety
${theorems.map(n => `#print axioms ${n}`).join('\n')}
`;
  return {lean, theorems, scope: 'GFB30 safety: 2–3 Bool commands (true, false or fault), ordered recover(false) connections, 1–4 pairwise implications/mutexes. Requested and safe values, no false-to-true changes and constraint satisfaction for all finite histories. Excludes fault reporting, Rust conformance, command lifecycle and physical effects.'};
}

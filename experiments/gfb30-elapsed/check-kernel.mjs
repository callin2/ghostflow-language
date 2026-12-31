// Optional, local evidence for this profile. The shared verifier owns CI.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {compileSourceSync} from '../../tools/compile-source.mjs';
import {proofDependencies} from '../../tools/verification/proof.mjs';
import {prepareProof} from './bridge.mjs';
import {example, filename, stateFirst} from './example.mjs';

async function proof(options) {
  const source = typeof options === 'string' ? options : example(options);
  const {bytes} = compileSourceSync(source, {filename});
  return prepareProof({source, filename, bytes});
}

function run(lean, expectedFailure) {
  const {status,stdout,stderr,error} = spawnSync('lean',['--stdin'],{
    input:lean,encoding:'utf8',timeout:120000,
  });
  if (error) throw error;
  if (expectedFailure) {
    const start = lean.indexOf(`theorem ${expectedFailure} `);
    const line = lean.slice(0,lean.indexOf('by decide',start)).split('\n').length;
    assert.equal(status,1,stdout+stderr);
    assert.match(stdout,new RegExp(`:${line}:\\d+: error: tactic 'decide' proved that the proposition`));
  } else {
    assert.equal(status,0,stdout+stderr);
    assert.equal(stderr,'');
  }
  return stdout;
}

const base = await proof({}), reordered = await proof(stateFirst());
const positives = [base,reordered,await proof({sensor:false,ready:false,initial:true,threshold:'0ms'}),
  await proof({relay:false,threshold:'15ms',op:'!='}),await proof({sensor:false,threshold:'2min',op:'<='}),
  await proof({sensor:false,relay:false,threshold:'9007199254740991ms',op:'>'}),
  await proof({threshold:'16ms',op:'=='}),await proof({threshold:'1h',op:'<'})];
for (const input of positives) {
  const output = run(input.lean);
  proofDependencies(output, input.theorems);
}

function change(lean,field,from,to) {
  const line = lean.split('\n').find(s => s.startsWith(`def ${field} :`));
  assert.ok(line.includes(from),field);
  return lean.replace(line,line.replace(from,to));
}
// Keep the witness fixed while changing source or executable bytes, then
// try internally consistent replacements on just one side of the relation.
run(change(base.lean,'original','51,48,48,48,109,115','52,48,48,48,109,115'),'readsOriginal');
run(change(base.lean,'artifact','112,167,64,17,0,0','112,167,64,16,0,0'),'readsArtifact');
run(change(base.lean,'tgt','⟨3000,','⟨3001,'),'readsArtifact');
function cross(left,right) {
  let mixed = left.lean;
  for (const field of ['artifact','tgt']) {
    const line = text => text.split('\n').find(s => s.startsWith(`def ${field} :`));
    mixed = mixed.replace(line(mixed),line(right.lean));
  }
  run(mixed,'binding');
}
cross(base,await proof({threshold:'3001ms'}));
cross(base,reordered);
cross(reordered,base);

// Replace the same-width placeholder in both byte lists and both witnesses.
// Length fields stay valid. Check both readers independently at their proof lines.
const csv = x => [...Buffer.from(x)].join(',');
for (const bad of ['__gf_timer_since_age','Bool','parameter']) {
  const placeholder = 'x'.repeat(bad.length);
  const valid = await proof(example({sensor:false}).replaceAll('held',placeholder));
  const forged = valid.lean.replaceAll(csv(placeholder),csv(bad));
  assert.notEqual(forged,valid.lean);
  const result = run(forged,'readsOriginal');
  const targetLine = forged.slice(0,forged.indexOf('theorem readsArtifact ')).split('\n').length;
  assert.match(result,new RegExp(`:${targetLine}:\\d+: error: tactic 'decide' proved that the proposition`));
}
console.log(`GFB30 elapsed: ${positives.length} kernel passes, 9 targeted kernel rejections`);

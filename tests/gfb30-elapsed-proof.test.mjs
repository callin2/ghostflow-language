import test from 'node:test';
import assert from 'node:assert/strict';
import {compileSourceSync} from '../tools/compile-source.mjs';
import {prepareProof} from '../experiments/gfb30-elapsed/bridge.mjs';
import {example, filename, stateFirst} from '../experiments/gfb30-elapsed/example.mjs';

function compile(source) {
  const {bytes, manifest} = compileSourceSync(source, {filename});
  assert.equal(manifest.format, 'GhostFlow/control-v30');
  assert.deepEqual([...bytes.slice(0,7)], [71,70,66,49,30,0,0]);
  return bytes;
}

test('elapsed proof inputs: real GFB30 comparisons, both toggle forms and output subsets', async () => {
  for (const [op,threshold] of [['==','0ms'],['!=','1ms'],['<','15ms'],['<=','16ms'],
    ['>','2s'],['>=','3000ms'],['>=','2min'],['>=','1h'],['>=','9007199254740991ms']]) {
    for (const options of [{relay:false},{initial:true},{sensor:false,ready:false},{sensor:false,relay:false}]) {
      const source = example({...options,op,threshold});
      const bytes = compile(source);
      const {lean,theorems} = await prepareProof({source,filename,bytes});
      assert.ok(lean.includes(`def original : Bytes := ${JSON.stringify([...Buffer.from(source)])}`));
      assert.ok(lean.includes(`def artifact : Bytes := ${JSON.stringify([...bytes])}`));
      assert.ok(theorems.includes('GFB30Elapsed.actualHistory'));
      for (const theorem of theorems) assert.ok(lean.includes(`#print axioms ${theorem}\n`));
    }
  }
});

test('elapsed proof rejects unsupported sources, independently compiled mismatches and malformed modules', async () => {
  const source = example(), bytes = compile(source);
  const reject = (s,b) => assert.rejects(prepareProof({source:s,filename,bytes:b}), /GFB30 elapsed:/);
  for (const options of [{op:'>'},{initial:true},{threshold:'2999ms'},{sensor:false},{relay:false}]) {
    const other = example(options);
    await reject(other,bytes);
    await reject(source,compile(other));
  }
  for (const s of [source.slice(source.indexOf('#')),source.repeat(2),source.replace(/held/g,'other'),
    source.replace('recover(false)','recover(true)'), source.replace('elapsed(held)','elapsed(trigger)'),
    source.replace('age >=','elapsed(held) >='),example({threshold:'9007199254740992ms'})]) await reject(s,bytes);
  await reject(source,bytes.slice(0,-1));
  await reject(source,Uint8Array.from([...bytes,0]));
  const old = source.slice(source.indexOf('#'));
  await reject(source,compileSourceSync(old,{filename}).bytes);
  const sub = Buffer.from(bytes).lastIndexOf(Buffer.from([20,31,1,0,32,2]));
  assert.ok(sub > 0);
  for (const at of [4,6,sub,sub+2,bytes.length-4,bytes.length-3,bytes.length-1]) {
    const changed = Uint8Array.from(bytes);
    changed[at] ^= 1;
    await reject(source,changed);
  }
  const notEqual = example({op:'!='}), malformed = compile(notEqual);
  malformed[malformed.length-4] = 18;
  await reject(notEqual,malformed);
  const sites = Buffer.from(bytes);
  const site = Buffer.from([56,7,0,0,0]);
  assert.notEqual(sites.indexOf(site),sites.lastIndexOf(site));
  sites[sites.indexOf(site)+1] = 9;
  sites[sites.lastIndexOf(site)+1] = 9;
  await reject(source,sites);
});

test('elapsed proof includes prose only as UTF-8 numbers', async () => {
  const source = example().replace('Elapsed threshold','측정 #check unsafeProse');
  const {lean} = await prepareProof({source,filename,bytes:compile(source)});
  assert.ok(!lean.includes('unsafeProse'));
});

test('input origin follows declaration order even when the recovery site is unchanged', async () => {
  const original = example(), reordered = stateFirst();
  const a = compile(original), b = compile(reordered);
  assert.equal(a.length,473);
  assert.equal(b.length,473);
  assert.deepEqual([...a].flatMap((x,i) => x === b[i] ? [] : [[i,x,b[i]]]),[[295,33,35],[372,33,35]]);
  for (const [source,bytes,wrong] of [[original,a,b],[reordered,b,a]]) {
    await prepareProof({source,filename,bytes});
    await assert.rejects(prepareProof({source,filename,bytes:wrong}), /mismatch: origin/);
    const partial = Uint8Array.from(bytes);
    partial[372] = wrong[372];
    await assert.rejects(prepareProof({source,filename,bytes:partial}), /epoch transition/);
  }
  const missing = original.replace('  input trigger: Bool;\n','');
  await assert.rejects(prepareProof({source:missing,filename,bytes:a}), /missing sensor/);
  await assert.rejects(prepareProof({source:original,filename,bytes:compile(example({sensor:false}))}), /mismatch: sensor/);
});

test('elapsed origin and site for all 30 supported orders of five preceding declarations', async () => {
  function* permutations(xs) {
    if (!xs.length) yield [];
    for (const x of xs) for (const rest of permutations(xs.filter(y => y !== x))) yield [x,...rest];
  }
  const lines = example().split('\n');
  const seen = new Set();
  let count = 0;
  for (const order of permutations([5,6,7,10,11])) {
    if (order.indexOf(6) > order.indexOf(10) || order.indexOf(7) > order.indexOf(11)) continue;
    const source = [...lines.slice(0,5),...order.map(i => lines[i]),lines[8],lines[9],...lines.slice(12)].join('\n');
    const {bytes,traceMetadata} = compileSourceSync(source,{filename});
    const {site,origins} = traceMetadata.resultSites[0];
    const origin = origins[0].nodeId;
    assert.equal(site,11);
    const {lean} = await prepareProof({source,filename,bytes});
    assert.ok(lean.split('\n').find(x => x.startsWith('def tgt :')).endsWith(`,${site},${origin}⟩`));
    seen.add(origin);
    count++;
  }
  assert.equal(count,30);
  assert.deepEqual([...seen].sort(),[1,2,3,4,5,6,7,8]);
});

test('elapsed checks declaration names, internal collisions, length and contextual identifiers', async () => {
  const source = example({sensor:false}), bytes = compile(source);
  for (const bad of ['__gf_timer_since_age','__gf_timer_initialized_age','__gf_now_ms','__gf_other',
    'state','purefn','Bool','Duration','elapsed','recover','_','x'.repeat(97),'age']) {
    const changed = source.replaceAll('held',bad);
    await assert.rejects(prepareProof({source:changed,filename,bytes}), /identifier|duplicate names/);
  }
  const collision = '__gf_timer_since_age', placeholder = 'x'.repeat(collision.length);
  const forged = Buffer.from(compile(source.replaceAll('held',placeholder)));
  const offset = forged.indexOf(placeholder);
  assert.ok(offset > 0);
  forged.write(collision,offset,'ascii');
  const invalid = source.replaceAll('held',collision);
  assert.throws(() => compile(invalid),/reserved __gf_/);
  await assert.rejects(prepareProof({source:invalid,filename,bytes:forged}), /identifier/);
  await assert.rejects(prepareProof({source,filename,bytes:forged}), /invalid profile name/);
  for (const [from,to] of [['trigger','import'],['age','a'.repeat(96)],['held','s'.repeat(96)]]) {
    const valid = example().replaceAll(from,to);
    await prepareProof({source:valid,filename,bytes:compile(valid)});
  }
});

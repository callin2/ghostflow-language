import { readFile } from 'node:fs/promises';

export const example = `# 관수 검증용 가상 예제
<!-- ghostflow:gfb30 -->

수위가 0이거나 수위·수분 표본을 쓸 수 없을 때에는 그 스캔에서 정지한다.
토양수분이 30% 미만이면 시작하고 45% 이상이면 멈춘다. 그 사이는 이전 운전 상태를 유지한다.
복구 뒤에는 같은 시작 조건을 다시 적용한다. 모든 수치와 복구 정책은 시뮬레이션용이다.

\`\`\`ghost
control Pump {
  input level: Percent { sample = 1s; valid = 0% .. 100%; stale_after = 3s; }
  input soil: Percent { sample = 1s; valid = 0% .. 100%; stale_after = 3s; }
  state run: Bool = false;
  run' = case level {
    ok(w) => if w > 0% then (case soil {
      ok(v) => if v < 30% then true else if v >= 45% then false else run;
      fault(_) => false;
    }) else false;
    fault(_) => false;
  };
  output pump: Bool;
  pump <- run';
}
\`\`\`
`;

// Fast rejection for callers without Lean. The kernel checks the original
// document and bytes again, independently of this encoder.
function literal(n) {
  if (n < 16) return [32 + n];
  const buf = Buffer.alloc(8);
  buf.writeDoubleLE(n);
  return [2, ...buf];
}

function envelope(low, high) {
  const str = s => [s.length, 0, ...Buffer.from(s)];
  const sensors = ['level', 'soil'].flatMap(name => [
    ...str(`__gf_sensor_value_${name}`), 2, ...str(`__gf_sensor_ok_${name}`), 1,
    ...str(`__gf_sensor_fault_${name}`), 2,
  ]);
  const branch = (yes, no) => [30, yes.length + 3, 0, ...yes, 31, no.length, 0, ...no];
  const result = (i, origin, site) => [
    3,i,0, ...branch([32], [3,i+1,0,33,19]),
    3,i,0, ...branch([32], [32+origin]), 56,site,0,0,0,
  ];
  const off = [1,0];
  const wet = [3,3,0, ...literal(high), 17, ...branch(off, [4,0,0])];
  const dry = [3,3,0, ...literal(low), 14, ...branch([1,1], wet)];
  const soil = [3,4,0, ...branch(dry, off), ...result(4,10,30)];
  const water = [3,0,0,32,16, ...branch(soil, off)];
  const body = [3,1,0, ...branch(water, off), ...result(1,5,34)];
  return Buffer.from([
    71,70,66,49,30,0,0, ...str('Pump'), 1,0,0,0,6,0, ...sensors,
    1,0, ...str('run'), 1,0,1,0, ...str('control'), 0,0,0,0,21,0,0,0,1,
    ...str('actuator'), ...str('pump'), 1,2,1,0,1,0,0,0, body.length,0,0,0, ...body,
    1,0, ...str('pump'), 1,3,0,0,0,5,0,0,0,0,
  ]);
}

export async function prepareProof({ source, filename, bytes }) {
  if (typeof filename !== 'string' || !/^.+\.ghost\.md$/u.test(filename) ||
      typeof source !== 'string' || !(bytes instanceof Uint8Array)) {
    throw new Error('Expected a Pump .ghost.md document and GFB bytes');
  }
  const match = /v < (\d{1,3})% then true else if v >= (\d{1,3})%/.exec(source);
  const low = Number(match?.[1]), high = Number(match?.[2]);
  if (!(0 < low && low < high && high <= 100) ||
      source !== example.replace(/30%|45%/g, s => `${s === '30%' ? low : high}%`)) {
    throw new Error('Unsupported Pump source: use the exact example with matching integer thresholds');
  }
  const data = Buffer.from(bytes);
  if (!envelope(low, high).equals(data)) throw new Error('Unsupported or mismatched Pump GFB30');
  const template = await readFile(new URL('./Pump.lean.in', import.meta.url), 'utf8');
  const lean = template.replace('@SOURCE@', JSON.stringify(Array.from(Buffer.from(source))))
    .replace('@GFB@', JSON.stringify(Array.from(data)))
    .replace('@LOW@', String(low)).replace('@HIGH@', String(high));
  return {
    lean,
    scope: `Pump ${low}/${high}%: conditioned binary64 percent and four faults per sensor; arbitrary finite histories of run and requested pump only`,
    theorems: Array.from(lean.matchAll(/^#print axioms (Pump\.\w+)$/gm), m => m[1]),
  };
}

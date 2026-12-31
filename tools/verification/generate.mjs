import { bounded, digest, fail, list, shape } from './common.mjs';
import { checkScenarioScope, validateTape } from './observations.mjs';

export const maxCases = 512;
const generator = 'GhostFlow/boundary-grid-v1';

function neighbourhood(values, step) {
  if (!(Number.isFinite(step) && step > 0)) fail('axis.step', 'expected a positive step');
  const result = new Set();
  for (const value of values) {
    if (!Number.isFinite(value)) fail('axis.around', 'expected numeric boundaries');
    if (value - step === value || value + step === value) {
      fail('axis.step', 'step does not reach distinct values on both sides of the boundary');
    }
    for (const candidate of [value - step, value, value + step]) {
      if (!Number.isFinite(candidate) || Number.isInteger(candidate) && !Number.isSafeInteger(candidate)) {
        fail('axis.around', 'boundary outside representable range');
      }
      result.add(candidate);
    }
  }
  return [...result];
}

function axesFor(spec, manifest) {
  const used = new Set();
  return list(spec.axes, 'generate.axes', 1, 16).map((entry, index) => {
    const at = `generate.axes[${index}]`;
    shape(entry, at, ['action', 'field'], ['values', 'around', 'step', 'expiryOf']);
    const action = spec.template.actions[bounded(entry.action, `${at}.action`, 0, spec.template.actions.length - 1)];
    const fields = { input: ['value'], sample: ['quality', 'value', 'timestampMs', 'id', 'epoch'], scan: ['atMs'] };
    if (!fields[action.kind]?.includes(entry.field)) fail(at, 'field cannot vary on this action');
    const key = `${entry.action}:${entry.field}`;
    if (used.has(key)) fail(at, 'duplicate axis');
    used.add(key);
    const modes = ['values', 'around', 'expiryOf'].filter(k => Object.hasOwn(entry, k));
    if (modes.length > 1 || ('step' in entry && !('around' in entry))) fail(at, 'choose one domain');
    let values;
    if ('values' in entry) {
      values = list(entry.values, `${at}.values`, 1, 64);
    } else if ('around' in entry) {
      values = neighbourhood(list(entry.around, `${at}.around`, 1, 16), 'step' in entry ? entry.step : 1);
    } else if ('expiryOf' in entry) {
      const sample = spec.template.actions[bounded(entry.expiryOf, `${at}.expiryOf`, 0, entry.action - 1)];
      const sensor = manifest.sensors.find(item => item.name === sample.name);
      if (action.kind !== 'scan' || sample.kind !== 'sample' || !sensor?.staleMs) fail(at, 'expected a sample with a stale deadline');
      // Offsets are relative to this cell's sample time, including when a
      // timestamp axis appears after the expiry axis in the specification.
      return { action: entry.action, field: entry.field, expiryOf: entry.expiryOf,
        staleMs: sensor.staleMs, values: [-1, 0, 1] };
    } else if (entry.field === 'quality') {
      values = ['Good', 'NotReady', 'Disconnected', 'Invalid', 'Stale'];
    } else if (typeof action[entry.field] === 'boolean') {
      values = [false, true];
    } else fail(at, 'numeric axes require values, around or expiryOf');
    if (values.some(v => typeof v !== typeof action[entry.field]) || new Set(values).size !== values.length) {
      fail(at, 'wrong scalar type or duplicate value');
    }
    return { action: entry.action, field: entry.field, values };
  });
}

// A seeded permutation of the Cartesian product without materialising it.
// A coprime stride visits each cell once, even for truncated searches.
function permutation(size, seed) {
  function gcd(a, b) { while (b) [a, b] = [b, a % b]; return a; }
  let stride = (Math.imul(seed, 1664525) + 1013904223 >>> 0) % size || 1;
  while (gcd(stride, size) !== 1) stride++;
  let cursor = seed % size;
  return () => { const cell = cursor; cursor = (cursor + stride) % size; return cell; };
}

export function boundaryGrid(spec, manifest) {
  shape(spec, 'generate', ['seed', 'limit', 'template', 'axes']);
  bounded(spec.seed, 'generate.seed', 0, 0xffffffff);
  bounded(spec.limit, 'generate.limit', 1, maxCases);
  checkScenarioScope(spec.template);
  validateTape(spec.template, manifest);
  const axes = axesFor(spec, manifest);
  const size = axes.reduce((n, axis) => n * axis.values.length, 1);
  bounded(size, 'grid size', 1, 0xffffffff);
  const count = Math.min(spec.limit, size);
  const next = permutation(size, spec.seed);
  return {
    coverage: { generator, seed: spec.seed, template: spec.template, templateSha256: digest(spec.template), axes,
      cells: size, selected: count, completed: 0, rejected: 0, complete: false },
    *cases() {
      for (let i = 0; i < count; i++) {
        const cell = next(), scenario = structuredClone(spec.template);
        scenario.id = `${scenario.id}-${cell}`;
        let n = cell;
        for (const { action, field, values } of axes) {
          scenario.actions[action][field] = values[n % values.length];
          n = Math.floor(n / values.length);
        }
        for (const { action, expiryOf, staleMs } of axes) {
          if (expiryOf === undefined) continue;
          const scan = scenario.actions[action];
          scan.atMs += scenario.actions[expiryOf].timestampMs + staleMs;
        }
        yield { cell, scenario };
      }
    },
  };
}

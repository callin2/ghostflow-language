import { hash as cryptoHash } from 'node:crypto';
import { canonicalJson } from '../canonical-json.mjs';

export const sha256 = data => cryptoHash('sha256', data, 'hex');
export const digest = value => sha256(canonicalJson(value));
export const same = (a, b) => canonicalJson(a) === canonicalJson(b);
export const fail = (at, message) => { throw new TypeError(`${at}: ${message}`); };

// Snapshot untrusted JSON once, before awaiting compilation or verification.
export function snapshot(input, bytes = 4 * 1024 * 1024, depthLimit = 32) {
  const text = canonicalJson(input, { depthLimit, rejectSparseArrays: true, rejectUnsafeIntegers: true });
  if (Buffer.byteLength(text) > bytes) fail('request', 'byte limit exceeded');
  return text;
}

export function capture(input, bytes, depthLimit) {
  return JSON.parse(snapshot(input, bytes, depthLimit));
}

export function shape(object, at, required, optional = []) {
  if (!object || typeof object !== 'object' || Array.isArray(object)) fail(at, 'expected an object');
  for (const key of required) if (!Object.hasOwn(object, key)) fail(at, `missing ${key}`);
  for (const key of Object.keys(object)) {
    if (!required.includes(key) && !optional.includes(key)) fail(at, `unexpected ${key}`);
  }
}

export function bounded(n, at, min, max) {
  if (!Number.isSafeInteger(n) || n < min || n > max) fail(at, `expected integer ${min}..${max}`);
  return n;
}

export function list(items, at, min, max) {
  if (!Array.isArray(items)) fail(at, 'expected array');
  bounded(items.length, `${at}.length`, min, max);
  return items;
}

export function id(value, at) {
  if (typeof value !== 'string' || !/^[A-Za-z][A-Za-z0-9._:-]{0,127}$/u.test(value)) fail(at, 'invalid id');
}

export function hash(value, at) {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/u.test(value)) fail(at, 'expected lowercase SHA-256');
}

export function validateProgram(program, at) {
  shape(program, at, ['source', 'filename'], ['sourceClosure', 'intentEvidence']);
  if (typeof program.source !== 'string' || typeof program.filename !== 'string'
    || !program.filename.endsWith('.ghost.md')) fail(at, 'expected canonical .ghost.md source and filename');
}

export function assertControl(compilation) {
  const { bytes, manifest } = compilation;
  if (manifest?.format !== 'GhostFlow/control-v30' || !bytes || bytes.length < 6
    || Buffer.from(bytes).readUInt16LE(4) !== 30 || manifest.bytecodeSha256 !== sha256(bytes)) {
    fail('program', 'verified GFB30 control required');
  }
}

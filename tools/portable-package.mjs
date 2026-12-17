import { canonicalJson } from './canonical-json.mjs';
import { canonicalUnitFor, isQuantityType } from './quantities.mjs';
import { isTimeType, validateTimeValue } from './time-literals.mjs';
import { isInt32, intSettingsIssue } from './int-settings.mjs';
import { compileControl } from './control.mjs';
import { compileSourceSync } from './compile-source.mjs';
import { extractLiterate } from './literate.mjs';
import { equalBytes } from './sha256.mjs';
import { remapSourceTrace, sourceMapRequiresTraceMetadata, verifySourceTraceMetadata } from './source-trace.mjs';
import { physicalManifestInputs, validateLifecycleManifest } from './lifecycle-contract.mjs';
import { reportWarnings } from './diagnostic-output.mjs';
import { validateLegacyAdmission } from './legacy-admission.mjs';
import { validateOutputObservationsManifest } from './output-observation-contract.mjs';
import { FEATURES, requireUnifiedProfile, validateRequiredRuntimeFeatures } from './runtime-features.mjs';
import { validateClockPolicy, validateSolarFallback } from '../runtimes/wasm/solar-schedule.mjs';

const UTF8 = new TextEncoder();
const UTF8_FATAL = new TextDecoder('utf-8', { fatal: true });
const EXACT_SOURCE_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const PACKAGE_FORMAT = 'GhostFlow/portable-package-v1';
const PAYLOAD_FORMAT = 'GhostFlow/portable-payload-v1';
const SOURCE_FORMAT = 'GhostFlow/source-document-v1';
const SOURCE_MAP_FORMAT = 'GhostFlow/source-map-v1';
const SOURCE_MEDIA_TYPE = 'text/markdown; profile=ghostflow-literate';
const SIGNATURE_ALGORITHM = 'Ed25519';
const SHA256 = /^[0-9a-f]{64}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,127}$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const MAX_ARTIFACT_BYTES = 1024 * 1024;
const MAX_SIGNED_PAYLOAD_BYTES = 4 * 1024 * 1024;
const MAX_SIGNATURES = 8;
const MAX_CAPABILITIES = 256;

export class PortablePackageError extends Error {
  constructor(code, message, cause) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'PortablePackageError';
    this.code = code;
  }
}

function fail(code, message, cause) {
  throw new PortablePackageError(code, message, cause);
}

function isPlainObject(value) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype;
}

function exactObject(value, keys, path) {
  if (!isPlainObject(value)) fail('invalid-schema', `${path} must be an object`);
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    fail('unknown-or-missing-field', `${path} must contain exactly: ${expected.join(', ')}`);
  }
  return value;
}

function identifier(value, path) {
  if (typeof value !== 'string' || !ID.test(value)) fail('invalid-identity', `${path} must be a bounded identifier`);
  return value;
}

function ghostName(value, path) {
  if (typeof value !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) {
    fail('manifest-mismatch', `${path} must be a GhostFlow name`);
  }
  return value;
}

function validateMonitoringPlanManifest(manifest) {
  if (!Object.hasOwn(manifest, 'monitoring')) return;
  const monitoring = exactObject(manifest.monitoring, ['schema', 'patterns'], 'manifest.monitoring');
  if (monitoring.schema !== 'GhostFlow/monitoring-plan-v1'
      || !Array.isArray(monitoring.patterns) || monitoring.patterns.length < 1 || monitoring.patterns.length > 32) {
    fail('manifest-mismatch', 'manifest.monitoring has an unsupported schema or pattern count');
  }
  const outputs = new Map(manifest.outputs.filter(isPlainObject).map(output => [output.name, output]));
  const schedules = new Set(manifest.schedules.filter(isPlainObject).map(schedule => schedule.name));
  const timers = new Map(manifest.timers.filter(isPlainObject).map(timer => [timer.name, timer]));
  const durationKey = entry => Object.hasOwn(entry, 'configName') ? 'configName' : 'durationMs';
  const validDuration = entry => durationKey(entry) === 'configName'
    ? manifest.configs.some(config => config.name === entry.configName && config.type === 'Duration' && config.settings)
    : Number.isSafeInteger(entry.durationMs) && entry.durationMs > 0;
  const seenOutputs = new Set();
  for (const [index, pattern] of monitoring.patterns.entries()) {
    const path = `manifest.monitoring.patterns[${index}]`;
    if (!isPlainObject(pattern)) fail('manifest-mismatch', `${path} must be an object`);
    const limitKey = durationKey(pattern);
    const keys = pattern.kind === 'configured-timed-output'
      ? ['kind', 'outputName', 'stateName', 'timerId', limitKey, 'activeValue', ...('cycle' in pattern ? ['cycle'] : []), ...('sequence' in pattern ? ['sequence'] : [])]
      : ['kind', 'outputName', 'stateName', 'timerId', 'durationMs', 'scheduleId', ...('startCondition' in pattern ? ['startCondition'] : [])];
    exactObject(pattern, keys, path);
    if (!['scheduled-timed-latch', 'configured-timed-output'].includes(pattern.kind)) fail('manifest-mismatch', `${path}.kind is unsupported`);
    ghostName(pattern.outputName, `${path}.outputName`);
    ghostName(pattern.stateName, `${path}.stateName`);
    ghostName(pattern.timerId, `${path}.timerId`);
    if (pattern.kind === 'configured-timed-output') {
      if (!(pattern.activeValue === true || Number.isInteger(pattern.activeValue) && pattern.activeValue >= 0 && pattern.activeValue <= 0xffff_ffff)) fail('manifest-mismatch', `${path}.activeValue must be true or an unsigned 32-bit integer`);
      if (outputs.get(pattern.outputName)?.type !== 'Bool'
        || !validDuration(pattern)
        || timers.get(pattern.timerId)?.state !== pattern.stateName || seenOutputs.has(pattern.outputName)) {
        fail('manifest-mismatch', `${path} does not match declared output, Duration and elapsed timer`);
      }
      if ('cycle' in pattern && 'sequence' in pattern) fail('manifest-mismatch', `${path} cannot contain both cycle and sequence`);
      const stageKey = 'cycle' in pattern ? 'cycle' : 'sequence';
      if (stageKey in pattern) {
        const stages = pattern[stageKey];
        const { activeValue } = pattern;
        if (!Array.isArray(stages) || stages.length < 2 || stages.length > 8) fail('manifest-mismatch', `${path}.${stageKey} length is unsupported`);
        const values = new Set();
        for (const stage of stages) {
          if (!isPlainObject(stage)) fail('manifest-mismatch', `${path}.${stageKey} has an invalid stage`);
          exactObject(stage, ['value', durationKey(stage)], `${path}.${stageKey} stage`);
          if (!(typeof activeValue === 'boolean' ? typeof stage.value === 'boolean'
            : Number.isInteger(stage.value) && stage.value >= 0 && stage.value <= 0xffff_ffff)
            || values.has(stage.value) || !validDuration(stage)) {
            fail('manifest-mismatch', `${path}.${stageKey} has an invalid stage`);
          }
          values.add(stage.value);
        }
        if (!stages.some(stage => stage.value === activeValue && stage[limitKey] === pattern[limitKey])) fail('manifest-mismatch', `${path}.${stageKey} does not include the active stage`);
      }
      seenOutputs.add(pattern.outputName);
      continue;
    }
    ghostName(pattern.scheduleId, `${path}.scheduleId`);
    if (Object.hasOwn(pattern, 'startCondition') && !['schedule-only', 'conditional'].includes(pattern.startCondition)) {
      fail('manifest-mismatch', `${path}.startCondition is unsupported`);
    }
    if (!Number.isSafeInteger(pattern.durationMs) || pattern.durationMs <= 0) fail('manifest-mismatch', `${path}.durationMs must be positive`);
    if (outputs.get(pattern.outputName)?.type !== 'Bool' || !schedules.has(pattern.scheduleId)
        || timers.get(pattern.timerId)?.state !== pattern.stateName || seenOutputs.has(pattern.outputName)) {
      fail('manifest-mismatch', `${path} does not match declared output, schedule and elapsed timer`);
    }
    seenOutputs.add(pattern.outputName);
  }
}

function sourceFilename(value, path) {
  if (typeof value !== 'string' || value.length < 10 || value.length > 256
      || value.includes('\0') || !value.endsWith('.ghost.md')) {
    fail('noncanonical-source', `${path} must be a bounded .ghost.md filename`);
  }
  return value;
}

function digestValue(value, path) {
  if (typeof value !== 'string' || !SHA256.test(value)) fail('invalid-digest', `${path} must be a lowercase SHA-256 digest`);
  return value;
}

function bytesValue(value, path, maximum = MAX_ARTIFACT_BYTES) {
  if (!(value instanceof Uint8Array)) fail('invalid-bytes', `${path} must be Uint8Array-compatible bytes`);
  if (value.byteLength > maximum) fail('artifact-too-large', `${path} exceeds ${maximum} bytes`);
  return new Uint8Array(value);
}

function bytesEqual(left, right) {
  if (left.byteLength !== right.byteLength) return false;
  let difference = 0;
  for (let index = 0; index < left.byteLength; index += 1) difference |= left[index] ^ right[index];
  return difference === 0;
}

function hex(bytes) {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

function encodeBase64(bytes) {
  let encoded = '';
  for (let index = 0; index < bytes.byteLength; index += 3) {
    const a = bytes[index];
    const hasB = index + 1 < bytes.byteLength;
    const hasC = index + 2 < bytes.byteLength;
    const b = hasB ? bytes[index + 1] : 0;
    const c = hasC ? bytes[index + 2] : 0;
    encoded += BASE64_ALPHABET[a >>> 2];
    encoded += BASE64_ALPHABET[((a & 3) << 4) | (b >>> 4)];
    encoded += hasB ? BASE64_ALPHABET[((b & 15) << 2) | (c >>> 6)] : '=';
    encoded += hasC ? BASE64_ALPHABET[c & 63] : '=';
  }
  return encoded;
}

function decodeBase64(value, path, maximum = MAX_ARTIFACT_BYTES) {
  if (typeof value !== 'string' || !BASE64.test(value)) fail('invalid-base64', `${path} must be canonical base64`);
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  const length = (value.length / 4) * 3 - padding;
  if (length > maximum) fail('artifact-too-large', `${path} exceeds ${maximum} decoded bytes`);
  const decoded = new Uint8Array(length);
  let output = 0;
  for (let index = 0; index < value.length; index += 4) {
    const a = BASE64_ALPHABET.indexOf(value[index]);
    const b = BASE64_ALPHABET.indexOf(value[index + 1]);
    const c = value[index + 2] === '=' ? 0 : BASE64_ALPHABET.indexOf(value[index + 2]);
    const d = value[index + 3] === '=' ? 0 : BASE64_ALPHABET.indexOf(value[index + 3]);
    if (output < length) decoded[output++] = (a << 2) | (b >>> 4);
    if (output < length) decoded[output++] = ((b & 15) << 4) | (c >>> 2);
    if (output < length) decoded[output++] = ((c & 3) << 6) | d;
  }
  if (encodeBase64(decoded) !== value) fail('invalid-base64', `${path} must use canonical base64 padding`);
  return decoded;
}

function decodeUtf8(bytes, path, decoder = UTF8_FATAL) {
  try {
    return decoder.decode(bytes);
  } catch (error) {
    fail('invalid-utf8', `${path} must be well-formed UTF-8`, error);
  }
}

function canonicalBytes(value, path) {
  try {
    return UTF8.encode(canonicalJson(value, { rejectSparseArrays: true, rejectUnsafeIntegers: true }));
  } catch (error) {
    fail('invalid-canonical-json', `${path} cannot be canonically encoded`, error);
  }
}

function parseCanonicalJson(bytes, path) {
  const text = decodeUtf8(bytes, path);
  let value;
  try {
    value = JSON.parse(text);
  } catch (error) {
    fail('invalid-json', `${path} is not valid JSON`, error);
  }
  if (!bytesEqual(canonicalBytes(value, path), bytes)) fail('noncanonical-json', `${path} must contain canonical JSON bytes`);
  return value;
}

function subtleCrypto() {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) fail('crypto-unavailable', 'Web Crypto SHA-256 and Ed25519 are required');
  return subtle;
}

async function sha256(bytes) {
  try {
    return hex(new Uint8Array(await subtleCrypto().digest('SHA-256', bytes)));
  } catch (error) {
    if (error instanceof PortablePackageError) throw error;
    fail('crypto-failed', 'SHA-256 failed', error);
  }
}

function capabilityKey(capability) {
  return `${capability.kind}\u0000${capability.name}\u0000${capability.type}`;
}

function manifestCapabilityType(type, path) {
  if (!['Bool', 'Number', 'Percent', 'Duration', 'Int', 'RestartReason'].includes(type) && !isTimeType(type) && !isQuantityType(type)) {
    fail('manifest-mismatch', `${path} is unsupported`);
  }
  return type === 'Bool' ? 'bool' : type === 'Int' ? 'int' : 'number';
}

function manifestIntConfig(config, path, stream = false) {
  if (config.type !== 'Int') return;
  const requireInt = (value, field) => {
    if (!isInt32(value)) {
      fail('manifest-mismatch', `${path}.${field} must be a signed i32 Int`);
    }
  };
  requireInt(config.value, 'value');
  if (!Object.hasOwn(config, 'settings')) return;
  const settings = config.settings;
  if (!isPlainObject(settings)) fail('manifest-mismatch', `${path}.settings must be an object`);
  const allowed = new Set(stream ? ['min', 'max', 'step', 'access', 'label'] : ['min', 'max', 'step', 'access', 'apply', 'label']);
  for (const field of Object.keys(settings)) if (!allowed.has(field)) fail('manifest-mismatch', `${path}.settings.${field} is forbidden`);
  for (const field of ['min', 'max', 'step']) requireInt(settings[field], `settings.${field}`);
  if (!['operator', 'designer'].includes(settings.access)) fail('manifest-mismatch', `${path}.settings.access must be operator or designer`);
  if (settings.apply !== undefined && settings.apply !== 'stopped') fail('manifest-mismatch', `${path}.settings.apply must be stopped`);
  if (settings.label !== undefined && (typeof settings.label !== 'string' || settings.label.length < 1 || settings.label.length > 128)) {
    fail('manifest-mismatch', `${path}.settings.label must be a string of 1 to 128 characters`);
  }
  if (intSettingsIssue(config.value, settings) !== null) {
    fail('manifest-mismatch', `${path}.settings range or grid is invalid for Int`);
  }
}

function manifestTimeConfig(config, path, stream = false) {
  if (!isTimeType(config.type)) return;
  try { validateTimeValue(config.type, config.value, `${path}.value`); }
  catch (cause) { fail('manifest-mismatch', cause.message); }
  if (!Object.hasOwn(config, 'settings')) return;
  const allowedConfig = new Set(stream
    ? ['id', 'name', 'type', 'value', 'settings', 'initialOffset', 'initialEndOffset']
    : ['name', 'type', 'value', 'settings', 'initialOffset', 'initialEndOffset']);
  for (const field of Object.keys(config)) if (!allowedConfig.has(field)) fail('manifest-mismatch', `${path}.${field} is forbidden`);
  const settings = config.settings;
  if (!isPlainObject(settings)) fail('manifest-mismatch', `${path}.settings must be an object`);
  const allowedSettings = new Set(stream
    ? ['min', 'max', 'step', 'stepType', 'access', 'label']
    : ['min', 'max', 'step', 'stepType', 'access', 'apply', 'label']);
  for (const field of Object.keys(settings)) if (!allowedSettings.has(field)) fail('manifest-mismatch', `${path}.settings.${field} is forbidden`);
  for (const field of ['min', 'max', 'step', 'stepType', 'access']) {
    if (!Object.hasOwn(settings, field)) fail('manifest-mismatch', `${path}.settings.${field} is required`);
  }
  try {
    validateTimeValue(config.type, settings.min, `${path}.settings.min`);
    validateTimeValue(config.type, settings.max, `${path}.settings.max`);
  } catch (cause) { fail('manifest-mismatch', cause.message); }
  const date = config.type === 'Date';
  const maxStep = date ? 2_147_483_647 : Number.MAX_SAFE_INTEGER;
  if (!Number.isInteger(settings.step) || settings.step <= 0 || settings.step > maxStep) fail('manifest-mismatch', `${path}.settings.step must be a positive ${date ? 'Int' : 'Duration'}`);
  if (settings.stepType !== (date ? 'Int' : 'Duration')) fail('manifest-mismatch', `${path}.settings.stepType must be ${date ? 'Int' : 'Duration'}`);
  if (settings.min > settings.max || config.value < settings.min || config.value > settings.max
      || (config.value - settings.min) % settings.step !== 0 || (settings.max - settings.min) % settings.step !== 0) {
    fail('manifest-mismatch', `${path} time settings range or grid is invalid`);
  }
}

function manifestCanonicalUnit(descriptor, path) {
  const hasUnit = Object.hasOwn(descriptor, 'canonicalUnit');
  if (isQuantityType(descriptor.type)) {
    const expected = canonicalUnitFor(descriptor.type);
    if (!hasUnit || descriptor.canonicalUnit !== expected) fail('manifest-mismatch', `${path}.canonicalUnit must be ${expected}`);
  } else if (hasUnit) fail('manifest-mismatch', `${path}.canonicalUnit is forbidden for non-quantity type ${descriptor.type}`);
}

function manifestDisplayUnit(config, path) {
  const hasDisplayUnit = Object.hasOwn(config, 'displayUnit');
  if (config.type === 'Temperature' && Object.hasOwn(config, 'settings')) {
    if (!hasDisplayUnit || (config.displayUnit !== '°C' && config.displayUnit !== 'K')) fail('manifest-mismatch', `${path}.displayUnit must be explicitly °C or K`);
  } else if (hasDisplayUnit) fail('manifest-mismatch', `${path}.displayUnit is forbidden without Temperature settings`);
}

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function normalizeCapabilities(value, path, { requireSorted = false } = {}) {
  if (!Array.isArray(value) || value.length > MAX_CAPABILITIES) {
    fail('invalid-capabilities', `${path} must be an array of at most ${MAX_CAPABILITIES} capabilities`);
  }
  const normalized = value.map((capability, index) => {
    exactObject(capability, ['kind', 'name', 'type'], `${path}[${index}]`);
    const result = {
      kind: identifier(capability.kind, `${path}[${index}].kind`),
      name: identifier(capability.name, `${path}[${index}].name`),
      type: capability.type,
    };
    if (!['bool', 'number', 'int'].includes(result.type)) {
      fail('invalid-capabilities', `${path}[${index}].type must be bool, number or int`);
    }
    return result;
  });
  const keys = normalized.map(capabilityKey);
  if (new Set(keys).size !== keys.length) fail('duplicate-capability', `${path} contains a duplicate capability`);
  const sorted = [...normalized].sort((left, right) => compareText(capabilityKey(left), capabilityKey(right)));
  if (requireSorted && sorted.some((item, index) => capabilityKey(item) !== keys[index])) {
    fail('noncanonical-capabilities', `${path} must be sorted by kind, name and type`);
  }
  return sorted;
}

function normalizeIdentity(value, { requireSorted = false } = {}) {
  exactObject(value, ['compilerRevision', 'runtimeSemantics', 'runtimeAbi', 'requiredCapabilities', 'bindingRevision'], 'identity');
  return {
    compilerRevision: identifier(value.compilerRevision, 'identity.compilerRevision'),
    runtimeSemantics: identifier(value.runtimeSemantics, 'identity.runtimeSemantics'),
    runtimeAbi: identifier(value.runtimeAbi, 'identity.runtimeAbi'),
    requiredCapabilities: normalizeCapabilities(value.requiredCapabilities, 'identity.requiredCapabilities', { requireSorted }),
    bindingRevision: identifier(value.bindingRevision, 'identity.bindingRevision'),
  };
}

function requiredRuntimeFeatures(manifest) {
  try { return validateRequiredRuntimeFeatures(manifest); }
  catch (error) { fail('manifest-mismatch', error.message, error); }
}

function validateGfb1(bytes) {
  if (bytes.byteLength < 6 || bytes[0] !== 0x47 || bytes[1] !== 0x46 || bytes[2] !== 0x42 || bytes[3] !== 0x31) {
    fail('invalid-bytecode-format', 'bytecode is not GFB1');
  }
  const version = bytes[4] | (bytes[5] << 8);
  if (![1, 2, 3, 4, 11, 16, 18, 19, 20, 21, 22, 26, 27, 28, 29, 30].includes(version)) fail('unsupported-bytecode-version', 'unsupported GFB format version');
  if (version === 30 && (bytes.length < 7 || bytes[6] & (FEATURES.continuousTrue | FEATURES.pid))) fail('unsupported-bytecode-version','certified interval and PID require a qualified host');
  if (version === 22) {
    if (bytes.byteLength < 16) fail('invalid-bytecode-format', 'truncated GFB22 lifecycle envelope');
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const innerLength = view.getUint32(6, true);
    if (innerLength < 6 || innerLength > bytes.byteLength - 10) fail('invalid-bytecode-format', 'invalid GFB22 base payload length');
    const innerVersion = view.getUint16(14, true);
    if (![1, 2, 3, 4, 11, 21, 26].includes(innerVersion)) fail('unsupported-bytecode-version', 'unsupported GFB22 base profile');
  }
  return String(version);
}

function baseGfbVersion(bytes) {
  const version = Number(validateGfb1(bytes));
  if (version !== 22) return String(version);
  return String(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint16(14, true));
}

function validateGfbLifecycle(bytes, lifecycle) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const innerLength = view.getUint32(6, true);
  let offset = 10 + innerLength;
  const readText = label => {
    if (offset + 2 > bytes.byteLength) fail('invalid-bytecode-format', `truncated GFB22 ${label}`);
    const length = view.getUint16(offset, true); offset += 2;
    if (length === 0 || offset + length > bytes.byteLength) fail('invalid-bytecode-format', `invalid GFB22 ${label}`);
    const value = UTF8_FATAL.decode(bytes.subarray(offset, offset + length)); offset += length;
    return value;
  };
  const reasonInput = readText('restart reason input');
  if (offset >= bytes.byteLength) fail('invalid-bytecode-format', 'truncated GFB22 reason member count');
  const count = bytes[offset++];
  if (count !== 5) fail('invalid-bytecode-format', 'invalid GFB22 reason member count');
  const members = Array.from({ length: count }, () => readText('restart reason member'));
  const eventInput = readText('restart event input');
  if (offset !== bytes.byteLength) fail('invalid-bytecode-format', 'trailing GFB22 lifecycle bytes');
  const expected = {
    format: 'GhostFlow/lifecycle-v1', restartReasonInput: reasonInput,
    restartReasonMembers: members.map((name, value) => ({ name, value })), restartEventInput: eventInput,
  };
  if (canonicalJson(expected) !== canonicalJson(lifecycle)) fail('manifest-mismatch', 'lifecycle metadata does not match GFB22');
}

function validateLiveRange(manifest, version, runtimeAbi) {
  const slots = version === '20' || version === '30' && manifest.schedules?.[0]?.kind === 'daily-slots';
  const schedule = manifest.schedules?.[0];
  const policy = schedule?.policy;
  const basis = policy?.basis;
  if (version !== '30' && (!['19', '20'].includes(version) || manifest.format !== `GhostFlow/control-v${version}`
    || runtimeAbi !== 'GhostFlow/context-scan-abi-v5')) {
    fail('unsupported-runtime-abi', 'live Range requires matching GFB19/20, manifest and context-scan-abi-v5');
  }
  if (!Array.isArray(manifest.schedules) || manifest.schedules.length !== 1
    || !Array.isArray(manifest.configs) || !Array.isArray(manifest.signals) || manifest.signals.length
    || schedule?.kind !== (slots ? 'daily-slots' : 'daily') || schedule.timezone !== 'UTC'
    || schedule.dstMissing !== 'skip' || schedule.dstRepeated !== 'first' || schedule.day !== undefined
    || basis?.kind !== 'range' || !Number.isSafeInteger(basis.durationMs) || basis.durationMs <= 0
    || policy.when !== 'true' || policy.cancelWhen !== 'false' || policy.clock !== 'trusted_only'
    || policy.recovery !== 'baseline' || policy.fallback !== 'skip') {
    fail('manifest-mismatch', 'expected one fixed-duration UTC live Range');
  }
  const config = manifest.configs.find(c => c?.name === (slots ? schedule.selectedConfig : basis.startConfig));
  if (config?.settings?.access !== 'operator'
    || manifest.configs.some(c => c !== config && (c?.type === 'TimeOfDay' || c?.capacity !== undefined))) {
    fail('manifest-mismatch', 'live Range requires one operator start and only scalar companion settings');
  }
  if (!slots) {
    if (config.type !== 'TimeOfDay' || config.id !== basis.startConfigId || config.value !== schedule.atMs) {
      fail('manifest-mismatch', 'Daily start differs from TimeOfDay config');
    }
    manifestTimeConfig(config, 'Daily start', true);
    return;
  }
  const { gridMs, capacity, value } = config;
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > 8
    || !Number.isSafeInteger(gridMs) || gridMs <= 0 || gridMs % 60000 || 86400000 % gridMs
    || config.type !== `TimeSlots<${gridMs}ms,${capacity}>` || gridMs !== schedule.gridMs
    || !Array.isArray(value) || value.length > capacity || !Array.isArray(schedule.slots)
    || value.length !== schedule.slots.length || value.some((ms, i) => !Number.isSafeInteger(ms)
      || ms < 0 || ms >= 86400000 || ms % gridMs || (i && ms <= value[i - 1]) || ms / 60000 !== schedule.slots[i])) {
    fail('manifest-mismatch', 'DailySlots differs from bounded TimeSlots config');
  }
}

function validateConfigStreamPackageProfile(manifest, version, identity) {
  const { runtimeAbi } = identity;
  if (version==='30' || manifest.format==='GhostFlow/control-v30' || runtimeAbi.startsWith('GhostFlow/unified-')) {
    const policy = manifest.rollingOutput;
    try { requireUnifiedProfile({ ...identity, manifest, version: Number(version) }); }
    catch (error) { fail('unsupported-runtime-abi', error.message); }
    if (policy && (policy.stage!=='applied' || policy.output!=='all_outputs' || !(policy.reserveMs>0
        && policy.reserveMs<=policy.limitMs && policy.limitMs<=policy.windowMs))) fail('manifest-mismatch','invalid group budget');
    const ranges = manifest.schedules?.filter(s=>s.policy?.basis?.kind==='range') ?? [];
    if (ranges.length) validateLiveRange({...manifest,schedules:ranges}, version, runtimeAbi);
    if (!manifest.configs?.length && !manifest.schedules?.length && !manifest.weekdayConditions?.length && !policy
        && !manifest.signals?.some(s=>s.kind !== 'window')) return;
    return validatePeriodicFields(manifest);
  }
  if (['19', '20'].includes(version) || ['GhostFlow/control-v19', 'GhostFlow/control-v20'].includes(manifest.format)) {
    return validateLiveRange(manifest, version, runtimeAbi);
  }
  const rollingOwnerAbi = runtimeAbi === 'GhostFlow/rolling-output-owner-abi-v1';
  if (version === '29' || manifest.format === 'GhostFlow/control-v29' || rollingOwnerAbi) {
    if (version !== '29' || manifest.format !== 'GhostFlow/control-v29' || !rollingOwnerAbi) {
      fail('unsupported-runtime-abi', 'signed GFB29 requires control-v29 and rolling-output-owner-abi-v1');
    }
    const policy = manifest.rollingOutput;
    exactObject(policy, ['resource', 'output', 'stage', 'windowMs', 'limitMs', 'reserveMs'], 'manifest.rollingOutput');
    ghostName(policy.resource, 'manifest.rollingOutput.resource');
    ghostName(policy.output, 'manifest.rollingOutput.output');
    if (policy.stage !== 'applied'
      || ![policy.windowMs, policy.limitMs, policy.reserveMs].every(value => Number.isSafeInteger(value) && value > 0)
      || policy.reserveMs > policy.limitMs || policy.limitMs > policy.windowMs
      || manifest.outputs?.length !== 1 || manifest.outputs[0]?.name !== policy.output || manifest.outputs[0]?.type !== 'Bool') {
      fail('manifest-mismatch', 'invalid mandatory rolling output policy');
    }
    return;
  }

  if (version === '18' || manifest.format === 'GhostFlow/control-v18') {
    if (version !== '18' || manifest.format !== 'GhostFlow/control-v18'
      || runtimeAbi !== 'GhostFlow/context-scan-abi-v5'
      || !Array.isArray(manifest.calendarConditions) || !manifest.calendarConditions.length
      || !Array.isArray(manifest.calendars) || !manifest.calendars.length
      || ['schedules','signals','providers','naturalConditions','objectives','adaptSettings','resources']
        .some(field => manifest[field] !== undefined && (!Array.isArray(manifest[field]) || manifest[field].length))
      || manifest.accounting !== undefined) {
      fail('unsupported-runtime-abi', 'signed GFB18 requires a calendar Result without schedule or provider profiles');
    }
    return;
  }

  if (version === '28' || manifest.format === 'GhostFlow/control-v28') {
    if (version !== '28' || manifest.format !== 'GhostFlow/control-v28'
      || runtimeAbi !== 'GhostFlow/context-scan-abi-v5'
      || !Array.isArray(manifest.schedules) || !manifest.schedules.length
      || manifest.schedules.some(schedule => schedule?.kind !== 'daily' || schedule.timezone !== 'UTC'
        || (schedule.day !== undefined && (schedule.day?.kind !== 'weekday' || !Number.isInteger(schedule.day.mask)
          || schedule.day.mask < 1 || schedule.day.mask > 127))
        || !['window','run'].includes(schedule.policy?.basis?.kind))
      || ['configs','signals','providers','calendars','naturalConditions','calendarConditions','objectives','adaptSettings','resources']
        .some(field => manifest[field] !== undefined && (!Array.isArray(manifest[field]) || manifest[field].length))
      || manifest.accounting !== undefined) {
      fail('unsupported-runtime-abi', 'signed GFB28 requires UTC Daily Window/Run and context-scan-abi-v5');
    }
    return;
  }

  if (version === '27' || manifest.format === 'GhostFlow/control-v27') {
    if (version !== '27' || manifest.format !== 'GhostFlow/control-v27'
      || runtimeAbi !== 'GhostFlow/framed-scan-abi-v1'
      || !Array.isArray(manifest.schedules) || !manifest.schedules.some(schedule => schedule?.day?.kind === 'weekday')
      || manifest.schedules.some(schedule => schedule?.kind !== 'daily' || schedule.policy?.basis !== 'pulse'
        || (schedule.day !== undefined && (schedule.day?.kind !== 'weekday' || !Number.isInteger(schedule.day.mask)
          || schedule.day.mask < 1 || schedule.day.mask > 127)))
      || ['configs','signals','providers','calendars','naturalConditions','calendarConditions','objectives','adaptSettings','resources']
        .some(field => manifest[field] !== undefined && (!Array.isArray(manifest[field]) || manifest[field].length))
      || manifest.accounting !== undefined) {
      fail('unsupported-runtime-abi', 'signed GFB27 requires weekday Daily pulses and framed-scan-abi-v1');
    }
    return;
  }
  if (version === '26' || manifest.format === 'GhostFlow/control-v26') {
    if (version !== '26' || manifest.format !== 'GhostFlow/control-v26'
      || runtimeAbi !== 'GhostFlow/context-scan-abi-v5'
      || !Array.isArray(manifest.weekdayConditions) || !manifest.weekdayConditions.length
      || !Array.isArray(manifest.configs) || !Array.isArray(manifest.schedules) || manifest.schedules.length
      || ['signals','providers','calendars','naturalConditions','calendarConditions','objectives','adaptSettings','resources']
        .some(field => manifest[field] !== undefined && (!Array.isArray(manifest[field]) || manifest[field].length))
      || manifest.accounting !== undefined) {
      fail('unsupported-runtime-abi', 'signed GFB26 requires local weekday conditions, control-v26 and context-scan-abi-v5');
    }
    return;
  }
  const stream = version === '11';
  if (version === '16' || manifest.format === 'GhostFlow/control-v15') {
    if (version !== '16' || manifest.format !== 'GhostFlow/control-v15'
      || runtimeAbi !== 'GhostFlow/context-scan-abi-v5'
      || !Array.isArray(manifest.schedules) || !manifest.schedules.length
      || manifest.schedules.some(schedule => schedule?.kind !== 'solar' || schedule.day !== undefined
        || !Array.isArray(schedule.configIds) || schedule.configIds.length
        || schedule.policy?.basis !== 'pulse' || schedule.policy.recovery !== 'baseline')
      || !Array.isArray(manifest.configs) || manifest.configs.some(config => config.type !== 'Bool')
      || ['signals', 'providers', 'calendars', 'naturalConditions', 'calendarConditions',
        'objectives', 'adaptSettings', 'resources'].some(field => manifest[field] !== undefined
        && (!Array.isArray(manifest[field]) || manifest[field].length))
      || manifest.accounting !== undefined) {
      fail('unsupported-runtime-abi', 'signed GFB16 requires ordinary Solar pulse, control-v15 and context-scan-abi-v5');
    }
    const allowExtended = manifest.schedules.length === 1 && manifest.configs.length === 0;
    for (const { policy } of manifest.schedules) {
      try {
        validateClockPolicy(policy.clock, { allowHold: allowExtended });
        validateSolarFallback(policy.fallback, { allowFixed: allowExtended });
      } catch (error) {
        fail('unsupported-runtime-abi', 'signed GFB16 extended policies require one Solar pulse without configs', error);
      }
    }
    return;
  }
  const civil = version === '21';
  if (civil) {
    if (manifest.format !== 'GhostFlow/control-v21' || runtimeAbi !== 'GhostFlow/context-scan-abi-v5'
      || !Array.isArray(manifest.schedules) || !manifest.schedules.length
      || manifest.schedules.some(s => s?.kind !== 'daily-slots' || s.timezone === 'UTC'
        || s.gridMs !== 900000 || s.policy?.basis?.kind !== 'range' || s.selectedConfig || s.day)
      || ['configs','signals','providers','calendars','naturalConditions','calendarConditions','objectives','adaptSettings','resources']
        .some(field => manifest[field] !== undefined && (!Array.isArray(manifest[field]) || manifest[field].length))
      || manifest.accounting !== undefined) {
      fail('unsupported-runtime-abi', 'signed GFB21 requires immutable civil Range, control-v21 and context-scan-abi-v5');
    }
    return;
  }
  if (stream !== (manifest.format === 'GhostFlow/control-v10')
    || stream !== (runtimeAbi === 'GhostFlow/context-scan-abi-v5')) {
    fail('unsupported-runtime-abi', 'GFB11, control-v10 and context-scan-abi-v5 must be selected together');
  }
  if (!stream) return;
  validatePeriodicFields(manifest);
}

function validatePeriodicFields(manifest) {
  if (!Array.isArray(manifest.configs) || !Array.isArray(manifest.schedules)
    || (!manifest.configs.length && !manifest.schedules.length && !(manifest.format==='GhostFlow/control-v30' && manifest.weekdayConditions?.length))
    || manifest.schedules.some(schedule => schedule?.kind !== 'periodic' && !(manifest.format === 'GhostFlow/control-v30' &&
      (schedule.policy?.basis?.kind === 'range' || schedule.kind === 'at' && schedule.policy?.when === 'true'
        || ['daily','daily-slots'].includes(schedule.kind) && schedule.policy?.basis==='pulse' && !schedule.selectedConfig && !schedule.day?.calendar && schedule.policy.when==='true'
        || schedule.kind === 'solar' && !schedule.day || schedule.kind === 'daily' && ['window','run'].includes(schedule.policy?.basis?.kind))))
    || ['signals','naturalConditions','providers','calendars','objectives','adaptSettings']
      .some(field => manifest[field] !== undefined && (!Array.isArray(manifest[field]) || manifest[field].length))
    || manifest.accounting !== undefined) {
    fail('unsupported-bytecode-version', 'signed GFB11/GFB30 profile supports scalar configs and Periodic schedules only');
  }
}

function validateOutputObservationPackageProfile(manifest, version, runtimeAbi) {
  try {
    validateOutputObservationsManifest(manifest, Number(version));
  } catch (cause) {
    fail('manifest-mismatch', cause.message, cause);
  }
  for (const field of ['inputs', 'outputs']) {
    if (Array.isArray(manifest[field]) && manifest[field].some(port => typeof port?.name === 'string' && port.name.startsWith('__gf_output_'))) {
      fail('manifest-mismatch', 'output observation rails cannot be public ports');
    }
  }
  if (manifest.format === 'GhostFlow/control-v22' && runtimeAbi !== 'GhostFlow/framed-scan-abi-v1') {
    fail('unsupported-runtime-abi', 'output observations require framed-scan-abi-v1');
  }
}

function sourceMapEnvelope(compilation) {
  return {
    format: SOURCE_MAP_FORMAT,
    bytecodeSha256: compilation.manifest.bytecodeSha256,
      sourceDocument: compilation.sourceDocument,
      ...(compilation.sourceClosure ? { sourceClosure: compilation.sourceClosure } : {}),
    nodes: compilation.sourceMap,
    lines: compilation.extractionMap ?? null,
    traceMetadata: compilation.traceMetadata ?? null,
  };
}

function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !(value instanceof Uint8Array)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

async function checkedDigest(bytes, expected, path) {
  const actual = await sha256(bytes);
  if (expected !== undefined && actual !== digestValue(expected, path)) fail('digest-mismatch', `${path} does not match content`);
  return actual;
}

function validateSigningKey(key, type, path) {
  if (!key || key.type !== type || key.algorithm?.name !== SIGNATURE_ALGORITHM) {
    fail('invalid-signing-key', `${path} must be an Ed25519 ${type} CryptoKey`);
  }
  return key;
}

/** Build a deterministic signed package; replay warnings go to onDiagnostic or console.warn. */
export async function buildPortablePackage(compilation, identityValue, { signers, verifyCompilation, onDiagnostic } = {}) {
  if (onDiagnostic !== undefined && typeof onDiagnostic !== 'function') {
    fail('invalid-diagnostic-handler', 'onDiagnostic must be a function');
  }
  if (!isPlainObject(compilation)) fail('invalid-compilation', 'compilation must be a compileSource result');
  if (Object.hasOwn(compilation, 'intentEvidence')) {
    fail('unsupported-intent-evidence', 'portable-package-v1 does not transport external intent evidence; keep the authoring record and explicitly compile without that option for this package profile');
  }
  const document = exactObject(compilation.sourceDocument, ['format', 'kind', 'filename', 'text', 'sha256'], 'compilation.sourceDocument');
  if (document.format !== SOURCE_FORMAT || document.kind !== 'literate') {
    fail('noncanonical-source', 'portable packages require an authoritative .ghost.md literate source');
  }
  sourceFilename(document.filename, 'compilation.sourceDocument.filename');
  const sourceBytes = UTF8.encode(document.text);
  if (sourceBytes.byteLength > MAX_ARTIFACT_BYTES) fail('artifact-too-large', 'source exceeds 1 MiB');
  const sourceSha256 = await checkedDigest(sourceBytes, document.sha256, 'compilation.sourceDocument.sha256');

  const gfbBytes = bytesValue(compilation.bytes, 'compilation.bytes');
  const bytecodeVersion = validateGfb1(gfbBytes);
  const profileVersion = baseGfbVersion(gfbBytes);
  const bytecodeSha256 = await checkedDigest(gfbBytes);
  if (!isPlainObject(compilation.manifest)) fail('missing-manifest', 'portable packages require a control manifest');
  requiredRuntimeFeatures(compilation.manifest);
  const lifecycle = validateLifecycleManifest(compilation.manifest);
  validateLegacyAdmission(compilation);
  if (bytecodeVersion !== '30' && (bytecodeVersion === '22') !== (lifecycle !== null)) fail('manifest-mismatch', 'GFB22 bytecode requires matching lifecycle metadata');
  if (bytecodeVersion === '22') validateGfbLifecycle(gfbBytes, compilation.manifest.lifecycle);
  if (compilation.manifest.bytecodeSha256 !== bytecodeSha256) fail('digest-mismatch', 'manifest bytecodeSha256 does not match GFB1');
  const manifestBytes = canonicalBytes(compilation.manifest, 'manifest');
  const map = sourceMapEnvelope(compilation);
  const sourceMapBytes = canonicalBytes(map, 'sourceMap');
  for (const [name, bytes] of [['manifest', manifestBytes], ['sourceMap', sourceMapBytes]]) {
    if (bytes.byteLength > MAX_ARTIFACT_BYTES) fail('artifact-too-large', `${name} exceeds 1 MiB`);
  }

  const identity = normalizeIdentity(identityValue);
  validateOutputObservationPackageProfile(compilation.manifest, profileVersion, identity.runtimeAbi);
  validateConfigStreamPackageProfile(compilation.manifest, profileVersion, identity);
  if (typeof verifyCompilation !== 'function') {
    fail('compiler-replay-required', 'portable package signing requires a fresh compileSource replay');
  }
  let replay;
  try {
    replay = await verifyCompilation(document.text, {
      filename: document.filename,
      compilerRevision: identity.compilerRevision,
    });
  } catch (error) {
    fail('compiler-replay-failed', 'fresh compiler replay failed', error);
  }
  if (lifecycle && canonicalJson(replay.manifest.lifecycle ?? null) !== canonicalJson(compilation.manifest.lifecycle)) {
    fail('manifest-mismatch', 'lifecycle manifest does not match compiler replay');
  }
  let replayBytes;
  let replayManifestBytes;
  let replayMapBytes;
  try {
    replayBytes = bytesValue(replay?.bytes, 'compiler replay bytes');
    replayManifestBytes = canonicalBytes(replay?.manifest, 'compiler replay manifest');
    replayMapBytes = canonicalBytes(sourceMapEnvelope(replay), 'compiler replay sourceMap');
  } catch (error) {
    if (error instanceof PortablePackageError) throw error;
    fail('compiler-replay-invalid', 'fresh compiler replay returned an invalid result', error);
  }
  if (!bytesEqual(replayBytes, gfbBytes)
      || !bytesEqual(replayManifestBytes, manifestBytes)
      || !bytesEqual(replayMapBytes, sourceMapBytes)) {
    fail('compilation-mismatch', 'source, GFB1, manifest and source map do not belong to one deterministic compilation');
  }
  reportWarnings(replay.warnings, onDiagnostic);
  const payload = {
    format: PAYLOAD_FORMAT,
    source: {
      format: SOURCE_FORMAT,
      kind: 'literate',
      filename: document.filename,
      mediaType: SOURCE_MEDIA_TYPE,
      sha256: sourceSha256,
      contentBase64: encodeBase64(sourceBytes),
    },
    bytecode: {
      format: 'GFB1',
      version: bytecodeVersion,
      sha256: bytecodeSha256,
      contentBase64: encodeBase64(gfbBytes),
    },
    manifest: {
      format: identifier(compilation.manifest.format, 'manifest.format'),
      sha256: await sha256(manifestBytes),
      contentBase64: encodeBase64(manifestBytes),
    },
    sourceMap: {
      format: SOURCE_MAP_FORMAT,
      sha256: await sha256(sourceMapBytes),
      contentBase64: encodeBase64(sourceMapBytes),
    },
    identity,
  };
  const payloadBytes = canonicalBytes(payload, 'payload');
  if (payloadBytes.byteLength > MAX_SIGNED_PAYLOAD_BYTES) fail('package-too-large', 'signed payload exceeds 4 MiB');

  if (!Array.isArray(signers) || signers.length < 1 || signers.length > MAX_SIGNATURES) {
    fail('signature-count', `signers must contain 1 to ${MAX_SIGNATURES} entries`);
  }
  const normalizedSigners = signers.map((signer, index) => {
    exactObject(signer, ['keyId', 'privateKey'], `signers[${index}]`);
    return {
      keyId: identifier(signer.keyId, `signers[${index}].keyId`),
      privateKey: validateSigningKey(signer.privateKey, 'private', `signers[${index}].privateKey`),
    };
  }).sort((left, right) => compareText(left.keyId, right.keyId));
  if (new Set(normalizedSigners.map(signer => signer.keyId)).size !== normalizedSigners.length) fail('duplicate-signature', 'signer key IDs must be unique');

  const signatures = [];
  for (const signer of normalizedSigners) {
    let signature;
    try {
      signature = new Uint8Array(await subtleCrypto().sign(SIGNATURE_ALGORITHM, signer.privateKey, payloadBytes));
    } catch (error) {
      fail('signature-failed', `failed to sign with ${signer.keyId}`, error);
    }
    signatures.push({ algorithm: SIGNATURE_ALGORITHM, keyId: signer.keyId, signatureBase64: encodeBase64(signature) });
  }
  return deepFreeze({
    format: PACKAGE_FORMAT,
    payload,
    payloadSha256: await sha256(payloadBytes),
    signatures,
  });
}

function expectedString(value, path) {
  return identifier(value, path);
}

function supportedSet(value, path) {
  if (!Array.isArray(value) || value.length < 1) fail('invalid-verifier-options', `${path} must be a non-empty array`);
  return new Set(value.map((item, index) => expectedString(item, `${path}[${index}]`)));
}

async function verifySignatures(signatures, payloadBytes, trustedKeys, revokedKeyIds) {
  if (!Array.isArray(signatures) || signatures.length < 1 || signatures.length > MAX_SIGNATURES) {
    fail('signature-count', `signatures must contain 1 to ${MAX_SIGNATURES} entries`);
  }
  if (!Array.isArray(trustedKeys) || trustedKeys.length < 1) fail('invalid-trust-store', 'trustedKeys must be a non-empty array');
  const keys = new Map();
  for (const [index, record] of trustedKeys.entries()) {
    exactObject(record, ['keyId', 'publicKey'], `trustedKeys[${index}]`);
    const keyId = identifier(record.keyId, `trustedKeys[${index}].keyId`);
    if (keys.has(keyId)) fail('invalid-trust-store', `duplicate trusted key ${keyId}`);
    keys.set(keyId, validateSigningKey(record.publicKey, 'public', `trustedKeys[${index}].publicKey`));
  }
  if (!Array.isArray(revokedKeyIds)) fail('invalid-trust-store', 'revokedKeyIds must be an array');
  const revoked = new Set(revokedKeyIds.map((keyId, index) => identifier(keyId, `revokedKeyIds[${index}]`)));
  const seen = new Set();
  const accepted = [];
  let sawRevoked = false;
  for (const [index, record] of signatures.entries()) {
    exactObject(record, ['algorithm', 'keyId', 'signatureBase64'], `signatures[${index}]`);
    if (record.algorithm !== SIGNATURE_ALGORITHM) fail('unsupported-signature-algorithm', 'only Ed25519 signatures are supported');
    const keyId = identifier(record.keyId, `signatures[${index}].keyId`);
    if (seen.has(keyId)) fail('duplicate-signature', `duplicate signature for ${keyId}`);
    seen.add(keyId);
    const signature = decodeBase64(record.signatureBase64, `signatures[${index}].signatureBase64`, 256);
    if (revoked.has(keyId)) {
      sawRevoked = true;
      continue;
    }
    const publicKey = keys.get(keyId);
    if (!publicKey) continue;
    let valid;
    try {
      valid = await subtleCrypto().verify(SIGNATURE_ALGORITHM, publicKey, signature, payloadBytes);
    } catch (error) {
      fail('signature-verification-failed', `signature verification failed for ${keyId}`, error);
    }
    if (valid) accepted.push(keyId);
  }
  if (accepted.length === 0) {
    if (sawRevoked) fail('signing-key-revoked', 'no active trusted signature remains after revocation');
    fail('untrusted-signature', 'no active trusted signature verifies the payload');
  }
  return accepted.sort();
}

function validateEmbeddedArtifacts(payload) {
  exactObject(payload.source, ['format', 'kind', 'filename', 'mediaType', 'sha256', 'contentBase64'], 'payload.source');
  if (payload.source.format !== SOURCE_FORMAT || payload.source.kind !== 'literate' || payload.source.mediaType !== SOURCE_MEDIA_TYPE) {
    fail('noncanonical-source', 'payload source must be GhostFlow literate Markdown');
  }
  sourceFilename(payload.source.filename, 'payload.source.filename');
  digestValue(payload.source.sha256, 'payload.source.sha256');

  exactObject(payload.bytecode, ['format', 'version', 'sha256', 'contentBase64'], 'payload.bytecode');
  if (payload.bytecode.format !== 'GFB1') fail('invalid-bytecode-format', 'payload bytecode format must be GFB1');
  if (!['1', '2', '3', '4', '11', '16', '18', '19', '20', '21', '22', '26', '27', '28', '29','30'].includes(payload.bytecode.version)) fail('unsupported-bytecode-version', 'unsupported payload bytecode version');
  digestValue(payload.bytecode.sha256, 'payload.bytecode.sha256');

  exactObject(payload.manifest, ['format', 'sha256', 'contentBase64'], 'payload.manifest');
  identifier(payload.manifest.format, 'payload.manifest.format');
  digestValue(payload.manifest.sha256, 'payload.manifest.sha256');
  exactObject(payload.sourceMap, ['format', 'sha256', 'contentBase64'], 'payload.sourceMap');
  if (payload.sourceMap.format !== SOURCE_MAP_FORMAT) fail('unsupported-source-map-format', `payload source map must be ${SOURCE_MAP_FORMAT}`);
  digestValue(payload.sourceMap.sha256, 'payload.sourceMap.sha256');

  return {
    sourceBytes: decodeBase64(payload.source.contentBase64, 'payload.source.contentBase64'),
    bytecode: decodeBase64(payload.bytecode.contentBase64, 'payload.bytecode.contentBase64'),
    manifestBytes: decodeBase64(payload.manifest.contentBase64, 'payload.manifest.contentBase64'),
    sourceMapBytes: decodeBase64(payload.sourceMap.contentBase64, 'payload.sourceMap.contentBase64'),
  };
}

/** Verify package trust and host compatibility before exposing its exact GFB1 bytes. */
export async function verifyPortablePackage(packageValue, options = {}) {
  exactObject(packageValue, ['format', 'payload', 'payloadSha256', 'signatures'], 'package');
  if (packageValue.format !== PACKAGE_FORMAT) fail('unsupported-package-format', `package.format must be ${PACKAGE_FORMAT}`);
  digestValue(packageValue.payloadSha256, 'package.payloadSha256');
  exactObject(packageValue.payload, ['format', 'source', 'bytecode', 'manifest', 'sourceMap', 'identity'], 'payload');
  if (packageValue.payload.format !== PAYLOAD_FORMAT) fail('unsupported-payload-format', `payload.format must be ${PAYLOAD_FORMAT}`);
  const identity = normalizeIdentity(packageValue.payload.identity, { requireSorted: true });
  const payloadBytes = canonicalBytes(packageValue.payload, 'payload');
  if (payloadBytes.byteLength > MAX_SIGNED_PAYLOAD_BYTES) fail('package-too-large', 'signed payload exceeds 4 MiB');
  await checkedDigest(payloadBytes, packageValue.payloadSha256, 'package.payloadSha256');

  const acceptedKeyIds = await verifySignatures(
    packageValue.signatures,
    payloadBytes,
    options.trustedKeys,
    options.revokedKeyIds,
  );
  // Authenticated unified artifacts carry their execution requirements. Older
  // profiles still need the release-specific interpreter selected by the host.
  if (packageValue.payload.manifest.format !== 'GhostFlow/control-v30'
      && identity.compilerRevision !== expectedString(options.expectedCompilerRevision, 'expectedCompilerRevision')) {
    fail('compiler-revision-mismatch', 'package compiler revision does not match the selected compiler release');
  }
  if (!supportedSet(options.supportedRuntimeSemantics, 'supportedRuntimeSemantics').has(identity.runtimeSemantics)) {
    fail('unsupported-runtime-semantics', `unsupported runtime semantics ${identity.runtimeSemantics}`);
  }
  if (!supportedSet(options.supportedRuntimeAbis, 'supportedRuntimeAbis').has(identity.runtimeAbi)) {
    fail('unsupported-runtime-abi', `unsupported runtime ABI ${identity.runtimeAbi}`);
  }
  if (identity.bindingRevision !== expectedString(options.expectedBindingRevision, 'expectedBindingRevision')) {
    fail('binding-revision-mismatch', 'package binding revision does not match the selected installation binding');
  }
  const supportedManifestFormats = supportedSet(options.supportedManifestFormats, 'supportedManifestFormats');
  if (!supportedManifestFormats.has(packageValue.payload.manifest.format)) {
    fail('unsupported-manifest-format', `unsupported manifest format ${packageValue.payload.manifest.format}`);
  }
  const availableCapabilities = normalizeCapabilities(options.availableCapabilities, 'availableCapabilities');
  const available = new Set(availableCapabilities.map(capabilityKey));
  const missing = identity.requiredCapabilities.filter(capability => !available.has(capabilityKey(capability)));
  if (missing.length > 0) fail('missing-capability', `missing required capability ${capabilityKey(missing[0]).replaceAll('\u0000', ':')}`);

  const artifacts = validateEmbeddedArtifacts(packageValue.payload);
  const [sourceSha256, bytecodeSha256, manifestSha256, sourceMapSha256] = await Promise.all([
    sha256(artifacts.sourceBytes), sha256(artifacts.bytecode), sha256(artifacts.manifestBytes), sha256(artifacts.sourceMapBytes),
  ]);
  if (sourceSha256 !== packageValue.payload.source.sha256) fail('source-digest-mismatch', 'source SHA-256 does not match content');
  if (bytecodeSha256 !== packageValue.payload.bytecode.sha256) fail('bytecode-digest-mismatch', 'GFB1 SHA-256 does not match content');
  if (manifestSha256 !== packageValue.payload.manifest.sha256) fail('manifest-digest-mismatch', 'manifest SHA-256 does not match content');
  if (sourceMapSha256 !== packageValue.payload.sourceMap.sha256) fail('source-map-digest-mismatch', 'source map SHA-256 does not match content');
  if (validateGfb1(artifacts.bytecode) !== packageValue.payload.bytecode.version) {
    fail('bytecode-version-mismatch', 'payload bytecode version does not match its GFB header');
  }

  const sourceText = decodeUtf8(artifacts.sourceBytes, 'source', EXACT_SOURCE_UTF8);
  const manifest = parseCanonicalJson(artifacts.manifestBytes, 'manifest');
  const sourceMap = parseCanonicalJson(artifacts.sourceMapBytes, 'sourceMap');
  const bytecodeVersion = packageValue.payload.bytecode.version;
  const profileVersion = baseGfbVersion(artifacts.bytecode);
  const lifecycle = validateLifecycleManifest(manifest);
  validateLegacyAdmission({ bytes: artifacts.bytecode, manifest, sourceDocument: sourceText });
  if (bytecodeVersion !== '30' && (bytecodeVersion === '22') !== (lifecycle !== null)) fail('manifest-mismatch', 'GFB22 bytecode requires matching lifecycle metadata');
  if (bytecodeVersion === '22') validateGfbLifecycle(artifacts.bytecode, manifest.lifecycle);
  const civilManifest = profileVersion === '21';
  const liveRange = ['19', '20'].includes(profileVersion);
  const calendarManifest = profileVersion === '18';
  const weekdayManifest = profileVersion === '26' || profileVersion === '30' && Object.hasOwn(manifest,'weekdayConditions');
  const manifestKeys = ['format', 'name', 'inputs', 'outputs', 'sensors', 'schedules', 'timers', 'signals', 'configs', 'bytecodeSha256'];
  if (Object.hasOwn(manifest, 'sensorInstances')) {
    manifestKeys.push('sensorInstances');
    if (!Array.isArray(manifest.sensorInstances)) fail('manifest-mismatch', 'manifest.sensorInstances must be an array');
    // These compiler-derived descriptors are compared in full with canonical
    // source lowering below; a signature cannot substitute instance provenance.
  }
  if (weekdayManifest) manifestKeys.push('weekdayConditions');
  if (profileVersion === '29' || profileVersion === '30' && manifest.rollingOutput) manifestKeys.push('rollingOutput');
  if (civilManifest || weekdayManifest || calendarManifest) {
    for (const key of ['providers', 'calendars', 'naturalConditions', 'calendarConditions', 'accounting', 'resources', 'objectives', 'adaptSettings']) {
      if (Object.hasOwn(manifest, key)) manifestKeys.push(key);
    }
  }
  if (Object.hasOwn(manifest, 'lifecycle')) manifestKeys.push('lifecycle');
  if (manifest.format === 'GhostFlow/control-v22' || profileVersion === '30' && manifest.outputObservations) manifestKeys.push('outputObservations');
  if (Object.hasOwn(manifest, 'legacyAdmission')) manifestKeys.push('legacyAdmission');
  if (Object.hasOwn(manifest, 'requiredRuntimeFeatures')) manifestKeys.push('requiredRuntimeFeatures');
  if (Object.hasOwn(manifest, 'monitoring')) manifestKeys.push('monitoring');
  if (Object.hasOwn(manifest,'adaptPolicy') || Object.hasOwn(manifest,'strategies')) manifestKeys.push('adaptPolicy','strategies');
  exactObject(manifest, manifestKeys, 'manifest');
  const requiredFeatures = requiredRuntimeFeatures(manifest);
  const supportedFeatures = options.supportedRuntimeFeatures === undefined
    ? new Set() : supportedSet(options.supportedRuntimeFeatures, 'supportedRuntimeFeatures');
  for (const feature of requiredFeatures) {
    if (!supportedFeatures.has(feature)) fail('unsupported-runtime-feature', `target does not support runtime feature ${feature}`);
  }
  if (manifest.format !== packageValue.payload.manifest.format) fail('manifest-mismatch', 'manifest format does not match descriptor');
  if (profileVersion === '4' && !['GhostFlow/control-v4', 'GhostFlow/control-v22'].includes(manifest.format)) fail('manifest-mismatch', 'GFB format 4 requires a control-v4 or control-v22 manifest');
  if (profileVersion === '11' && manifest.format !== 'GhostFlow/control-v10') fail('manifest-mismatch', 'GFB format 11 requires a control-v10 manifest');
  validateConfigStreamPackageProfile(manifest, profileVersion, identity);
  validateOutputObservationPackageProfile(manifest, profileVersion, identity.runtimeAbi);
  ghostName(manifest.name, 'manifest.name');
  if (manifest.bytecodeSha256 !== bytecodeSha256) fail('manifest-mismatch', 'manifest bytecodeSha256 does not match GFB1');
  for (const field of ['inputs', 'outputs', 'sensors', 'schedules', 'timers', 'signals', 'configs']) {
    if (!Array.isArray(manifest[field])) fail('manifest-mismatch', `manifest.${field} must be an array`);
  }
  validateMonitoringPlanManifest(manifest);
  const manifestPorts = new Map();
  for (const field of ['inputs', 'outputs']) {
    for (const [index, port] of manifest[field].entries()) {
      const portPath = `manifest.${field}[${index}]`;
      if (!isPlainObject(port)) fail('manifest-mismatch', `${portPath} must be an object`);
      exactObject(port, isQuantityType(port.type) ? ['name', 'type', 'canonicalUnit'] : ['name', 'type'], portPath);
      const name = ghostName(port.name, `manifest.${field}[${index}].name`);
      if (field === 'outputs' && port.type === 'RestartReason') fail('manifest-mismatch', `${portPath}.type is unsupported`);
      if (port.type === 'RestartReason' && !(lifecycle && field === 'inputs' && name === lifecycle.restartReasonInput)) fail('manifest-mismatch', `${portPath}.type is unsupported`);
      manifestCapabilityType(port.type, `manifest.${field}[${index}].type`);
      manifestCanonicalUnit(port, portPath);
      const key = `${field}\u0000${name}`;
      if (manifestPorts.has(key)) fail('manifest-mismatch', `duplicate manifest ${field} ${name}`);
      manifestPorts.set(key, port.type);
    }
  }
  const expectedCapabilities = new Set([
    ...physicalManifestInputs(manifest).map((input, index) => capabilityKey({
      kind: 'input',
      name: input.name,
      type: manifestCapabilityType(input.type, `manifest.inputs[${index}].type`),
    })),
    ...manifest.outputs.map((output, index) => capabilityKey({
      kind: 'actuator',
      name: output.name,
      type: manifestCapabilityType(output.type, `manifest.outputs[${index}].type`),
    })),
  ]);
  const generatedNames = new Set(physicalManifestInputs(manifest).map(input => input.name));
  const addGenerated = (value, expected, path, { shared = false } = {}) => {
    if (typeof value !== 'string' || value !== expected) fail('manifest-mismatch', `${path} must be ${expected}`);
    if (!shared && generatedNames.has(value)) fail('manifest-mismatch', `${path} collides with another input binding`);
    generatedNames.add(value);
  };
  for (const [index, sensor] of manifest.sensors.entries()) {
    if (!isPlainObject(sensor)) fail('manifest-mismatch', `manifest.sensors[${index}] must be an object`);
    const name = ghostName(sensor.name, `manifest.sensors[${index}].name`);
    const type = manifestCapabilityType(sensor.type, `manifest.sensors[${index}].type`);
    manifestCanonicalUnit(sensor, `manifest.sensors[${index}]`);
    addGenerated(sensor.valueInput, `__gf_sensor_value_${name}`, `manifest.sensors[${index}].valueInput`);
    addGenerated(sensor.okInput, `__gf_sensor_ok_${name}`, `manifest.sensors[${index}].okInput`);
    addGenerated(sensor.faultInput, `__gf_sensor_fault_${name}`, `manifest.sensors[${index}].faultInput`);
    const sampleFields = ['samplePresentInput', 'sampleEpochInput', 'sampleIdInput', 'sampleTimestampInput'];
    if (sampleFields.some(field => Object.hasOwn(sensor, field))) {
      for (const [position, suffix] of ['present', 'epoch', 'id', 'timestamp'].entries()) {
        const field = sampleFields[position];
        addGenerated(sensor[field], `__gf_sensor_sample_${suffix}_${name}`, `manifest.sensors[${index}].${field}`);
      }
    }
    if (sensor.optional !== true) expectedCapabilities.add(capabilityKey({ kind: 'sensor', name, type }));
  }
  for (const [index, signal] of manifest.signals.entries()) {
    if (!isPlainObject(signal)) fail('manifest-mismatch', `manifest.signals[${index}] must be an object`);
    const name = ghostName(signal.name, `manifest.signals[${index}].name`);
    if (signal.kind === 'debounce' || signal.kind === 'hold-last' || signal.kind === 'window') {
      addGenerated(signal.clockInput, '__gf_now_ms', `manifest.signals[${index}].clockInput`, { shared: true });
      if (signal.kind === 'window') addGenerated(signal.timeEpochInput, '__gf_time_epoch', `manifest.signals[${index}].timeEpochInput`, { shared: true });
      continue;
    }
    addGenerated(signal.valueInput, `__gf_signal_value_${name}`, `manifest.signals[${index}].valueInput`);
    addGenerated(signal.okInput, `__gf_signal_ok_${name}`, `manifest.signals[${index}].okInput`);
    addGenerated(signal.faultInput, `__gf_signal_fault_${name}`, `manifest.signals[${index}].faultInput`);
  }
  for (const [index, schedule] of manifest.schedules.entries()) {
    if (!isPlainObject(schedule)) fail('manifest-mismatch', `manifest.schedules[${index}] must be an object`);
    const name = ghostName(schedule.name, `manifest.schedules[${index}].name`);
    if (!civilManifest && !liveRange && !['11', '16', '27', '28','30'].includes(profileVersion)) {
      addGenerated(schedule.dueInput, `__gf_schedule_due_${name}`, `manifest.schedules[${index}].dueInput`);
    } else if ((liveRange || ['11', '16', '27', '28','30'].includes(profileVersion)) && Object.hasOwn(schedule, 'dueInput')) {
      fail('manifest-mismatch', `manifest.schedules[${index}].dueInput cannot supply a runtime-owned due value`);
    }
  }
  for (const [index, timer] of manifest.timers.entries()) {
    if (!isPlainObject(timer)) fail('manifest-mismatch', `manifest.timers[${index}] must be an object`);
    addGenerated(timer.clockInput, '__gf_now_ms', `manifest.timers[${index}].clockInput`, { shared: true });
  }
  for (const [index, config] of manifest.configs.entries()) {
    if (!isPlainObject(config)) fail('manifest-mismatch', `manifest.configs[${index}] must be an object`);
    if (!['20','30'].includes(profileVersion) || config.capacity === undefined) {
      manifestCapabilityType(config.type, `manifest.configs[${index}].type`);
    }
    manifestCanonicalUnit(config, `manifest.configs[${index}]`);
    manifestDisplayUnit(config, `manifest.configs[${index}]`);
    const stream = liveRange || ['11', '16','30'].includes(profileVersion);
    if (stream && (!Number.isInteger(config.id) || config.id <= 0 || config.id > 0xffff_ffff)) fail('manifest-mismatch', `manifest.configs[${index}].id must be a positive u32`);
    manifestIntConfig(config, `manifest.configs[${index}]`, stream);
    manifestTimeConfig(config, `manifest.configs[${index}]`, stream);
  }
  if ((liveRange || ['11', '16','30'].includes(profileVersion))
      && new Set(manifest.configs.map(config => config.id)).size !== manifest.configs.length) {
    fail('manifest-mismatch', 'context config IDs must be unique');
  }

  exactObject(sourceMap, ['format', 'bytecodeSha256', 'sourceDocument', 'nodes', 'lines', 'traceMetadata',
    ...(Object.hasOwn(sourceMap, 'sourceClosure') ? ['sourceClosure'] : [])], 'sourceMap');
  if (sourceMap.format !== SOURCE_MAP_FORMAT || sourceMap.bytecodeSha256 !== bytecodeSha256) {
    fail('source-map-mismatch', 'source map format or GFB1 digest does not match package');
  }
  const mappedDocument = sourceMap.sourceDocument;
  exactObject(mappedDocument, ['format', 'kind', 'filename', 'text', 'sha256'], 'sourceMap.sourceDocument');
  if (mappedDocument.format !== SOURCE_FORMAT
    || mappedDocument.kind !== 'literate'
    || mappedDocument.filename !== packageValue.payload.source.filename
    || mappedDocument.sha256 !== sourceSha256
    || mappedDocument.text !== sourceText) {
    fail('source-map-mismatch', 'source map document does not match the authoritative literate source');
  }
  if (!Array.isArray(sourceMap.nodes) || (sourceMap.lines !== null && !Array.isArray(sourceMap.lines))) {
    fail('source-map-mismatch', 'source map nodes/lines have an unsupported shape');
  }
  const replayOptions = { filename: mappedDocument.filename, hardwareProfiles: options.hardwareProfiles };
  // Older signed plans never claimed a source-proven start condition. Keep
  // all their original relations exact and leave their forecasts conditional.
  const legacyMonitoring = manifest.monitoring?.patterns.every(pattern => !Object.hasOwn(pattern, 'startCondition'));
  const monitoringCompatibleManifest = candidate => legacyMonitoring && candidate.monitoring
    ? { ...candidate, monitoring: {
      ...candidate.monitoring,
      patterns: candidate.monitoring.patterns.map(({ startCondition, ...pattern }) => pattern),
    } }
    : candidate;
  if (Object.hasOwn(sourceMap, 'sourceClosure')) {
    try {
      if (sourceMap.sourceClosure?.format !== 'GhostFlow/source-closure-v1') throw new Error('invalid source closure format');
      const replay = compileSourceSync(sourceText, {
        ...replayOptions, sourceClosure: sourceMap.sourceClosure.documents,
      });
      if (!equalBytes(replay.bytes, artifacts.bytecode)
          || canonicalJson(monitoringCompatibleManifest(replay.manifest)) !== canonicalJson(manifest)
          || canonicalJson(sourceMapEnvelope(replay)) !== canonicalJson(sourceMap)) {
        throw new Error('signed source closure does not reproduce exact bytecode, manifest and provenance');
      }
    } catch (error) {
      fail('source-map-mismatch', 'source closure does not match signed artifacts', error);
    }
  } else try {
    const extraction = extractLiterate(sourceText, { filename: mappedDocument.filename });
    const guarded = Object.hasOwn(manifest,'legacyAdmission');
    const replayedLiterateSource = guarded || profileVersion === '29' || profileVersion === '30';
    const replay = replayedLiterateSource ? compileSourceSync(sourceText, replayOptions)
      : compileControl(extraction.code, { filename: mappedDocument.filename });
    if (canonicalJson(requiredRuntimeFeatures(replay.manifest)) !== canonicalJson(requiredFeatures)) {
      throw new Error('runtime features do not match canonical source lowering');
    }
    if (manifest.outputObservations !== undefined || replay.manifest.outputObservations !== undefined) {
      if (manifest.format !== replay.manifest.format
        || canonicalJson(manifest.outputObservations ?? null) !== canonicalJson(replay.manifest.outputObservations ?? null)) {
        throw new Error('output observation descriptors do not match canonical source lowering');
      }
    }
    if (profileVersion === '30' && (!equalBytes(replay.bytes, artifacts.bytecode)
      || canonicalJson(replay.manifest)!==canonicalJson(manifest))) throw new Error('GFB30 replay mismatch');
    if (profileVersion === '29' && (!equalBytes(replay.bytes, artifacts.bytecode)
      || canonicalJson(replay.manifest.rollingOutput) !== canonicalJson(manifest.rollingOutput))) {
      throw new Error('rolling output policy does not match canonical source lowering');
    }
    const replayManifest = monitoringCompatibleManifest(replay.manifest);
    if (manifest.monitoring !== undefined || replayManifest.monitoring !== undefined) {
      if (canonicalJson(manifest.monitoring ?? null) !== canonicalJson(replayManifest.monitoring ?? null)) {
        throw new Error('monitoring plan does not match canonical source lowering');
      }
    }
    if (guarded && canonicalJson(replayManifest) !== canonicalJson(manifest)) throw new Error('legacy admission manifest does not match canonical source');
    if (Object.hasOwn(manifest,'adaptPolicy') || Object.hasOwn(replay.manifest,'adaptPolicy')) {
      if (canonicalJson(manifest.adaptPolicy ?? null) !== canonicalJson(replay.manifest.adaptPolicy ?? null)
        || canonicalJson(manifest.strategies ?? null) !== canonicalJson(replay.manifest.strategies ?? null)
        || !equalBytes(artifacts.bytecode,replay.bytes)) throw new Error('adaptive strategy projection does not match canonical source and bytecode');
    }
    if (!equalBytes(replay.bytes, artifacts.bytecode)) throw new Error('canonical source does not reproduce package bytecode');
    if ((liveRange || civilManifest || calendarManifest || profileVersion === '16')
      && canonicalJson(manifest) !== canonicalJson(guarded ? replayManifest
        : monitoringCompatibleManifest(compileSourceSync(sourceText, replayOptions).manifest))) {
      throw new Error('context schedule manifest does not match exact owner source lowering');
    }
    if (profileVersion === '11'
        && canonicalJson(manifest.configs) !== canonicalJson(replay.manifest.configs)) {
      throw new Error('config streams do not match canonical source lowering');
    }
    if (profileVersion === '11'
        && canonicalJson(manifest.schedules) !== canonicalJson(replay.manifest.schedules)) {
      throw new Error('Periodic schedules do not match canonical source lowering');
    }
    const intConfigs = entries => entries.filter(entry => entry.type === 'Int');
    if (canonicalJson(intConfigs(manifest.configs)) !== canonicalJson(intConfigs(replay.manifest.configs))) {
      throw new Error('Int configs do not match canonical source lowering');
    }
    for (const kind of ['debounce', 'hold-last', 'window']) {
      const descriptors = entries => entries.filter(entry => entry.kind === kind);
      if (canonicalJson(descriptors(manifest.signals)) !== canonicalJson(descriptors(replay.manifest.signals))) {
        throw new Error(`${kind} descriptors do not match canonical source lowering`);
      }
    }
    const windowSources = new Set(replay.manifest.signals
      .filter(signal => signal.kind === 'window')
      .flatMap(signal => signal.sources.map(source => source.name)));
    if (windowSources.size) {
      const sensors = entries => entries.filter(sensor => windowSources.has(sensor.name));
      if (canonicalJson(sensors(manifest.sensors)) !== canonicalJson(sensors(replay.manifest.sensors))) {
        throw new Error('window source sensors do not match canonical source lowering');
      }
    }
    const sampleBindings = entries => entries.map(entry => ({
      name: entry.name,
      ...Object.fromEntries(['samplePresentInput', 'sampleEpochInput', 'sampleIdInput', 'sampleTimestampInput']
        .filter(field => Object.hasOwn(entry, field)).map(field => [field, entry[field]])),
    })).filter(entry => Object.keys(entry).length > 1);
    if (canonicalJson(sampleBindings(manifest.sensors)) !== canonicalJson(sampleBindings(replay.manifest.sensors))) {
      throw new Error('debounce sample bindings do not match canonical source lowering');
    }
    for (const field of ['sensors', 'sensorInstances']) {
      if (canonicalJson(manifest[field] ?? []) !== canonicalJson(replay.manifest[field] ?? [])) {
        throw new Error(`${field} typed quality descriptors do not match canonical source lowering`);
      }
    }
    if (sourceMap.traceMetadata === null) {
      if (sourceMapRequiresTraceMetadata(replay.sourceMap) || replay.traceMetadata.resultSites.length) throw new Error('trace metadata is required for this source map');
    } else {
      const continuousTimerNames = new Set(manifest.timers
        .filter(timer => timer?.mode === 'continuous-true')
        .map(timer => timer.name));
      let expectedTimerDependencies;
      let expectedResultSites;
      let expectedSignalBindings;
      let expectedSignalDependencies;
      let expectedWindowSites;
      let expectedWindowDependencies;
      let expectedDerivations;
      let expectedConstraintProof;
      {
        if (continuousTimerNames.size) expectedTimerDependencies = replay.traceMetadata.dependencies.filter(entry => (
          entry.target.field === 'timerValue' && continuousTimerNames.has(entry.target.name)
        ));
        const mappedTrace = replayedLiterateSource ? replay.traceMetadata : remapSourceTrace(replay.traceMetadata, extraction.sourceMap);
        expectedDerivations = mappedTrace.derivations ?? [];
        expectedConstraintProof = mappedTrace.constraintProof ?? null;
        expectedResultSites = mappedTrace.resultSites;
        expectedSignalBindings = mappedTrace.bindings.filter(entry => entry.kind === 'signal');
        const signalStates = new Set(expectedSignalBindings.map(entry => entry.name));
        expectedSignalDependencies = mappedTrace.dependencies.filter(entry => entry.target.field === 'stateAfter' && signalStates.has(entry.target.name));
        expectedWindowSites = mappedTrace.windowSites;
        expectedWindowDependencies = mappedTrace.dependencies.filter(entry => entry.target.field === 'windowTrace'
          || entry.reads.some(read => read.field === 'windowTrace'));
      }
      verifySourceTraceMetadata(sourceMap.traceMetadata, artifacts.bytecode, sourceMap.nodes, {
        sourceDocumentSha256: sourceSha256,
        bytecodeSha256,
        requireRevisionIdentity: true,
        sourceDocument: mappedDocument,
        extractionMap: sourceMap.lines,
        timerDescriptors: manifest.timers,
        expectedTimerDependencies,
        expectedResultSites,
        expectedSignalBindings,
        expectedSignalDependencies,
        expectedWindowSites,
        expectedWindowDependencies,
        expectedDerivations,
        expectedConstraintProof,
      });
    }
  } catch (error) {
    fail('source-map-mismatch', 'source map trace metadata does not match source and GFB1', error);
  }
  const requiredCapabilities = new Set(identity.requiredCapabilities.map(capabilityKey));
  if (requiredCapabilities.size !== expectedCapabilities.size
      || [...expectedCapabilities].some(key => !requiredCapabilities.has(key))) {
    fail('capability-manifest-mismatch', 'manifest inputs, required sensors, outputs and signed capabilities must match exactly');
  }

  if (typeof options.verifyBytecode !== 'function') fail('bytecode-verifier-required', 'a native or WASM GFB1 verifier is required');
  deepFreeze(manifest);
  deepFreeze(sourceMap);
  deepFreeze(identity);
  try {
    const accepted = await options.verifyBytecode(new Uint8Array(artifacts.bytecode), { manifest, sourceMap, identity });
    if (accepted !== true) fail('bytecode-rejected', 'target GFB1 verifier must explicitly accept the package bytecode');
  } catch (error) {
    if (error instanceof PortablePackageError) throw error;
    fail('bytecode-rejected', 'target GFB1 verifier rejected the package bytecode', error);
  }

  return deepFreeze({
    packageFormat: PACKAGE_FORMAT,
    payloadSha256: packageValue.payloadSha256,
    acceptedKeyIds,
    source: { filename: packageValue.payload.source.filename, text: sourceText, sha256: sourceSha256 },
    bytecode: {
      sha256: bytecodeSha256,
      byteLength: artifacts.bytecode.byteLength,
      copy: () => new Uint8Array(artifacts.bytecode),
    },
    manifest,
    sourceMap,
    identity,
  });
}

/** Canonical transport text. Signature bytes are excluded from payloadSha256 by design. */
export function serializePortablePackage(packageValue) {
  return `${canonicalJson(packageValue, { rejectSparseArrays: true, rejectUnsafeIntegers: true })}\n`;
}

export const portablePackageConstants = Object.freeze({
  packageFormat: PACKAGE_FORMAT,
  payloadFormat: PAYLOAD_FORMAT,
  signatureAlgorithm: SIGNATURE_ALGORITHM,
});

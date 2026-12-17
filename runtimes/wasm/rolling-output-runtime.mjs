import { compileSource } from '../../tools/compile-source.mjs';
import { canonicalJson } from '../../tools/canonical-json.mjs';
import { sha256Hex } from '../../tools/sha256.mjs';
import { FramedGhostFlowRuntime } from './framed-runtime.mjs';
import { ControlRuntime } from './control-runtime.mjs';

const creation = Symbol('verified rolling output');

function milliseconds(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError('expected nonnegative integer milliseconds');
  return BigInt(value);
}

/**
 * Connects a verified installation's one Bool output to an authored rolling
 * policy. The host supplies one monotonic clock for admission and applies ON/OFF
 * within the returned deadline using that same clock. A new bootEpoch is
 * required whenever the host clock resets.
 */
export class RollingOutputRuntime {
  #wasm;
  #handle;
  #store;
  #clock;
  #saved;
  #artifact;
  #wasmBytes;
  #hardwareProfiles;
  #binding;
  #writing = false;
  #qualification;
  #bankClock = -1;
  #fault = false;

  static async open(wasmBytes, source, {
    binding, bootEpoch, clock, store, maxIntervals, filename, hardwareProfiles, expectedBytecodeSha256, runtimeAbi, bytecode, history,
  }) {
    const artifact = await compileSource(source, { filename, hardwareProfiles });
    const { manifest } = artifact;
    if (expectedBytecodeSha256 !== undefined && expectedBytecodeSha256 !== manifest.bytecodeSha256) {
      throw new Error(`rolling output source replay differs from the expected ${manifest.format === 'GhostFlow/control-v30' ? 'GFB30' : 'GFB29'} artifact`);
    }
    const { resource, output, resourceId } = binding;
    const policy = manifest.rollingOutput;
    const bank = manifest.format === 'GhostFlow/control-v30';
    if (bank && (runtimeAbi !== 'GhostFlow/unified-budget-v1' || output !== 'all_outputs' || policy?.stage !== 'applied'
        || !(artifact.bytes[6] & 4))) throw new Error('GFB30 requires unified-budget-v1 and applied all_outputs');
    if (bytecode !== undefined) {
      if (!(bytecode instanceof Uint8Array) || sha256Hex(bytecode) !== manifest.bytecodeSha256) throw new Error('bank bytecode mismatch');
    }
    if ((!bank && manifest.format !== 'GhostFlow/control-v29') || !policy
      || !Number.isInteger(resourceId) || resourceId < 1 || resourceId > 0xffff_ffff
      || policy.resource !== resource || policy.output !== output) {
      throw new Error('rolling output requires a verified Bool resource and output binding');
    }
    if (!Number.isInteger(maxIntervals) || maxIntervals < 1 || maxIntervals > 4096) {
      throw new RangeError('maxIntervals must be 1..4096');
    }
    if (typeof store?.read !== 'function' || typeof store?.commit !== 'function') {
      throw new TypeError('rolling output requires a durable checkpoint store');
    }
    if (!Number.isSafeInteger(bootEpoch) || bootEpoch <= 0) throw new RangeError('rolling output requires a positive boot epoch');
    if (typeof clock !== 'function') throw new TypeError('rolling output requires a monotonic clock');
    const binary = ArrayBuffer.isView(wasmBytes)
      ? new Uint8Array(wasmBytes.buffer, wasmBytes.byteOffset, wasmBytes.byteLength).slice()
      : new Uint8Array(wasmBytes).slice();
    const { instance: { exports: wasm } } = await WebAssembly.instantiate(binary);
    // null is an explicit known-empty result from the installation owner.
    // Missing or unreadable existing history must be reported as an error.
    const saved = await store.read();
    if (bank && (history !== 'new' && history !== 'resume' || (history === 'new') !== (saved === null))) {
      throw new Error('Bank history must be explicitly new or resume with an existing checkpoint');
    }
    if (saved !== null && (!(saved instanceof Uint8Array) || saved.length === 0)) {
      throw new Error('invalid rolling output checkpoint');
    }
    // Bind even identical rolling policies to the exact executable program.
    const prefix = bank ? new TextEncoder().encode(`GFB30:${manifest.bytecodeSha256}:`) : null;
    if (prefix && saved && (saved.length <= prefix.length || prefix.some((v,i)=>v!==saved[i]))) {
      throw new Error('Bank checkpoint belongs to a different program or policy');
    }
    const payload = prefix && saved ? saved.slice(prefix.length) : saved;
    const size = payload?.length ?? 0;
    const ptr = size ? wasm.gf_alloc(size) : 0;
    let handle;
    try {
      if (size) new Uint8Array(wasm.memory.buffer, ptr, size).set(payload);
      handle = wasm.gf_rolling_output_open(resourceId, milliseconds(policy.windowMs),
        milliseconds(policy.limitMs), milliseconds(policy.reserveMs), maxIntervals, BigInt(bootEpoch), milliseconds(clock()), ptr, size);
    } finally {
      if (size) wasm.gf_dealloc(ptr, size);
    }
    if (!handle) throw new Error('rolling output checkpoint does not match the installed policy');
    const runtime = new RollingOutputRuntime(wasm, handle, store, clock, saved, bytecode ? {...artifact, bytes:Uint8Array.from(bytecode)} : artifact, binary, hardwareProfiles, { resource, output, resourceId }, creation);
    try {
      if (bank) runtime.#qualification = { fresh: saved === null };
      if (saved === null) await runtime.#commit();
      return runtime;
    } catch (error) {
      runtime.dispose();
      throw error;
    }
  }

  /** Open a disposable proposal scanner for verified package admission. */
  static async createValidationRuntime(wasmBytes, bytecode, { manifest, sourceMap }, { hardwareProfiles, capabilities, runtimeAbi, context } = {}) {
    const policy = manifest?.rollingOutput;
    const document = sourceMap?.sourceDocument;
    const bank = manifest?.format === 'GhostFlow/control-v30';
    if ((!bank && manifest?.format !== 'GhostFlow/control-v29') || !policy
      || typeof document?.text !== 'string' || typeof document.filename !== 'string'
      || sha256Hex(bytecode) !== manifest.bytecodeSha256) {
      throw new Error(`${bank ? 'GFB30' : 'GFB29'} validation requires its verified package artifacts`);
    }
    const owner = await this.open(wasmBytes, document.text, {
      filename: document.filename, hardwareProfiles, expectedBytecodeSha256: manifest.bytecodeSha256, runtimeAbi, bytecode,
      binding: { resource: policy.resource, output: policy.output, resourceId: bank ? 9 : 1 },
      bootEpoch: 1, clock: () => 0, maxIntervals: 1, history: 'new',
      store: { read: async () => null, commit: async () => true },
    });
    try {
      if (bank && canonicalJson(owner.#artifact.manifest) !== canonicalJson(manifest)) throw new Error('GFB30 validation manifest mismatch');
      if (canonicalJson(owner.policy) !== canonicalJson(policy)) {
        throw new Error('GFB29 validation policy differs from the verified program');
      }
      return await owner.createControlRuntime({ capabilities, ...(bank ? {context:context ?? {bootEpoch:1,terminalCapacity:64,bindings:[]}} : {}) });
    } finally {
      owner.dispose();
    }
  }

  constructor(wasm, handle, store, clock, saved, artifact, wasmBytes, hardwareProfiles, binding, token) {
    if (token !== creation) throw new Error('use RollingOutputRuntime.open with a verified installation binding');
    this.#wasm = wasm;
    this.#handle = handle;
    this.#store = store;
    this.#clock = clock;
    this.#saved = saved?.slice() ?? null;
    this.#artifact = artifact;
    this.#wasmBytes = wasmBytes;
    this.#hardwareProfiles = hardwareProfiles;
    this.#binding = binding;
  }

  #requireReady() {
    if (!this.#handle || this.#writing) throw new Error('rolling output is unavailable while saving or closed');
  }

  async #commit() {
    const wasm = this.#wasm;
    const size = wasm.gf_rolling_output_pending_len(this.#handle);
    if (!size) throw new Error('no pending rolling output checkpoint');
    const ptr = wasm.gf_rolling_output_pending_ptr(this.#handle);
    const payload = new Uint8Array(wasm.memory.buffer, ptr, size);
    const prefix = this.#artifact.manifest.format === 'GhostFlow/control-v30'
      ? new TextEncoder().encode(`GFB30:${this.bytecodeSha256}:`) : new Uint8Array();
    const snapshot = new Uint8Array(prefix.length + size);
    snapshot.set(prefix); snapshot.set(payload, prefix.length);
    this.#writing = true;
    try {
      // The store must compare and replace atomically, even across hosts.
      if (await this.#store.commit(snapshot.slice(), this.#saved?.slice() ?? null) !== true) {
        throw new Error('rolling output checkpoint was not committed');
      }
      this.#saved = snapshot;
      return wasm.gf_rolling_output_ack(this.#handle);
    } finally {
      this.#writing = false;
    }
  }

  get bytecodeSha256() {
    return this.#artifact.manifest.bytecodeSha256;
  }

  get policy() {
    return Object.freeze({ ...this.#artifact.manifest.rollingOutput });
  }

  /** Evaluate safe proposals. This never applies an actuator value. */
  createProposalRuntime(capabilities) {
    this.#requireReady();
    const runtime = new FramedGhostFlowRuntime(this.#wasm);
    try {
      runtime.loadRollingProposals(this.#artifact.bytes, this.#handle, this.#binding);
      for (const { kind, name, type } of capabilities) runtime.addCapability(kind, name, type);
      runtime.activate();
      return runtime;
    } catch (error) {
      runtime.dispose();
      throw error;
    }
  }

  /** Condition typed inputs and evaluate safe proposals without applying outputs. */
  async createControlRuntime(options = {}) {
    this.#requireReady();
    return ControlRuntime.instantiateRollingProposals(this.#wasmBytes, this.#artifact, {
      wasm: this.#wasm,
      activateBank: (runtime, context) => {
        this.#requireReady();
        runtime.activateBankContext(context, this.#handle, this.#binding.resourceId);
      },
      load: (runtime, bytes) => {
        this.#requireReady();
        runtime.loadRollingProposals(bytes, this.#handle, this.#binding);
      },
    }, { ...options, hardwareProfiles: this.#hardwareProfiles });
  }

  /** Call only after a successful OFF register readback. Never backdate the first observation. */
  async observeBankOff() {
    this.#requireReady();
    const q = this.#qualification;
    if (!q || this.#fault) throw new Error('Bank is not qualifying');
    const now = this.#clock();
    milliseconds(now);
    if (now < this.#bankClock) throw new Error('Bank clock reversed');
    if (q.since === undefined || now - this.#bankClock > 500) q.since = now;
    this.#bankClock = now;
    if (now - q.since < this.policy.windowMs) return false;
    if (q.fresh) {
      this.#writing = true;
      try {
        if (await this.#store.commit(this.#saved.slice(), this.#saved.slice()) !== true) {
          throw new Error('Bank OFF qualification checkpoint was not committed');
        }
      } catch (error) { this.#fault = true; throw error; }
      finally { this.#writing = false; }
    } else if (!await this.recoverAfterConfirmedOff(q.since, now)) return false;
    this.#qualification = undefined;
    return true;
  }

  async requestOn(stopMarginMs = 0) {
    this.#requireReady();
    const nowMs = this.#clock();
    if (this.#artifact.manifest.format === 'GhostFlow/control-v30') {
      if (this.#fault || nowMs < this.#bankClock) return {status:'unavailable'};
      if (this.#qualification) return {status:'recovery-required'};
      this.#bankClock = nowMs;
    }
    const status = this.#wasm.gf_rolling_output_prepare(this.#handle, milliseconds(nowMs), milliseconds(stopMarginMs));
    if (status === 2) return { status: 'budget-exceeded' };
    if (status === 3) return { status: 'unsettled-output' };
    if (status === 4) return { status: 'stop-margin' };
    if (status === 5) return { status: 'capacity-wait' };
    if (status !== 1) return { status: 'unavailable' };
    const deadline = Number(await this.#commit());
    if (!Number.isSafeInteger(deadline) || deadline <= nowMs) return { status: 'unavailable' };
    const committedAtMs = this.#clock();
    milliseconds(committedAtMs);
    if (committedAtMs < nowMs) return { status: 'unavailable' };
    if (deadline - committedAtMs <= stopMarginMs) {
      // No ON was granted. Release the expired reservation durably.
      await this.recordOff(null, committedAtMs);
      return { status: committedAtMs >= deadline ? 'deadline-expired' : 'stop-margin' };
    }
    return { status: 'allowed', deadlineMs: deadline };
  }

  async recordOff(startedAtMs, offAtMs) {
    this.#requireReady();
    const status = this.#wasm.gf_rolling_output_finish(this.#handle,
      startedAtMs !== null, milliseconds(startedAtMs ?? 0), milliseconds(offAtMs));
    if (status !== 1) {
      if (this.#artifact.manifest.format === 'GhostFlow/control-v30') this.#fault = true;
      throw new Error('rolling output could not settle the applied interval');
    }
    await this.#commit();
  }

  async recoverAfterConfirmedOff(confirmedOffAtMs, nowMs) {
    this.#requireReady();
    if (this.#artifact.manifest.format === 'GhostFlow/control-v30' &&
        (this.#qualification?.since !== confirmedOffAtMs || this.#bankClock !== nowMs)) {
      throw new Error('Bank requires continuous observed OFF');
    }
    const status = this.#wasm.gf_rolling_output_recover(this.#handle, milliseconds(confirmedOffAtMs), milliseconds(nowMs));
    if (status === 2) return false;
    if (status !== 1) throw new Error('rolling output cannot recover the previous application');
    await this.#commit();
    return true;
  }

  explain(nowMs) {
    this.#requireReady();
    if (this.#fault) return null;
    const wasm = this.#wasm;
    const ptr = wasm.gf_alloc(40);
    try {
      const status = wasm.gf_rolling_output_explain(this.#handle, milliseconds(nowMs), ptr);
      if (status !== 1) return null;
      const [usedMs, reservedMs, blocked, hasRelease, releaseMs] = new BigUint64Array(wasm.memory.buffer, ptr, 5);
      return { usedMs, reservedMs, blocked: blocked !== 0n, nextReleaseMs: hasRelease ? releaseMs : null };
    } finally {
      wasm.gf_dealloc(ptr, 40);
    }
  }

  dispose() {
    this.#requireReady();
    this.#wasm.gf_rolling_output_close(this.#handle);
    this.#handle = 0;
  }
}

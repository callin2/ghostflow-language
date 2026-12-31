import { readFileSync } from 'node:fs';
import { compileSource } from '../toolchain.mjs';
import { loadRuntime } from './runtime.mjs';
import { assertControl, digest, sha256 } from './common.mjs';
import { observeScenario, valueAt } from './observations.mjs';
import { monitor } from './monitor.mjs';

// All entries are process-local, privately owned, bounded and disposable.
// A new process cannot import a result claiming that a check has passed.
class Memo {
  #entries = new Map();
  #weight = 0;
  constructor(count, bytes) { this.count = count; this.bytes = bytes; }
  get(key) {
    const entry = this.#entries.get(key);
    if (!entry) return undefined;
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    return entry.value;
  }
  put(key, value, replace = false) {
    if (this.#entries.has(key)) {
      if (!replace) return;
      this.#weight -= this.#entries.get(key).weight;
      this.#entries.delete(key);
    }
    const weight = Buffer.byteLength(JSON.stringify(value));
    if (weight > this.bytes) return;
    while (this.#entries.size >= this.count || this.#weight + weight > this.bytes) {
      const first = this.#entries.keys().next().value;
      this.#weight -= this.#entries.get(first).weight;
      this.#entries.delete(first);
    }
    this.#entries.set(key, { value, weight });
    this.#weight += weight;
  }
}

// The session holds the loaded JS implementation fixed. Record its origin in
// the result independently of the mutable WASM file, which is read per run.
function hostDigest() {
  const files = [
    '../toolchain.mjs', '../ghostsim.mjs', '../scenario-sensors.mjs', '../software-input-producer.mjs',
    '../scan-observations.mjs', '../../runtimes/wasm/control-runtime.mjs', '../../runtimes/wasm/signals.mjs',
    '../../runtimes/wasm/framed-runtime.mjs', '../../package-lock.json', './common.mjs',
    '../compile-source.mjs', '../control.mjs', '../gfb1.mjs', '../literate.mjs', '../intent-evidence.mjs',
    './runtime.mjs', './cache.mjs', './observations.mjs', './monitor.mjs', './generate.mjs', './verify.mjs',
    './reduce.mjs', './compare.mjs',
  ];
  return digest(files.map(path => [path, sha256(readFileSync(new URL(path, import.meta.url)))]));
}

const counts = () => ({ evaluated: 0, reused: 0 });
export function newCache() {
  return { builds: new Memo(32, 16 * 1024 * 1024), traces: new Memo(1024, 32 * 1024 * 1024),
    decisions: new Memo(8192, 8 * 1024 * 1024), explanations: new Memo(4096, 4 * 1024 * 1024), host: hostDigest() };
}

export function executionKey(engine, program, scenario) {
  return digest([engine, program.executionKey, scenario]);
}

export function verificationContext(cache) {
  const { bytes: wasm, wasmSha256, identity, identityScope } = loadRuntime();
  const engine = { kind: 'WASM', wasmSha256, hostFilesSha256: cache.host, node: process.version };
  const stats = { compilation: counts(), execution: counts(), checks: counts(),
    reasons: {}, examples: [] };
  async function build(program) {
    const key = digest(program);
    const cached = cache.builds.get(key);
    if (cached) { stats.compilation.reused++; return cached; }
    const { source, ...options } = program;
    const compilation = await compileSource(source, options);
    assertControl(compilation);
    const { manifest, sourceDocument, sourceClosure, intentEvidence } = compilation;
    const identity = {
      filename: sourceDocument.filename, sourceDocumentSha256: sourceDocument.sha256,
      bytecodeSha256: manifest.bytecodeSha256, manifestSha256: digest(manifest),
      ...(sourceClosure ? { sourceClosureSha256: digest(sourceClosure) } : {}),
      ...(intentEvidence ? { intentEvidenceSha256: intentEvidence.recordSha256 } : {}),
    };
    const result = { compilation, identity, executionKey: digest({ manifest,
      sourceDocumentSha256: identity.sourceDocumentSha256, sourceClosure: sourceClosure ?? null }) };
    stats.compilation.evaluated++;
    cache.builds.put(key, result);
    return result;
  }
  async function execute(program, scenario, fresh = false) {
    const key = executionKey(engine, program, scenario);
    const cached = !fresh && cache.traces.get(key);
    if (cached) { stats.execution.reused++; return cached; }
    stats.execution.evaluated++;
    const scans = await observeScenario(wasm, program.compilation, scenario);
    const result = { scans, scanSha256: digest(scans) };
    if (!fresh) cache.traces.put(key, result);
    return result;
  }
  // Explanations are best-effort comparisons with the previous use of an ID.
  // Only the complete decision key below authorizes reuse.
  function explain(scope, rule, axis, columns, result, reused) {
    const handle = digest([...scope, rule.rule.id]);
    const prior = cache.explanations.get(handle);
    const changed = prior && prior.rule === rule.ruleSha256
      ? rule.paths.filter((_, i) => prior.columns[i] !== columns[i]) : [];
    const reason = reused ? 'identical-history' : !prior ? 'no-prior-entry' :
      prior.rule !== rule.ruleSha256 ? 'rule-changed' :
      prior.wasm !== engine.wasmSha256 ? 'engine-changed' :
      prior.axis !== axis ? 'timeline-changed' :
      changed.length ? 'observations-changed' : prior.status === 'unknown' ? 'prior-unknown' : 'cache-miss';
    stats.reasons[reason] = (stats.reasons[reason] ?? 0) + 1;
    if (stats.examples.length < 64 && !stats.examples.some(e => e.reason === reason && e.id === rule.rule.id)) {
      stats.examples.push({ side: scope[0], scenario: scope[2], id: rule.rule.id, reason,
        ...(!reused && changed.length ? { changed } : {}) });
    }
    cache.explanations.put(handle, { rule: rule.ruleSha256, axis, wasm: engine.wasmSha256,
      columns, status: result.status }, true);
  }
  function evaluate(rules, trace, scope) {
    const { scans } = trace;
    // A projection is the complete timeline for each read, not just the final
    // value. Evaluate after replay: unmodelled dependencies (including shared
    // resources, constraints and previous state) can never skip VM execution.
    // The run name is deliberately opaque to predicates. Its continuity,
    // scan order and epoch matter; a renamed run may have identical columns.
    const axis = digest([engine, scans.map(row => [Boolean(row.runId) && row.runId === scans[0].runId,
      row.epoch, row.scanId, row.actionIndex, row.logicalTimeMs])]);
    const columns = new Map();
    function column(path) {
      if (!columns.has(path)) {
        columns.set(path, digest(scans.map(row => valueAt(row, path) ?? null)));
      }
      return columns.get(path);
    }
    return rules.map(rule => {
      const inputs = rule.paths.map(column);
      const key = digest([rule.ruleSha256, axis, inputs]);
      const previous = cache.decisions.get(key);
      const result = previous ?? monitor(rule, scans);
      const reused = previous !== undefined;
      stats.checks[reused ? 'reused' : 'evaluated']++;
      if (!reused && result.status !== 'unknown') cache.decisions.put(key, result);
      explain(scope, rule, axis, inputs, result, reused);
      return { result, reused };
    });
  }
  return { engine, buildRecord: { identity, identityScope }, stats, build, execute, evaluate };
}

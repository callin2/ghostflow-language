import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { compileSource } from '../toolchain.mjs';
import { createSensorReplay } from '../scenario-sensors.mjs';
import { canonicalJson } from '../canonical-json.mjs';
import { loadRuntime } from './runtime.mjs';
import { assertControl, digest, sha256 } from './common.mjs';
import { checkScenarioScope, observationReader, observeScenario, requireFinalScan } from './observations.mjs';
import { bindPlan, monitor } from './monitor.mjs';

// All entries are process-local, privately owned, bounded and disposable.
// A new process cannot import a result claiming that a check has passed.
class Memo {
  #entries = new Map();
  #weight = 0;
  constructor(count, bytes) { this.count = count; this.bytes = bytes; }
  peek(key) { return this.#entries.get(key)?.value; }
  get(key) {
    const entry = this.#entries.get(key);
    if (!entry) return undefined;
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    return entry.value;
  }
  put(key, value, replace = false, weight) {
    if (this.#entries.has(key)) {
      if (!replace) return;
      this.#weight -= this.#entries.get(key).weight;
      this.#entries.delete(key);
    }
    weight ??= Buffer.byteLength(JSON.stringify(value));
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

// Node loads this module graph once per process. Fingerprint that graph at
// load time, independently of the mutable WASM file, which is read per run.
function hostDigest() {
  const files = [
    '../toolchain.mjs', '../ghostsim.mjs', '../scenario-sensors.mjs', '../software-input-producer.mjs',
    '../scan-observations.mjs', '../../runtimes/wasm/control-runtime.mjs', '../../runtimes/wasm/signals.mjs',
    '../../runtimes/wasm/ghostflow-runtime.mjs', '../../runtimes/wasm/after-event-runtime.mjs', '../canonical-json.mjs',
    '../../runtimes/wasm/framed-runtime.mjs', '../../package-lock.json', './common.mjs',
    '../compile-source.mjs', '../control.mjs', '../gfb1.mjs', '../literate.mjs', '../intent-evidence.mjs',
    './runtime.mjs', './cache.mjs', './observations.mjs', './monitor.mjs', './generate.mjs', './verify.mjs',
    './reduce.mjs', './compare.mjs',
  ];
  return digest(files.map(path => [path, sha256(readFileSync(new URL(path, import.meta.url)))]));
}

const host = hostDigest();
const counts = () => ({ evaluated: 0, reused: 0 });
export function newCache({ incremental = true } = {}) {
  return { builds: new Memo(32, 16 * 1024 * 1024), traces: new Memo(1024, 32 * 1024 * 1024),
    replays: new WeakMap(), plans: new Memo(32, 4 * 1024 * 1024), readers: new WeakMap(),
    hints: new WeakMap(), reports: incremental ? new Memo(32, 4 * 1024 * 1024) : null,
    decisions: new Memo(8192, 8 * 1024 * 1024), explanations: new Memo(4096, 4 * 1024 * 1024), host };
}

export function executionKey(engine, program, scenario) {
  return traceKey(engine, program, digest(scenario));
}

const traceKey = (engine, program, scenarioSha256) => digest([engine, program.executionKey, scenarioSha256]);

export function verificationContext(cache) {
  return contextFor(cache, loadRuntime());
}

// A batch is one immutable execution input. Keep its validated engine alive
// for the whole ordered list, even across awaits or a concurrent rebuild.
export function batchContexts(cache) {
  const runtime = loadRuntime();
  return () => contextFor(cache, runtime);
}

function contextFor(cache, { module, wasmSha256, identity, identityScope }) {
  const engine = { kind: 'WASM', wasmSha256, hostFilesSha256: cache.host, node: process.version };
  const stats = { compilation: counts(), execution: counts(), checks: counts(),
    reasons: {}, examples: [] };
  let dependencies;
  // A complete single-scenario report is a projection of existing entries,
  // not another store of decisions. Eviction or a newer explanation for any
  // one of them requires rebuilding that projection. Touch in the same LRU
  // order as the full path, including the rule histories.
  function recall(requestSha256) {
    dependencies = [];
    const saved = cache.reports.get(requestSha256);
    if (!saved || saved.report.engine.wasmSha256 !== wasmSha256 ||
        saved.report.engine.hostFilesSha256 !== engine.hostFilesSha256 ||
        !sameBuild(saved.report.buildRecord, identity, identityScope)) return;
    for (const [table, key, expected] of saved.dependencies) {
      const entry = cache[table].peek(key);
      if (!entry || (expected && expected !== entry)) return;
    }
    for (const [table, key] of saved.dependencies) cache[table].get(key);
    return saved;
  }
  function remember(report, bytes, input, request, requestBytes) {
    if (!dependencies || (stats.compilation.reused && !stats.checks.reused) ||
        report.outcome !== 'completed' || report.status === 'unknown' ||
        report.assessment.rules.some(rule => rule.status === 'unknown')) return;
    // Unknown decisions never enter the decision table, even on a run
    // where a different rule failed.
    let weight = bytes + requestBytes;
    for (const [table, key, entry] of dependencies) {
      if (!cache[table].peek(key)) return;
      weight += Buffer.byteLength(key) + 32 + (entry ? entry.weight : 0);
    }
    if (weight <= cache.reports.bytes) {
      cache.hints.set(input, report.requestSha256);
      cache.reports.put(report.requestSha256, { dependencies, report, request, bytes, requestBytes }, true, weight);
    }
  }
  async function build(program) {
    const key = digest(program);
    dependencies?.push(['builds', key]);
    const cached = cache.builds.get(key);
    if (cached) { stats.compilation.reused++; return cached; }
    const { source, ...options } = program;
    const compilation = await compileSource(source, options);
    assertControl(compilation);
    const { manifest, sourceDocument, sourceClosure, intentEvidence } = compilation;
    const manifestJson = canonicalJson(manifest);
    const identity = {
      filename: sourceDocument.filename, sourceDocumentSha256: sourceDocument.sha256,
      bytecodeSha256: manifest.bytecodeSha256, manifestSha256: sha256(manifestJson),
      ...(sourceClosure ? { sourceClosureSha256: digest(sourceClosure) } : {}),
      ...(intentEvidence ? { intentEvidenceSha256: intentEvidence.recordSha256 } : {}),
    };
    // The canonical {manifest, scenario} prefix is constant for all scans
    // of this build. Copy the hash state before appending the scenario.
    const prefix = createHash('sha256').update(`{"manifest":${manifestJson},"scenario":`);
    const runId = text => `run-${prefix.copy().update(text).update('}').digest('hex')}`;
    const result = { compilation, identity, runId, buildKey: key,
      executionKey: digest([identity.manifestSha256, identity.sourceDocumentSha256, identity.sourceClosureSha256 ?? null]) };
    stats.compilation.evaluated++;
    cache.builds.put(key, result);
    return result;
  }
  function bindReference(program, plan) {
    // The build key includes filename, source closure and intent evidence.
    // Candidate rules and caller approvals are resolved afresh on every run.
    const key = program.buildKey + sha256(JSON.stringify(plan));
    dependencies?.push(['plans', key]);
    const cached = cache.plans.get(key);
    if (cached) return cached;
    const bound = { rules: bindPlan(plan, program.compilation), planSha256: digest(plan) };
    cache.plans.put(key, bound);
    return bound;
  }
  function prepareScenario(scenario, fresh = false) {
    const text = canonicalJson(scenario);
    checkScenarioScope(scenario, text);
    const scenarioSha256 = fresh ? undefined : sha256(text);
    // Validate against each program before running either side. The captured
    // scenario is private; only its bound replay can consume this scan budget.
    function bind(program) {
      let runner = cache.replays.get(program);
      if (runner?.module !== module) {
        runner = { module, prepare: createSensorReplay(module, program.compilation) };
        cache.replays.set(program, runner);
      }
      const { count, replay } = runner.prepare(scenario);
      requireFinalScan(scenario);
      return { count, run: () => execute(program, scenario, replay, text, scenarioSha256) };
    }
    return { scenarioSha256, bind };
  }
  async function execute(program, scenario, replay, text, scenarioSha256) {
    const fresh = scenarioSha256 === undefined;
    const key = !fresh && traceKey(engine, program, scenarioSha256);
    if (!fresh) dependencies?.push(['traces', key]);
    const cached = !fresh && cache.traces.get(key);
    if (cached) { stats.execution.reused++; return cached; }
    stats.execution.evaluated++;
    const scans = await observeScenario(replay, program.runId(text), scenario);
    const encoded = canonicalJson(scans);
    const result = { scans, scanSha256: sha256(encoded) };
    if (!fresh) cache.traces.put(key, result, false, Buffer.byteLength(encoded) + 90);
    return result;
  }
  // Explanations are best-effort comparisons with the previous use of an ID.
  // Only the complete decision key below authorizes reuse.
  function explain(scope, rule, axis, columns, result, reused, history) {
    const handle = JSON.stringify([...scope, rule.rule.id]);
    const prior = cache.explanations.get(handle);
    const changed = prior && prior.rule === rule.ruleSha256
      ? rule.paths.filter((_, i) => prior.columns[i] !== columns[i]) : [];
    const reason = reused ? 'identical-history' : !prior ? 'no-prior-entry' :
      prior.rule !== rule.ruleSha256 ? 'rule-changed' :
      prior.wasm !== engine.wasmSha256 ? 'engine-changed' :
      prior.axis !== axis ? 'timeline-changed' :
      changed.length ? 'observations-changed' : prior.status === 'unknown' ? 'prior-unknown' : 'cache-miss';
    stats.reasons[reason] = (stats.reasons[reason] ?? 0) + 1;
    // Bound IDs are unique on the first side of the first scenario.
    if (stats.examples.length < 64 && (dependencies ||
        !stats.examples.some(e => e.reason === reason && e.id === rule.rule.id))) {
      stats.examples.push({ side: scope[0], scenario: scope[2], id: rule.rule.id, reason,
        ...(!reused && changed.length ? { changed } : {}) });
    }
    if (prior?.axis !== axis || prior.rule !== rule.ruleSha256 || changed.length || prior.status !== result.status) {
      // The remaining fields are fixed-length hashes and a bounded status.
      const weight = 288 + Buffer.byteLength(history);
      cache.explanations.put(handle, { rule: rule.ruleSha256, axis, wasm: engine.wasmSha256,
        columns, status: result.status, weight }, true, weight);
    }
    dependencies?.push(['explanations', handle, cache.explanations.peek(handle)]);
  }
  function evaluate(rules, trace, scope) {
    const { scans } = trace;
    // A projection is the complete timeline for each read, not just the final
    // value. Evaluate after replay: unmodelled dependencies (including shared
    // resources, constraints and previous state) can never skip VM execution.
    // The run name is deliberately opaque to predicates. Its continuity,
    // scan order and epoch matter; a renamed run may have identical columns.
    const axis = sha256(JSON.stringify([engine, scans.map(row => [Boolean(row.runId) && row.runId === scans[0].runId,
      row.epoch, row.scanId, row.actionIndex, row.logicalTimeMs])]));
    let readers = cache.readers.get(rules);
    if (!readers) {
      readers = new Map();
      for (const rule of rules) for (const path of rule.paths) {
        if (!readers.has(path)) readers.set(path, observationReader(path));
      }
      cache.readers.set(rules, readers);
    }
    const columns = new Map();
    function column(path) {
      if (!columns.has(path)) {
        // Observations are typed scalars, or null for missing evidence.
        // Short columns can be compared directly instead of hashing them.
        const text = JSON.stringify(scans.map(readers.get(path)));
        columns.set(path, text.length <= 64 ? text : sha256(text));
      }
      return columns.get(path);
    }
    return rules.map(rule => {
      const inputs = rule.paths.map(column);
      // Both prefixes are fixed-length SHA-256 values. Inline small histories
      // using their unambiguous array encoding and bound the size of large keys.
      const history = JSON.stringify(inputs);
      const key = history.length <= 128 ? rule.ruleSha256 + axis + history
        : sha256(rule.ruleSha256 + axis + history);
      const previous = cache.decisions.get(key);
      const result = previous ?? monitor(rule, scans);
      const reused = previous !== undefined;
      stats.checks[reused ? 'reused' : 'evaluated']++;
      if (!reused && result.status !== 'unknown') cache.decisions.put(key, result);
      dependencies?.push(['decisions', key]);
      explain(scope, rule, axis, inputs, result, reused, history);
      return { result, reused };
    });
  }
  return { engine, buildRecord: { identity, identityScope }, stats, build, bindReference, prepareScenario, evaluate, recall, remember,
    execute: (program, scenario, fresh = false) => prepareScenario(scenario, fresh).bind(program).run() };
}

function sameBuild(record, identity, identityScope) {
  return record.identityScope === identityScope && JSON.stringify(record.identity) === JSON.stringify(identity);
}

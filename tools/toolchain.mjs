import fs from 'node:fs';
import path from 'node:path';
import { restoreInteractionSchema } from './interaction-schema.mjs';
import { remapSourceTrace, sourceMapRequiresTraceMetadata, verifySourceTraceMetadata } from './source-trace.mjs';
import { compileSource as compileCanonicalSource, compileSubmittedSource as compileSubmission, compileSourceSync, emitInteractionSchema } from './compile-source.mjs';
import { canonicalJson } from './canonical-json.mjs';
import { compileAccountingControl, compileControl, compileResourcePolicyArtifact, compileScheduleDescriptorArtifact, compileTemporalDescriptorArtifact } from './control.mjs';
import { extractLiterate } from './literate.mjs';
import { equalBytes, isWellFormedUnicode, sha256Hex, utf8ByteLength } from './sha256.mjs';
import { inspectLegacyAdmissionSource, validateLegacyAdmission } from './legacy-admission.mjs';

export { emitInteractionSchema };
export { inspectSourceChanges, sourceChangeInventory } from './source-changes.mjs';
export { planSourceUpdate, verifySourceUpdate } from './update-request.mjs';
export { previewLegacyScalarMigration, inspectLegacyAdmissionSource, assertLegacyAdmissionTarget, validateLegacyAdmission, preflightLegacyAdmission, LegacyAdmissionError } from './legacy-admission.mjs';
export {
  prepareOutputExplanation, joinOutputExplanation, prepareDirectSensorBlockExplanation, EXPLANATION_LIMITS,
} from './explanation.mjs';
export { intentInterpretationDigest, intentConditionDigest, INTENT_EVIDENCE_LIMITS } from './intent-evidence.mjs';

const SOURCE_LIMIT = 1024 * 1024;
const SOURCE_DOCUMENT_FORMAT = 'GhostFlow/source-document-v1';
const SOURCE_MAP_FORMAT = 'GhostFlow/source-map-v1';
const SHA256 = /^[0-9a-f]{64}$/;

/** Node artifact wrapper; browser callers import browser-toolchain.mjs. */
export async function compileSource(source, options = {}) {
  const result = await compileCanonicalSource(source, options);
  return { ...result, bytes: Buffer.from(result.bytes) };
}

export async function compileSubmittedSource(source, options = {}) {
  const result = await compileSubmission(source, options);
  return { ...result, bytes: Buffer.from(result.bytes) };
}

function requireSourceText(text, label = 'source text') {
  if (!isWellFormedUnicode(text)) throw new Error(`${label} must be a well-formed UTF-8 string`);
  if (utf8ByteLength(text) > SOURCE_LIMIT) throw new Error(`${label} byte limit exceeded`);
}

function requireFilename(filename, label = 'source filename') {
  if (!isWellFormedUnicode(filename) || filename.length === 0 || filename.includes('\0')) {
    throw new Error(`${label} must be a non-empty well-formed UTF-8 string`);
  }
}

function requireDigest(digest, label) {
  if (typeof digest !== 'string' || !SHA256.test(digest)) {
    throw new Error(`${label} must be a lowercase SHA-256 hex digest`);
  }
}

function requireBytes(bytes) {
  if (Buffer.isBuffer(bytes)) return bytes;
  if (bytes instanceof Uint8Array) return Buffer.from(bytes);
  throw new Error('artifact bytes must be a Buffer or Uint8Array');
}

function canonicalTraceMetadata(document, bytes, manifest) {
  if (manifest?.format === 'GhostFlow/temporal-descriptor-v1') {
    if (manifest.bytecodeSha256 !== sha256Hex(bytes)) throw new Error('temporal descriptor manifest SHA-256 does not match artifact');
    if (manifest.sourceDocumentSha256 !== document.sha256) throw new Error('temporal descriptor source identity does not match canonical source');
    const extraction = extractLiterate(document.text, { filename: document.filename });
    const replay = compileTemporalDescriptorArtifact(extraction.code, { filename: document.filename });
    if (!equalBytes(replay.bytes, bytes)) throw new Error('canonical source does not reproduce temporal descriptor artifact');
    const { bytecodeSha256: _digest, sourceDocumentSha256: _sourceDigest, ...persisted } = manifest;
    if (canonicalJson(persisted) !== canonicalJson(replay.manifest)) throw new Error('temporal descriptor manifest does not match canonical source');
    return {
      expectedResultSites: [], expectedSignalBindings: [], expectedSignalDependencies: [],
      expectedWindowSites: [], expectedWindowDependencies: [], requiresTraceMetadata: false,
    };
  }
  if (manifest?.format === 'GhostFlow/schedule-descriptor-v1') {
    if (manifest.bytecodeSha256 !== sha256Hex(bytes)) throw new Error('schedule descriptor manifest SHA-256 does not match artifact');
    if (manifest.sourceDocumentSha256 !== document.sha256) throw new Error('schedule descriptor source identity does not match canonical source');
    const extraction = extractLiterate(document.text, { filename: document.filename });
    const replay = compileScheduleDescriptorArtifact(extraction.code, { filename: document.filename });
    if (!equalBytes(replay.bytes, bytes)) throw new Error('canonical source does not reproduce schedule descriptor artifact');
    const { bytecodeSha256: _digest, sourceDocumentSha256: _sourceDigest, ...persisted } = manifest;
    if (JSON.stringify(persisted) !== JSON.stringify(replay.manifest)) throw new Error('schedule descriptor manifest does not match canonical source');
    return {
      expectedResultSites: [], expectedSignalBindings: [], expectedSignalDependencies: [],
      expectedWindowSites: [], expectedWindowDependencies: [], requiresTraceMetadata: false,
    };
  }
  if (manifest?.format === 'GhostFlow/resource-policy-v1') {
    if (manifest.bytecodeSha256 !== sha256Hex(bytes)) {
      throw new Error('resource policy manifest bytecode SHA-256 does not match artifact');
    }
    const extraction = extractLiterate(document.text, { filename: document.filename });
    const replay = compileResourcePolicyArtifact(extraction.code, { filename: document.filename });
    if (!equalBytes(replay.bytes, bytes)) throw new Error('canonical source does not reproduce resource policy artifact');
    const { bytecodeSha256: _digest, ...persistedPolicy } = manifest;
    if (JSON.stringify(persistedPolicy) !== JSON.stringify(replay.manifest)) {
      throw new Error('resource policy manifest does not match canonical source');
    }
    return {
      expectedResultSites: [], expectedSignalBindings: [], expectedSignalDependencies: [],
      expectedWindowSites: [], expectedWindowDependencies: [], requiresTraceMetadata: false,
    };
  }
  const names = new Set((manifest?.timers ?? [])
    .filter(timer => timer?.mode === 'continuous-true')
    .map(timer => timer.name));
  const extraction = extractLiterate(document.text, { filename: document.filename });
  const guarded = inspectLegacyAdmissionSource(document.text) !== null;
  const literateReplay = guarded || manifest?.format === 'GhostFlow/control-v30';
  const replay = literateReplay ? compileSourceSync(document.text, { filename: document.filename }) : manifest?.accounting
    ? compileAccountingControl(extraction.code, { filename: document.filename })
    : compileControl(extraction.code, { filename: document.filename });
  if (!equalBytes(replay.bytes, bytes)) throw new Error('canonical source does not reproduce artifact bytecode');
  if (guarded && manifest) {
    validateLegacyAdmission({ bytes, manifest, sourceDocument: document });
    if (canonicalJson(manifest) !== canonicalJson(replay.manifest)) throw new Error('legacy admission manifest does not match canonical source');
  }
  if (manifest?.accounting) {
    const { bytecodeSha256: _digest, ...persisted } = manifest;
    if (canonicalJson(persisted) !== canonicalJson(replay.manifest)) {
      throw new Error('accounting control manifest does not match canonical source');
    }
  }
  if (literateReplay && manifest && canonicalJson(manifest) !== canonicalJson(replay.manifest)) {
    throw new Error('manifest does not match canonical source');
  }
  const mappedTrace = literateReplay ? replay.traceMetadata : remapSourceTrace(replay.traceMetadata, extraction.sourceMap);
  const expectedSignalBindings = mappedTrace.bindings.filter(entry => entry.kind === 'signal');
  const signalStates = new Set(expectedSignalBindings.map(entry => entry.name));
  return {
    expectedTimerDependencies: names.size ? replay.traceMetadata.dependencies.filter(entry => (
      entry.target.field === 'timerValue' && names.has(entry.target.name)
    )) : undefined,
    expectedResultSites: mappedTrace.resultSites,
    expectedSignalBindings,
    expectedSignalDependencies: mappedTrace.dependencies.filter(entry => entry.target.field === 'stateAfter' && signalStates.has(entry.target.name)),
    expectedWindowSites: mappedTrace.windowSites,
    expectedDerivations: mappedTrace.derivations ?? [],
    expectedConstraintProof: mappedTrace.constraintProof ?? null,
    expectedWindowDependencies: mappedTrace.dependencies.filter(entry => entry.target.field === 'windowTrace'
      || entry.reads.some(read => read.field === 'windowTrace')),
    requiresTraceMetadata: sourceMapRequiresTraceMetadata(replay.sourceMap) || replay.traceMetadata.resultSites.length > 0,
  };
}

function sourceMapEnvelope(result, bytes) {
  return {
    format: SOURCE_MAP_FORMAT,
    bytecodeSha256: sha256Hex(bytes),
    sourceDocument: result.sourceDocument,
    ...(result.sourceClosure ? { sourceClosure: result.sourceClosure } : {}),
    nodes: result.sourceMap,
    lines: result.extractionMap ?? null,
    traceMetadata: result.traceMetadata ?? null,
    interactionSchema: result.interactionSchema ?? null,
    interactionSourceIdentity: result.interactionSourceIdentity ?? null,
    ...(result.intentEvidence ? { intentEvidence: result.intentEvidence.record } : {}),
  };
}

function validateArtifactSourceMap(map, bytes, { expectedSourceSha256, expectedIntentEvidenceSha256, requireTraceMetadata = false, manifest } = {}) {
  if (!map || typeof map !== 'object' || Array.isArray(map)) throw new Error('source map must be an object');
  if (map.format !== SOURCE_MAP_FORMAT) throw new Error(`unsupported source map format ${String(map.format)}`);
  if (!Array.isArray(map.nodes)) throw new Error('source map nodes must be an array');
  if (map.lines !== null && !Array.isArray(map.lines)) throw new Error('source map lines must be an array or null');
  requireDigest(map.bytecodeSha256, 'source map bytecodeSha256');

  const document = map.sourceDocument;
  if (!document || typeof document !== 'object' || Array.isArray(document)) throw new Error('source map sourceDocument must be an object');
  if (document.format !== SOURCE_DOCUMENT_FORMAT) throw new Error(`unsupported source document format ${String(document.format)}`);
  if (document.kind !== 'literate') throw new Error('source document kind must be canonical literate');
  requireFilename(document.filename);
  requireSourceText(document.text);
  requireDigest(document.sha256, 'source document sha256');
  if (sha256Hex(document.text) !== document.sha256) throw new Error('source document SHA-256 does not match text');

  const artifactBytes = requireBytes(bytes);
  if (sha256Hex(artifactBytes) !== map.bytecodeSha256) throw new Error('source map bytecode SHA-256 does not match artifact');
  if (expectedSourceSha256 !== undefined) {
    requireDigest(expectedSourceSha256, 'expected source SHA-256');
    if (document.sha256 !== expectedSourceSha256) throw new Error('source document SHA-256 does not match expected revision');
  }

  // Recompute the report from canonical source, never trust a caller's saved verdict.
  // No supplied external record is promoted into authority or semantic proof.
  let intentEvidence;
  if (Object.hasOwn(map, 'intentEvidence')) {
    const replay = compileSourceSync(document.text, {
      filename: document.filename,
      ...(map.sourceClosure ? { sourceClosure: map.sourceClosure.documents } : {}),
      ...(map.interactionSourceIdentity ? { interactionSourceIdentity: map.interactionSourceIdentity } : {}),
      intentEvidence: map.intentEvidence,
    });
    if (!equalBytes(replay.bytes, artifactBytes)) throw new Error('intent evidence canonical source does not reproduce artifact bytecode');
    intentEvidence = replay.intentEvidence;
  }
  if (expectedIntentEvidenceSha256 !== undefined) {
    requireDigest(expectedIntentEvidenceSha256, 'expected intent evidence SHA-256');
    if (intentEvidence?.recordSha256 !== expectedIntentEvidenceSha256) throw new Error('intent evidence missing or different from expected record');
  }

  if (map.sourceClosure !== undefined) {
    if (map.sourceClosure?.format !== 'GhostFlow/source-closure-v1') throw new Error('invalid source closure format');
    const replay = compileSourceSync(document.text, {
      filename: document.filename, sourceClosure: map.sourceClosure.documents,
      ...(map.interactionSourceIdentity ? { interactionSourceIdentity: map.interactionSourceIdentity } : {}),
    });
    if (!equalBytes(replay.bytes, artifactBytes)) throw new Error('canonical source closure does not reproduce artifact bytecode');
    for (const [field, actual] of [['sourceClosure', map.sourceClosure], ['sourceMap', map.nodes],
      ['extractionMap', map.lines], ['traceMetadata', map.traceMetadata], ['interactionSchema', map.interactionSchema],
      ['interactionSourceIdentity', map.interactionSourceIdentity]]) {
      if (canonicalJson(replay[field]) !== canonicalJson(actual)) throw new Error(`source closure ${field} does not match canonical source`);
    }
    if (manifest && canonicalJson(manifest) !== canonicalJson(replay.manifest)) throw new Error('composition manifest does not match canonical source');
    return { document, ...(intentEvidence ? { intentEvidence } : {}), traceMetadata: replay.traceMetadata, interactionSchema: replay.interactionSchema,
      interactionSourceIdentity: replay.interactionSourceIdentity, sourceClosure: replay.sourceClosure };
  }
  const hasTraceMetadata = Object.hasOwn(map, 'traceMetadata');
  const { expectedTimerDependencies, expectedResultSites, expectedSignalBindings, expectedSignalDependencies,
    expectedWindowSites, expectedWindowDependencies, expectedDerivations, expectedConstraintProof, requiresTraceMetadata } = canonicalTraceMetadata(document, artifactBytes, manifest);
  if (hasTraceMetadata && map.traceMetadata !== null) {
    verifySourceTraceMetadata(map.traceMetadata, artifactBytes, map.nodes, {
      sourceDocumentSha256: document.sha256,
      bytecodeSha256: map.bytecodeSha256,
      requireRevisionIdentity: true,
      sourceDocument: document,
      extractionMap: map.lines,
      timerDescriptors: manifest?.timers,
      expectedTimerDependencies,
      expectedResultSites,
      expectedSignalBindings,
      expectedSignalDependencies,
      expectedWindowSites,
      expectedDerivations,
      expectedConstraintProof,
      expectedWindowDependencies,
    });
  } else if (requiresTraceMetadata && (hasTraceMetadata || requireTraceMetadata)) {
    throw new Error('source map trace metadata is missing for a traceable control');
  }
  const hasInteractionSchema = Object.hasOwn(map, 'interactionSchema') && map.interactionSchema !== null;
  const hasInteractionIdentity = Object.hasOwn(map, 'interactionSourceIdentity') && map.interactionSourceIdentity !== null;
  if (hasInteractionSchema !== hasInteractionIdentity) {
    throw new Error('interaction schema and explicit source identity must be persisted together');
  }
  let interactionSchema = null;
  let interactionSourceIdentity = null;
  if (hasInteractionSchema) {
    const identity = map.interactionSourceIdentity;
    if (!identity || typeof identity !== 'object' || Array.isArray(identity)
        || Object.keys(identity).length !== 2
        || typeof identity.documentId !== 'string' || typeof identity.revisionId !== 'string'
        || map.interactionSchema.source?.documentId !== identity.documentId
        || map.interactionSchema.source?.revisionId !== identity.revisionId) {
      throw new Error('interaction schema source identity does not match its persisted immutable identity');
    }
    interactionSchema = restoreInteractionSchema({
      sourceDocument: document,
      sourceMap: map.nodes,
      traceMetadata: hasTraceMetadata ? map.traceMetadata : null,
      bytes: artifactBytes,
    }, map.interactionSchema);
    interactionSourceIdentity = { documentId: identity.documentId, revisionId: identity.revisionId };
  }
  return { document, ...(intentEvidence ? { intentEvidence } : {}), traceMetadata: hasTraceMetadata ? map.traceMetadata : null, interactionSchema, interactionSourceIdentity };
}

export function verifyArtifactSourceMap(map, bytes, options = {}) {
  return validateArtifactSourceMap(map, bytes, options).document;
}

/** Restore only a source/trace pair proven to belong to these exact source and bytecode revisions. */
export function restoreArtifactSourceMap(map, bytes, options = {}) {
  const restored = validateArtifactSourceMap(map, bytes, { ...options, requireTraceMetadata: true });
  return {
    sourceDocument: restored.document,
    ...(restored.intentEvidence ? { intentEvidence: restored.intentEvidence } : {}),
    ...(restored.sourceClosure ? { sourceClosure: restored.sourceClosure } : {}),
    sourceMap: map.nodes,
    extractionMap: map.lines,
    traceMetadata: restored.traceMetadata,
    interactionSchema: restored.interactionSchema,
    interactionSourceIdentity: restored.interactionSourceIdentity,
  };
}

export function writeArtifact(result, outputPath) {
  const bytes = requireBytes(result?.bytes);
  const envelope = Object.hasOwn(result, 'sourceDocument') ? sourceMapEnvelope(result, bytes) : null;
  if (envelope) {
    verifyArtifactSourceMap(envelope, bytes, { manifest: result.manifest,
      ...(result.intentEvidence ? { expectedIntentEvidenceSha256: result.intentEvidence.recordSha256 } : {}) });
    if (result.manifest) {
      requireDigest(result.manifest.bytecodeSha256, 'manifest bytecodeSha256');
      if (result.manifest.bytecodeSha256 !== envelope.bytecodeSha256) throw new Error('manifest bytecode SHA-256 does not match artifact');
    }
  }
  // Finish validation and serialization before replacing any existing file.
  const manifestJson = result.manifest ? JSON.stringify(result.manifest, null, 2) + '\n' : null;
  const mapJson = result.manifest || envelope
    ? JSON.stringify(envelope ?? { nodes: result.sourceMap, lines: result.extractionMap }, null, 2) + '\n'
    : null;
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, bytes);
  if (manifestJson !== null) {
    fs.writeFileSync(`${outputPath}.manifest.json`, manifestJson);
  }
  if (mapJson !== null) {
    fs.writeFileSync(`${outputPath}.map.json`, mapJson);
  }
}

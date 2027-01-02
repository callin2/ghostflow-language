import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { classifyChanges, verificationResult } from '../tools/ci-verification-routing.mjs';
import { languageTestBatches } from '../tools/verification-test-batches.mjs';

function repository(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ghostflow-routing-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q'); git('config', 'user.name', 'Routing test'); git('config', 'user.email', 'routing@example.invalid');
  const write = (name, content = 'doc\n') => { fs.mkdirSync(path.dirname(path.join(cwd, name)), { recursive: true }); fs.writeFileSync(path.join(cwd, name), content); };
  const commit = () => { git('add', '-A'); git('commit', '-qm', 'fixture'); return git('rev-parse', 'HEAD'); };
  // Git trees represent names and modes that the host filesystem may not support.
  const indexFile = (name, content, mode = '100644') => {
    const oid = execFileSync('git', ['hash-object', '-w', '--stdin'],
      { cwd, input: content, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
    git('update-index', '--add', '--cacheinfo', mode, oid, name);
  };
  const treeFile = (name, content) => {
    const oid = execFileSync('git', ['hash-object', '-w', '--stdin'],
      { cwd, input: content, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
    const entries = execFileSync('git', ['ls-tree', '-z', git('write-tree')], { cwd });
    return execFileSync('git', ['mktree', '-z'],
      { cwd, input: Buffer.concat([entries, Buffer.from(`100644 blob ${oid}\t${name}\0`)]), encoding: 'utf8' }).trim();
  };
  const commitTree = tree => {
    const head = git('commit-tree', tree, '-p', git('rev-parse', 'HEAD'), '-m', 'fixture');
    git('update-ref', 'HEAD', head);
    return head;
  };
  const commitIndex = () => commitTree(git('write-tree'));
  write('README.md'); write('docs/SPEC.md'); const base = commit();
  const classify = (before, after, eventName = 'push') => classifyChanges({ cwd, eventName, sha: after, event: eventName === 'pull_request' ? { pull_request: { base: { sha: before }, head: { sha: after } } } : { before } });
  return { cwd, git, write, commit, indexFile, treeFile, commitTree, commitIndex, base, classify };
}

test('ordinary edits use docs; additions, deletions and even allowlisted renames require full', t => {
  const r = repository(t);
  r.write('README.md', 'changed');
  let head = r.commit(); assert.equal(r.classify(r.base, head), 'docs');
  r.write('docs/assets/readme-hero.svg');
  const added = r.commit(); assert.equal(r.classify(head, added), 'full');
  r.git('mv', 'README.md', 'README.ko.md');
  const renamed = r.commit(); assert.equal(r.classify(added, renamed), 'full');
  r.git('rm', 'README.ko.md'); head = r.commit(); assert.equal(r.classify(renamed, head), 'full');
});

test('verification guides and routing inputs require full for PR and push, even without mixed edits', t => {
  const r = repository(t);
  for (const name of ['VERIFICATION.md', 'VERIFICATION.ko.md', 'VERIFICATION.es.md', 'VERIFICATION.zh.md', 'VERIFICATION.ja.md'].map(n => `docs/${n}`).concat(['tools/ci-verification-routing.mjs', 'tools/verification-sources.mjs', '.github/workflows/verified-wasm.yml'])) {
    r.write(name); const before = r.commit();
    r.write(name, 'changed'); const after = r.commit();
    for (const event of ['pull_request', 'push']) assert.equal(r.classify(before, after, event), 'full', name);
  }
});

test('mixed, executable markdown, policy, unknown paths and both rename directions use full', t => {
  const r = repository(t);
  for (const name of ['examples/pump.ghost.md', 'docs/SPEC.md', 'AGENTS.md', 'tools/a.mjs', 'odd\nname.md']) {
    const before = r.git('rev-parse', 'HEAD');
    r.write('README.md', name);
    let head;
    if (name.includes('\n')) {
      r.git('add', 'README.md');
      head = r.commitTree(r.treeFile(name, 'changed'));
      assert.ok(r.git('ls-tree', '-rz', head).includes(`\t${name}\0`), 'Git fixture retains the exact newline path');
    } else {
      r.write(name, 'changed'); head = r.commit();
    }
    assert.equal(r.classify(before, head), 'full', name);
  }
  const beforeRename = r.git('rev-parse', 'HEAD');
  r.git('mv', 'README.md', 'unknown.md'); const head = r.commit();
  assert.equal(r.classify(beforeRename, head), 'full');
  r.git('mv', 'unknown.md', 'README.md'); const back = r.commit();
  assert.equal(r.classify(head, back), 'full');
});

test('symlinks and executable mode changes never qualify as docs', t => {
  const r = repository(t);
  r.indexFile('README.md', 'doc\n', '100755');
  const executable = r.commitIndex();
  assert.match(r.git('ls-tree', executable, 'README.md'), /^100755 blob /);
  assert.equal(r.classify(r.base, executable), 'full');
  r.indexFile('README.md', 'docs/SPEC.md', '120000');
  const linked = r.commitIndex();
  assert.match(r.git('ls-tree', linked, 'README.md'), /^120000 blob /);
  assert.equal(r.classify(executable, linked), 'full');
  r.git('update-index', '--force-remove', '--', 'README.md');
  assert.equal(r.classify(linked, r.commitIndex()), 'full');
});

test('PR compares merge-base; push compares exact before; manual and unresolved inputs use full', t => {
  const r = repository(t); r.git('checkout', '-qb', 'topic'); r.write('README.md', 'topic'); const head = r.commit();
  r.git('checkout', '-q', '-'); r.write('docs/SPEC.md', 'base advanced'); const tip = r.commit();
  assert.equal(r.classify(tip, head, 'pull_request'), 'docs');
  assert.equal(r.classify(tip, head), 'full');
  assert.equal(r.classify(head, head), 'full');
  assert.equal(r.classify('0'.repeat(40), head), 'full');
  assert.equal(r.classify('f'.repeat(40), head), 'full');
  assert.equal(r.classify('--bad', head), 'full');
  assert.equal(r.classify(r.base, head, 'workflow_dispatch'), 'full');
  assert.equal(classifyChanges({ cwd: r.cwd, eventName: 'pull_request', event: {} }), 'full');
  r.git('checkout', '--orphan', 'unrelated'); r.git('rm', '-rf', '.'); r.write('README.md'); const unrelated = r.commit();
  assert.equal(r.classify(unrelated, head, 'pull_request'), 'full');
});

test('a PR with two merge bases requires full verification even for README edits', t => {
  const r = repository(t);
  const commit = (text, ...parents) => {
    r.indexFile('README.md', text);
    return r.git('commit-tree', r.git('write-tree'), ...parents.flatMap(p => ['-p', p]), '-m', text);
  };
  const left = commit('left', r.base);
  const right = commit('right', r.base);
  const base = commit('base', left, right);
  const head = commit('head', right, left);
  assert.equal(r.git('merge-base', '--all', base, head).split('\n').length, 2);
  assert.equal(r.classify(base, head, 'pull_request'), 'full');
  assert.equal(r.classify(base, head, 'push'), 'docs');
});

const entry = (document = 'README.md', languages = ['en', 'ko']) => ({ document, baseLanguage: 'en', canonical: 'en', files: Object.fromEntries(languages.map(language => [language, language === 'en'
  ? { path: document, sha256: 'a'.repeat(64) }
  : { path: document.replace(/\.md$/, `.${language}.md`), sha256: 'b'.repeat(64), from: 'en', sourceSha256: 'a'.repeat(64) }])) });
test('translation metadata allows only ordinary document hashes/languages/addition/removal', t => {
  const r = repository(t);
  const manifest = { format: 'GhostFlow/document-translations-v2', documents: [entry(), entry('docs/SPEC.md')], exclusions: [] };
  r.write('docs/translations.json', JSON.stringify(manifest)); const before = r.commit();
  const check = (next, expected) => { r.write('docs/translations.json', typeof next === 'string' ? next : JSON.stringify(next)); const head = r.commit(); assert.equal(r.classify(before, head), expected); };
  const changed = structuredClone(manifest); changed.documents[0].files.en.sha256 = 'c'.repeat(64); check(changed, 'docs');
  check({ ...manifest, documents: [manifest.documents[1]] }, 'docs');
  check({ ...manifest, documents: [...manifest.documents, entry('CONTRIBUTING.md')] }, 'docs');
  check({ ...manifest, documents: [entry('README.md', ['en', 'ko', 'zh', 'es', 'ja']), manifest.documents[1]] }, 'docs');
  const spec = structuredClone(manifest); spec.documents[1].files.en.sha256 = 'c'.repeat(64); check(spec, 'full');
  const flipped = structuredClone(manifest); flipped.documents[0].canonical = 'ko'; check(flipped, 'full');
  const wrongPath = structuredClone(manifest); wrongPath.documents[0].files.ko.path = 'README.zh.md'; check(wrongPath, 'full');
  const fromKorean = entry('README.md', ['en', 'ko', 'zh']); fromKorean.files.zh.from = 'ko'; check({ ...manifest, documents: [fromKorean, manifest.documents[1]] }, 'full');
  check({ ...manifest, exclusions: ['new policy'] }, 'full');
  check({ ...manifest, exclusions: [{ path: 'report.md', reason: 'Historical report' }] }, 'full');
  check({ ...manifest, format: 'changed' }, 'full');
  check({ ...manifest, format: 'GhostFlow/document-translations-v1' }, 'full');
  const extra = structuredClone(manifest); extra.documents[0].policy = true; check(extra, 'full');
  check('{broken', 'full');
  const malformedBase = r.git('rev-parse', 'HEAD'); r.write('docs/translations.json', JSON.stringify(manifest)); assert.equal(r.classify(malformedBase, r.commit()), 'full');
  assert.equal(r.classify(r.base, r.git('rev-parse', 'HEAD')), 'full');
});

test('translations qualify for docs only when editing existing files', t => {
  const r = repository(t);
  r.write('README.zh.md'); r.write('docs/DOCUMENTATION.ja.md');
  const added = r.commit();
  assert.equal(r.classify(r.base, added), 'full');
  r.write('README.zh.md', 'translation'); r.write('docs/DOCUMENTATION.ja.md', 'translation');
  assert.equal(r.classify(added, r.commit()), 'docs');
});

test('final gate requires successful classifier and selected lane; skipped other lane is expected', () => {
  for (const mode of ['docs', 'full']) {
    const valid = { classify: { result: 'success', outputs: { mode } }, docs: { result: mode === 'docs' ? 'success' : 'skipped' }, verify: { result: mode === 'full' ? 'success' : 'skipped' } };
    assert.doesNotThrow(() => verificationResult(valid));
    for (const failure of ['failure', 'cancelled', 'skipped', undefined]) {
      const badClassifier = structuredClone(valid); badClassifier.classify.result = failure; assert.throws(() => verificationResult(badClassifier));
      const badLane = structuredClone(valid); badLane[mode === 'docs' ? 'docs' : 'verify'].result = failure; assert.throws(() => verificationResult(badLane));
    }
    for (const unknown of ['', 'unknown', undefined]) { const bad = structuredClone(valid); bad.classify.outputs.mode = unknown; assert.throws(() => verificationResult(bad)); }
    for (const failure of ['failure', 'cancelled', undefined]) {
      const bad = structuredClone(valid); bad[mode === 'docs' ? 'verify' : 'docs'].result = failure;
      assert.throws(() => verificationResult(bad));
    }
    const bothSuccessful = structuredClone(valid); bothSuccessful[mode === 'docs' ? 'verify' : 'docs'].result = 'success';
    assert.doesNotThrow(() => verificationResult(bothSuccessful));
  }
  assert.throws(() => verificationResult({}));
});

test('workflow always triggers, routes both lanes, and preserves full verification steps', () => {
  const workflow = fs.readFileSync(new URL('../.github/workflows/verified-wasm.yml', import.meta.url), 'utf8');
  assert.doesNotMatch(workflow, /paths-ignore:|\n\s+paths:/);
  assert.match(workflow, /pull_request:\n/); assert.match(workflow, /workflow_dispatch:\n/);
  const section = name => workflow.split(`\n  ${name}:\n`)[1]?.split(/\n  \w+:\n/)[0];
  const classifier = section('classify'), docs = section('docs'), verify = section('verify'), result = section('result');
  assert.match(classifier, /fetch-depth: 0/);
  assert.match(classifier, /mode: \$\{\{ steps.route.outputs.mode \}\}/);
  const preflight = 'node --test --test-reporter=tap tests/ci-verification-routing.test.mjs tests/verified-wasm-artifact.test.mjs';
  assert.ok(classifier.includes(preflight), 'cheap CI contracts must run before compiler lanes');
  assert.ok(classifier.indexOf('actions/setup-node@') < classifier.indexOf(preflight));
  assert.ok(classifier.indexOf(preflight) < classifier.indexOf('node tools/ci-verification-routing.mjs classify'));
  for (const [lane, mode] of [[docs, 'docs'], [verify, 'full']]) {
    assert.match(lane, /needs: classify/);
    const trustedBuild = mode === 'full' ? " && (github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository)" : '';
    assert.ok(lane.includes(`if: \${{ needs.classify.outputs.mode == '${mode}'${trustedBuild} }}`));
  }
  assert.match(verify, /permissions:\n      contents: write/);
  assert.match(verify, /persist-credentials: \$\{\{ matrix.label == 'current' \}\}/);
  assert.match(docs, /npm ci --ignore-scripts/); assert.match(docs, /npm run docs:check/);
  assert.match(docs, /node --test tests\/ci-verification-routing.test.mjs tests\/doc-index.test.mjs/);
  assert.doesNotMatch(docs, /rustup|cargo|coverage|npm test|upload-artifact/);
  for (const command of ['run: npm test', 'run: npm run test:coverage', 'node ci/tools/package-verified-wasm.mjs source handoff', 'Upload failure verification report']) assert.ok(verify.includes(command));
  assert.match(result, /needs: \[classify, docs, verify\]/);
  assert.match(result, /if: \$\{\{ always\(\) \}\}/);
  assert.match(result, /VERIFICATION_NEEDS: \$\{\{ toJSON\(needs\) \}\}/);
  assert.match(result, /node tools\/ci-verification-routing.mjs result/);
  for (const action of workflow.matchAll(/uses: actions\/\S+@(\S+)/g)) assert.match(action[1], /^[0-9a-f]{40}$/);
  for (const action of workflow.matchAll(/uses: Swatinem\/\S+@(\S+)/g)) assert.match(action[1], /^[0-9a-f]{40}$/);
  assert.match(verify, /workspaces: source -> target/);
  assert.match(verify, /key: \$\{\{ matrix.label \}\}/);
  assert.doesNotMatch(verify, /cache-all-crates: true|cache-workspace-crates: true|cache-directories:|lookup-only: true/);
  const verifier = fs.readFileSync(new URL('../tools/verify-language.mjs', import.meta.url), 'utf8');
  assert.ok(verifier.includes("'tests/ci-verification-routing.test.mjs'"));
});

test('workflow cancels obsolete heads only within the same PR', () => {
  const workflow = fs.readFileSync(new URL('../.github/workflows/verified-wasm.yml', import.meta.url), 'utf8');
  const concurrency = workflow.split('\nconcurrency:\n')[1]?.split('\njobs:\n')[0];
  assert.ok(concurrency.includes('github.workflow'));
  assert.ok(concurrency.includes('github.event_name'));
  assert.ok(concurrency.includes('github.event.pull_request.number || github.run_id'));
  assert.match(concurrency, /cancel-in-progress: \$\{\{ github.event_name == 'pull_request' \}\}/);
});

test('requirement-catalog corruption fails static preflight before native work', () => {
  const verifier = fs.readFileSync(new URL('../tools/verify-language.mjs', import.meta.url), 'utf8');
  assert.match(verifier, /import \{ readCatalog, validateCatalog \} from '\.\.\/contracts\/requirements\/validate\.mjs'/);
  const preflight = verifier.indexOf('validateCatalog(readCatalog({ root }), { root });');
  assert.ok(preflight > verifier.indexOf('  try {'));
  assert.ok(preflight < verifier.indexOf('await verifyPlcCurriculum();'));
  assert.ok(preflight < verifier.indexOf("await gate('cargo'"));
});

test('host test scheduling isolates console replay and runs the complete explicit list exactly once', () => {
  const verifier = fs.readFileSync(new URL('../tools/verify-language.mjs', import.meta.url), 'utf8');
  const declared = verifier.match(/export const LANGUAGE_TESTS = Object\.freeze\(\[([\s\S]*?)\n\]\);/);
  assert.ok(declared, 'the verifier retains its explicit test inventory');
  const tests = [...declared[1].matchAll(/'([^']+\.test\.mjs)'/g)].map(match => match[1]);
  assert.ok(tests.length > 0);
  const batches = languageTestBatches(tests);
  assert.deepEqual(batches[0], ['tests/ghostsim-console.test.mjs']);
  assert.equal(batches.length, 2);
  assert.deepEqual(batches.flat().toSorted(), tests.toSorted());
  assert.equal(new Set(batches.flat()).size, tests.length, 'no skipped or repeated test files');
  assert.match(verifier, /for \(const tests of languageTestBatches\(LANGUAGE_TESTS\)\)\s*\{\s*await gate\(process\.execPath, \['--test', '--test-concurrency=1', \.\.\.tests\]\);\s*\}/);
  assert.match(verifier, /const timeout = arguments_\.includes\('--test'\) \? 600_000 : 180_000;/);
  assert.match(verifier, /spawn\(command, arguments_, \{ cwd: root, env, stdio: \['ignore', 'pipe', 'pipe'\], timeout \}\)/);
});

test('empty test batches never trigger implicit Node test discovery', () => {
  assert.deepEqual(languageTestBatches([]), []);
  assert.deepEqual(languageTestBatches(['tests/compiler.test.mjs']), [['tests/compiler.test.mjs']]);
  assert.deepEqual(languageTestBatches(['tests/ghostsim-console.test.mjs']), [['tests/ghostsim-console.test.mjs']]);
});

test('coverage tests serialize shared Cargo artifact writers and readers', () => {
  const coverage = fs.readFileSync(new URL('../tools/coverage-language.mjs', import.meta.url), 'utf8');
  assert.match(coverage, /run\(process\.execPath, \['--test', '--test-concurrency=1', \.\.\.TESTS\]/);
  assert.match(coverage, /NODE_V8_COVERAGE: coverageDir \}, timeout: 600_000 \}/);
});

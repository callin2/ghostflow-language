import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { disconnectExample } from '../tools/verification/irrigation.mjs';

function cli(command, input, status) {
  const args = [fileURLToPath(new URL('../tools/ghostverify.mjs', import.meta.url)), command];
  if (command === 'example') args.push(input);
  const result = spawnSync(process.execPath, args, { encoding: 'utf8', input: JSON.stringify(input),
    maxBuffer: 2 * 1024 * 1024, timeout: 30000 });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.equal(result.status, status, result.stderr || result.stdout.slice(0, 500));
  return JSON.parse(result.stdout || result.stderr);
}

test('CLI: violations, a successful reproduction and missing evidence have distinct outcomes', () => {
  const request = cli('example', 'loss', 0);
  const result = cli('compare', request, 1);
  assert.equal(result.status, 'violated');
  assert.equal(result.counterexample.reduction.scenario.actions.length, 5);
  const replay = cli('replay', result.counterexample.replay, 0);
  assert.equal(replay.reproduced, true);
  assert.equal(replay.report.status, 'violated');
  request.scenarios[0].actions.splice(5, 1);
  assert.equal(cli('check', request, 2).status, 'unknown');
});

test('CLI: grid, bounded models, incremental batch, invalid commands and unsupported proof', () => {
  const request = cli('example', 'grid', 0);
  const explored = cli('explore', request, 0);
  assert.equal(explored.coverage.grid.complete, true);
  const { program, format, plan, scenarios } = disconnectExample();
  const one = { program, format, plan, scenarios };
  const pair = cli('batch', [one, one], 0);
  assert.equal(pair.revisions[1].work.checks.reused, 1);
  assert.equal(cli('model', { example: 'valve', maxDepth: 0 }, 2).complete, false);
  assert.equal(cli('prove', { format: 'GhostFlow/proof-request-v1', profile: 'missing', program }, 2).status, 'unknown');
  assert.equal(cli('compare', one, 2).status, 'unknown');
  assert.equal(cli('install', one, 2).status, 'unknown');
});

#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createVerificationSession, replayCounterexample, verifyProgram } from './verification/verify.mjs';
import { recheckProof, proveProgram } from './verification/proof.mjs';
import { checkModel } from './verification/model.mjs';
import { list, fail } from './verification/common.mjs';

export { createVerificationSession, verifyProgram, replayCounterexample, checkModel, proveProgram, recheckProof };

const usage = `ghostverify <command> [request.json | -]
  check       Validate protected rules on GFB30 scenarios
  compare     Check a candidate against a frozen reference plan
  explore     Generate a bounded input grid and check each case
  replay      Replay a counterexample, including its target identities
  batch       Check an array of revisions in one incremental session
  model       Explore an explicit finite model or a built-in example
  prove       Generate a GFB30 certificate and run Lean 4.19.0
  recheck     Rebuild a certificate and check the pinned proof target
  example     Print a request: loss | grid | model | bool | irrigation | elapsed | safety
JSON only. See docs/GHOSTVERIFY.md or docs/GHOSTVERIFY.ko.md.`;

async function example(name) {
  const { disconnectExample, irrigationRequest } = await import('./verification/irrigation.mjs');
  if (name === 'loss') return disconnectExample();
  if (name === 'grid') return irrigationRequest();
  if (name === 'model') return { example: 'pump', fairness: [] };
  let source;
  if (name === 'irrigation') source = irrigationRequest().program.source;
  else if (name === 'bool') source = readFileSync(new URL('../experiments/gfb30-bool/toggle.ghost.md', import.meta.url), 'utf8');
  else if (name === 'elapsed') source = (await import('../experiments/gfb30-elapsed/example.mjs')).example();
  else if (name === 'safety') source = (await import('../experiments/gfb30-safety/bridge.mjs')).example;
  else fail('example', 'unknown example');
  return { format: 'GhostFlow/proof-request-v1', profile: name, program: { filename: `${name}.ghost.md`, source } };
}

async function execute(command, input) {
  switch (command) {
    case 'check': return verifyProgram(input);
    case 'compare':
      if (!input.candidate) fail(command, 'candidate required');
      return verifyProgram(input);
    case 'explore':
      if (!input.generate) fail(command, 'generator required');
      return verifyProgram(input);
    case 'replay': return replayCounterexample(input);
    case 'model': return checkModel(input);
    case 'prove': return proveProgram(input);
    case 'recheck': return recheckProof(input);
    case 'batch': {
      const session = createVerificationSession();
      const revisions = [];
      let bytes = 0;
      for (const request of list(input, 'batch', 1, 1024)) {
        const report = await session.verify(request);
        bytes += Buffer.byteLength(JSON.stringify(report));
        if (bytes > 32 * 1024 * 1024) fail('batch', 'result byte limit exceeded');
        revisions.push(report);
      }
      const status = revisions.some(r => r.status === 'violated') ? 'violated' :
        revisions.some(r => r.status === 'unknown') ? 'unknown' : 'satisfied';
      return { format: 'GhostFlow/verification-batch-v1', status, revisions, physicalEffects: false };
    }
    default: fail('command', 'use --help for available commands');
  }
}

async function main([command, path, ...extra]) {
  if (extra.length) fail('arguments', 'expected one input');
  if (command === '--help' || command === '-h') { console.log(usage); return; }
  if (command === 'example') { console.log(JSON.stringify(await example(path), null, 2)); return; }
  if (!command) fail('command', 'use --help for available commands');
  const text = readFileSync(!path || path === '-' ? 0 : path, 'utf8');
  if (Buffer.byteLength(text) > 8 * 1024 * 1024) fail('request', 'byte limit exceeded');
  const result = await execute(command, JSON.parse(text));
  console.log(JSON.stringify(result));
  if (command === 'replay') process.exitCode = result.reproduced ? 0 : 2;
  else if (['violated', 'fail'].includes(result.status)) process.exitCode = 1;
  else if (!['satisfied', 'pass', 'proved'].includes(result.status)) process.exitCode = 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(error => {
    console.error(JSON.stringify({ status: 'unknown', physicalEffects: false, diagnostic: String(error.message).slice(0, 1024) }));
    process.exitCode = 2;
  });
}

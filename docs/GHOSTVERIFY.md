# GhostVerify: checking a GFB30 control

[한국어](GHOSTVERIFY.ko.md)

Use GhostVerify to compare a proposed control with independently maintained rules,
find a failing input and replay it. The tool runs on the development host. A plan
does not change the program, bytecode format, installer, settings or firmware.
`requested` and `safe` are logical VM observations. A stopped request does not
establish that a physical pump stopped. See [the output lifecycle](reference/04-sensors-constraints-control.md#47-requested-safe-applied-confirmed).

## Start with a water-level failure

From the Language repository, install the locked Node dependencies and use an
official local build. `npm test` builds and verifies the host tools, including
the Rust VM in WASM. It requires the repository's build allocator and the
`wasm32-unknown-unknown` Rust target. Reuse a matching completed local build
when available. Neither the CLI nor the proof checker downloads a runtime.

```sh
node tools/ghostverify.mjs example loss > build/loss.json
node tools/ghostverify.mjs compare build/loss.json > build/failure.json
```

The second command intentionally exits **1**. The reference requests OFF on
disconnection; the candidate retains the previous ON state. At 2,000 ms both
VM fault lists are empty. Inspect `runs[0].scans[2].sensor.level.quality`
(`Disconnected`), `stateBefore.run` (`true`) and `safeVirtualIntent.pump`
(`true`). The reference's `baselineScans[2]` shows `false` for the pump.

```sh
node -e 'const r = require("./build/failure.json"); console.log(JSON.stringify(r.counterexample.replay))' > build/witness.json
node tools/ghostverify.mjs replay build/witness.json
node tools/ghostverify.mjs example grid | node tools/ghostverify.mjs explore > build/grid.json
node tools/ghostverify.mjs example model | node tools/ghostverify.mjs model > build/model.json
```

`replay` exits 0 for an exact reproduction, with `status:"violated"`. The
five retained action indices are `[0,1,4,5,6]`; removing the disconnection
leaves no trigger. `grid` checks four explicit histories and 80 generated
cases. The `model` example intentionally exits 1: without a fairness assumption
the shared pump can leave B waiting forever.

## Commands and results

Use `node tools/ghostverify.mjs COMMAND [FILE|-]` or `npm run --silent ghostverify -- COMMAND`.
Input defaults to JSON on standard input. Output is JSON except for `--help`.
Reports can contain complete source and sensor data. Store them as local
evidence and review them before sharing.

| Command | Input | Result |
|---|---|---|
| `check` | Verification request | Rule outcomes on the selected scans |
| `compare` | Request with `candidate` | Reference, candidate, observed differences and changes requiring review |
| `explore` | Request with `generate` | Bounded Cartesian product, coverage and concrete input values |
| `replay` | `counterexample.replay` | Fresh run and `reproduced` flag |
| `batch` | Ordered array of 1–1,024 requests | One process-local session, one report per revision |
| `model` | [Finite model request](FINITE-MODELS.md) | Reachability, safety, deadlock, fair progress and optional example replay |
| `prove` | Proof request | Checked certificate for one supported source/artifact pair |
| `recheck` | Pinned target and certificate | Fresh proof generation and kernel check |

Exit 0 means `satisfied`, `pass`, `proved` or successful reproduction. Exit 1
means `violated` or `fail`. Exit 2 covers incomplete or unsupported verification,
malformed input, mismatched replay and tool errors. A known violation can
survive a limit; inspect `outcome`, `coverage`, individual rule results and
`reviewRequired` before drawing conclusions. Admission errors go to stderr.
Use the named exports of [ghostverify.mjs](../tools/ghostverify.mjs) for
`verifyProgram`, `createVerificationSession`, `replayCounterexample`,
`checkModel`, `proveProgram` and `recheckProof`. The JS API throws on invalid
verification/model requests. The proof API returns `unknown` with a stage.

## Request and independent plan

Generate an editable request with `example grid`. The top-level format is
`GhostFlow/verification-request-v1`. `program` has `filename` ending in
`.ghost.md`, full `source` and optional compiler `sourceClosure` and
`intentEvidence`. Use a GFB30 control, a `plan` and one or both of `scenarios`
and `generate`. Each scenario uses `GhostFlow/scenario-v1` and starts afresh.
Use open-loop histories ending in a scan; plant and accounting scenarios are
outside this checker. `includeScans:true` includes both traces when comparing.

Here is a complete plan for one virtual output. An omitted `when` means every
committed scan. `after` restricts a trigger to a transition whose immediate
predecessor satisfies that predicate. The second rule requires a disconnection
after operation to actually occur.

```json
{
  "format": "GhostFlow/verification-plan-v1",
  "rules": [
    {
      "id": "stop-on-fault",
      "when": { "field": "sensor.level.ok", "eq": false },
      "then": { "op": "same-scan", "test": { "field": "safe.pump", "eq": false } }
    },
    {
      "id": "loss-while-running",
      "after": { "field": "safe.pump", "eq": true },
      "when": { "field": "sensor.level.quality", "eq": "Disconnected" },
      "then": { "op": "same-scan", "test": { "field": "requested.pump", "eq": false } }
    }
  ]
}
```

Give rules unique `id` strings. `minTriggers` defaults to 1 across completed
cases. A missing trigger is `unknown` if no other case meets the requirement.
An unresolved obligation in one case cannot be satisfied in a later case.
`firstTrigger` follows request order; `shortestTrigger` minimizes the action
index of the observed trigger. The irrigation plan also checks the initial
state, every committed next state, wet/dry boundaries, both hold states,
empty tank and recovery. This catches a candidate that issues the correct
first request but forgets the latch.

Optional `plan.binding` pins `sourceDocumentSha256` and `bytecodeSha256`.
`rule.condition` has `id`, `revision` and `sha256` from `intentConditionDigest`
of the complete represented condition. The report preserves node references,
interpretation and decision digests and recorded confirmation. Tests do not
grant authority or confirm a requirement.

## Observations and time

Use a single `eq`, `ne`, `lt`, `lte`, `gt` or `gte` with `field`. Booleans and
quality labels take equality or inequality only. Numeric values use their
declared type in `unit` (e.g. `Percent` or `ms`), except `Int` and `Number`,
which take no unit. Use `{"all":[...]}`, `{"any":[...]}` and `{"not":...}`
for combinations. A missing value remains unknown through negation. A known
false conjunct or true disjunct determines its expression.

| Field | Meaning |
|---|---|
| `scan.index`, `scan.timeMs` | Zero-based committed scan and nondecreasing logical time |
| `sensor.NAME.ok`, `.quality`, `.value` | Conditioned result. No measured value is inferred from a fault placeholder |
| `sensor.NAME.observed`, `.epoch`, `.id`, `.timestampMs`, `.sampleQuality` | New accepted identity, its coordinates and original quality |
| `stateBefore.NAME`, `stateAfter.NAME` | Typed state before and after the step |
| `requested.NAME`, `safe.NAME`, `faults.count` | Logical output before and after constraints; VM fault count |

The trace retains the submitted sample separately from the accepted source
action. A repeated identifier cannot make an ignored disconnection count.
`Good`, `NotReady`, `Disconnected`, `Invalid` and `Stale` are distinct. A
3-second freshness policy measures age since the sample. It grants no extra
delay after detection. Physical `applied`, `readback` and `confirmed` claims
and fields without a reliable type are outside the plan grammar.

| `then.op` | Required evidence |
|---|---|
| `same-scan` | `test` on the triggering scan |
| `previous` | `test` on the immediate predecessor; unknown on the first scan |
| `before` | An earlier `test`; optional `reset` invalidates prior evidence and a witness on the reset scan |
| `within` | A `test` at or after each trigger, through `ms` inclusive. Another trigger never extends a deadline |
| `until` | `test` until, but excluding, the first `release`. An open prefix is unknown |

An observation at 3,000 ms can meet a 3,000 ms deadline, including a second
scan at that time. Only a later timestamp seals an unmet deadline. A known
timely response resolves an earlier missing value. Gaps, reversed time and
run/epoch changes invalidate continuity. Independent runs model restarts;
the checker makes no claim about persistence through a physical reboot.

## Change review and counterexamples

Keep the reference request outside candidate edits. Supply a second `program`
as `candidate` and optionally a `candidatePlan`. The checker keeps old rules
on deletion or unapproved modification; additions run as extra checks.
`changes` records rule digests, lost trigger locations, missing evidence,
changed linked intent, output constraints and relevant sensor policies.
`assessment.conflicts` reports up to 256 witnessed conflicts between direct
same-scan equalities, including conjunctions. General logical consistency and
priority selection are outside that check.

For an intentional revision supply `allowChanges:[{id,from,to}]` with the
reviewed old and new `ruleSha256` for each replacement. Decide independently;
never copy the entire proposed list into an approval. This cannot authorize
deletion or clear changes to source constraints. Even an approved deadline
or trigger minimum change must preserve the original trigger locations when
`when` and `after` are unchanged. The checker does not authenticate the caller.
An inherited violation still fails even when
`runs[].differences` is empty.

`generate` has `seed` (unsigned 32-bit), `limit`, a valid scenario `template`
and `axes`. Each axis names an `action` index and `field`. Give distinct
`values`, numeric `around` boundaries with optional positive `step` (default 1),
or `expiryOf` pointing to a prior sample for an `atMs` axis. Expiry varies by
−1, 0 and +1 ms around each cell's timestamp plus the declared freshness
limit. The step must reach a distinct value on either side of each boundary.
Boolean and quality axes have defaults. The generator visits cells without
replacement. The report retains the template and each run's actual values in
axis order. `coverage.grid` separates `selected`, `completed` and `rejected`.
`complete` requires a completed run for every cell in this finite product.

`shrink:{maxAttempts:128,simplify:true}` tries block deletion, single
deletion and simpler values/times with fresh VM instances. It preserves the
trigger and violation actions, relevant sensor origins, predecessor evidence,
pre-state, previous safe output, observed values and the first failing rule.
It also retains faults on those scans even if the predicate checks only the
output. New candidate-only rules have no reference verdict; the reducer
preserves the reference's own rule outcomes separately. A `before` failure
keeps the cancelled evidence and the scan that reset it. The replay's
`expected.baselineChecks` describes the selected case. Each rule keeps its
trigger contribution up to `minTriggers`, including when other cases are
needed to meet the minimum. A replay cannot establish coverage for the whole grid.
`single-deletion-fixed-point` describes the permitted deletions, with no
global minimum claim. A budget or execution error is reported separately.
The replay pins program, manifest, request, engine, trace and failure identities
on the relevant sides. Keep the original report as well as the replay request.

Limits: 4 MiB canonical request, 256 KiB per scenario, 256 rules, 128 predicate
nodes per rule, 512 cases, 8,192 scans, 512 shrink attempts, 8 MiB result.
The CLI accepts 8 MiB of input and permits 32 MiB of batch reports.
Optional `timeoutMs` (0–600,000) is checked between cases and shrink attempts;
it cannot preempt an executing step. Rejected cases, budgets and missing
evidence cannot yield a successful check.

## Incremental verification

Use `const session = createVerificationSession()` and `await session.verify(request)`
for each revision. Only process-local bounded entries are reused. The compile
key covers the complete submission. Execution includes the current engine,
source, manifest, import closure and entire scenario. The standalone path
checks the completed build record and WASM digest. During `npm test`,
`buildRecord.identityScope` identifies the verification run separately.

Each `verify` or `verifyBatch` call rereads the build record and compares all
WASM bytes, including the end of the file. `await session.verifyBatch(requests)`
captures 1–1,024 requests (8 MiB total) and one engine before the first await.
The CLI `batch` command uses the same operation. It checks revisions in order
and limits their combined results to 32 MiB. A concurrent rebuild can affect
the next call. Identical bytes can share a compiled module. For a given
program, the verifier retains the last validated activation profile. Each
scenario, reduction attempt and model path starts with a new Rust VM handle,
conditioners and scan history. After disposal, at most one idle WASM instance
of up to 4 MiB is kept per compiled module. A new replay always loads and
activates its own program. Concurrent replays use separate instances.
A failed VM step discards the instance on disposal.

Changed inputs run through the VM before rule reuse. Each decision key covers
the rule and its complete observed columns, time, order and engine. An unchanged
last value is insufficient. Reference bindings can be reused for the same
submission and plan. Candidate bindings and change approvals are resolved anew.
Unknown results are reevaluated. `work` separates compilation, execution and
rule counts. `reasons` and up to 64 `examples` explain matches and differences
against earlier observations. These diagnostics never authorize a verdict.

For an identical single scenario a session can also reuse the assembled report
while its build, plan, trace, decisions and diagnostic entries are current
(at most 32 reports and a 4 MiB budget). This excludes comparisons, generation,
reduction, deadlines, incomplete cases and unknown verdicts. Editing a returned
report cannot change the next result. `verifyProgram` starts with empty
verification caches.

Run `node tools/verification/benchmark.mjs` to compare 1,000 distinct source
revisions with fresh runs, including the first failure and unknown reasons.
The timing experiment uses four 25-channel controls, 30 rounds per condition,
identical fresh and warm inputs, one local input change or a common budget
change. It reports median, p95 and process peak RSS. Treat these as host data.

## Proof and independent recheck

Install the official Lean 4.19.0 release (`6caaee842e94`) on `PATH`.
The profile selects a fixed theorem family. The input
`GhostFlow/proof-request-v1` has `profile`, `program:{filename,source}` and an
optional canonical `gfbBase64` that must match the actual compiler output.

```sh
node tools/ghostverify.mjs example irrigation | node tools/ghostverify.mjs prove > build/pump-proof.json
node -e 'const p = require("./build/pump-proof.json"); console.log(JSON.stringify({format:"GhostFlow/proof-recheck-v1",expected:p.target,certificate:p.certificate}))' > build/pump-recheck.json
node tools/ghostverify.mjs recheck build/pump-recheck.json
node experiments/gfb30-profiles/verify.mjs --evidence-dir build/gfb30-profiles
```

The example takes `expected` from a local successful proof. In a review,
retain that target independently of the certificate being checked. It names
the profile, filename and source, bytecode and proof SHA-256 digests.
`prove` reports `compilerAdmission:"compiled-and-matched"`. `recheck`
regenerates the exact proof from trusted local templates, compares the entire
certificate and invokes the kernel again. It reports `compilerAdmission:"not-repeated"`;
it makes no fresh product compiler or Rust loader admission claim. It never
runs supplied Lean text. No previous kernel result is cached.

| Profile | Principal obligation |
|---|---|
| [bool](GFB30-BOOL-PROOF.md) | One Bool latch and requested output, with an optional recovered sensor |
| [elapsed](GFB30-ELAPSED-PROOF.md) | Integer-ms clocks, interval reset, comparison and bounded binary64 arithmetic |
| [irrigation](GFB30-IRRIGATION-PROOF.md) | Conditioned percentage thresholds, faults, latch and requested pump |
| [safety](GFB30-SAFETY-PROOF.md) | Bool interlocks, requested and safe values, constraint satisfaction |

The certificate includes the scope, complete standalone Lean source, input
bytes, theorem names and kernel policy. Only `propext`, `Quot.sound` and
`Classical.choice` are permitted. Missing obligations, foreign axioms, incomplete
proofs, unsupported programs, mismatches and tool failures yield `unknown`.
The kernel step has a 180-second timeout. The suite writes separate receipts
and checks deliberate counterexamples. The host tests exercise actual WASM
independently. A proof of one source/module pair describes the specified
models and assumptions; [#658](https://github.com/callin2/ghostflow-language/issues/658)
tracks the remaining compiler and runtime correspondence. Never use a finite
sample or a proof about logical values as evidence of physical actuation.

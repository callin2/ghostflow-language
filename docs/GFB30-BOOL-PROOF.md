# GFB30 Bool translation validation

[한국어](GFB30-BOOL-PROOF.ko.md)

This experiment covers part of [#658](https://github.com/callin2/ghostflow-language/issues/658),
starting from `3b40fd0a73b56636917dd59f63723411ce164e71`. It validates each submitted
source/module pair. A successful compiler run alone gives no proof.

## Reproduce

From the repository root with Node dependencies installed:

```sh
node --test tests/gfb30-bool-proof.test.mjs
# With Lean 4.19.0 on PATH:
node experiments/gfb30-bool/check.mjs
```

The first command exercises compilation, generation, unknown names, unsupported
features, cross-program substitution, truncation, suffixes and a bit flip at
each byte position. The second compiles [the toggle](../experiments/gfb30-bool/toggle.ghost.md)
and three variants, checks the standalone Lean files and prints axiom dependencies.
It also requires Lean to reject four false claims: changed source initializer,
feature flags, output code witness and a candidate read replaced with an old read.
Eighteen additional checks require independent rejection by the source and
module readers: `timer` in each declaration role, `and`, `_`, a 97-byte sensor
name and assignments starting with `parameter` or `resource_policy`.
The positive boundary case uses `import` and a 96-byte sensor name.

`prepareProof({source, filename, bytes})` receives the original string, `.ghost.md`
filename and compiler `Uint8Array`. It returns `{lean, scope, theorems}`.
The caller must run Lean on the exact generated text, reject errors and check
every named axiom report. The bridge only prepares obligations. Untrusted text
enters the proof as numeric byte lists.

## Accepted subset

Use LF, UTF-8 (at most 4096 bytes), the exact first line `<!-- ghostflow:gfb30 -->`
and one top-level `ghost` fence with three backticks. Outside it, use empty
lines or simple prose starting with `# `, an ASCII letter, underscore or a
non-ASCII character; omit controls, angle brackets, backticks and tildes.
Use ordinary spaces, tabs or newlines in code, without comments. Use distinct
port names and case-sensitive ASCII identifiers `[A-Za-z_][A-Za-z_0-9]*`
up to 96 bytes. The bridge and both Lean readers use the shared
[name list](../experiments/gfb30-profiles/identifiers.mjs) for
[Reference §1.3](reference/01-source-and-syntax.md#13-어휘):
reserved words, removed spellings, built-in types and callables, reserved
fault/output names, `_` and the `__gf_` prefix are excluded. Contextual words
such as `import` remain usable. Words that start declarations, such as
`parameter`, may name inputs but cannot start state or output assignments.
Generated sensor rails must match the exact
value/ok/fault prefixes and the same validated sensor name. The longest
generated name is 114 bytes, within the 128-byte wire limit.

Within one `control`, declare in order: optional `input x: Bool;`, one
`state s: Bool = false;` (or true), one `output y: Bool;`, `s' = …;`, `y <- …;`.
Names may vary. Expressions support literals, old state, candidate state in
the request, `(x |> recover(false))` or `(x |> recover(true))`, grouping, `!`,
`&&`, `||` and `if … then … else …`. Keep the recovery parentheses exactly
as shown. Limits include 32 expression nodes across both right-hand sides
(each recovery counts once), parser fuel 128 and 4096 bytes per code block.
Only pairs passing both readers and the exact encoding checks qualify.

## Claim and limits

`GFB30Bool.preservation : Preserves original artifact` requires successful,
independent reads of the original UTF-8 bytes and the entire GFB30 module.
Lean extracts, tokenizes, parses and resolves the source. Its binary reader
checks the header, zero flags, names, typed rails, initializer, single strategy,
capability query, target index, both length-prefixed instruction sequences,
empty constraints and end of file. `encoding` checks the decoded fields and
both complete instruction streams against a structural encoding, including
jump distances and recovery site numbers, even on unreachable branches.

The source evaluator and target byte-PC stack machine separately compute
the next state and requested Bool. `stepAgreement` checks both old states,
healthy true/false, four fault codes and both possible stale payloads.
Sensorless programs ignore the frame. `histories` lifts this by induction to
every finite history from the declared initializer, including the empty history;
successful observations are required at every step. The definitions reuse
the source reader, module primitives and sensor/state VM from `experiments/bool*`.
Kernel reduction uses natural numbers for small exact numeric operations.

This proves neither the compiler implementation for all sources nor Rust/WASM
acceptance or equivalence. It assumes typed input rails, an available matching
strategy and the modeled numeric, stack and trace limits. External manifests,
trace metadata and event equivalence, scheduling, persistence, constraints,
safe/applied/confirmed outputs and physical equipment are outside the claim.
Unsupported inputs, failed obligations and resource limits yield no proof.

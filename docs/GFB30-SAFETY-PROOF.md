# GFB30 Bool output safety

[한국어](GFB30-SAFETY-PROOF.ko.md)

This experiment validates individual source/module pairs against the Bool
rules in [Reference §4.7](reference/04-sensors-constraints-control.md#47-requested-safe-applied-confirmed).
The baseline is `3b40fd0a`. No compiler or VM changes are required.

## Reproduce

From the repository root with Node dependencies and an existing release WASM:

```sh
node --test tests/gfb30-safety-proof.test.mjs tests/gfb30-proof-runtime.test.mjs
# With Lean 4.19.0 on PATH:
node experiments/gfb30-safety/check-kernel.mjs
```

The first command needs no Lean. The second compiles the examples with
`compileSource` and checks standalone files via `lean --stdin`. It checks
both successful proofs and deliberate false claims, including removed or
reversed constraints, changed output connections, partial and extended
modules, changed expression witnesses and unsafe results.

## Exact fragment

Use the exported `example` in [bridge.mjs](../experiments/gfb30-safety/bridge.mjs)
as the layout. The `.ghost.md` text is ASCII with LF, including a final LF,
the exact `<!-- ghostflow:gfb30 -->` marker, one `ghost` fence and no prose.
Use two spaces per declaration, the example's spacing and this order:

1. One control, one grouped `input` declaration and one grouped `output`
   declaration. Use two or three Bool ports on each side. Names start with
   an ASCII letter, then letters, digits or underscores, at most 24 characters
   total. Port names are distinct. The bridge and Lean each check the shared
   [§1.3](reference/01-source-and-syntax.md#13-어휘) exclusion list, including
   removed spellings, built-in types and callables. Contextual `import` is
   legal as a name. Declaration introducers such as `parameter` can name inputs
   but cannot start output assignments. Leading underscores are outside this fragment.
2. Connect each output to its corresponding input in order, for example
   `pump <- start |> recover(false);`. Commands here are independent logical
   readings: true, false or fault. The two-port case ignores the third frame
   slot. There is no retained state, timing or command-result protocol.
3. One to four rules on distinct members of a pair of declared outputs:
   `require pump => valve;` or `require !(forward && reverse);`. Pairs may
   overlap. Other forms, including `mutex(...)`, are outside the fragment.

## What Lean checks

`prepareProof({source,filename,bytes})` preflights the pair and emits Lean
text. Only checking that text establishes the theorem. Names and both byte
strings enter as numbers. `GFB30Safety.preservation` includes equality to
the full canonical document and the entire GFB1 format-30 serialization of
the witness. Lean checks identifiers, indices, arity, generated rails,
capabilities, lengths, empty sections, expression blocks and ordered rules.
This is validation by exact reconstruction. It does not parse arbitrary
Markdown or implement the general GFB loader.

The document, source evaluator and final safety check keep **all source
rules**. For both serialization and target execution `encodedRules` replaces
each adjacent run of identical rules by one entry. Kind and both operands
in order must match, even for mutex. Nonadjacent repeats and reversed pairs
stay separate. For the `pair` fixture, two consecutive `require pump => valve;`
lines compile to one rule (369 bytes). Keeping both entries (385 bytes)
fails validation. The same check covers mutex. `all_encoded` proves by list
induction that testing every rule with any Boolean predicate gives the same
answer before and after this transformation. This covers each permission
test on a fixed snapshot and every final constraint satisfaction test.

The source model filters each candidate bit against every rule on a common
snapshot. Each changing round removes at least one true bit, so one round
per output suffices. The target model recognizes only the exact three-branch
`recover(false)` block, reads the value slot with its quality flag, collects
named blocking groups and clears them simultaneously until stable or the
VM round bound. It checks result-site bytes but omits trace metadata.
Kernel reduction covers all 27 frames. List induction gives equal requested
and safe vectors in declaration order for every finite history, including
the empty one. Declaration order describes the model vectors and bytecode
fields only. WASM observations are keyed by output name; no object key order
is guaranteed. Every safe vector satisfies every rule and never turns on
an unrequested output. `#print axioms` reports the dependencies of each
certificate; the history proof uses standard `propext` and `Quot.sound`.

## Observation boundary

The Node test separately runs the existing WASM on all 27 example frames.
With all requests true, the mutex clears `pump` and `gate` together; the
next round clears `valve`. The test checks `requested`, `safe`, constraint
`faults` and violation rounds separately. Input faults use a representative
invalid sample with value true. Fault identities, trace metadata, host
sampling and the Rust implementation are outside the theorem. A successful
scan can report constraint faults. Command results, physical application and
independent confirmation each require separate evidence; see the
[physical sequence](LLM-TOOLCHAIN-ARCHITECTURE.md#physical-driver-and-device-boundary).

# GFB30 elapsed comparison proof

[한국어](GFB30-ELAPSED-PROOF.ko.md) · [#658](https://github.com/callin2/ghostflow-language/issues/658)

This certificate relates one actual literate source to one complete GFB1 version 30
module with feature byte zero. It covers the Bool state, elapsed epoch and ordered
requested Bool outputs on every accepted scan. For example, save this as
`elapsed.ghost.md`:

````markdown
<!-- ghostflow:gfb30 -->
# Elapsed threshold

```ghost
control Elapsed {
  input trigger: Bool;
  state held: Bool = false;
  output relay: Bool;
  held' = if (trigger |> recover(false)) then !held else held;
  relay <- held';
  timer age = elapsed(held);
  output ready: Bool;
  ready <- age >= 3000ms;
}
```
````

`elapsed` belongs in the timer declaration. The comparison uses the timer name.
For a timer-driven toggle, remove the input, move the timer before the transition,
and use `held' = if age >= 3000ms then !held else held;`. The example generator
in `experiments/gfb30-elapsed/example.mjs` supplies both forms.

## Domain

- One LF document up to 4096 UTF-8 bytes, the exact first line above, one plain
  top-level ghost fence, no backticks or tildes in surrounding prose. Use unique
  ASCII identifiers of 1–96 characters and the statement forms above. No code comments or imports.
  The shared `gfb30-profiles/identifiers.mjs` table supplies both the JS check
  and the fixed list in the generated Lean file. Name positions exclude
  Reference §1.3 reserved and removed words, built-in types and callables,
  reserved fault and output names, `_` and the `__gf_` prefix. Contextual
  words such as `import` may be names. Declaration introducers such as
  `parameter` can name inputs or timers but cannot start state or output
  assignments. The 96-character limit applies to
  authored names; generated clock, sensor and timer names also participate
  in the uniqueness check.
  The bridge expects a successful control compilation. It also checks the common
  literate extractor's result. The Lean recognizer checks a restricted envelope,
  token stream and statement inventory. It does not implement CommonMark, all
  syntax diagnostics, name resolution or type checking.
- Either initial Bool. With a sensor, a healthy true payload flips the state and
  a fault or false payload retains it. The comparison output is required; the
  candidate output is optional. Without a sensor, the comparison drives the
  toggle; either or both outputs may appear. Declare and connect the candidate
  before the comparison if both appear. Declare the state before the timer
  and the state and any sensor before the transition. Connections follow the transition.
  Multiple occurrences use the same comparison.
- Operators `==`, `!=`, `<`, `<=`, `>`, `>=`; unsigned decimal integers without
  leading zeros and suffix `ms`, `s`, `min` or `h`. The converted value and every
  clock are at most `2^53 - 1` integer milliseconds. Clocks are nonnegative and
  nondecreasing; repeated timestamps and arbitrary gaps are allowed.

## Checked statements

`bridge.mjs` independently reads source and GFB. It emits only numeric data,
Booleans and fixed constructors into a standalone Lean file. `readsOriginal`
checks the full original bytes and re-lexes the body. `readsArtifact` checks
equality with the complete serialization of a typed target instruction tree,
including rail names, initial values, capabilities, transition copies, branch
lengths, constant representation, outputs and end of input. Both readers check names.
`binding` compares the witnesses, including the recovery site and input origin
when present. The source counts preceding AST nodes separately for each:
one per input or output declaration, two per initialized state, three per
elapsed timer. Add one at the input declaration and three at the transition
for the recovery call. Swapping the first two declarations in the example
changes origin 1 to 3 in both instruction copies while site 7 stays fixed.
This checks the encoded identifiers only; it does not establish equality of
metadata records or execution traces of recovery events. These are per-pair
checks. There is no theorem that the production compiler always produces a
matching module or that the encoding has a unique parse.

`step_correct` evaluates the typed target instructions separately from the
source rule. `actualStep` includes both byte checks. `actualHistory` starts from
the encoded initial value and proves by induction equal observation lists and
`SafeStep` for every scan in any finite accepted history, including the empty
history. The first expression age is zero. A change in either direction uses
the old epoch for this scan's comparison and starts the new epoch at the current
clock. A return to a previous Bool value starts a fresh interval. `deadline`
equates `>=` after initialization with `since + threshold ≤ now`, using
mathematical addition. Before initialization it holds exactly at threshold zero.

Small literals 0–15 use single-byte opcodes. Larger values are checked against
the exact biased exponent, fraction and little-endian binary64 bytes. `representable`
normalizes every integer in range. `scaled_exact`, `nearest_exact`, `subtraction`
and `compare_scaled` use units of `2^-1074` and the set of finite nonnegative
binary64 magnitudes, including subnormals. The exact difference is representable,
so every nearest result equals it and the six comparisons preserve their truth
values. A conforming conversion, subtraction and comparison on the host remain
assumptions. No hardware floating-point instruction or Rust/JS implementation
is extracted.

The target semantics interprets structured expressions and projects recovery
to its value. It assumes proper input rails, branch/stack execution, event
capacity and successful commits. It does not prove the production loader, raw
PC interpreter, clock admission, metadata, diagnostic events, rejected scans,
restart, arbitration, applied outputs or physical feedback.

## Reproduce

From the repository root with dependencies installed:

```sh
node --test tests/gfb30-elapsed-proof.test.mjs
node experiments/gfb30-elapsed/check-kernel.mjs
```

The first command checks compiler output, mismatch rejection and input isolation
without Lean, including 30 orders of five declarations before the transition.
The second needs Lean 4.19.0 on `PATH`. It checks eight real pairs and nine
deliberate failures: changed source bytes, comparison opcode, numeric witness,
a module from another threshold, both directions of the declaration-order
swap and three pairs with invalid state names (`Bool`, `__gf_timer_since_age`
and `parameter`).
Each theorem has
`#print axioms`; the permitted standard dependencies are `propext`, `Quot.sound`
and `Classical.choice`. Running `prepareProof` alone only prepares the file.

# GFB30 irrigation proof

[한국어](GFB30-IRRIGATION-PROOF.ko.md)

This experiment checks one Pump document and its compiled GFB1 format-30
artifact per invocation. The canonical example is the `example` export of
[`bridge.mjs`](../experiments/gfb30-irrigation/bridge.mjs). It starts below
30% soil moisture and stops at or above 45% when water is available. At
exactly 30% it retains the previous state. An empty tank or either sensor
fault sets `run'` and the requested `pump` to false on that scan. Recovery
in the middle band therefore stays off.

## Reproduce

From the repository root with the toolchain dependencies installed:

```sh
node --test tests/gfb30-irrigation-proof.test.mjs
node experiments/gfb30-irrigation/check-kernel.mjs
```

The first command checks the JS bridge. With Lean 4.19.0 on `PATH`,
the second checks five compiled examples and demands
Lean failures for altered document bytes, a changed comparison opcode and
a wrong policy. To inspect a standalone proof for 28/45:

```sh
node --input-type=module <<'JS' > Pump.lean
import { compileSource } from './tools/toolchain.mjs';
import { example, prepareProof } from './experiments/gfb30-irrigation/bridge.mjs';
const source = example.replaceAll('30%', '28%');
const filename = 'pump.ghost.md';
const { bytes } = await compileSource(source, { filename });
console.log((await prepareProof({ source, filename, bytes })).lean);
JS
lean Pump.lean
```

Use Lean 4.19.0. Check the exit status and all `#print axioms` reports.
Generating the file alone proves nothing. Only decimal bytes and integer
thresholds enter the fixed Lean template. The filename is external metadata.

## What Lean checks

1. `sourceAccepted` reads decimal thresholds and checks every UTF-8 byte,
   including prose, both sensor declarations, conditions, state, output and
   final LF. Only matching integer substitutions in prose and code with
   `0 < low < high ≤ 100` are supported. Other spellings and programs fail closed.
2. `targetAccepted` reads the complete envelope, isolates the length-delimited
   expression, decodes compact and little-endian binary64 literals, checks
   both thresholds, all branches and Result sites, and requires the exact
   output and end of file. Unreachable bytes also matter.
3. `oneStep` reduces a 64-instruction-budget stack interpreter on that
   expression for arbitrary previous state and conditioned input pair.
   `anyFiniteTrace` proves successful source and target histories coincide
   and contain one observation per frame. Both readers require the same
   direct `pump <- run'` projection. The document initializes `run` to false;
   the theorem also covers arbitrary starting states.
4. `ordered`, `start`, `hold`, `stop`, `empty`, `levelFault` and `soilFault`
   cover the threshold ordering, both equalities, zero water and every
   combination of Disconnected, Stale, Invalid and NotReady on either rail.

## Trust boundary

The model orders normalized nonnegative binary64 bit patterns from zero
through `0x4059000000000000` (100), including subnormals and fractional
values. Map negative zero to zero. Integer thresholds use biased exponent
and exact significand arithmetic. The correspondence of this unsigned
ordering to IEEE comparisons on that domain, the sensor conditioning and
fault mapping, and the interpretation of the restricted instruction set
are modeling assumptions. Result metadata is checked for spelling and
discarded after stack evaluation. No general floating-point arithmetic,
out-of-range data, raw sample timing, diagnostics or other programs are proved.

The kernel checks each supplied pair against these two restricted models.
This does not verify the compiler or Rust/WASM VM implementations globally.
Trust also includes the input transport, template and Lean kernel. The result
covers logical state and requested output only. Arbitration, safe intent,
physical application and feedback require separate evidence.

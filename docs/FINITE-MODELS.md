# Checking finite control models

[한국어](FINITE-MODELS.ko.md)

`await checkModel(request)` in `tools/verification/model.mjs` checks a deterministic
table with a nondeterministic choice of actions. A JSON model runs on the host.
The five built-in examples also compile canonical GhostFlow source and replay
the table on the Rust VM in WASM. Use the repository's official `npm run build:wasm`
first for those examples. Replay checks the local build record, revision and WASM
digest. It does not fetch a runtime. During the official verification suite
`identityScope: "verification-run"` identifies the active verification run,
with the observed WASM digest recorded separately. Standalone replay checks
the completed `wasm-build` receipt.

From the repository root:

```sh
node --input-type=module -e 'import {checkModel} from "./tools/verification/model.mjs"; const r=await checkModel({example:"pump",fairness:[]}); console.log(JSON.stringify([r.checks.at(-1),r.vm.witnesses],null,2))'
node --test tests/verification-model.test.mjs
```

The first command shows a path to `waitingB` and a loop that never hands the
pump to B. With the default assumption (`{"example":"pump"}`), a continuously
available `release` must eventually occur, excluding that loop.

## Request

```json
{
  "model": {
    "initial": "waiting",
    "states": ["waiting", "served"],
    "actions": ["wait", "serve"],
    "transitions": [
      {"from":"waiting","action":"wait","to":"waiting"},
      {"from":"waiting","action":"serve","to":"served"},
      {"from":"served","action":"wait","to":"served"},
      {"from":"served","action":"serve","reject":true}
    ],
    "safety": [{"id":"hold","when":["served"],"action":"wait","forbid":["waiting"]}],
    "progress": [{"id":"service","when":["waiting"],"goal":["served"]}]
  },
  "fairness": [{"kind":"weak","action":"serve"}]
}
```

- `states` and `actions` are nonempty sets of distinct, nonblank strings.
  Every reachable state needs one row per action. `to` enables a step;
  `reject:true` specifies an explicit refusal, excluded from execution paths
  and enabledness. A complete row set with only refusals is a deadlock.
  Missing rows appear in `missing` and leave the result `unknown`. Duplicate
  rows, unknown names/fields and malformed requests throw. The input limit
  is 4 MiB of canonical JSON, depth 32 and 100,000 state/action pairs.
- `safety` and `progress` are optional arrays with unique property IDs.
  Safety forbids listed states, optionally restricted to `when` states.
  With `action`, it forbids listed destinations of legal steps from `when`
  (default all states). Use `allActions:true` in place of `action` to check
  every legal step. The motor rules prohibit forward-to-reverse and
  reverse-to-forward transitions across the entire action alphabet.
  Progress means every visit to `when` reaches `goal`
  then or later on every fair infinite path. A missed premise or no fair
  infinite continuation from any trigger gives `unknown`. Deadlock is checked
  separately. `premises` counts distinct matching states or legal edges.
- `fairness` defaults to `[]` for custom models. At most one entry per action.
  On an infinite path a weakly fair action must occur infinitely often if
  continuously enabled from some point; a strongly fair one (`"strong"`)
  must do so if enabled infinitely often. These are environment assumptions.
  They do not establish elapsed-time bounds.
- Optional integers `maxDepth` (edges, minimum 0) and `maxStates` (minimum 1)
  always mark exploration as bounded, even when large. Bounded and incomplete
  reports retain observed failures but return overall `unknown`, skip progress
  and VM replay, and omit `unreachable`. Tool and build errors throw.

To limit repeated searches and report size, each identifier is limited to
128 UTF-8 bytes after JSON escaping (excluding quotes), with up to 64 rules,
16 fairness assumptions and 100,000 combined counterexample edges. For
`S` safety rules, `P` progress rules and `F` fairness assumptions,
`states × actions × (S + P × (1 + F)²)` must be at most 1,000,000.
Exceeding these limits throws. This bounds work structurally; elapsed time and
process memory depend on the host. VM witness replay reserves up to 512 paths
including branches, separate from transition trials. If `witnessPaths` exceeds
that limit, `witness-replay-limit` skips all witness replays and preserves the
transition trials; `vm.status` is `unknown` unless a discrepancy already
established failure. Inspect `modelStatus` independently.

## Reading the evidence

BFS records `reachable`, shortest `predecessors`, `legal`, `rejected` and
`deadlocks`. Follow predecessor edges back to `initial` to reconstruct a path.
`complete` describes exploration only. `checks[].result` is `satisfied`,
`violated` or `unknown`; `status` is `pass`, `fail` or `unknown`. Model failure
or VM disagreement fails a complete report. For examples inspect `modelStatus`
and `vm.status` separately.

For progress the checker searches strongly connected components reachable
from a trigger without visiting the goal. It counts exits when deciding
enabledness. If a strongly fair action is enabled but cannot occur internally,
it searches again without its enabling states. A failing `counterexample`
contains a finite `prefix` and a nonempty closed `loop` visiting all necessary
fairness witnesses. Repeat the loop indefinitely in the model. Finite safety
and deadlock witnesses have just a prefix.

## GFB30 replay

| `example` | Policy | Legal / refused | Default weak fairness |
|---|---|---:|---|
| `irrigation` | Start below 30, stop at 45 or above, hold in between. Empty or disconnected level or disconnected soil stops the pump. | 24 / 2 | `full-dry` |
| `valve` | Open, hold or close; refuse locked opening. | 6 / 2 | `close` |
| `motor` | Stop before changing direction. | 10 / 2 | `stop` |
| `pump` | B waits for A to release the shared pump. | 13 / 3 | `release` |
| `sequence` | Start first, advance to second, then stop. | 6 / 3 | `advance` |

`variant` defaults to `normal`. `defect` mutates a program (for irrigation,
keep running on level disconnect). `accept-rejected` suppresses the refusal
signal. `fairness:[]` removes default assumptions. For independent tables,
pass both `example` and `model`, preserving the example's state order,
initial state and action alphabet. Obtain the table with
`controlExample("pump").model` from `tools/verification/model-examples.mjs`.
Each call owns its states, safety rules and expected output data. Editing a
returned example cannot change another call's reference values.
Only these fixed programs and input mappings support VM replay.

Every trial starts a fresh VM, follows a shortest history and tests one
action. A second incoming history is tested when available. Samples use
epoch 1, IDs from 1 and 1-second steps from zero. Irrigation uses level 1,
0 or disconnected and soil 28, 35, 45 or disconnected; level −1 represents
a refused override. Other examples encode commands as zero-based action
indices in the original table. A refusal is a successful scan with `denied`
true and unchanged phase and actuator intent. Repeated refused scans are
outside the progress model.

`vm` records identities, sample mappings, trials, mismatches and counterexample
replay. In `vm.witnesses`, `pathMatched` covers the prefix and, for progress,
two scheduled loop repetitions. Replay stops at the first disagreement.
`matched` also requires all relevant `probes` to agree:

- For a deadlock, branch after the prefix and verify refusal of every action.
- For progress, actions taken on the loop have occurrence evidence. For each
  omitted fair action, branch at every loop position in both repetitions.
  A weakly fair omitted action must be disabled somewhere on the loop; a
  strongly fair omitted action must be disabled everywhere. Each probe replays
  the exact history in a fresh VM. `enabled` comes from matching `denied`
  signals in fault-free requested and safe outputs; null means unavailable.

Agreement is conservative: every checked step must match previous/next phase,
`requested`, `safe` and faults, even when enabledness alone agrees. A matching
finite witness cannot prove infinite repetition. A failed replay indicates disagreement;
the abstract violation may disappear on the VM. Finite comparisons cannot
establish equivalence for arbitrary histories, hidden state, sensor ranges,
timers or physical outputs. Include every future-relevant memory in state
IDs before drawing conclusions about a controller.

# Changelog

## 2027-01-02 — Compact hardware profiles in GFB30 packages

Bug fix for [compact profiles](docs/reference/01-source-and-syntax.en.md)
([#555](https://github.com/callin2/ghostflow-language/issues/555)).
`buildPortablePackage(source, target, { filename, signers, hardwareProfiles })`
now passes the pinned profiles to the compiler. Previously it reported a missing
profile even when supplied. Use the same profiles when reopening the package.
The regression in `tests/portable-package.test.mjs` checks unchanged source and
bytecode and rejects missing or mismatched profiles. The package format is unchanged.

## GFB30 optional sensor strategies

Plain GFB30 control programs can select a strategy from the installed capabilities at activation. A missing optional sensor can select the fallback; a missing or faulty sample from an installed sensor does not switch strategies. Multi-strategy programs with extended runtime features remain unsupported.

## Civil schedule checkpoint and host pause — 2026-11-12

Daily occurrence retention stores only the latest terminal civil day and its folds. Earlier days remain consumed across a wall-clock rewind or reboot. This prevents normal daily operation from exhausting a lifetime-sized ledger; the 200-day native regression checks bounded storage and replay suppression.

Daily and DailySlots runtimes can now export and restore exact-Program terminal occurrence identities with `schedule_checkpoint` and `restore_schedule_checkpoint`. The checkpoint preserves civil date, slot key and DST fold; malformed or mismatched data is rejected without partially changing the runtime. `observe_schedules_paused` records missed crossings while the host pauses controls, without running user logic. A new boot keeps fresh clock baselines and does not restore scalar control state. This corrects the missing GFB27 device lifecycle path in [#155](https://github.com/callin2/ghostflow-language/issues/155); the GFB bytecode layout is unchanged. Native regressions cover weekday replay suppression, distinct repeated-time folds, pause/resume and atomic rejection.

## Unreleased

### 2026-12-21 — Explicit execution target for new submissions (Reference §1, items 151/157)

For new package issuance, `compileSubmittedSource` requires one supported target, currently `<!-- ghostflow:gfb30 -->`. An unmarked submission is rejected instead of inferring a format, and marked source bytes are preserved. Generic compilation and previously issued package verification are unchanged. `tests/submitted-source.test.mjs` checks the mixed-newline fixtures, fail-before-compilation behavior and signed source readback.

### 2026-12-17 — Bounded fixed civil Range history (Reference §3)

Daily operation no longer fills the terminal ledger. GFES7 stores the latest consumed local start date and separate slot/fold masks. Valid GFES2 lists are imported, including full 64-entry records. Earlier dates stay closed after restart or rewind. Older runtimes reject GFES7; bytecode and runtime ABI are unchanged. `tests/civil-range-runtime.test.mjs` compares native and WASM execution across 400 days.

### 2026-12-17 — Unified control target (Reference §1)

`<!-- ghostflow:gfb30 -->` selects one GFB1 version 30 program for settings, schedules and control. The simulator and native runner can now replay the same typed clock, setting edits and logical inputs. Unknown or repeated target directives fail compilation. Signed unified programs require matching execution semantics, ABI and features; a different compiler build alone does not reject them.

### 2026-12-14 — Sequential operator checkpoints (Reference §§3, 5.2)

The opt-in Rust profile accepts `operator-32` at revision 32 instead of exhausting a 32-entry history. GFCX5 replaces sequential IDs and live UTC Range history with a revision and per-row days. It imports validated sequential GFCX4 records; default hosts retain explicit histories. Native `context_runtime_tests::sequential` covers 1,000 edits, eight daily starts for a year, rewind and restart.

### 2026-12-10 - Preserve producer faults on numeric input packets ([#531](https://github.com/callin2/ghostflow-language/issues/531))

The reference WASM host no longer replaces an explicit input fault with `Invalid` merely because the numeric payload is unusable. For example, an `Int` packet carrying `Disconnected` and `0.5` now reaches `case` as `Disconnected`, while the same payload with `Good` is still `Invalid` (Reference §4.2). Malformed packet field types remain errors. Plain and framed WASM regressions cover both fault reasons and authored responses; source, GFB and ABI formats are unchanged.

### 2026-11-18 - Show fixed stages in finite timed sequences ([#622](https://github.com/callin2/ghostflow-language/issues/622))

Monitoring can describe the later stages of a finite sequence whose timers use literal durations or operator settings. A stop input may use an explicit Result `case` that returns the successful value and handles a fault the same way as `recover`. The projection ends at the waiting state and the executable control does not change.

### 2026-11-16 - Preserve exact signed source with a UTF-8 BOM ([#314](https://github.com/callin2/ghostflow-language/issues/314))

Literate and hardware readers recognize a leading UTF-8 byte order mark and retain original source positions. Package verification replays the signed Markdown bytes, including the mark and line endings.

### 2026-11-16 - Accept fixed Periodic intervals in signed packages ([#622](https://github.com/callin2/ghostflow-language/issues/622))

A positive fixed Duration in a Periodic pulse uses the existing GFB11 interval encoding. Signed package admission checks its milliseconds against the bytecode without requiring an operator setting.

### 2026-11-13 - Share rolling output admission with the forecast ([#96](https://github.com/callin2/ghostflow-language/issues/96))

The rolling output owner can report the next admissible start and deadline using the same capacity, time and stop-margin rules as live admission. The forecast requires confirmed OFF and settled history. It makes no reservation.

### 2026-11-12 - Frame multiple ordinary Solar pulses ([#621](https://github.com/callin2/ghostflow-language/issues/621))

Multiple unfiltered Solar pulses with trusted clocks and skip fallback now use GFB16. Native and WASM retain independent provider evidence and admission for each site. Target hosts must supply evidence for each descriptor.

### 2026-11-12 - Frame ordinary Solar clock hold and fixed fallback ([#621](https://github.com/callin2/ghostflow-language/issues/621))

A single unfiltered Solar pulse now uses existing GFB16 for held-clock and fixed-time fallback policies. Signed admission binds the exact duration and local fallback time for a single pulse without live configs. Native and WASM traces agree on fallback provenance, hold expiry and once-only admission. Target hosts must supply the matching clock and occurrence evidence.

### 2026-11-12 - Bind one applied rolling output policy to GFB29 ([#96](https://github.com/callin2/ghostflow-language/issues/96))

A durable applied account can explicitly name its Bool output with `output: pump`. For one static rolling limit, GFB29 binds the resource, output and timing policy to the Program. Signed admission requires the rolling owner ABI and exact policy metadata. The owner checks a proposed full-ON lease against the rolling limit through its deadline, including completed ON history that expires during the lease. It reports when the safe duration cannot meet the stop margin or when its bounded live history is full. Recovery from uncertain history requires a complete observed OFF window. Device and Simulator target support depend on integrating the enforcing output writer.

### 2026-11-12 - Match settings readback to its completed scan ([#288](https://github.com/callin2/ghostflow-language/issues/288))

Completed snapshots verify each setting's identity, stream revision and Result status against the scan trace. A prior readback cannot show a default as ready for a scan that recorded a settings fault.

### 2026-11-12 - Frame an ordinary Solar pulse ([#621](https://github.com/callin2/ghostflow-language/issues/621))

A single ordinary Solar pulse using `trusted_only` and `fallback = skip` uses the existing GFB16 context transport for compatible controls, including controls without an operator config. Native and WASM compare the same crossing, rollback, clock recovery and observation gap. Multiple-schedule and extended-policy programs retain their existing routes.

### 2026-11-12 - Classify planned latch starts ([#622](https://github.com/callin2/ghostflow-language/issues/622))

The [monitoring plan](docs/MONITORING-PLAN.md) distinguishes a direct schedule
start from a start with additional conditions. Older signed plans retain
conditional display. Source and GFB bytes stay the same.

### 2026-11-12 - Execute UTC Daily Window and Run ([#153](https://github.com/callin2/ghostflow-language/issues/153))

Immutable UTC Daily schedules with an optional weekday selector can use `basis = window(5min)` or `basis = run(5min, on_time)` with an explicit `cancel_when` for Run. These combinations now emit GFB28 and keep one admission per occurrence. Window follows its current predicate. Run measures time from admission and stops on cancellation or expiry. The Daily Window/Run test compares native and WASM scans. A paused host can advance schedule evidence without evaluating control, and an active Run ends at pause.

### 2026-11-12 - Retire GFB10 admission ([#620](https://github.com/callin2/ghostflow-language/issues/620))

The runtime and package verifiers reject bytecode format 10 and its old `control-v9` packages. Recompile the canonical `.ghost.md` with the current compiler. The GFB11 Periodic and DailySlots tests cover the current schedule and settings paths.

### 2026-11-12 - Keep hardware profiles during source replay ([#626](https://github.com/callin2/ghostflow-language/pull/626))

Package verification and source-bound WASM activation pass the host's pinned hardware profiles to the compiler when replaying the original document. The replay still checks the generated bytecode and the required source and manifest evidence.

### 2026-11-12 - Reject rolling limits in hosts that cannot enforce them ([#96](https://github.com/callin2/ghostflow-language/issues/96))

Both public WASM control entry points reject programs with accounting limits before loading the program. An accounting-aware host must check the limit before allowing the output to turn on. The explicit accounting replay path continues to enforce its recorded reservations.

### 2026-11-11 - presence-only capability strategy matching (#156)

Strategy matches may omit the capability type. The compiler resolves the declared
capability type and emits the same activation-time query used by typed matches.
Presence is checked against the installation profile, not changing sensor samples.
The `where` clause compares the matched capability’s kind, name and type at
activation. These comparisons use the existing native and WASM capability query.

### 2026-11-11 - Local date for calendar conditions ([API #271](https://github.com/callin2/farm_studio_api/issues/271))

Ordinary calendar conditions can use an explicit IANA timezone. The native and WASM runtime use date evidence tied to the trusted scan clock. A calendar-only GFB18 control can be signed. Its query sites, timezone and types must match the compiled artifact. The Seoul midnight regression uses the reviewed Korean public-holiday snapshot.

### 2026-11-11 - local weekday conditions in control expressions ([#155](https://github.com/callin2/ghostflow-language/issues/155))

Bug fix for Reference §3.8. `local_day_is(day\`mon..fri\`, timezone: "Asia/Seoul")` now compiles to `Result<Bool, ClockFault>`. The trusted host clock supplies the local date for the scan and the runtime evaluates the weekday mask. Missing or ambiguous dates yield `ClockUnknown`. Existing schedules and named calendars retain their semantics. The new `control-v26` / GFB26 profile requires an updated context runtime. The three-zone regression in `tests/monitoring-plan.test.mjs` checks weekday, weekend and unknown-clock button starts.

### 2026-11-11 - weekday filters for Daily pulses ([#155](https://github.com/callin2/ghostflow-language/issues/155))

Reference §3.8 now executes a Daily pulse with ``on = day`mon..fri``` without a calendar binding. The scheduled local date determines eligibility. The declared seconds and milliseconds and the explicit DST policies still govern the occurrence. `control-v27` and GFB27 use the existing Daily occurrence facts. See `tests/daily-runtime.test.mjs` and `tests/ghostsim-daily.test.mjs`.

### 2026-11-09 - shared source changes and update-scope preflight ([API #258](https://github.com/callin2/farm_studio_api/issues/258))

Browser and Node now share structural comparison for config defaults, config
definitions, control rules, logical I/O and hardware declarations. `ghostdiff.mjs`
is a read-only CLI over that same module. Typed update-scope requests partition
eligible items and their deferred dependencies before authoring, then check actual
candidates against approved targets. These checks do not replace compilation,
import resolution, host metadata admission or installation. Runtime semantics,
GFB and ABI are unchanged. Tests: `source-changes`, `update-request`, `ghostdiff`
and the browser-toolchain shared-export/portable-graph checks.

### 2026-11-07 - finite monitoring plans with external cancellation ([#622](https://github.com/callin2/ghostflow-language/issues/622), [Device #329](https://github.com/callin2/farm-device/issues/329))

Bug fix: an external stop wrapper previously hid an otherwise recognized finite
timed sequence. `phase' = if stop_pressed then Idle else case phase { ... }` now
retains `configured-timed-output` and `sequence` metadata when cancellation uses
only Bool inputs, recovery, immutable aliases and pure Bool expressions, and
resets to the sequence's unique waiting boundary. State, time, settings and
unproven reset guards remain unsupported. Waiting and held start inputs do not
create repeating-cycle forecasts. Duration stages retain live setting names.
The state/timer rules in Reference §2.8, GFB bytes, execution and ABI are unchanged;
recompilation adds only descriptive manifest metadata. Regression evidence is in
`tests/monitoring-plan.test.mjs`, including unchanged bytecode and portable replay.

### 2026-11-05 - finite timed sequence forecasts ([#622](https://github.com/callin2/ghostflow-language/issues/622))

Monitoring plans now describe bounded, non-repeating enum sequences controlled by
Duration settings. For example, `Idle -> First -> Second -> Rest -> Idle` exposes
the three timed stages as `sequence`, while existing configured timed outputs and
repeating `cycle` metadata keep their meanings. Unsupported transitions omit the
sequence. JavaScript and native package verification admit only bounded declared
stages and reject a pattern containing both `cycle` and `sequence`. GFB and
execution semantics are unchanged. See `tests/monitoring-plan.test.mjs`.

### 2026-11-04 - descriptive monitoring plans ([#622](https://github.com/callin2/ghostflow-language/issues/622))

The compiler emits optional `GhostFlow/monitoring-plan-v1` metadata for a directly
connected Bool output whose state starts on a required schedule due conjunct and
stops at a fixed elapsed-timer duration. At most 32 proven relations are described;
unsupported expressions omit the relation. This metadata does not change GFB or
execution semantics. JavaScript package verification replays canonical source to
check the plan; native package verification checks its bounded schema and declared
output/timer/state/schedule references. Device owns observed history and conditional
forecasts; a schedule estimate is not evidence that an output was applied.
The JavaScript runtime consumers accept this monitoring metadata in both legacy and framed manifest validation.

### 2026-11-02 - bound Bool host quality inputs ([#618](https://github.com/callin2/ghostflow-language/issues/618))

`BoundResourceControlRuntime.step({ nowMs, inputs, samples })` accepts explicit
Bool quality observations for the finite shared-resource profile. It uses the
same WASM conditioners and declared quality rails as `ControlRuntime`. Missing
or faulted mode observations remain unknown; a rejected native scan rolls back
conditioner state and retains its scan ID for a corrected retry. Malformed
packets are rejected before dispatch. An instance cannot mix host `step` calls
and native `scan` frames. Existing raw-frame execution stays available and no
physical I/O is performed. This fixes browser host integration of the existing
input-quality source contract; it does not change control policy semantics.

### 2026-10-29 - retain settings across compatible binding replacement ([#295](https://github.com/callin2/ghostflow-language/issues/295), [#590](https://github.com/callin2/ghostflow-language/issues/590))

InstalledControlHost restores its owned settings checkpoint when it accepts a
compatible sensor binding replacement. The new run retains ordinary Result
values, faults, revision and history. Run overlays return before the first new-run
decision; Until overlays retain their deadlines. Control state, timers and sensor
observations start fresh. Failed replacement preserves the old owner, and composed
scans cannot race checkpoint capture. See `tests/reference-change-lifecycle.test.mjs`.

### 2026-10-29 - installed composed execution ([#290](https://github.com/callin2/ghostflow-language/issues/290), [#302](https://github.com/callin2/ghostflow-language/issues/302))

InstalledControlHost admits the bounded direct-port `control-v10` composition
profile and owns its settings runtime. Same-scan output explanations bind actual
effective settings and admitted instance endpoints. Instance sensor contracts
are checked against their root acquisition endpoint. Rejected replacements
preserve the whole owner; accepted replacements start a fresh run. Config/timer
expression explanations remain unavailable and physical suitability remains
unknown. The specified REF-06-002 isolation case has native/WASM and installed-host
evidence. REF-06-016 checks both instances' explanations against their source nodes,
positions, revisions, settings and distinct endpoints. The broader section 6.7
requested-to-safe constraint explanation chain remains incomplete.
Runtime dispatch failure invalidates current explanation availability while
preserving historical completions. Preflight rejection retains the current proof.
See `docs/INSTALLED-SENSOR-BINDING.md` and `tests/installed-composition.test.mjs`.

### 2026-10-29 - restore exact interaction provenance ([#287](https://github.com/callin2/ghostflow-language/issues/287), [#590](https://github.com/callin2/ghostflow-language/issues/590))

Interaction Schema restoration now checks persisted source nodes and intent
metadata against a fresh canonical compilation before verifying the schema.
Previously, unchanged source and GFB bytes could accept an invented anchor such
as `GF-ABSENT-FROM-SOURCE` when the caller changed the metadata, schema and alarm
descriptor together. Valid schema versions and source identities are preserved.
Standalone, composed and alarm regressions cover the rejection in
`tests/interaction-emission.test.mjs`, `tests/composed-interaction.test.mjs` and
`tests/alarm-observation.test.mjs`. Settings restore tests retain 0.3 and 0.4
contracts in `tests/settings-default-provenance.test.mjs`.
Canonical replay also restores admitted compact-profile source without requesting
the external profile closure again. For example, a persisted `profile:
example-board@1` program retains its exact source digest, node spans and 0.3 or
0.4 schema. Ordinary compilation still validates profile digests and bindings.
The replay reconstructs program provenance and does not validate an installation.

### 2026-10-29 - scan-owned alarm lifecycle ([#287](https://github.com/callin2/ghostflow-language/issues/287))

A source-validated external descriptor can now map an authored Bool state to an
alarm in the scalar scan profile. Rust records raised/cleared episodes and the
current condition before export, so a consumer querying after false→true→false
still receives both transitions. Alarm v1 adds bounded retention with explicit
gaps and binding/run/stream cursors; failed scans and queries do not advance it.
Original GFB bytes and v0 snapshots are unchanged. The combined command stream
remains a separate design. Native/WASM full-record parity and rejection coverage
are in `tests/alarm-observation.test.mjs`; scope and schemas are in
[the alarm v1 contract](contracts/alarm-v1/README.md).

### 2026-10-29 - source-bound continuous Percent arbitration ([#249](https://github.com/callin2/ghostflow-language/issues/249), [#590](https://github.com/callin2/ghostflow-language/issues/590))

Reference §4.9 now defines named Percent requests and ceilings in an in-control
`resource_policy`. `select = max` chooses 70% from 70% and 40%; a known 20%
ceiling produces final 20%. Rust owns the complete decision before scan commit.
Faults retain their reason and use authored `safe`, still clamped by known
ceilings. Separate writers and objective/PID composition reject. This adds
GFB25 and typed GFRB2/GFRS2 binding packets; GFB17 Bool bytes and pointer/length
exports remain unchanged. Old runtimes reject the new profile. Native/WASM
whole-decision parity, ties, fault fallback, binding rejection, and failed-scan
atomicity are covered by `tests/continuous-resource-control.test.mjs`.

### 2026-10-29 - composed runtime observation ([#290](https://github.com/callin2/ghostflow-language/issues/290), [#302](https://github.com/callin2/ghostflow-language/issues/302))

Explicit Interaction emission now supports imported states, timers and settings
through schema 0.5 and snapshot 0.3. For example, `east` and `west` each retain
their own `setting.duration`, original source span and qualified intent anchor.
TemporarySettingsHost publishes its accepted scan and effective settings without
an extra tick. Failed observation after dispatch preserves the accepted control
step. Standalone contract shapes and control evaluation are unchanged. Canonical
replay, actual framed/legacy host observations, nested instances and the versioned
corpus are covered by `tests/composed-interaction.test.mjs`. Installation/binding
ownership and composed output explanations remain separate work.

### 2026-10-29 - scan-owned output stage accounting ([#211](https://github.com/callin2/ghostflow-language/issues/211))

Durable `on_time` observation accounts now accept requested, safe, and confirmed
stages for explicitly bound BoolActuator resources. The Rust scan owner records
requested and safe intervals and their coverage. A blocked 20s request reads
requested 20s, safe 0s, and confirmed Unknown without feedback. Previously these
declarations were rejected at executable compilation. Source, output, stage and
run identities bind durable snapshots; a fresh run never extends a pre-restart
interval. Missing coverage, pending persistence and exhausted capacity remain
Unknown. This profile rejects admission limits and mixed event accounts. Applied
receipt accounting is unchanged. Native and WASM regression evidence is in
`tests/stage-accounting-control.test.mjs`; Reference §3.4 and §4.7 retain separate
physical evidence requirements.

### 2026-10-29 - imported intent provenance ([#290](https://github.com/callin2/ghostflow-language/issues/290), [#302](https://github.com/callin2/ghostflow-language/issues/302))

Pinned imports now retain intent in separate authored instance scopes. Equal
anchor IDs in different definitions or instances do not merge. Metadata keeps
original source locations, definition revision/digest, node IDs, and the exact
source-closure digest. Imported assumptions retain their original confirmation
and origin. Canonical artifact and package replay reject forged provenance.
Standalone artifacts remain unchanged. Ordinary compilation and execution work;
Interaction v0 projection explicitly rejects imported intent it cannot represent.
Installed snapshot/binding and public descriptor joins remain separate work.

### 2026-10-29 - atomic installed strategy profiles ([#243](https://github.com/callin2/ghostflow-language/issues/243))

InstalledControlHost now activates source-verified strategies with capabilities
from validated sensor bindings and Bool outputs. A Stale sample remains a Result
inside the selected strategy. An incompatible candidate profile rejects without
changing the active profile, run, conditioner, or Program state. A compatible
candidate publishes a fresh run between completed steps. Optional sensor absence
and physical Driver installation remain outside this bounded host contract.

### 2026-10-29 — active Station session ON time ([#208](https://github.com/callin2/ghostflow-language/issues/208))

The bounded Station adapter now exposes its existing applied pump ON total
through `session_actual_on_ms` in Rust and `sessionActualOnMs` in WASM.
Previously only the daily total settled at finish was public. Reading a matching
active session preserves its total across OFF gaps without advancing time.
A 10s ON, 10s OFF, 20s ON trace reads 30,000ms at time 40,000ms; daily settlement remains
at durable finish. Unknown, mismatched, finished, and restored sessions reject.
The ABI adds a status-returning getter with an exact u64 output; the updated
wrapper requires that export. Native and WASM tests cover these boundaries and
BigInt precision. Reference §3.4's generic job and other time meanings remain
separate. No language syntax, artifact format, or Device firmware changes.

### 2026-10-28 — natural-event weekday admission ([#224](https://github.com/callin2/ghostflow-language/issues/224))

Solar and Tide schedules now execute `on = day` weekday filters against the
scheduled local date after offset or chosen fallback, while retaining the
provider's source date. A false day is terminal `DayIneligible` without a
missed pulse. Missing or contradictory date facts reject the scan; unavailable
IANA conversion remains Unknown without later pulse catch-up. GFB24/control-v24
is a distinct fail-closed profile for filtered natural schedules. Native/WASM
tests cover midnight, restart, date-fact rejection, and unknown conversion.
This is compiler/runtime evidence, not Device or physical acceptance.

### 2026-10-28 — one-shot At Window execution ([#153](https://github.com/callin2/ghostflow-language/issues/153), [#215](https://github.com/callin2/ghostflow-language/issues/215), [#219](https://github.com/callin2/ghostflow-language/issues/219))

Reference §3.5 `At` now executes a positive constant `window(Duration)` with
`.due`, `.open` and `.missed`. Previously Window remained a design-only basis.
An 08:00 `window(5min)` admits once on the first eligible accepted scan before
08:05. `.open` reports the current trusted interval and predicate level, even
when an observation gap terminally missed admission; `.due` never rearms that
occurrence. Rejected scans roll back the clock and terminal ledger, and restored
checkpoints preserve deduplication across reboot. GFB23/control-v23 keep this
profile distinct from Pulse and fail closed in older runtimes. Native/WASM
Reference traces cover late predicate, observation gap, half-open end, and
restart. This change does not claim Device or physical acceptance.

### 2026-10-28 — continuous timers in context profiles ([#47](https://github.com/callin2/ghostflow-language/issues/47))

Bug fix for Reference §3.3. A control containing a config and
`timer on_age = continuous_true(running);` now activates through `ControlRuntime`.
Previously the compiler emitted this supported timer descriptor, but the context
manifest validator rejected its `mode` field. Context and scalar profiles now
share the existing timer descriptor validation. Elapsed timers still require
their state, and unknown modes or mixed descriptor shapes reject. Native/WASM
regressions compare state age and continuous time for a 10s ON, 10s OFF, 20s ON
trace. GFB encoding, timer semantics, and Device firmware remain unchanged.

### 2026-10-27 — checked dynamic Percent arithmetic ([#591](https://github.com/callin2/ghostflow-language/issues/591))

Bug fix for Reference §2.1: dynamic Percent results now preserve the declared
`0..100` domain. Previously, `state p: Percent = 90%;` followed by
`output x: Percent; x <- p + 20%;` produced `110` without an error. The evaluated
addition now rejects the tick with `percent-out-of-range` before committing state
or outputs. This makes the dynamic error policy explicit. Fractional values,
lazy branches and Number-valued Percent ratios retain their meaning. Intermediate
expressions and inlined functions receive the same check.

Guarded artifacts add opcode `60` and declare the `percent-range-v1` runtime
feature. Existing GFB layouts remain unchanged. Older cores reject the unknown
instruction before activation; consumers need the updated portable core to execute
these artifacts. Native/WASM regression cases cover the range, failed-tick retry,
branch selection and malformed bytecode. Device firmware is not updated here.

### 2026-10-24 — explicit compact profile providers ([#584](https://github.com/callin2/ghostflow-language/issues/584))

Compact `bindings` now accepts `software:<same logical name>` for dimensionless
Bool/Number quality-bearing sensors or existing scalar inputs,
`host:scan-delta-ms` for a dimensionless Number sensor/scalar input, and
`observation:<same logical name>` for Bool outputs. Previously these selectors
failed as malformed physical channels. Physical binding records and executable
body bytes remain unchanged. Missing, mistyped, mismatched, duplicate, and
physical-to-scalar bindings fail with canonical source diagnostics. This is a
static profile contract; Device Number producer/package adoption and physical
acceptance remain separate. For example, `modeA: software:modeA`,
`dtMs: host:scan-delta-ms`, and `faultA: observation:faultA` now resolve in the
same compact map. Public Node/browser two-valve and negative binding regressions
cover the rule.

### 2026-10-22 — explain Celsius measurement types ([#537](https://github.com/callin2/ghostflow-language/issues/537))

Compiler diagnostics now explain that an undeclared `Celsius` measurement type
uses `Temperature` with unit-bearing values such as `30°C` (Reference §2.9).
Previously the error only named the unknown type. Node/browser diagnostics and
human/JSON/TOON CLI output link the existing quantity-to-type lookup. The error
code, original span and failure exit remain; no alias or automatic conversion is
introduced. User-defined `Celsius` enums and valid-program bytes are preserved.
Regressions cover the repair, CLI propagation and unchanged artifact files.

### 2026-10-22 — execute local constraint groups through the public WASM host ([#558](https://github.com/callin2/ghostflow-language/issues/558))

Bug fix restoring Reference §4.8: the scalar/sensor `ControlRuntime` host now
accepts the compiler's `localConstraints` source metadata. Previously a valid
`constraints Safety { require at safe_output pump => valve; }` compiled but
failed host admission with an unknown-key error. Bounded group, rule, source and
Bool-output validation preserves strict rejection of unsupported metadata.
The existing GFB rules still compute requested/safe outputs and violation traces;
no language profile, bytecode format or WASM ABI changes. Public legacy/framed
host regressions cover implication, require-any, mutex, recovery and malformed
metadata. This is virtual execution evidence, not physical output verification.

### 2026-10-20 — typed output observations ([#578](https://github.com/callin2/ghostflow-language/issues/578))

Reference §4.7 now exposes `output_status`, `output_health`, `output_completion`
and `output_fault` for declared Bool outputs. Previously source could not consume
renderer lifecycle evidence. For example, `output_fault(pump) == OutputTimeout`
can latch a source state; existing state transitions choose manual or automatic
recovery. Pending adds no fault, health is independent of request status, and
completion distinguishes host write, device ACK and readback. Trusted observations
are bound to run/output/request identity; stale receipts and private-rail overrides
reject. The scalar/sensor profile uses control-v22 with unchanged scalar GFB encoding;
incompatible context profiles and unsupported hosts reject. Existing manifests
are unchanged. Compiler, tracker, host and signed-package regressions cover
pending, completion, faults, independent outputs, reset and tampering.

### 2026-10-20 — require request identity for terminal output observations ([#578](https://github.com/callin2/ghostflow-language/issues/578))

Bug fix: `OutputFailed` and `OutputUnknown` now require a nonzero ID for an
actually dispatched request in both the portable tracker and reference host.
Before, a requestless `requestId = 0, status = OutputUnknown` could be accepted
as a terminal lifecycle result. Startup may still report `requestId = 0,
status = OutputInitial` with faulted health. Terminal observations retain any
nonzero partial completion evidence. Providers that sent requestless terminal
status must report the startup state or bind the result to its request. Rust and
JavaScript regressions cover both terminal states, faulted startup and partial
completion.

### 2026-10-20 — validation without runtime activation ([#572](https://github.com/callin2/ghostflow-language/issues/572))

The framed validation-only entry now checks loaded bytecode and capability
selection without activating the runtime. Valid GFB21 and GFB22 context packages
can be verified before provider bindings or restart initialization exist. Previously
validation called activation, rejecting unbound schedules and mutating selected
runtime state. Missing, mismatched and ambiguous capabilities still reject;
execution activation still requires every original runtime binding and lifecycle guard.

### 2026-10-20 — explicit legacy Bool admission ([#572](https://github.com/callin2/ghostflow-language/issues/572))

Standalone legacy required Bool controls can create reviewed new source revisions
that preserve raw use sites and reject invalid frames before execution. Source-bound
metadata and an appended reserved state bind the current raw lowering. Both reference
host paths and signed packages enforce the contract; unsupported physical targets
reject. Ordinary input remains Result. No fault default, old compiler fallback,
new GFB format, WASM ABI or physical runtime change is introduced.

### 2026-10-19 — skipped repeated civil Range facts ([#541](https://github.com/callin2/ghostflow-language/issues/541))

An immutable IANA Range now accepts a host's null, fold-zero marker for
`dst_repeated = skip` even with `dst_missing = next_valid`. Previously that
valid combination rejected the scan. Null markers still require an authored
skip policy and fold zero, create no interval, and cannot substitute selected
folds. Native/WASM/ghostsim regressions cover both skip policies and invalid
markers. GFB21 Range and GFB22 lifecycle allocations remain unchanged.

### 2026-10-17 — compact profile front matter ([#555](https://github.com/callin2/ghostflow-language/issues/555))

The public compile API accepts `profile`, optional `devices`, and flat `bindings`
with a caller-supplied `hardwareProfiles` closure. Board/driver defaults replace
repeated customer hardware details. Fixed profile inheritance, generic typed
parameter overrides, explicit default connections, transport/protocol/settings,
shared-resource address conflicts and typed channel bindings are checked with
canonical source locations. Missing profiles are errors, never implicit hardware
defaults. Node/browser API checks preserve source and executable bytes. The
[purpose-led design](docs/PROFILE-FRONT-MATTER.en.md) distinguishes this Language
slice from pending real profile publication, CLI/package integration and MCU bus
sharing. This does not change the runtime ABI or claim new device acceptance.

### 2026-10-16 — reusable hardware front matter ([#555](https://github.com/callin2/ghostflow-language/issues/555))

Reference 1.1 now reserves YAML `hardware` in canonical documents. Previously
ignored hardware declarations now produce an exact-source-bound plan for pinned
profiles/modules, generic bus/instance configuration and input/output bindings.
For example `current: { instance: power, channel: current }` selects a driver
independently of the Number type; output renderers use the same role-aware model.
Malformed or ambiguous hardware YAML and invalid references fail with canonical
locations. Ordinary front matter and GFB/runtime/package formats remain unchanged.
Provider schemas and deployment admission remain Device responsibilities; hardware
import composition is explicitly unsupported. `tests/hardware-frontmatter.test.mjs`
covers identities, nested parameters, roles, invalid declarations and compiler parity.

### 2026-10-16 — actionable default intent-link warnings ([#553](https://github.com/callin2/ghostflow-language/issues/553))

Bug fix: the compiler, CLI, and package creation now report intent-link coverage
warnings with original locations and actionable examples. `GF_INTENT_LINK_MISSING`
covers unlinked top-level connection/next/require/mutex/let/function/signal/
schedule/timer statements. `GF_INTENT_LINK_COVERAGE_UNSUPPORTED` identifies
top-level adapt/objective/account/constraint/adapt-setting/degraded owners and
nested connection/connect/next/require/mutex statements that have no supported
link target; their hints say the example is not an immediate repair. Declarations
do not cover later behavior, and warnings do not infer transitive semantics or
confirm intent. Unconfirmed assumptions remain unconfirmed. Warnings are capped
at 20 with explicit truncation metadata, and instantiated imported definitions
are reported at their source statements. Existing error behavior, executable
output, GFB bytes and runtime behavior stay unchanged. Regression coverage is in
`tests/intent-link-diagnostics.test.mjs` and the CLI/package regression tests.

### 2026-10-14 — signed immutable IANA Range admission ([#541](https://github.com/callin2/ghostflow-language/issues/541))

Portable signing previously rejected the executable GFB21 profile. It now admits
immutable IANA Range21/control-v21/context-scan-abi-v5 and lifecycle22 with that
inner profile. For example, the Asia/Seoul22:00/7h Range can retain `restart_event`
in one signed package. Existing profiles and GFB11 scalar-config/Periodic limits
remain. JS full owner replay and Rust descriptor/predicate-byte comparison reject
freshly re-signed manifest or header substitutions without changing predicate
execution. `tests/civil-range-package.test.mjs` and the native signed-fixture test
cover branches, integers, conversions and Result predicates. This adds package
admission; no VM semantics, historical hashes, release or physical claim changes.

### 2026-10-14 — reconcile lifecycle and immutable IANA Range framing ([#536](https://github.com/callin2/ghostflow-language/pull/536), [#541](https://github.com/callin2/ghostflow-language/issues/541))

Both source features remain supported: immutable IANA Range keeps GFB21 and
restart lifecycle wraps unchanged inner bytes with GFB22. For example, a
`restart_event` program with an Asia/Seoul immutable Range retains both contracts.
The historical lifecycle19 release and unpublished lifecycle21 candidate are
rejected without sniffing or translation; recompile reviewed source with the
combined owner candidate and coordinate consumer pins. Existing Range19/20 and
reserved restart input semantics remain intact. Native/WASM regression coverage
checks valid combined execution and malformed/colliding framing rejection.
This source integration does not publish artifacts, deploy services or verify
physical outputs. See Reference 5.2, Bytecode and Scan frame WASM.

### 2026-10-12 — typed lesson scenario observations ([#541](https://github.com/callin2/ghostflow-language/issues/541))

Lesson bundle v1 frames now accept optional `samples` using the existing runtime
shape: `{ epoch, id, timestampMs, quality, value }`. Previously lesson scenarios
could carry only raw `inputs`, so canonical acquisition Results could not express
sample identity or faults. `compileLessonBundle` now checks frame bindings against
the compiled manifest and rejects sensor names in `inputs`. Missing samples stay
missing; no identity, quality or healthy value is synthesized. Authored source
continues to own fault responses. Migrating lessons must use a new source revision,
explicit observations and a supporting language pin. Compiler, GFB, core and WASM
are unchanged. See `docs/LESSON-BUNDLE.md`; `tests/lesson-samples.test.mjs` checks
schema/integrity boundaries and real WASM fault recovery/fresh-session replay.

### 2026-10-11 — immutable IANA DailySlots Range ([#541](https://github.com/callin2/ghostflow-language/issues/541))

Reference 3.5 now permits immutable non-UTC `DailySlots<15min>` with a fixed
elapsed Range. Previously these executable ranges were rejected. For example,
`timezone = "Asia/Seoul"; selected = [22:00]; basis = range(7h);` runs through
05:00 the next day; a separate `[05:00]` / `range(17h)` defines daytime.
GFB21 / `civil-range` tag 19 / control-v21 identifies the bounded profile;
existing UTC profiles and civil occurrence row fields remain unchanged. Older
loaders reject the new profile. It does not add non-UTC Daily/config Range or
a generic DST local-end-time operator.

Hosts supply rolling coverage and prior-day occurrences. Rust validates declared
slots, folds/gaps, identity and revision consistency, coverage and actual
non-overlap, then executes the existing RangeEngine. Initially omitted IANA
occurrences remain a host tzdb completeness responsibility. Late admission uses
only the remaining half-open interval; admitted deadlines survive wall correction
and trust loss, and restored consumed identities never resume an admitted timer.
Focused conformance: `tests/civil-range-runtime.test.mjs`. The canonical
`tests/fixtures/issue541-seoul-traffic.ghost.md` fixture uses daytime red 60s,
green 20s, yellow 3s and nighttime yellow with a full one-second cycle (500ms
ON / 500ms OFF), with red/green OFF. This is compiled simulation evidence,
not public-road or physical-device validation.

### 2026-10-06 — actionable intent provenance diagnostics ([#537](https://github.com/callin2/ghostflow-language/issues/537))

Bug fix for the intent-link contract in Reference 1.2: schema requests for
unlinked `state hot: Bool = false;` previously failed with only a terse message.
They now locate the authored declaration and explain the Markdown anchor and
adjacent code link, retaining source/document/revision identity. The repair hint
uses an explicitly unconfirmed AI assumption (`relation=assumes`) for author
review, never invented confirmed intent or automatic edits. State/timer/operator
config repairs compile with unchanged executable bytes in Node and browser
regressions. Existing provenance rejection and schema identity checks remain.
No syntax, GFB/ABI, runtime or release-policy change is introduced.

### 2026-10-06 — Boolean requested-output explanation ([#283](https://github.com/callin2/ghostflow-language/issues/283))

Add the bounded evaluated-path observation slice of Reference 5.3. Opt-in Rust
VM instruction witnesses and an artifact-bound compiler sidecar now explain
supported requested Bool expressions from one completed scan. For
`pump <- gate && (1.0 / divisor > 0.0)` with false gate and zero divisor, the
false left result supports OFF; the skipped right has no actual value or support.
Support is scoped to parent/output occurrences in a shared DAG. Existing GFB
bytes and execution behavior stay unchanged. Failed scans cannot produce new
completed proofs; source/module/run/scan/time joins retain stale distinctions.
`tests/explanation-path.test.mjs` verifies actual native/WASM parity and rejection
boundaries. Timer/schedule/composition/safety/Result/transition proofs remain
explicit unsupported scope; this does not complete issue88 or verify hardware.

### 2026-10-05 — reserved lifecycle input integration ([#531](https://github.com/callin2/ghostflow-language/issues/531))

The exact `restart_reason: RestartReason` and `restart_event: Bool` declarations
remain runtime-owned scalar ports while ordinary external `input` uses typed
Result acquisition (Reference 1/2/5). Optional markers and conditioning blocks
are forbidden on these reserved ports. The reason remains fixed; the event clears
only after a committed scan. No source syntax or automatic fault policy is added.
Bug fix: the local candidate uses provisional GFB21 framing instead of interpreting
every GFB19 as a lifecycle envelope. GFB19 live Range start and GFB20 TimeSlots
Range bytes retain their meaning. The published lifecycle prerelease
`ghostflow-runtime-99ca1a3` is preserved; its colliding GFB19 wrapper is rejected
by this combined loader. Migration requires explicit source recompilation and
owner allocation/consumer coordination before adoption. Package base admission
stays narrow. Example: `restart_event` still directly reads Bool, while
`input start: Bool;` requires `start |> recover(false)`. Regression coverage
checks reserved declarations, native/WASM wrapper rejection and Range parity.
All framed activation paths now transfer restart initialization into ScanDriver;
context, schedule and temporal activation previously left it uninitialized.
The combined lifecycle/live-Range regression checks event consumption after commit.

### 2026-10-05 — canonical quality input ([#531](https://github.com/callin2/ghostflow-language/issues/531))

External `input` declarations now inherit the existing sensor Result, conditioning
and optional capability rules (Reference 1/4). `input request: Bool;` requires
explicit handling such as `request |> recover(true)`; healthy false is still
false. The former `sensor` declaration is rejected with a new-revision migration
diagnostic. Preserve saved source/history and review former plain input fault
policies. Existing Bool/Number/quantity wire descriptors, GFB formats and WASM
ABI remain unchanged. Int and the existing Duration/Date/TimeOfDay/DateTime
scalar domains now have the same typed quality contract without rounding; invalid
numeric observations become Invalid and exact payloads retain the identity filter. Canonical input regressions cover
plain/framed WASM, quality, conditioning and bytecode parity. Optional Int
capabilities retain the existing Int tag, so installed inputs select the present
strategy independently of quality. Host admission rejects numeric Bool ranges;
source replay binds complete signed quality descriptors to canonical input
conditioning rather than accepting a separately signed metadata substitution.
Native package admission validates typed acquisition domains and generated sample
identity independently; it does not recompile the canonical source.

The At-only schedule profile also accepts these typed quality inputs. Its former
sensor-category prohibition would otherwise reject the canonical replacement for
an already supported external scheduling condition. Explicit `allow |> recover(false)`
inhibits a missing condition; At clock/recovery rules, GFB14 and the context ABI
remain unchanged. At contract, native/WASM parity and fault regressions cover this fix.
Bool `valid` ranges now reject during compilation, matching host/native admission;
previously boolean bounds could emit a manifest that no host could instantiate.

Current curriculum, tutorial, book and test fixtures now use explicit Result
handling in new source revisions, with original bytes and historical replay
identities retained. Producer quality is distinct from physical button diagnosis;
there is no universal restart or START-button requirement. Public declaration
diagnostics say input while the existing internal sensor category is retained.

Reference software producers now submit a fresh typed observation only when a
value was actually supplied. A clock-only frame creates no Good observation;
startup remains NotReady, and existing freshness rules can yield Stale. Healthy
false and zero remain Good. Simulator, console and live adapters retain the
same canonical source; Ghost Timeline records and replays explicit quality samples
without affecting live sinks or ledgers (Reference 4.2/6.8).
Canonical Bool inputs are recognized by source-bound resource mode validation.
Signed composed packages admit sensor-instance descriptors only after complete
canonical source replay; the historical GFB10 profile rejects that unsupported
field before loading bytecode. No GFB or ABI change is introduced. Software
producer, timeline, package-tampering and resource-binding regressions cover these
contracts.

Internal instance scalar-output connections reuse the existing typed `ok`
constructor to lift evaluated values into the receiving Result contract
(Reference 6.2/6.4). They create no acquisition observations or sample lineage.
The receiving source still handles Results explicitly; source conditioning on
computed ports rejects, and previous-state feedback/cycle restrictions remain.
For example, `connect B.previous <- A.previous;` retains its committed-state
boundary rather than requiring a physical producer. Existing `map(fn)` and
`and_then(fn)` lift pure and Result-returning functions without new runtime HOFs.
Native/WASM state-lag, declaration-order and Result-propagation regressions cover
the change.

Bug fix restoring Reference 4.2 preparation: `recover_after = 3 samples` now
requires three distinct valid new observations at startup, reset and source epoch
change as well as after faults. Previously startup/reset bypassed the threshold.
The third observation is usable once the filter is ready; duplicates and reads
do not advance the count. Faults, stale reception and source reset start a new
sequence. The default one-sample behavior remains. Rust and real plain/framed
WASM regressions preserve unavailable quality, healthy false/zero and explicit
ROP fault propagation. No duration annotation, ABI or application restart rule is
added.

The existing authored `map + debounce(stable_for: 2min) + Result case` pattern
also verifies timed preparation without new syntax: the interval starts at the
first conditioned Good observation and completes only on a fresh Good observation
at/after its deadline. Clock-only scans and duplicates cannot complete it; faults,
staleness and epoch changes reset it. `recover_after = N samples` still means the
Nth usable observation, while discarding N observations requires threshold N+1
within the existing 1..31 bound. Plain/framed/native regressions cover the pattern.

Bound resource mode bindings now map canonical Bool inputs to their generated
value rails and validate the paired OK rails before consuming a permission.
Unavailable mode observations reject atomically, as missing/mistyped mandatory
Bool permissions already did; they never become false/OFF or a new trip policy.
Corrected same-scan retries and the existing source-authored admission, safe
vector and rearming behavior are covered by native/plain/framed regressions.
GFRB/GFRS/GFB17 versions and layouts remain unchanged.

### 2026-10-03 — report retained observation event gaps ([#282](https://github.com/callin2/ghostflow-language/issues/282))

Adds a source-bound reference Host journal that retains explicit events separately from completed snapshots. A consumer at sequence10 receives an explicit missed range11–13 if retention begins at14, with the original event14 and no snapshot-derived synthetic events. Complete publication validates atomically, rejected batches permit same-scan retry, and cursors bind exact source/Program/schema/run identity. REF-05-022 verifies actual native/framed-WASM traces, complete host delivery and fresh replay. This reference API does not change source syntax, Interaction snapshot v0, physical evidence or final execution-environment event transport.

### 2026-10-03 — source-bound instance trace projection ([#291](https://github.com/callin2/ghostflow-language/issues/291))

Adds a production reference adapter for REF-06-003 instance display and trace projection. The adapter verifies exact root source, imported closure text/revisions/digests, bytecode, manifest, source map and trace metadata by recompiling the supplied artifact before activation. Presentation labels must target the actual compiled instance IDs and remain separate metadata; they do not rename instances or author source revisions. Projection now consumes `observeSourceTrace()` results and returns identity-keyed entries from emitted source-map owners and authored symbols without making private VM slot suffixes public meaning. Malformed labels, caller mutation attempts, wrong source/manifest/closure provenance and wrong trace module identities reject before projection. No source grammar, evaluator or Reference semantics change is introduced.

### 2026-10-03 — Program-bound temporary settings ([#279](https://github.com/callin2/ghostflow-language/issues/279))

Adds a reference host for grouped Run/Until operating settings. Temporary values capture the preceding ordinary value, expire or cancel before evaluation, block decisions when lifetime or return validity is unavailable, and restore only with explicit same-Program approval into a fresh run. Invalid ordinary replacement follows aggregate SettingsInvalid. A typed context settings origin (tag 2, temporaryReturn) preserves previously allocated TimeSlots row identities on validated return while ordinary edits retain their deletion and allocation guards. Actor grants and checkpoint approval are trusted host inputs. REF-05-018 compares complete native/WASM outcomes and checkpoint bytes.

### 2026-10-03 — retain signed reusable source closure ([#309](https://github.com/callin2/ghostflow-language/issues/309))

Portable composition packages now retain their exact transitive pinned source closure. Previously signing omitted this provenance and verification tried to lower imports without their documents. Verification now recompiles the signed closure and compares complete bytecode, manifest and source-map identity before target admission; re-signed instance tampering rejects. REF-06-025 covers native/WASM instance isolation and effect-free replay from the verified package. Existing package format and plain-control replay policy remain unchanged.

### 2026-10-03 — complete dependency and ownership rejection context ([#301](https://github.com/callin2/ghostflow-language/issues/301))

Restores Reference §6.6 diagnostic detail. Missing or wrong-revision imports now
name their import alias, affected instances/ports, expected revision/digest and
actual missing or supplied identity. Duplicate suppliers retain both writers
and add affected definition/instance/port, one-supplier expectation, actual count,
pinned evidence and corrective choice. For example, two writers to `pump` are
rejected before activation with both `Relay/east/pump` and `Relay/west/pump`.
Previously the reason and writer names omitted this contract context. Existing
error classes/categories, authored locations, first-failure order and candidate
rejection remain; diagnostic text is more detailed, with no source syntax,
artifact or ABI change. REF-06-015 negative tests and repaired-source complete
native/framed-WASM execution/replay cover the change.


### 2026-10-03 — restore mixed UTC Ranges and private-config snapshots ([#503](https://github.com/callin2/ghostflow-language/pull/503))

Bug fixes restoring Reference §§3.5–3.6 and §5 settings observation behavior.
GFB20 now loads an ordinary UTC `Daily` Range alongside a config-selected
`DailySlots` Range; previously the ordinary schedule prevented activation.
Completed-scan snapshots now accept unexposed `config internal: Bool = true;`
alongside public settings. Every compiled config still requires its exact runtime
identity, source default and emission provenance; only public descriptors are
projected. Existing native/framed-WASM parity and settings-provenance suites
cover mixed activation/execution and private-row tampering. No format/ABI change
or Device/hardware verification is claimed.

### 2026-10-02 — identify both competing output writers ([#300](https://github.com/callin2/ghostflow-language/issues/300))

Composition duplicate-supplier diagnostics now name both authored writer
endpoints, or distinguish a root output expression from an instance connection.
For example, `connect pump <- east.pump` plus `connect pump <- west.pump`
still rejects before activation and now identifies `east.pump` and `west.pump`.
Previously only the shared sink was named. The existing diagnostic category,
canonical second-writer location and rejection behavior are preserved; no
last-writer policy, arbitration or artifact/ABI change is introduced. Exact
Reference §6.5 tests cover either writer/declaration order, mixed expression
conflicts and distinct-channel native/framed-WASM complete outcome parity.

### 2026-10-02 — diagnose transitive import cycles at the closing edge ([#298](https://github.com/callin2/ghostflow-language/issues/298))

The compiler now reports an executable import cycle at its authored back edge
before checking that edge's revision/digest. Previously a circular digest
mismatch masked the structural cycle. For example, pinned `root -> A -> B -> A`
rejects as a cycle at B's import of A. Non-cyclic imports still require every
exact immutable revision and UTF-8 source digest; no resolver, fallback or
artifact format changes. Canonical two-dependency tests verify full persisted
closure replay, tamper rejection, authored missing/floating/mismatched pins and
complete native/framed-WASM execution outcomes. This restores Reference §6.4's
specific cycle rejection; it does not adopt package or deployment policies.

### 2026-10-02 — bind settings observations to source defaults and accepted emissions ([#273](https://github.com/callin2/ghostflow-language/issues/273))

Settings streams now retain each row's accepted emission revision and application
position separately from immutable source identity and global settings revision.
An initial 5-minute Duration remains a non-override after an unrelated Bool edit;
successful equal-valued emissions are later overrides. Current faults expose the
fault without a historical/default effective-value fallback or ready-only override.
New settings Interaction schemas use explicit version 0.4 with source-bound static
defaults, and snapshots use 0.2 with correlated global/row provenance. Legacy 0.3/0.1
settings documents retain their original validation and digest; non-settings are
unchanged. Context checkpoint version 4 persists metadata and rejects inconsistent
initial values, allocator/history, latest revision and atomic positions before
owner mutation. Actual canonical native/framed-WASM tests compare full outcomes,
settings and checkpoints, including permission/VM rollback and checksum-repaired
semantic corruption. No executable descriptor binding, publishing identities,
Device adoption or hardware verification is claimed.

### 2026-10-02 — report missing what-if replay inputs ([#304](https://github.com/callin2/ghostflow-language/issues/304))

The bounded reference host now executes actual source-bound ghost branches for
plain controls from an event-sourced recorded-prefix checkpoint. Each future
frame requires complete recorded inputs and sensor samples; missing records
produce a report before branch execution. Explicit virtual inputs must carry
synthetic provenance, including fault samples. Fresh disposable runtimes preserve
the original recording and live continuation. Canonical native/WASM tests compare
full VM traces, state and requested/safe outputs. This profile compares the same
Program and uses virtual bindings; foreign memory checkpoints, settings/schedules,
Device execution and environmental models remain outside its scope.

### 2026-10-02 — atomic keyed TimeSlots Range overlap validation ([#267](https://github.com/callin2/ghostflow-language/issues/267))

Reference §§3.5–3.6 now execute UTC `DailySlots<G>` selected by `TimeSlots<G,N>`
with fixed positive Duration on a whole-minute grid dividing the day, using
GFB20/control-v20. Previously this keyed Range form was rejected. A live proposal
from 08:00 `range(20min)` to `[08:00, 08:15]` rejects the entire settings/scan
transaction; `[08:00, 08:20]` touches and succeeds. Preflight also protects an
admitted removed key. Retimes retain occurrence identity, removed keys retain
admitted work, and additions/re-additions use fresh keys and trusted addition
baselines. Changed keys reject atomically without trusted wall time. Empty lists
are valid; accepted faults preserve historical keys without deriving a new plan.
GFRG4 persists keyed settings, allocator, baselines and consumed history and
validates them on restore without resuming timers. Older consumers reject the
new format; GFRG1/2/3 remain separate. REF-03-078 tests compare actual native/WASM
traces, complete checkpoints and rollback, including the original static-slots
live Duration overlap case. Non-UTC/DST, calendar, combined live TimeSlots plus
Duration and Run cancellation policy remain outside this profile.

### 2026-10-02 — block unacknowledged accounting admission ([#269](https://github.com/callin2/ghostflow-language/issues/269))

Bug fix restoring Reference §3.10 `on_unknown = block`: rolling reservation
admission now rejects a ledger whose current revision lacks durable
acknowledgement before any reservation, revision or persistence mutation.
Previously `initializeEmpty` with a failed write produced Unknown reads but a
5s reservation could still be inserted. Missing/corrupt ledgers remain blocked;
pending exact retries also block until explicit `persistPending` recovery, then
known duplicates remain idempotent. REF-03-080 compares the same canonical
count-fault-to-false program and source-derived protective policy over actual
native/WASM ABI traces, complete ledgers and admission outcomes. This is
source-bound reference-host admission, not automatic VM/resource or physical
binding. No source grammar or serialized ABI format changes.

### 2026-10-02 — live scalar Range start retimes active occurrence ([#266](https://github.com/callin2/ghostflow-language/issues/266))

Reference §3.5 now accepts a `TimeOfDay` config as the scalar `Daily.at` source for the bounded executable UTC Daily Range profile with fixed Duration. A successful atomic live settings event recomputes the already admitted occurrence from the original local date and the new effective start while retaining the same occurrence ID and due ledger: 08:00 `range(10min)` admitted at 08:04, edited at 08:07 to 08:08, pauses immediately, resumes at 08:08 and ends at 08:18; editing to 08:02 ends at 08:12. The GFB19 encoding carries the start config id; unsupported calendar, non-UTC, multi-slot, Periodic and combined live start+Duration profiles reject instead of falling back to static metadata. Checkpoints persist and verify the accepted scalar start setting and consumed history but never resume an active timer. REF-03-077 is covered by native/WASM framed parity tests.

### 2026-10-02 — live Range Duration setting retimes active occurrence ([#265](https://github.com/callin2/ghostflow-language/issues/265))

Reference §3.5 `range(duration)` now accepts a `Duration` config for executable UTC Daily/DailySlots GFB12 Range without a work calendar. A successful atomic live settings event recomputes the active occurrence from the frozen planned start: 08:00 admitted at 08:04 with 10min, then edited at 08:07 to 12min, remains the same occurrence and ends at 08:12; editing to 5min ends it at the event position. No new due pulse or occurrence ID is emitted, and the accepted duration is persisted in the GFRGv2 checkpoint so the next occurrence uses the live value after restore. Invalid typed values become the existing settings-fault decision without changing the accepted duration. REF-03-076 covers native/WASM trace and checkpoint parity. The GFB12 encoding uses a zero duration sentinel followed by the existing config id; older GFB12 consumers reject this new encoded form.

Live Range configs require a positive minimum Duration at compilation, matching
the runtime loader. Unsupported calendar binding and overlap-changing live
proposals reject explicitly; rejected envelopes leave the settings revision and
complete context checkpoint unchanged. Retime also works while clock trust is
unknown or wall correction crosses a date, using the admitted frozen origin.

### 2026-10-02 — incomplete durable event counts ([#268](https://github.com/callin2/ghostflow-language/issues/268))

The WASM accounting adapter now returns `LedgerIncomplete` when a known ledger's
latest revision lacks durable acknowledgement. Previously it retained
`LedgerMissing` from initialization after an event's persistence failed. Missing
and corrupt ledgers retain their distinct faults; successful acknowledgement
recovers the exact count. REF-03-079 compares actual native/WASM control traces
and serialized ledgers. A private production conversion boundary test checks
`CountOverflow` without allocating billions of event records.

### 2026-10-02 — durable rolling budget explanation ([#260](https://github.com/callin2/ghostflow-language/issues/260))

Reference §4.15 now has a source-bound reference host query over the real Rust
ledger, including durable revision, budget denial and earliest conditional
release. Overlapping [0,20s]/[10s,30s] intervals with a 60s window, 30s limit and
5s proposal reject at 64.999s and admit at 65s, independently of OFF animation.
REF-04-066 checks restore/activation and unacknowledged persistence. Bindings
copy and freeze source limits, fixing a bug that violated checked-source policy:
previously changing the public limit to 99s admitted an unauthorized reservation;
now that mutation throws and a mismatched reservation rejects. The before/after
probe and immutable-binding regressions verify the restored contract.
Rebuild WASM for the additive query export; GFB/snapshot formats are unchanged.
See [the host contract](docs/ROLLING-BUDGET-EXPLANATION.md) for trusted evidence,
local revision and integration limits.

### 2026-10-02 — bounded adaptation admission bug fix ([#258](https://github.com/callin2/ghostflow-language/issues/258))

Reference §4.14 policy bounds were omitted from compiled descriptors and no
reference host enforced proposal rates. Compilation now checks and carries
typed bounds; the fresh `AdaptationSettingsHost` validates trusted actor authority
and all proposed properties before one existing atomic Rust settings event.
After 20%→30% consumes a 10% hourly budget, a two-property proposal including
30%→25% rejects both without changing values or revision. REF-04-064 checks actual
WASM activation and snapshots, absolute rolling budgets, exact Int/Duration grids
and bounded identity/history admission. GFB/WASM ABI is unchanged; regenerate old
adaptation manifests because bounds are now required. This reference profile
does not provide settings checkpoint recovery or API/Device integration.
### 2026-10-02 — restart lifecycle inputs

Controls can opt into the exact reserved `RestartReason` and `restart_event`
inputs. The compiler records and validates their ordered enum metadata in an
additive GFB19 envelope while preserving the base control profile. Framed native
and WASM hosts must initialize the hardware-confirmed cause and boot-pending bit
before activation. The core injects both values and rejects caller overrides.
The event remains true across rejected scans and clears after the first
successful commit. This supports event-driven recovery only; VM and timer state
are not restored. Generic enum inputs and `on_restart` syntax remain unsupported.

### 2026-10-02 — Station atomic mode-entry binding bug fix ([#250](https://github.com/callin2/ghostflow-language/issues/250))

Reference §4.10 rejects every conflicting same-tick mode entry. The WASM adapter
previously exposed only `enter()`: sequential Manual then Configure could select
Manual from Stopped. `enterBatch([{requestId: 5n, ...claim, mode: 'Manual'},
{requestId: 6n, ...claim, mode: 'Configure'}])` now reaches the existing atomic
Rust contract and rejects both without mutation or deferred entry. Hosts still
dispatch an observed Stop before entry/new work. Existing single-entry exports,
source profiles and GFB/GFS formats are unchanged; batch callers require the
additive `gf_station_enter_batch` export. REF-04-052 covers native/WASM parity,
Stop cleanup and explicit retry, with malformed batch and stale-claim guards.

### 2026-10-02 — composed EMA signal execution ([#237](https://github.com/callin2/ghostflow-language/issues/237))

Reference §4.3's named numeric EMA stage now compiles to bounded shared Rust VM
state. Previously `signal smooth = ema(moisture, alpha: 0.5);` was rejected,
preventing the documented sensor median → EMA composition. The EMA consumes the
upstream Result and original physical sample identity: duplicates and clock-only
ticks leave its recurrence unchanged; faults clear memory and retain their
provenance. Upstream readiness/recovery and freshness remain authoritative.
Each single-source EMA uses three scalar slots plus two source-identity slots;
source epoch changes reseed. No bytecode/ABI format changes or implicit recovery
policy are introduced. The supported stage requires numeric SensorFault Result
with one physical source. REF-04-024 native VM/plain/framed WASM traces and
atomic rollback/invalid-contract regressions cover this restored behavior.

### 2026-10-01 — executable work-calendar boundaries ([#225](https://github.com/callin2/ghostflow-language/issues/225))

Reference §3.8's `calendar_is` Result expression and immutable UTC Daily
work/off-day ranges now use the shared Rust context engine through GFB18 and
`GhostFlow/control-v18`. Previously these adopted forms lacked executable
lowering. The host supplies identified calendar snapshots; Rust preserves
missing, out-of-coverage and expired faults. A Result cannot be negated into
permission without explicit fault handling. Work ranges crossing midnight are
rejected; split `23:45` plus `range(15min)` and `00:00` plus `range(15min)` into
separate declarations. Ranges ending at midnight are valid. Ordinary UTC ranges
retain their existing behavior. The bounded profile requires explicit UTC
bindings; it adds no shift ownership, non-UTC Range policy or Run overlap rule.
Older loaders reject GFB18. Regression evidence is the exact REF-03-041 oracle
in `tests/reference-calendar-boundary.test.mjs` and shared-core/native/WASM checks.

### 2026-10-02 — signed current Periodic package admission

The package verifier previously rejected the current compiler's
`config interval: Duration = 15min` plus `schedule cycle: Periodic` result
because GFB11 was limited to config-only preludes. Signed GFB11/control-v10
packages now admit that bounded Periodic form when its scalar config, instant
anchor, generated ports and schedule descriptor match the bytecode. Other
schedule kinds and unsupported preludes remain rejected. Existing source and
signature verification, config bounds and Device admission stay required.
Regression: signed REF-03-036 reaches the native target loader; re-signed
descriptor substitutions fail before it. This restores the intended package
path for [Device issue #74](https://github.com/callin2/farm-device/issues/74).

### 2026-10-01 — bound authored-state provenance bug fix ([#158](https://github.com/callin2/ghostflow-language/issues/158))

An intent-linked authored Bool state in the finite bound-resource profile now
compiles through the browser API and produces its completed-scan observation.
Previously, attaching an intent anchor to the nonexecutable descriptor crashed
literate source remapping because executable trace arrays were absent. The
descriptor now supplies an explicit empty provenance shell; binding retains the
actual lowered program's runtime bindings and adds only the descriptor's intent
anchors and links. No executable metadata is inferred from missing fields.
`tests/bound-resource-control.test.mjs` verifies canonical state/anchor positions
and actual WASM `remembered` observations changing from `true` to `false`.

### 2026-10-01 — browser bound-resource modules ([#158](https://github.com/callin2/ghostflow-language/issues/158))

The public browser compiler now exports bound-resource compilation, verification,
and trace observation. The runtime is portable at
`runtimes/wasm/bound-resource-control.mjs`; the current Node import reexports the
same implementation and writer registry. The finite GFB17 policy and Rust
execution semantics are unchanged. Writer reservations include asynchronous
creation within one realm. Cross-Worker installations require a shared host
registry and this API provides no physical guarantee.

Checked resource descriptors can now emit an interaction schema with an explicit
document/revision identity. Binding regenerates its module identity against the
executable bytes; verification rejects forged schema metadata. The existing
canonical mapping, runtime parity and mismatch checks remain, with browser graph,
pending-writer and disposal/reinstantiation tests in
`tests/browser-toolchain.test.mjs` and `tests/bound-resource-control.test.mjs`.

### 2026-10-01 — bound finite resource enforcement ([#158](https://github.com/callin2/ghostflow-language/issues/158))

Reference §4.8 now distinguishes source checking from executable resource binding.
Previously, `constraints Shared for station { ... }` produced only a checked
nonexecutable descriptor. `compileBoundResourceControl(checked, binding)` now
builds a guarded GFB17 profile for a Bool GFB1 v1/v3 request control. The binding
pins the canonical source/descriptor, installation revision, stable resource IDs,
and complete finite mode/output mappings. Each group supports one exclusive activity
set or requirement-only execution; multiple exclusive statements are rejected rather
than flattened. Every output needs explicit protection;
missing bindings and unsupported profiles fail closed. No implicit output or
physical safety sequence is supplied.

The portable Rust guard owns admission and the final logical output projection.
Conflicting new activity cannot displace an incumbent or enter a hidden queue.
Predicted prestart violations deny admission without new output actuation. Ongoing
violations use the authored safe vector, including true values, and require neutral
then fresh requests before recovery. Overlapping mandatory groups combine as AND;
inconsistent safe values reject. Existing local requirements remain mandatory.
One host-owned registry covers every supported writer; duplicate ownership rejects.
Explicit activation and matching binding identity on every scan prevent ordinary
tick/scan bypass. Failed evaluations roll back guard, VM and decision evidence.

Unbound compilation stays nonexecutable; clients opt in with the exact binding
and guarded APIs. Accounting, imports, Station advisory checks and fixed Station
leases retain their existing contracts. This finite logical profile does not
implement contextual/continuous/PID execution, cooperative multi-control arbitration,
physical Driver adoption or hardware confirmation. Complete bilingual example:
`examples/bound-resource-execution.ghost.md`. Regression evidence covers actual
native/plain/framed WASM and reference simulation, binding forgery, admission,
non-OFF violation response, recovery and writer/bypass rejection.

The decision trace increases the current wasm32 framed replay header from 192
to 200 bytes per frame (24 additional bytes for three frames). The planner counts
the actual compiler layout; existing temporal budgets and historical reports stay
unchanged, so callers must allow this header overhead in their peak replay budget.

### 2026-10-01 — canonical control-owned constraint groups ([#157](https://github.com/callin2/ghostflow-language/issues/157))

Reference §4.8 distinguishes local output, shared-resource and accounting scope.
One control can now group existing Bool output rules as
`constraints Local { require at safe_output pump => valve; }`;
the previous compiler accepted those rules only ungrouped. Grouping preserves
the existing native/WASM output projection, including fixed-point denial and
recovery, and keeps source-linked rule observations.

The existing targeted syntax `constraints Shared for resource { ... }` can
be checked inside the same control. Its explicit `safe { alias = false; ... }`
vector must cover its finite Bool resources and satisfy its mandatory predicates;
false is not inferred as a universal safe state. Shared contracts produce only
an explicitly nonexecutable descriptor pending #158 binding and enforcement;
they cannot be silently stripped into runnable bytecode. Existing import,
instance and connect semantics and accounting limit syntax are preserved.
The standalone `ghostrules` profile remains solely for concrete Station demo
and Station WASM consumers, with its restricted contract documented separately.
No physical output ABI or safe sequence is introduced. Recompile grouped
sources with the new compiler; existing ungrouped sources remain valid.
The reference logical mapping validator pins canonical source and artifact hashes,
stable resource identities and finite Bool input/output ports, rejecting missing,
mismatched or disguised bindings without granting execution. Its complete
software-only example is `examples/shared-constraint-contract.ghost.md`.
Regression evidence: complete `examples/constraint-envelope.ghost.md`, grammar
and invalid safe-vector checks, actual native/plain/framed-WASM parity, missing
references, unsupported advisory stages and execution-without-binding rejection.

### 2026-10-01 — accounting-only artifact profile ([#210](https://github.com/callin2/ghostflow-language/issues/210))

An executable accounting source now selects `GhostFlow/control-v10` even when
it contains only `on_time` accounts and no context-producing expressions.
Previously, `account used = on_time(pump, stage: applied, persistence: durable);`
could retain control-v1, so the canonical source-bound WASM ledger rejected its
existing accounting metadata. This fixes the documented binding contract without
changing syntax, GFB bytes or the ledger ABI; recompilation corrects the profile.
Reference §3.4 is unchanged. REF-03-020 compares actual native/WASM historical
rolling calculation for regular and irregular partitions, including partial
overlap and snapshot replay. Control admission, live cutoff and physical receipt
validation remain outside this fix.

### 2026-10-01 — shared Solar/config execution ([#145](https://github.com/callin2/ghostflow-language/issues/145))

Solar and live typed configuration now execute in one staged Rust context;
the compiler previously rejected their composition. For example,
`when = case enabled { ok(v) => v; fault(_) => false; };` reads the same
current Result as ordinary control. Any config fault referenced by `when`
preserves `Unknown(SettingsFault)` even if its fault branch returns true;
unrelated faults do not suppress Solar. Recovery establishes a baseline without
catch-up. Failed evaluations consume neither events nor occurrences. This
prevents stale success from authorizing an occurrence. See
[Reference §3.5](docs/reference/03-time-and-schedules.en.md#35-common-schedule-semantics)
and the [execution guide](docs/SOLAR-CONFIG-EXECUTION.md).
GFB16/tag16 selects control-v15 and GFSF6 Solar facts with immutable compiled
binding checks. GFCX3 retains its wrapper and adds GFES subtype3 Solar state.
The explicit compatibility decision retains concrete standalone Solar #28/#29
consumers and GFSF5 non-Solar profiles, including calendars; neither is a fallback
for rejected shared source. Older loaders reject GFB16. Compiler and native/
WASM/ghostsim regressions cover dependency tampering, current fault/recovery,
rollback and durable deduplication. Literal DailySlots mixing and #153 Window/
Run overlap remain outside this change; no Device adoption or physical operation
is claimed.

### 2026-10-01 — explicit public-holiday execution and immutable calendar composition

Daily `on = day\`holiday\`; calendar = public_days;` now executes membership in
a typed HolidayCalendar using the shared Rust core, alongside work/off-day
schedules. Holiday membership remains independent of work exceptions. The Node
reference adapter supplies pinned Korean 2026–2027 facts
and explicit base/overrides with new IDs, content revisions and provenance;
farm weekly/holiday policy remains explicit. Missing, expired or uncovered data
preserves Unknown. Shared bindings require identical snapshots; revision contents
remain immutable across ticks and durable restore. See [Reference §3.8](docs/reference/03-time-and-schedules.en.md#38-dst-midnight-and-work-calendars)
and the [provider guide](docs/CALENDAR-PROVIDERS.md).
Holiday execution selects GFB15/control-v14; GFSF5 stays unchanged. GFCXv3
persists bounded calendar history and rejects v1/v2 checkpoints. Older loaders
reject the new header. Weekday grammar [#155](https://github.com/callin2/ghostflow-language/issues/155)
remains separate. Provider, compiler, native/WASM/ghostsim and checkpoint
regressions validate host execution; no Device or physical operation is claimed.

### 2026-10-01 — one-shot At pulse ([#154](https://github.com/callin2/ghostflow-language/issues/154))

`schedule appointment: At { at = datetime\`2026-01-01T08:00:00Z\`; ... }`
now compiles and executes an absolute singleton pulse in the shared Rust core,
WASM host and ghostsim. The six common policies remain required; this bounded
profile accepts pulse/trusted-only/baseline/skip and rejects other bases and
timezone/DST/cancellation fields. Trusted crossing admits once; false, gap and
past boot/recovery baseline consume a terminal miss. Rejected scans do not
consume, and matching restored checkpoints preserve deduplication after reboot.
GFB14/control-v13 make older loaders fail closed; scan transport is unchanged.
Signed portable packaging remains unsupported. See [Reference §3.5](docs/reference/03-time-and-schedules.en.md#35-common-schedule-semantics).
Compiler and native/WASM/ghostsim boundary, recovery, rollback and checkpoint
regressions cover this addition; logical admission makes no physical claim.

### 2026-10-01 — portable adaptive strategy metadata

Portable packages now accept compiler-produced paired adaptation descriptors.
Canonical source replay and native decoded strategy/query bindings reject
re-signed descriptor or bytecode changes. Optional Bool feedback preserves the
absent baseline and explicit present strategy in native/WASM execution. GFB,
wire formats, ABI and signature policy are unchanged. See
[Portable package](docs/PORTABLE-PACKAGE.md#adaptive-strategy-descriptors).


### 2026-09-30 ? checked duplicate constraint replacement ([#31](https://github.com/callin2/ghostflow-language/issues/31))

Compilation can merge adjacent identical ordered Bool output constraints after
independent bounded effect verification. For example, two consecutive
`require pump => valve;` declarations retain one executable check and both source
origins. The transformed source map and joined observations use host v2 formats;
the removed check has certified derived replacement evidence and is never reported
as executed. Existing lowering remains unproven. Programs outside this bounded
slice keep their original path. GFB instructions, native/WASM ABI and source
grammar remain unchanged; older host metadata consumers reject v2, and affected
packages must be rebuilt from canonical source rather than bypassing replay.
See [the replacement contract](docs/CHECKED-CONSTRAINT-REPLACEMENTS.md) and its
compiler, proof-tampering, source recovery and native/WASM parity regressions.

### 2026-10-01 — explicit native development signature policy

The native portable-package verifier offers an explicit development opt-out for
publisher authentication. The existing API remains enforcing. Unsigned or
untrusted packages still pass the same integrity, compatibility and loader
checks; bypass results explicitly report `DevelopmentBypass` and no accepted
keys. This does not enable a Device profile or change DSL/VM semantics. Native
package regressions cover strict rejection, development admission, malformed
signature metadata and retained payload/source/bytecode/binding rejection.

### 2026-10-01 — bounded natural-event fallback ([#29](https://github.com/callin2/ghostflow-language/issues/29))

Reference §3.4 now permits Solar/Tide `clock = hold_trusted(5min, terminal: skip)` and Solar `fallback = fixed_time(time`06:00`, terminal: skip)`; previously only trusted-only clock and skip fallback were accepted. Hold expires at the strict duration boundary; absent anchors/uncertainty fail closed. A fallback consumes the same source-date Solar identity through recovery and checkpoints. Facts providers resolve IANA civil time; ambiguous/nonexistent times skip. Extended policies select GFB13/control-v12 and Solar GFSF6; legacy bytes remain unchanged and older pinned runtimes reject GFB13. The signed portable-package GFB11 profile remains narrow. Regression coverage: `natural-fallback-compiler.test.mjs`, `natural-fallback-runtime.test.mjs`, core `solar_tape`; execution results are reported separately, with no physical Device claim.

### 2026-10-01 — paused Solar observation ([#402](https://github.com/callin2/ghostflow-language/issues/402))

Explicit paused observations now retain Solar terminal identities without running
the authored program or creating a scan. For example, an occurrence observed
while paused remains consumed after resume/reboot. Previously skipping the native
observation could fire that occurrence on resume. Program-logical time may freeze;
actual wall/trust remain supplied. Malformed observations reject atomically.
`schedule_module` and the pinned Device adapter regression cover the boundary.
No syntax, GFB/WASM ABI or generic lifecycle interface is added.

### 2026-10-01 — durable framed Solar admission ([#400](https://github.com/callin2/ghostflow-language/issues/400))

The Rust owner API now frames GFB5 Solar scans and exports/restores bounded
terminal occurrence identities for the exact program. Previously a Device
consumer could not preserve native Solar duplicate suppression across restart.
For example, restoring `solar_checkpoint()` before the first scan retains a
consumed occurrence while the new boot establishes a fresh clock baseline.
Malformed, mismatched or over-capacity checkpoints reject atomically. Hosts must
persist admission before publishing ON. `schedule_module` tests cover restore,
framed rollback and retry. Source syntax, GFB and WASM ABI are unchanged; this
does not claim physical actuation or supply the remaining civil checkpoint API.

### 2026-10-01 — bounded estimate-basis evidence API ([#398](https://github.com/callin2/ghostflow-language/issues/398))

The portable core admits explicit requested or acknowledged-write histories under
an immutable reference and finite capacity. Native/WASM retain exact execution
origin, original receipt time, declared coverage and known/unknown uncertainty.
Malformed inputs reject atomically; gaps, changed context and failed/uncertain
writes invalidate continuity with their cause. This adds an evidence API only:
no source syntax, Result/Quality status, numerical model or temporal permission.
Existing sensor arithmetic and measured-only admission remain unchanged. Parent
#385 still owns executable estimate declarations and calibrated-duration examples.

### 2026-09-30 — execute immutable UTC Range ([#152](https://github.com/callin2/ghostflow-language/issues/152))

UTC Daily and static nonempty DailySlots `range(duration)` controls now execute as GFB12. Admission uses the remaining half-open planned interval; cancellation consumes the occurrence, and ongoing completion uses monotonic time through wall corrections or clock-trust loss. Checkpoint recovery retains deduplication without resuming an active timer. Other accepted Range variants remain descriptors. Compiler, native/WASM/ghostsim parity and failure-boundary tests cover the bounded slice; no physical device verification is claimed. Older bytecode consumers reject the new format explicitly.

### 2026-09-30 — reject ignored input initializers ([#151](https://github.com/callin2/ghostflow-language/issues/151))

Bug fix, Reference §1.6: `input x: Bool = false;` previously parsed but silently
discarded its initializer. It now fails at `=` in the original source, including
canonical literate documents. Migrate to `input x: Bool;` and supply the value from
the host; no implicit default or fallback is introduced. State initialization and
type-only output declarations are unchanged. `tests/compiler.test.mjs` covers
rejected initializers, source locations, and valid host inputs with state/output
declarations. `tests/control-host.test.mjs` verifies missing-input rejection and
explicit true/false values through real WASM. No GFB/ABI change is required.

### 2026-09-30 — native scenario Percent input bug fix

The native scenario runner now accepts finite `Percent` inputs in the inclusive
0..100 range, preserving their numeric values for both initial inputs and input
actions. Previously the public simulator validated these inputs but its native
transport rejected them as an invalid type, including programming example E32.
For example, `input level: Percent;` with a host value of `33.5` retains `33.5`.
Invalid values and nominal type mismatches remain rejected. This restores the
existing Percent contract (Reference §2.1); no source migration or GFB/ABI change
is needed. Coverage: native `scenario_scan` unit tests, `tests/ghostsim.test.mjs`,
`tests/ghostsim-input-validation.test.mjs`, and E32 in
`tests/programming-book-simulation.test.mjs`. Prerequisite for
[#151](https://github.com/callin2/ghostflow-language/issues/151).

### 2026-09-29 — pinned sensor and function composition ([#377](https://github.com/callin2/ghostflow-language/issues/377))

Reference §6.4 sensor connections and imported pure functions now execute, instead
of being rejected as unsupported composition. For example, `connect high.air <- air;`
feeds the root raw sample into `high`'s own unchanged sensor conditioning. Payload,
optionality and sample interval must match. Function/local names remain isolated.
Public root sensors stay in `manifest.sensors`; consumers activating these programs
must support `manifest.sensorInstances` routing. Existing standalone programs and
GFB/WASM/frame interfaces are unchanged. `tests/composition-execution.test.mjs`
checks filtering, faults, recovery, staleness, rollback, invalid wiring, provenance
and native/WASM conditioned-frame parity.

### 2026-09-29 — explicit relative-humidity ratio ([#371](https://github.com/callin2/ghostflow-language/issues/371))

Reference §2.9 now permits `RelativeHumidity / RelativeHumidity -> Number`,
previously rejected. For example, `60%RH / 100%RH` produces `0.6` for an authored
air-VPD calculation. All other RH arithmetic, cross-quantity division and implicit
numeric conversion remain forbidden. Constant/dynamic zero division retains the
existing diagnostic/tick rejection. The compiler uses existing division bytecode;
no GFB/ABI change or source migration is required. Regression coverage:
`tests/relative-humidity-ratio.test.mjs` (constants, nominal rejections and native/WASM outcomes).

### 2026-09-28 — framed civil schedule bug fix ([#366](https://github.com/callin2/ghostflow-language/issues/366))

Before this fix, framed civil schedules were rejected. They now use the same
Rust core for `Daily` and `DailySlots`. Activation accepts
`{bootEpoch, terminalCapacity}`. The provider supplies GFSF v2/v3 schedule facts
separately at scan time. Matching WASM exports are required. Rust admits
occurrences and owns their ledger; the host validates the complete input set
and schedule-fact packet, and does not derive runtime `due`, `ok` or `fault` values. A known rejection
rolls back for same-frame retry; a post-commit failure preserves the committed
result. Framed Solar remains unsupported.

Regression coverage is in `tests/framed-control-host.test.mjs` and
`crates/ghostflow-core/tests/schedule_module.rs`. See
[Framed ControlRuntime](docs/FRAMED-CONTROL-HOST.md).

//! Portable, host-facing single-scan boundary.
//!
//! This is deliberately separate from the legacy setter/tick API: hosts which
//! opt in provide one complete latched frame, and receive the trace produced by
//! that exact evaluation. It performs no I/O and applies no physical outputs.

use crate::{
    context_runtime::Facts, schedule_clock::ClockSnapshot, solar_runtime::ScheduleInput, Error,
    Result, Runtime, TickRecord, Value, MAX_INPUTS,
};

const NOT_SUPPLIED: u8 = u8::MAX;
const _: () = assert!(MAX_INPUTS <= NOT_SUPPLIED as usize);

pub const SCAN_FRAME_V1_MAX_EXACT_INTEGER: u64 = 9_007_199_254_740_991;
pub const RESERVED_CLOCK_INPUT: &str = "__gf_now_ms";

#[derive(Clone, Debug, PartialEq)]
pub struct ScanInput {
    pub name: String,
    pub value: Value,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ScanFrameV1 {
    pub scan_id: u64,
    pub logical_time_ms: u64,
    /// A list rather than a map preserves duplicate names so the validator can
    /// reject them instead of silently accepting last-wins host input.
    pub inputs: Vec<ScanInput>,
}

pub type ScanFrame = ScanFrameV1;

#[derive(Clone, Debug)]
pub struct ScanOutcomeV1 {
    pub scan_id: u64,
    pub logical_time_ms: u64,
    pub trace: TickRecord,
}

pub type ScanOutcome = ScanOutcomeV1;

/// A fresh, owning driver defines one host-owned scan run. It deliberately
/// keeps sequencing outside `Runtime`, so a WASM handle can own this object
/// without a self-reference and legacy setter/tick callers remain unchanged.
pub struct ScanDriver {
    runtime: Box<Runtime>,
    expected_input_count: usize,
    first_scan_tick: u64,
    next_scan_id: Option<u64>,
    last_time_ms: Option<u64>,
    restart: Option<RestartState>,
    // Optional streams allocate once at activation, never for a plain driver.
    stage_accounting: Option<Box<crate::stage_accounting::StageAccounting>>,
    alarms: Option<Box<crate::alarm_stream::AlarmStream>>,
}

struct RestartState {
    reason_input: String,
    reason_count: u8,
    event_input: String,
    reason_ordinal: Option<u8>,
    event_pending: bool,
}

impl Runtime {
    /// Transfers this runtime into a new framed scan run at scan ID zero.
    pub fn into_scan_driver(self) -> ScanDriver {
        ScanDriver::new(self)
    }
}

impl ScanDriver {
    /// Creates an owning framed driver at scan ID zero.
    pub fn new(runtime: Runtime) -> Self {
        Self::from_boxed_runtime(Box::new(runtime))
    }

    /// Take ownership of an already allocated runtime without moving its value.
    pub fn from_boxed_runtime(runtime: Box<Runtime>) -> Self {
        let restart = runtime
            .module
            .as_ref()
            .and_then(|module| module.lifecycle.as_ref())
            .map(|descriptor| RestartState {
                reason_input: descriptor.restart_reason_input.clone(),
                reason_count: descriptor.restart_reason_members.len() as u8,
                event_input: descriptor.restart_event_input.clone(),
                reason_ordinal: None,
                event_pending: false,
            });
        let mut driver = Self {
            first_scan_tick: runtime.next_tick,
            runtime,
            expected_input_count: 0,
            next_scan_id: Some(0),
            last_time_ms: None,
            restart,
            stage_accounting: None,
            alarms: None,
        };
        // A driver owns a fixed module and clock/provider bindings for its run.
        if let Some(module) = &driver.runtime.module {
            driver.expected_input_count = module
                .inputs
                .iter()
                .filter(|f| !driver.derived_input(&f.name) && !driver.lifecycle_input(&f.name))
                .count();
        }
        driver
    }

    /// Supplies the hardware-confirmed reason and whether this boot still has
    /// its one restart event to deliver. Call once before the first scan.
    pub fn initialize_restart(&mut self, reason_ordinal: u8, event_pending: bool) -> Result<()> {
        let restart = self
            .restart
            .as_mut()
            .ok_or_else(|| Error::new("module has no restart lifecycle"))?;
        if restart.reason_ordinal.is_some() || self.next_scan_id != Some(0) {
            return Err(Error::new(
                "restart lifecycle is already initialized or scanning",
            ));
        }
        if reason_ordinal >= restart.reason_count {
            return Err(Error::new(
                "restart reason ordinal is outside declared enum",
            ));
        }
        restart.reason_ordinal = Some(reason_ordinal);
        restart.event_pending = event_pending;
        Ok(())
    }

    /// True until a scan containing the restart event commits successfully.
    pub fn restart_event_pending(&self) -> bool {
        self.restart
            .as_ref()
            .is_some_and(|restart| restart.event_pending)
    }

    pub fn runtime(&self) -> &Runtime {
        &self.runtime
    }

    pub fn activate_alarms(&mut self, packet: &[u8], expected_sha256: &str) -> Result<()> {
        if self.next_scan_id != Some(0) || self.runtime.next_tick != 1 || self.alarms.is_some() {
            return Err(Error::new(
                "alarms activate once on a fresh run before scanning",
            ));
        }
        let module = self
            .runtime
            .module
            .as_ref()
            .ok_or_else(|| Error::new("no module installed"))?;
        let alarms = crate::alarm_stream::AlarmStream::activate(module, packet, expected_sha256)?;
        self.alarms = Some(Box::new(alarms));
        Ok(())
    }

    pub fn query_alarms(&self, packet: &[u8]) -> Result<String> {
        self.alarms
            .as_ref()
            .ok_or_else(|| Error::new("alarms are not active"))?
            .query(packet)
    }

    pub fn activate_stage_accounting(&mut self, binding: &[u8]) -> Result<()> {
        if self.next_scan_id != Some(0) || self.stage_accounting.is_some() {
            return Err(Error::new(
                "stage accounting must activate once before scanning",
            ));
        }
        let module = self
            .runtime
            .module
            .as_ref()
            .ok_or_else(|| Error::new("no module installed"))?;
        let accounting = crate::stage_accounting::StageAccounting::activate(module, binding)?;
        self.stage_accounting = Some(Box::new(accounting));
        Ok(())
    }

    pub fn stage_accounting_query(
        &self,
        account: &str,
        run: &str,
        start: u64,
        end: u64,
    ) -> Result<crate::stage_accounting::UsageRead> {
        self.stage_accounting
            .as_ref()
            .ok_or_else(|| Error::new("stage accounting is not active"))?
            .query(account, run, start, end)
    }

    pub fn stage_accounting_snapshot(&self) -> Result<(u64, Vec<u8>)> {
        let owner = self
            .stage_accounting
            .as_ref()
            .ok_or_else(|| Error::new("stage accounting is not active"))?;
        Ok((owner.revision(), owner.snapshot()))
    }

    pub fn acknowledge_stage_accounting(&mut self, revision: u64) -> Result<()> {
        self.stage_accounting
            .as_mut()
            .ok_or_else(|| Error::new("stage accounting is not active"))?
            .acknowledge(revision)
    }

    pub fn restore_stage_accounting(&mut self, bytes: &[u8]) -> Result<()> {
        if self.next_scan_id != Some(0) {
            return Err(Error::new(
                "stage accounting restore requires a fresh scan run",
            ));
        }
        self.stage_accounting
            .as_mut()
            .ok_or_else(|| Error::new("stage accounting is not active"))?
            .restore(bytes)
    }

    pub fn stage_accounting_gap(&mut self) -> Result<()> {
        self.stage_accounting
            .as_mut()
            .ok_or_else(|| Error::new("stage accounting is not active"))?
            .gap();
        Ok(())
    }

    pub fn into_runtime(self) -> Runtime {
        *self.runtime
    }

    /// Observe the paused UTC Daily clock without changing the scan ID or scalar frame.
    pub fn observe_daily_context_paused(&mut self, clock: ClockSnapshot<'_>) -> Result<()> {
        self.runtime.observe_daily_context_paused(clock)
    }

    pub fn restore_context_checkpoint(&mut self, bytes: &[u8]) -> Result<()> {
        self.runtime.restore_context_checkpoint(bytes)
    }

    pub fn restore_solar_checkpoint(&mut self, bytes: &[u8]) -> Result<()> {
        self.runtime.restore_solar_checkpoint(bytes)
    }

    pub fn restore_schedule_checkpoint(&mut self, bytes: &[u8]) -> Result<()> {
        self.runtime.restore_schedule_checkpoint(bytes)
    }

    pub fn observe_schedules_paused(
        &mut self,
        clock: ClockSnapshot<'_>,
        facts: &[crate::solar_runtime::ScheduleInput<'_>],
    ) -> Result<()> {
        self.runtime.observe_schedules_paused(clock, facts)
    }

    /// Advance only Solar admission while host execution is explicitly paused.
    /// This does not create a scan or change framed scalar input/clock evidence.
    pub fn observe_solar_paused(
        &mut self,
        clock: ClockSnapshot<'_>,
        facts: &[crate::solar_runtime::SolarInput<'_>],
    ) -> Result<()> {
        self.runtime.observe_solar_paused(clock, facts)
    }

    /// Validates a complete host frame without changing runtime state, inputs,
    /// sequence, clock, journal, or output intents.
    pub fn validate_scan_frame(&self, frame: &ScanFrameV1) -> Result<()> {
        self.index_frame(frame, &mut [NOT_SUPPLIED; MAX_INPUTS])
    }

    // Map each module slot to its source in the frame. This is also the
    // duplicate check, so validation needs no heap or second name lookup.
    fn index_frame(&self, frame: &ScanFrameV1, sources: &mut [u8; MAX_INPUTS]) -> Result<()> {
        if frame.scan_id > SCAN_FRAME_V1_MAX_EXACT_INTEGER {
            return Err(Error::new("scan id exceeds exact number range"));
        }
        if frame.logical_time_ms > SCAN_FRAME_V1_MAX_EXACT_INTEGER {
            return Err(Error::new("logical time exceeds exact number range"));
        }
        let expected_scan_id = self
            .next_scan_id
            .ok_or_else(|| Error::new("scan sequence exhausted"))?;
        if frame.scan_id != expected_scan_id {
            return Err(Error::new(format!(
                "unexpected scan id {}, expected {expected_scan_id}",
                frame.scan_id
            )));
        }
        if self
            .last_time_ms
            .is_some_and(|previous| frame.logical_time_ms < previous)
        {
            return Err(Error::new("logical time moved backwards"));
        }

        let module = self
            .runtime
            .module
            .as_ref()
            .ok_or_else(|| Error::new("no module installed"))?;
        if self.runtime.active_strategy.is_none() {
            return Err(Error::new("runtime is not active"));
        }
        let expected_input_count = self.expected_input_count;
        if frame.inputs.len() != expected_input_count {
            return Err(Error::new(format!(
                "expected {expected_input_count} complete inputs, got {}",
                frame.inputs.len()
            )));
        }

        let mut cursor = 0;
        for (source, input) in frame.inputs.iter().enumerate() {
            if self.lifecycle_input(&input.name) {
                return Err(Error::new("restart lifecycle input is runtime-derived"));
            }
            if self.derived_input(&input.name) {
                return Err(Error::new("reserved input is runtime-derived"));
            }
            // Hosts normally send fields in module order. Allow any order,
            // including gaps occupied by clock and provider inputs.
            let index = if module
                .inputs
                .get(cursor)
                .is_some_and(|f| f.name == input.name)
            {
                Some(cursor)
            } else {
                module.inputs.iter().position(|f| f.name == input.name)
            };
            if index.is_some_and(|i| sources[i] != NOT_SUPPLIED) {
                return Err(Error::new(format!("duplicate input {}", input.name)));
            }
            if matches!(input.value, Value::Number(number) if !number.is_finite()) {
                return Err(Error::new(format!("non-finite input {}", input.name)));
            }
            let index = index.ok_or_else(|| Error::new(format!("unknown input {}", input.name)))?;
            if module.inputs[index].value_type != input.value.value_type() {
                return Err(Error::new(format!("input type mismatch {}", input.name)));
            }
            sources[index] = source as u8;
            cursor = index + 1;
        }
        // Exactly the expected number of distinct, known host fields proves
        // completeness. Module loading already rejects duplicate field names.
        if self
            .restart
            .as_ref()
            .is_some_and(|restart| restart.reason_ordinal.is_none())
        {
            return Err(Error::new(
                "restart lifecycle requires boot initialization before scan",
            ));
        }
        Ok(())
    }

    fn lifecycle_input(&self, name: &str) -> bool {
        self.runtime
            .module
            .as_ref()
            .and_then(|module| module.lifecycle.as_ref())
            .is_some_and(|lifecycle| {
                lifecycle.restart_reason_input == name || lifecycle.restart_event_input == name
            })
    }

    /// Evaluates one complete, validated host frame. Only a successful core
    /// evaluation advances the scan sequence and logical clock.
    pub fn scan(&mut self, frame: ScanFrameV1) -> Result<ScanOutcomeV1> {
        self.scan_committed(&frame)?;
        Ok(self.owned_outcome(&frame))
    }

    /// Commit without copying the trace. Read `runtime().journal().back()`
    /// after success, before the next mutable operation on this driver.
    pub fn scan_committed(&mut self, frame: &ScanFrameV1) -> Result<()> {
        self.scan_inner(frame, None, None, None)
    }
    pub fn scan_with_resource_binding(
        &mut self,
        frame: ScanFrameV1,
        binding: &[u8],
    ) -> Result<ScanOutcomeV1> {
        self.scan_inner(&frame, None, None, Some(binding))?;
        Ok(self.owned_outcome(&frame))
    }

    /// Evaluates a complete context frame with explicit clock and context facts.
    /// Reserved clocks come from the snapshot; protected Results come from the
    /// core. Failed evaluation commits neither context nor scan sequencing.
    pub fn scan_with_context(
        &mut self,
        frame: ScanFrameV1,
        clock: ClockSnapshot<'_>,
        facts: &Facts,
    ) -> Result<ScanOutcomeV1> {
        self.scan_with_context_committed(&frame, clock, facts)?;
        Ok(self.owned_outcome(&frame))
    }

    /// Commit without copying the trace. Read `runtime().journal().back()`
    /// after success, before the next mutable operation on this driver.
    pub fn scan_with_context_committed(
        &mut self,
        frame: &ScanFrameV1,
        clock: ClockSnapshot<'_>,
        facts: &Facts,
    ) -> Result<()> {
        if clock.monotonic_ms != frame.logical_time_ms {
            return Err(Error::new(
                "context clock does not match frame logical time",
            ));
        }
        if self.runtime.context_runtime.is_none() {
            return Err(Error::new(
                "context scan requires an activated context runtime",
            ));
        }
        self.scan_inner(frame, Some((clock, facts)), None, None)
    }

    /// Dispatches Solar provider facts through the same framed transaction.
    /// Clocks, admission, scalar state and scan sequence commit only on success.
    pub fn scan_with_solar(
        &mut self,
        frame: ScanFrameV1,
        clock: ClockSnapshot<'_>,
        facts: &[crate::solar_runtime::SolarInput<'_>],
    ) -> Result<ScanOutcomeV1> {
        self.scan_with_solar_committed(&frame, clock, facts)?;
        Ok(self.owned_outcome(&frame))
    }

    /// Commit without copying the trace. Read `runtime().journal().back()`
    /// after success, before the next mutable operation on this driver.
    pub fn scan_with_solar_committed(
        &mut self,
        frame: &ScanFrameV1,
        clock: ClockSnapshot<'_>,
        facts: &[crate::solar_runtime::SolarInput<'_>],
    ) -> Result<()> {
        if clock.monotonic_ms != frame.logical_time_ms {
            return Err(Error::new(
                "schedule clock does not match frame logical time",
            ));
        }
        if self.runtime.solar_runtime.is_none() {
            return Err(Error::new("solar scan requires an activated solar runtime"));
        }
        let facts: Vec<_> = facts
            .iter()
            .map(|input| ScheduleInput {
                site: input.site,
                kind: crate::solar_runtime::ScheduleKind::Solar,
                facts: input.facts,
            })
            .collect();
        self.scan_inner(frame, None, Some((clock, &facts, 1)), None)
    }

    /// Dispatches civil occurrence facts through the same framed transaction.
    /// The core derives admission and retains its ledger only on success.
    pub fn scan_with_schedules(
        &mut self,
        frame: ScanFrameV1,
        clock: ClockSnapshot<'_>,
        facts: &[ScheduleInput<'_>],
        version: u16,
    ) -> Result<ScanOutcomeV1> {
        self.scan_with_schedules_committed(&frame, clock, facts, version)?;
        Ok(self.owned_outcome(&frame))
    }

    /// Commit without copying the trace. Read `runtime().journal().back()`
    /// after success, before the next mutable operation on this driver.
    pub fn scan_with_schedules_committed(
        &mut self,
        frame: &ScanFrameV1,
        clock: ClockSnapshot<'_>,
        facts: &[ScheduleInput<'_>],
        version: u16,
    ) -> Result<()> {
        if clock.monotonic_ms != frame.logical_time_ms {
            return Err(Error::new(
                "schedule clock does not match frame logical time",
            ));
        }
        if self.runtime.solar_runtime.is_none() {
            return Err(Error::new(
                "schedule scan requires an activated civil runtime",
            ));
        }
        if !matches!(version, 2 | 3) {
            return Err(Error::new("unsupported framed schedule packet version"));
        }
        self.scan_inner(frame, None, Some((clock, facts, version)), None)
    }

    fn derived_input(&self, name: &str) -> bool {
        name == RESERVED_CLOCK_INPUT
            || (name == "__gf_time_epoch"
                && self.runtime.solar_runtime.is_some()
                && self
                    .runtime
                    .module
                    .as_ref()
                    .is_some_and(|m| matches!(m.format_version, 5 | 6 | 8 | 9 | 27)))
            || (self.runtime.context_runtime.is_some()
                && ((name == "__gf_time_epoch"
                    && self
                        .runtime
                        .module
                        .as_ref()
                        .is_some_and(|m| matches!(m.format_version, CONTEXT_FORMATS!())))
                    || [
                        "__gf_config_",
                        "__gf_natural_",
                        "__gf_accounting_",
                        "__gf_calendar_",
                        "__gf_weekday_",
                    ]
                    .iter()
                    .any(|prefix| name.starts_with(prefix))))
    }

    // Release the slot index before entering the deeper evaluation call tree.
    #[inline(never)]
    fn latch_frame(&mut self, frame: &ScanFrameV1) -> Result<()> {
        let mut sources = [NOT_SUPPLIED; MAX_INPUTS];
        self.index_frame(frame, &mut sources)?;
        if let Some(alarms) = &self.alarms {
            alarms.preflight()?;
        }

        // Never combine a framed scan with pending legacy setter values.
        self.runtime.clear_inputs();
        for (index, &source) in sources[..self.runtime.inputs.len()].iter().enumerate() {
            if source == NOT_SUPPLIED {
                continue;
            }
            let value = frame.inputs[usize::from(source)].value;
            if let Err(error) = self.runtime.assign_input_at(index, value) {
                self.runtime.clear_inputs();
                return Err(error);
            }
        }
        Ok(())
    }

    fn scan_inner(
        &mut self,
        frame: &ScanFrameV1,
        context: Option<(ClockSnapshot<'_>, &Facts)>,
        schedules: Option<(ClockSnapshot<'_>, &[ScheduleInput<'_>], u16)>,
        resource_binding: Option<&[u8]>,
    ) -> Result<()> {
        self.latch_frame(frame)?;
        if let Some(restart) = &self.restart {
            let reason = f64::from(
                restart
                    .reason_ordinal
                    .expect("validated restart initialization"),
            );
            if let Err(error) = self
                .runtime
                .set_lifecycle_input(&restart.reason_input, Value::Number(reason))
            {
                self.runtime.clear_inputs();
                return Err(error);
            }
            if let Err(error) = self
                .runtime
                .set_lifecycle_input(&restart.event_input, Value::Bool(restart.event_pending))
            {
                self.runtime.clear_inputs();
                return Err(error);
            }
        }
        let result = self.runtime.with_scan_driver_authority(|runtime| {
            let derive_epoch = runtime
                .module
                .as_ref()
                .is_some_and(|m| matches!(m.format_version, CONTEXT_FORMATS!()));
            let result = if let Some((clock, facts)) = context {
                let clock_input = runtime.set_input(
                    RESERVED_CLOCK_INPUT,
                    Value::Number(clock.monotonic_ms as f64),
                );
                let clock_input = if derive_epoch {
                    clock_input.and_then(|()| {
                        runtime.set_input("__gf_time_epoch", Value::Number(clock.boot_epoch as f64))
                    })
                } else {
                    clock_input
                };
                clock_input.and_then(|()| runtime.tick_with_context(clock, facts))
            } else if let Some((clock, facts, version)) = schedules {
                runtime
                    .set_input(
                        RESERVED_CLOCK_INPUT,
                        Value::Number(clock.monotonic_ms as f64),
                    )
                    .and_then(|()| {
                        runtime.set_input("__gf_time_epoch", Value::Number(clock.boot_epoch as f64))
                    })
                    .and_then(|()| {
                        if version == 1 {
                            let facts: Vec<_> = facts
                                .iter()
                                .map(|input| crate::solar_runtime::SolarInput {
                                    site: input.site,
                                    facts: input.facts,
                                })
                                .collect();
                            runtime.tick_with_solar(clock, &facts)
                        } else if version == 3 {
                            runtime.tick_with_daily_slots(clock, facts)
                        } else {
                            runtime.tick_with_schedules(clock, facts)
                        }
                    })
            } else if let Some(binding) = resource_binding {
                runtime.tick_with_resource_binding(binding)
            } else {
                runtime.tick_at(frame.logical_time_ms)
            };
            result.map(|_| ())
        });
        let trace = match result {
            Ok(()) => self.runtime.journal().back().expect("successful tick"),
            Err(error) => {
                // A rejected core evaluation must not leave a partial frame for
                // a subsequent legacy tick or another framed attempt.
                self.runtime.clear_inputs();
                return Err(error);
            }
        };
        if let Some(alarms) = &mut self.alarms {
            alarms.observe(frame.scan_id, frame.logical_time_ms, &trace.state_after);
        }
        if let Some(owner) = &mut self.stage_accounting {
            owner.observe(frame.logical_time_ms, trace);
        }
        self.last_time_ms = Some(frame.logical_time_ms);
        if let Some(restart) = &mut self.restart {
            restart.event_pending = false;
        }
        self.next_scan_id = if frame.scan_id == SCAN_FRAME_V1_MAX_EXACT_INTEGER {
            None
        } else {
            Some(frame.scan_id + 1)
        };
        Ok(())
    }

    fn owned_outcome(&self, frame: &ScanFrameV1) -> ScanOutcomeV1 {
        ScanOutcomeV1 {
            scan_id: frame.scan_id,
            logical_time_ms: frame.logical_time_ms,
            trace: self
                .runtime
                .journal()
                .back()
                .expect("successful tick")
                .clone(),
        }
    }

    /// Explicitly named alias for adapters that prefer the ABI terminology.
    pub fn scan_frame(&mut self, frame: ScanFrameV1) -> Result<ScanOutcomeV1> {
        self.scan(frame)
    }

    pub fn next_scan_id(&self) -> Option<u64> {
        self.next_scan_id
    }

    pub fn scan_last_time_ms(&self) -> Option<u64> {
        self.last_time_ms
    }

    /// Read-only same-program ghost replay of retained records from this scan run.
    pub fn plan_current_temporal_replay(
        &self,
        count: usize,
        activation: &crate::temporal_runtime::TemporalActivation,
    ) -> Result<crate::temporal_runtime::TemporalReplayResourceReport> {
        let skip = self
            .runtime
            .journal
            .iter()
            .take_while(|record| record.tick < self.first_scan_tick)
            .count();
        self.runtime
            .plan_current_temporal_replay_range(skip, count, activation, true)
    }
    pub fn replay_current_with_temporal(
        &self,
        count: usize,
        activation: &crate::temporal_runtime::TemporalActivation,
        max_peak_temporal_bytes: usize,
    ) -> Result<Vec<ScanOutcomeV1>> {
        let plan = self.plan_current_temporal_replay(count, activation)?;
        if !plan.ghost_fits_budget || plan.required_peak_temporal_bytes > max_peak_temporal_bytes {
            return Err(Error::new("temporal-budget-exceeded"));
        }
        let skip = self
            .runtime
            .journal
            .iter()
            .take_while(|record| record.tick < self.first_scan_tick)
            .count();
        if count == 0 || count > self.runtime.journal.len() - skip {
            return Err(Error::new(
                "temporal replay count exceeds retained records or is zero",
            ));
        }
        // Charge this adapter-owned output allocation while core replay and its
        // returned records are also alive. Evidence payloads are moved, not cloned.
        let width = std::mem::size_of::<ScanOutcomeV1>();
        let required = count
            .checked_mul(width)
            .ok_or_else(|| Error::new("temporal-budget-exceeded"))?;
        if required
            .checked_add(self.runtime.temporal_memory_bytes().unwrap_or(0))
            .is_none_or(|bytes| bytes > max_peak_temporal_bytes)
        {
            return Err(Error::new("temporal-budget-exceeded"));
        }
        let mut outcomes = Vec::new();
        outcomes
            .try_reserve_exact(count)
            .map_err(|_| Error::new("temporal-allocation-failed"))?;
        let available = outcomes
            .capacity()
            .checked_mul(width)
            .and_then(|bytes| max_peak_temporal_bytes.checked_sub(bytes))
            .ok_or_else(|| Error::new("temporal-budget-exceeded"))?;
        let records = self
            .runtime
            .replay_current_temporal_range(skip, count, activation, available)?;
        for trace in records {
            let Some(Value::Number(time)) = trace.inputs.get(RESERVED_CLOCK_INPUT) else {
                return Err(Error::new("temporal replay lacks recorded logical time"));
            };
            let logical_time_ms = *time as u64;
            outcomes.push(ScanOutcomeV1 {
                scan_id: trace.tick - self.first_scan_tick,
                logical_time_ms,
                trace,
            });
        }
        Ok(outcomes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Capability, Field, Module, Type};

    const MODULE: &[u8] = include_bytes!("../../../build/irrigation.gfb");

    fn active_runtime(clock: bool) -> Runtime {
        let mut module = Module::load(MODULE).unwrap();
        if clock {
            module.inputs.push(Field {
                name: RESERVED_CLOCK_INPUT.into(),
                value_type: Type::Number,
                default: Value::Number(0.0),
            });
        }
        let mut runtime = Runtime::new(8);
        runtime.install(module, false);
        for name in ["pump", "valve"] {
            runtime
                .add_capability(Capability::new("actuator", name, Type::Bool))
                .unwrap();
        }
        runtime.activate().unwrap();
        runtime
    }

    fn active_restart_runtime() -> Runtime {
        let mut module = Module::load(MODULE).unwrap();
        module.inputs.push(Field {
            name: "restart_reason".into(),
            value_type: Type::Number,
            default: Value::Number(0.0),
        });
        module.inputs.push(Field {
            name: "restart_event".into(),
            value_type: Type::Bool,
            default: Value::Bool(false),
        });
        module.lifecycle = Some(crate::LifecycleDescriptor {
            restart_reason_input: "restart_reason".into(),
            restart_reason_members: ["PowerOn", "Brownout", "Watchdog", "Software", "Unknown"]
                .into_iter()
                .map(str::to_owned)
                .collect(),
            restart_event_input: "restart_event".into(),
        });
        let mut runtime = Runtime::new(8);
        runtime.install(module, false);
        for name in ["pump", "valve"] {
            runtime
                .add_capability(Capability::new("actuator", name, Type::Bool))
                .unwrap();
        }
        runtime.activate().unwrap();
        runtime
    }

    fn frame(scan_id: u64, time: u64) -> ScanFrameV1 {
        let inputs = [
            ("start", Value::Bool(true)),
            ("stop", Value::Bool(false)),
            ("low_water", Value::Bool(false)),
            ("moisture", Value::Number(90.0)),
        ]
        .into_iter()
        .flat_map(|(name, value)| {
            [
                ScanInput {
                    name: format!("__gf_sensor_value_{name}"),
                    value,
                },
                ScanInput {
                    name: format!("__gf_sensor_ok_{name}"),
                    value: Value::Bool(true),
                },
                ScanInput {
                    name: format!("__gf_sensor_fault_{name}"),
                    value: Value::Number(0.0),
                },
            ]
        })
        .collect();
        ScanFrameV1 {
            scan_id,
            logical_time_ms: time,
            inputs,
        }
    }

    #[test]
    fn scan_frame_is_complete_board_neutral_and_derives_the_reserved_clock() {
        let mut driver = active_runtime(true).into_scan_driver();
        let outcome = driver.scan(frame(0, 100)).unwrap();
        assert_eq!(outcome.scan_id, 0);
        assert_eq!(outcome.logical_time_ms, 100);
        assert_eq!(
            outcome.trace.inputs[RESERVED_CLOCK_INPUT],
            Value::Number(100.0)
        );
        assert_eq!(outcome.trace.requested_intents["pump"], Value::Bool(true));
        assert_eq!(outcome.trace.safe_intents["pump"], Value::Bool(true));
        assert_eq!(driver.next_scan_id(), Some(1));
        assert_eq!(driver.scan_last_time_ms(), Some(100));
    }

    #[test]
    fn restart_inputs_are_protected_and_event_pending_clears_only_after_commit() {
        let mut raw_runtime = active_restart_runtime();
        assert!(raw_runtime
            .set_input("restart_reason", Value::Number(1.0))
            .unwrap_err()
            .to_string()
            .contains("runtime-derived"));
        assert!(raw_runtime
            .set_input("restart_event", Value::Bool(true))
            .unwrap_err()
            .to_string()
            .contains("runtime-derived"));
        assert!(raw_runtime
            .tick()
            .unwrap_err()
            .to_string()
            .contains("require the framed scan driver"));
        let mut driver = raw_runtime.into_scan_driver();
        assert!(driver
            .scan(frame(0, 0))
            .unwrap_err()
            .to_string()
            .contains("boot initialization"));
        assert!(driver.initialize_restart(2, true).is_ok());
        assert!(driver.restart_event_pending());

        let incomplete = ScanFrameV1 {
            inputs: frame(0, 0).inputs[..3].to_vec(),
            ..frame(0, 0)
        };
        assert!(driver.scan(incomplete).is_err());
        assert!(driver.restart_event_pending());

        let first = driver.scan(frame(0, 0)).unwrap();
        assert_eq!(first.trace.inputs["restart_reason"], Value::Number(2.0));
        assert_eq!(first.trace.inputs["restart_event"], Value::Bool(true));
        assert!(!driver.restart_event_pending());

        let mut forged = frame(1, 1);
        forged.inputs.pop();
        forged.inputs.push(ScanInput {
            name: "restart_event".into(),
            value: Value::Bool(true),
        });
        assert!(driver
            .scan(forged)
            .unwrap_err()
            .to_string()
            .contains("runtime-derived"));
        let second = driver.scan(frame(1, 1)).unwrap();
        assert_eq!(second.trace.inputs["restart_reason"], Value::Number(2.0));
        assert_eq!(second.trace.inputs["restart_event"], Value::Bool(false));
        assert!(driver.initialize_restart(3, true).is_err());
    }

    #[test]
    fn rejected_frames_do_not_advance_sequence_time_or_mutate_state() {
        let mut driver = active_runtime(false).into_scan_driver();
        assert!(driver
            .scan(frame(0, SCAN_FRAME_V1_MAX_EXACT_INTEGER + 1))
            .is_err());
        let missing = ScanFrameV1 {
            inputs: frame(0, 0).inputs[..11].to_vec(),
            ..frame(0, 0)
        };
        assert!(driver.scan(missing).is_err());
        assert_eq!(driver.next_scan_id(), Some(0));
        assert_eq!(driver.scan_last_time_ms(), None);

        let mut duplicate = frame(0, 0);
        duplicate.inputs.push(ScanInput {
            name: "__gf_sensor_value_start".into(),
            value: Value::Bool(true),
        });
        assert!(driver.scan(duplicate).is_err());
        let mut reserved = frame(0, 0);
        reserved.inputs.push(ScanInput {
            name: RESERVED_CLOCK_INPUT.into(),
            value: Value::Number(0.0),
        });
        assert!(driver.scan(reserved).is_err());
        let mut wrong_type = frame(0, 0);
        wrong_type.inputs[0].value = Value::Number(1.0);
        assert!(driver.scan(wrong_type).is_err());
        let mut nonfinite = frame(0, 0);
        nonfinite
            .inputs
            .iter_mut()
            .find(|input| input.name == "__gf_sensor_value_moisture")
            .unwrap()
            .value = Value::Number(f64::NAN);
        assert!(driver.scan(nonfinite).is_err());
        assert_eq!(driver.next_scan_id(), Some(0));
        assert_eq!(driver.scan_last_time_ms(), None);

        driver.scan(frame(0, 10)).unwrap();
        assert_eq!(driver.runtime().state("watering"), Some(Value::Bool(true)));
        assert_eq!(driver.runtime().intent("pump"), Some(Value::Bool(true)));
        assert!(driver.scan(frame(2, 11)).is_err());
        assert!(driver.scan(frame(1, 9)).is_err());
        assert_eq!(driver.next_scan_id(), Some(1));
        assert_eq!(driver.scan_last_time_ms(), Some(10));
        assert_eq!(driver.runtime().state("watering"), Some(Value::Bool(true)));
        assert_eq!(driver.runtime().intent("pump"), Some(Value::Bool(true)));
        let runtime = driver.into_runtime();
        assert_eq!(runtime.journal().len(), 1);
    }

    #[test]
    fn sequence_rejects_non_exact_ids_and_stops_after_the_last_exact_id() {
        let mut driver = active_runtime(false).into_scan_driver();
        let too_large = frame(SCAN_FRAME_V1_MAX_EXACT_INTEGER + 1, 0);
        assert!(driver.scan(too_large).is_err());
        driver.next_scan_id = Some(SCAN_FRAME_V1_MAX_EXACT_INTEGER);
        driver
            .scan(frame(SCAN_FRAME_V1_MAX_EXACT_INTEGER, 0))
            .unwrap();
        assert_eq!(driver.next_scan_id(), None);
        assert!(driver
            .scan(frame(SCAN_FRAME_V1_MAX_EXACT_INTEGER, 1))
            .is_err());
    }

    #[test]
    fn fresh_driver_scopes_scan_ids_without_changing_legacy_runtime_lifecycle() {
        let runtime = active_runtime(true);
        {
            let mut first = runtime.into_scan_driver();
            first.scan(frame(0, 10)).unwrap();
            assert_eq!(first.next_scan_id(), Some(1));
            let runtime = first.into_runtime();
            let mut second = runtime.into_scan_driver();
            second.scan(frame(0, 10)).unwrap();
            assert_eq!(second.next_scan_id(), Some(1));
            let mut runtime = second.into_runtime();

            // Legacy callers may still supply the pre-existing runtime clock input.
            runtime.clear_inputs();
            for input in frame(0, 11).inputs {
                let value = if input.name == "__gf_sensor_value_start" {
                    Value::Bool(false)
                } else {
                    input.value
                };
                runtime.set_input(&input.name, value).unwrap();
            }
            runtime
                .set_input(RESERVED_CLOCK_INPUT, Value::Number(11.0))
                .unwrap();
            runtime.tick().unwrap();
            assert_eq!(runtime.journal().len(), 3);
        }
    }

    #[test]
    fn facade_operates_with_the_existing_minimum_bounded_journal_capacity() {
        let module = Module::load(MODULE).unwrap();
        let mut runtime = Runtime::new(0);
        runtime.install(module, false);
        for name in ["pump", "valve"] {
            runtime
                .add_capability(Capability::new("actuator", name, Type::Bool))
                .unwrap();
        }
        runtime.activate().unwrap();
        let mut driver = ScanDriver::new(runtime);
        driver.scan(frame(0, 0)).unwrap();
        assert_eq!(driver.runtime().journal().len(), 1);
    }

    #[test]
    fn shuffled_maximum_frame_rejects_a_same_length_duplicate_before_overwriting_history() {
        let mut module = Module::load(MODULE).unwrap();
        let mut first = frame(0, 0);
        for index in module.inputs.len()..crate::MAX_INPUTS {
            let name = format!("extra_{index}");
            module.inputs.push(Field {
                name: name.clone(),
                value_type: Type::Int,
                default: Value::Int(0),
            });
            first.inputs.push(ScanInput {
                name,
                value: Value::Int(index as i32),
            });
        }
        let mut runtime = Runtime::new(1);
        runtime.install(module, false);
        for name in ["pump", "valve"] {
            runtime
                .add_capability(Capability::new("actuator", name, Type::Bool))
                .unwrap();
        }
        runtime.activate().unwrap();
        let mut driver = runtime.into_scan_driver();
        first.inputs.reverse();
        driver.scan_committed(&first).unwrap();
        let original = driver.runtime().journal().back().unwrap().to_json();
        let mut next = first;
        next.scan_id = 1;
        next.logical_time_ms = 1;
        next.inputs[1].name = next.inputs[0].name.clone();
        let error = driver.scan_committed(&next).unwrap_err();
        assert_eq!(error.message(), "duplicate input extra_127");
        assert_eq!(driver.next_scan_id(), Some(1));
        assert_eq!(
            driver.runtime().journal().back().unwrap().to_json(),
            original
        );
        next.inputs[1].name = "extra_126".into();
        next.inputs[0].value = Value::Int(-1);
        driver.scan_committed(&next).unwrap();
        let inputs = &driver.runtime().journal().back().unwrap().inputs;
        assert_eq!(inputs["extra_127"], Value::Int(-1));
        assert_eq!(inputs["extra_126"], Value::Int(126));
        let mut runtime = driver.into_runtime();
        assert!(runtime
            .tick()
            .unwrap_err()
            .message()
            .contains("missing input"));
    }

    #[test]
    fn failed_core_evaluation_clears_the_frame_before_the_next_attempt() {
        let mut module = Module::load(MODULE).unwrap();
        // Simulate a defensive core-evaluation failure after frame validation;
        // loading normally verifies this expression, but adapters must still
        // clear their complete frame if a core evaluation returns an error.
        module.strategies[0].transitions[0].expression = vec![3, 0xff, 0x00];
        let mut runtime = Runtime::new(8);
        runtime.install(module, false);
        for name in ["pump", "valve"] {
            runtime
                .add_capability(Capability::new("actuator", name, Type::Bool))
                .unwrap();
        }
        runtime.activate().unwrap();
        let mut driver = runtime.into_scan_driver();
        assert!(driver.scan(frame(0, 0)).is_err());
        assert_eq!(driver.next_scan_id(), Some(0));
        assert_eq!(driver.scan_last_time_ms(), None);
        let mut runtime = driver.into_runtime();
        assert!(runtime.tick().is_err());
        assert!(runtime.journal().is_empty());
    }
}

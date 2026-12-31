//! Transactional Rust-owned natural Result and schedule execution.

use crate::settings_stream::{ConfigStream, ConfigValue, SETTINGS_INVALID, SETTINGS_UNAVAILABLE};
use crate::{
    context_vm::*,
    eval_expression_with_preludes,
    natural_context::{self, NaturalFault, NaturalKind, NaturalValue},
    schedule_clock::{ClockSnapshot, ClockTrust, ScheduleClockGate},
    schedule_vm::PulseDescriptor,
    Error, Result, ResultTraceBuffer, Value,
};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

#[path = "context_checkpoint.rs"]
mod checkpoint;

#[derive(Clone, Debug)]
pub struct Activation {
    pub boot_epoch: u64,
    pub terminal_capacity: usize,
    pub bindings: Vec<ProviderBinding>,
}

#[derive(Clone, Debug, Default)]
pub struct Facts {
    pub solars: Vec<SolarContextEvidence>,
    pub schedules: Vec<ScheduleEvidence>,
    pub scheduled_dates: Vec<ScheduledLocalDateFact>,
    pub local_weekdays: Vec<LocalWeekdayFact>,
    pub natural: Vec<ProviderObservation>,
    pub settings: Option<SettingsEvent>,
    pub accounting: Vec<AccountingInput>,
}

// Validate the host's IANA result against the immutable schedule and the
// selected provider row. The core cannot reproduce an IANA conversion.
fn validate_scheduled_dates(descriptors: &[PulseDescriptor], facts: &Facts) -> Result<()> {
    let mut seen = BTreeSet::new();
    for fact in &facts.scheduled_dates {
        if fact.site == 0
            || !(0..=2_932_896).contains(&fact.source_day)
            || fact
                .scheduled_day
                .is_some_and(|day| !(0..=2_932_896).contains(&day))
            || fact.scheduled_day.is_some() == fact.unavailable_reason.is_some()
            || fact.unavailable_reason.is_some_and(|reason| reason != 0)
            || fact.planned_wall_ms > 253_402_300_799_999
            || ![
                &fact.source_key,
                &fact.timezone,
                &fact.provider_revision,
                &fact.context_revision,
                &fact.resolver_revision,
            ]
            .iter()
            .all(|s| bounded(s))
            || !seen.insert((fact.site, fact.source_key.as_str()))
        {
            return Err(invalid("invalid or duplicate scheduled local-date fact"));
        }
        let descriptor = descriptors
            .iter()
            .find_map(|entry| match entry {
                PulseDescriptor::Context(desc) if desc.site == fact.site => Some(desc),
                _ => None,
            })
            .ok_or_else(|| invalid("scheduled local-date site is not a natural schedule"))?;
        let (timezone, source_day, planned, provider_revision, context_revision, filtered) =
            match &descriptor.definition {
                ScheduleDefinition::SolarContext {
                    timezone,
                    weekday_mask,
                    ..
                } => {
                    let row = facts
                        .solars
                        .iter()
                        .find(|e| e.site == fact.site)
                        .and_then(|e| {
                            e.rows
                                .iter()
                                .find(|row| fact.source_key == format!("solar:{}", row.source_day))
                        })
                        .ok_or_else(|| invalid("scheduled local-date Solar source is missing"))?;
                    (
                        timezone,
                        row.source_day,
                        row.scheduled_wall_ms.or(row.fallback_wall_ms),
                        &row.provider_revision,
                        &row.context_revision,
                        weekday_mask.is_some(),
                    )
                }
                ScheduleDefinition::TideRun {
                    timezone,
                    offset_ms,
                    weekday_mask,
                    ..
                } => {
                    let row = facts
                        .schedules
                        .iter()
                        .find(|e| e.site == fact.site)
                        .and_then(|e| {
                            e.rows
                                .iter()
                                .find(|row| fact.source_key == format!("tide:{}", row.event_id))
                        })
                        .ok_or_else(|| invalid("scheduled local-date Tide source is missing"))?;
                    let planned = if row.withdrawn {
                        None
                    } else {
                        row.instant_ms
                            .and_then(|instant| instant.checked_add_signed(*offset_ms))
                    };
                    (
                        timezone,
                        row.source_day,
                        planned,
                        &row.provider_revision,
                        &row.context_revision,
                        weekday_mask.is_some(),
                    )
                }
                _ => {
                    return Err(invalid(
                        "scheduled local-date site is not a natural schedule",
                    ))
                }
            };
        if !filtered
            || fact.timezone != *timezone
            || fact.source_day != source_day
            || Some(fact.planned_wall_ms) != planned
            || fact.provider_revision != *provider_revision
            || fact.context_revision != *context_revision
        {
            return Err(invalid("scheduled local-date fact binding mismatch"));
        }
    }
    for descriptor in descriptors {
        let PulseDescriptor::Context(descriptor) = descriptor else {
            continue;
        };
        match &descriptor.definition {
            ScheduleDefinition::SolarContext {
                weekday_mask: Some(_),
                ..
            } => {
                let evidence = facts
                    .solars
                    .iter()
                    .find(|row| row.site == descriptor.site)
                    .ok_or_else(|| invalid("missing filtered Solar evidence"))?;
                for row in &evidence.rows {
                    let key = format!("solar:{}", row.source_day);
                    if row.scheduled_wall_ms.or(row.fallback_wall_ms).is_some()
                        && !seen.contains(&(descriptor.site, key.as_str()))
                    {
                        return Err(invalid("missing required Solar scheduled local-date fact"));
                    }
                }
            }
            ScheduleDefinition::TideRun {
                high,
                weekday_mask: Some(_),
                ..
            } => {
                let evidence = facts
                    .schedules
                    .iter()
                    .find(|row| row.site == descriptor.site)
                    .ok_or_else(|| invalid("missing filtered Tide evidence"))?;
                for row in &evidence.rows {
                    let key = format!("tide:{}", row.event_id);
                    if !row.withdrawn
                        && row.event_kind == if *high { 1 } else { 2 }
                        && row.instant_ms.is_some()
                        && !seen.contains(&(descriptor.site, key.as_str()))
                    {
                        return Err(invalid("missing required Tide scheduled local-date fact"));
                    }
                }
            }
            _ => {}
        }
    }
    Ok(())
}

#[cfg(test)]
mod scheduled_date_binding_tests {
    use super::*;

    fn tide_descriptor() -> Vec<PulseDescriptor> {
        vec![PulseDescriptor::Context(ScheduleDescriptor {
            clock_hold_ms: None,
            site: 41,
            name: "tide".into(),
            gap_ms: 0,
            definition: ScheduleDefinition::TideRun {
                timezone: "Asia/Seoul".into(),
                provider: "harbor".into(),
                high: true,
                offset_ms: -1_800_000,
                run_ms: 600_000,
                within_ms: 0,
                weekday_mask: Some(127),
            },
            when: vec![],
            cancel: vec![],
        })]
    }

    fn tide_facts() -> Facts {
        Facts {
            schedules: vec![ScheduleEvidence {
                site: 41,
                coverage_start_ms: 1,
                coverage_end_ms: 2,
                provider: None,
                calendar: None,
                rows: vec![Occurrence {
                    source_day: 20_752,
                    slot_key: 0,
                    minute_of_day: 0,
                    fold: 0,
                    event_id: "high-a".into(),
                    event_kind: 1,
                    instant_ms: Some(1_792_941_000_000),
                    withdrawn: false,
                    provider_revision: "harbor-r7".into(),
                    context_revision: "station-r2".into(),
                }],
            }],
            scheduled_dates: vec![ScheduledLocalDateFact {
                site: 41,
                source_key: "tide:high-a".into(),
                source_day: 20_752,
                timezone: "Asia/Seoul".into(),
                planned_wall_ms: 1_792_939_200_000,
                scheduled_day: Some(20_751),
                unavailable_reason: None,
                provider_revision: "harbor-r7".into(),
                context_revision: "station-r2".into(),
                resolver_revision: "iana-r1".into(),
            }],
            ..Facts::default()
        }
    }

    #[test]
    fn tide_date_joins_offset_plan_without_replacing_provider_source_day() {
        let descriptor = tide_descriptor();
        let facts = tide_facts();
        assert!(validate_scheduled_dates(&descriptor, &facts).is_ok());
        let mut mismatched = facts.clone();
        mismatched.scheduled_dates[0].source_day = 20_751;
        assert!(validate_scheduled_dates(&descriptor, &mismatched).is_err());
        let mut mismatched = facts.clone();
        mismatched.scheduled_dates[0].planned_wall_ms += 1;
        assert!(validate_scheduled_dates(&descriptor, &mismatched).is_err());
        let mut mismatched = facts.clone();
        mismatched.scheduled_dates[0].provider_revision = "harbor-r8".into();
        assert!(validate_scheduled_dates(&descriptor, &mismatched).is_err());
    }

    #[test]
    fn repeated_or_unbound_date_facts_reject_entire_frame() {
        let descriptor = tide_descriptor();
        let facts = tide_facts();
        let mut repeated = facts.clone();
        repeated
            .scheduled_dates
            .push(facts.scheduled_dates[0].clone());
        assert!(validate_scheduled_dates(&descriptor, &repeated).is_err());
        let mut unbound = facts.clone();
        unbound.scheduled_dates[0].source_key = "tide:other".into();
        assert!(validate_scheduled_dates(&descriptor, &unbound).is_err());
        let mut unknown = facts;
        unknown.scheduled_dates[0].scheduled_day = None;
        unknown.scheduled_dates[0].unavailable_reason = Some(0);
        assert!(validate_scheduled_dates(&descriptor, &unknown).is_ok());
    }

    #[test]
    fn solar_date_joins_selected_fallback_instant() {
        let descriptors = vec![PulseDescriptor::Context(ScheduleDescriptor {
            clock_hold_ms: None,
            site: 42,
            name: "sunrise".into(),
            gap_ms: 0,
            definition: ScheduleDefinition::SolarContext {
                timezone: "Asia/Seoul".into(),
                latitude: 37.0,
                longitude: 127.0,
                event: 0,
                offset_ms: 0,
                fallback_time_ms: Some(1),
                config_ids: vec![],
                weekday_mask: Some(127),
            },
            when: vec![],
            cancel: vec![],
        })];
        let mut fallback = crate::solar_admission::SolarFact::available(
            20_752,
            1_792_941_000_000,
            "sun-r7",
            "station-r2",
        );
        fallback.scheduled_wall_ms = None;
        fallback.fallback_wall_ms = Some(1_792_939_200_000);
        fallback.availability = crate::solar_admission::SolarFactAvailability::Unavailable;
        fallback.unavailable_reason = Some(1);
        let mut facts = Facts {
            solars: vec![SolarContextEvidence {
                site: 42,
                timezone: "Asia/Seoul".into(),
                latitude: 37.0,
                longitude: 127.0,
                event: 0,
                offset_ms: 0,
                coverage_start_ms: 1,
                coverage_end_ms: 2,
                rows: vec![fallback],
            }],
            scheduled_dates: vec![ScheduledLocalDateFact {
                site: 42,
                source_key: "solar:20752".into(),
                source_day: 20_752,
                timezone: "Asia/Seoul".into(),
                planned_wall_ms: 1_792_939_200_000,
                scheduled_day: Some(20_751),
                unavailable_reason: None,
                provider_revision: "sun-r7".into(),
                context_revision: "station-r2".into(),
                resolver_revision: "iana-r1".into(),
            }],
            ..Facts::default()
        };
        assert!(validate_scheduled_dates(&descriptors, &facts).is_ok());
        facts.scheduled_dates[0].planned_wall_ms = 1_792_941_000_000;
        assert!(validate_scheduled_dates(&descriptors, &facts).is_err());
    }
}

/// A Result produced from a Rust ledger, never decoded from caller projections.
#[derive(Clone, Debug)]
pub struct AccountingInput {
    site: u32,
    account: String,
    event: String,
    timezone: String,
    value: std::result::Result<i32, u8>,
}

// Keep the exact-count boundary on the production ledger-to-Result path. A
// boundary test must not manufacture billions of records or inject a Result.
fn exact_event_count(value: u64) -> std::result::Result<i32, u8> {
    i32::try_from(value).map_err(|_| 4)
}

#[cfg(test)]
mod event_count_boundary_tests {
    use super::exact_event_count;

    #[test]
    fn exact_int_boundary_returns_count_overflow_without_wrapping() {
        assert_eq!(exact_event_count(0), Ok(0));
        assert_eq!(exact_event_count(i32::MAX as u64), Ok(i32::MAX));
        assert_eq!(exact_event_count(i32::MAX as u64 + 1), Err(4));
        assert_eq!(exact_event_count(u64::MAX), Err(4));
    }
}

impl AccountingInput {
    pub fn from_ledger(
        site: u32,
        account: String,
        event: String,
        timezone: String,
        ledger: &crate::accounting::AccountingLedger,
        event_type: u32,
        local_day: Option<i32>,
        durable_ack: bool,
        unavailable_fault: u8,
    ) -> Result<Self> {
        if site == 0
            || event_type == 0
            || ![&account, &event, &timezone].iter().all(|s| bounded(s))
            || !(1..=3).contains(&unavailable_fault)
            || local_day.is_some_and(|d| !(0..=2_932_896).contains(&d))
        {
            return Err(invalid("invalid accounting Result binding"));
        }
        let value = match local_day {
            None => Err(0),
            Some(_) if !durable_ack => Err(unavailable_fault),
            Some(day) => match ledger.event_count(event_type, day) {
                crate::accounting::LedgerRead::Known(value) => exact_event_count(value),
                crate::accounting::LedgerRead::Unknown => Err(unavailable_fault),
            },
        };
        Ok(Self {
            site,
            account,
            event,
            timezone,
            value,
        })
    }
}

#[derive(Clone)]
pub(crate) struct ContextRuntime {
    // Only Context descriptors have an engine. Scalar projections and the
    // checkpoint still use the full, interleaved descriptor order.
    engines: Vec<crate::context_schedule::Engine>,
    configs: Arc<[ConfigStream]>,
    bindings: Arc<[ProviderBinding]>,
    pub boot_epoch: u64,
    settings_revision: u64,
    last_event_position: Option<u64>,
    // These histories can contain thousands of entries. Keep the committed
    // copy until a scan actually adds an event or a new calendar revision.
    event_ids: Arc<BTreeSet<String>>,
    sequential_operator: bool,
    restored_once: bool,
    calendar_revisions: Arc<BTreeMap<(String, String), crate::work_calendar::WorkCalendarSnapshot>>,
    capacity: usize,
    clock: ScheduleClockGate,
}

fn schedules(descriptors: &[PulseDescriptor]) -> impl Iterator<Item = &ScheduleDescriptor> {
    descriptors
        .iter()
        .filter_map(|descriptor| match descriptor {
            PulseDescriptor::Context(d) => Some(d),
            _ => None,
        })
}

impl ContextRuntime {
    // Both scan and restore produce each next engine independently. Copying
    // the current engines here would duplicate their histories just to drop them.
    fn stage_without_engines(&self, count: usize) -> Self {
        Self {
            engines: Vec::with_capacity(count),
            configs: self.configs.clone(),
            bindings: self.bindings.clone(),
            boot_epoch: self.boot_epoch,
            settings_revision: self.settings_revision,
            last_event_position: self.last_event_position,
            event_ids: self.event_ids.clone(),
            sequential_operator: self.sequential_operator,
            restored_once: self.restored_once,
            calendar_revisions: self.calendar_revisions.clone(),
            capacity: self.capacity,
            clock: self.clock.clone(),
        }
    }

    fn preflight_consumers(
        &self,
        descriptors: &[PulseDescriptor],
        candidates: &[(usize, ConfigValue, u64)],
        trusted_wall_ms: Option<u64>,
    ) -> Result<()> {
        for (d, engine) in schedules(descriptors).zip(&self.engines) {
            let id = match &d.definition {
                ScheduleDefinition::Periodic { every, .. } => every.id,
                ScheduleDefinition::UtcRange {
                    duration, start, ..
                } => {
                    if start.id != 0 {
                        start.id
                    } else {
                        duration.id
                    }
                }
                ScheduleDefinition::ConfigDailySlots { config_id, .. } => *config_id,
                _ => continue,
            };
            let Some((index, value, _)) = candidates
                .iter()
                .find(|(i, _, _)| self.configs[*i].descriptor.id == id)
            else {
                continue;
            };
            let proposal = match value {
                ConfigValue::Scalar(Value::Number(n))
                    if self.configs[*index].descriptor.semantic_type == "TimeOfDay" =>
                {
                    SettingValue::SharedTimeOfDay(*n as u64)
                }
                ConfigValue::Scalar(Value::Number(n)) => SettingValue::SharedDuration(*n as u64),
                ConfigValue::Slots(slots) => SettingValue::SharedSlots(slots.clone()),
                _ => return Err(invalid("missing setting payload for schedule")),
            };
            engine.preflight_setting(d, Some(&proposal), trusted_wall_ms)?;
        }
        Ok(())
    }

    pub(crate) fn settings_revision(&self) -> u64 {
        self.settings_revision
    }

    pub(crate) fn scalar_setting(&self, id: u32) -> Option<Value> {
        let stream = self
            .configs
            .iter()
            .find(|stream| stream.descriptor.id == id)?;
        match stream.current.as_ref().ok()? {
            ConfigValue::Scalar(value) => Some(*value),
            ConfigValue::Slots(_) => None,
        }
    }
}

impl crate::Runtime {
    fn settings_descriptors(&self) -> Result<&[PulseDescriptor]> {
        let selected = self
            .active_strategy
            .ok_or_else(|| invalid("inactive context"))?;
        let requirements = self
            .module
            .as_ref()
            .and_then(|m| m.schedule_requirements())
            .ok_or_else(|| invalid("no context requirements"))?;
        Ok(&requirements.strategies[selected].schedules)
    }

    /// Opt in immediately after activation, before restoration or the first scan.
    /// Only successful operator edits named `operator-{base_revision}` are accepted.
    /// This excludes temporary returns, so deleted row keys cannot be reintroduced.
    pub fn enable_sequential_operator_settings(&mut self) -> Result<()> {
        let context = self
            .context_runtime
            .as_mut()
            .ok_or_else(|| invalid("no context runtime"))?;
        if self.next_tick != 1
            || context.restored_once
            || context.settings_revision != 0
            || context.sequential_operator
        {
            return Err(invalid("sequential settings require fresh activation"));
        }
        context.sequential_operator = true;
        for engine in &mut context.engines {
            engine.enable_sequential_range();
        }
        Ok(())
    }

    /// Import a config-only checkpoint into a pristine solar observer. The caller
    /// authenticates the old record and exact schema; no old module is executed.
    pub fn import_solar_settings(&self, fingerprint: u64, bytes: &[u8]) -> Result<Vec<u8>> {
        let desc = self.settings_descriptors()?;
        let module = self
            .module
            .as_ref()
            .ok_or_else(|| invalid("missing module"))?;
        let mut target = self
            .context_runtime
            .as_deref()
            .cloned()
            .ok_or_else(|| invalid("no context"))?;
        let n = target.configs.len();
        if self.next_tick != 1 || target.restored_once || !target.sequential_operator
            || target.settings_revision != 0 || module.bytecode_format_version() != 30
            || n == 0 || n >= desc.len() || !target.bindings.is_empty()
            || !desc[..n].iter().all(|d| matches!(d, PulseDescriptor::Config(_)))
            || !desc[n..].iter().all(|d| matches!(d, PulseDescriptor::Context(c) if matches!(c.definition, ScheduleDefinition::SolarContext { .. })))
        { return Err(invalid("expected fresh solar observer")); }
        let old = target.restored(&desc[..n], fingerprint, bytes)?;
        if old
            .configs
            .iter()
            .any(|c| c.current.is_err() || c.descriptor.kind == 3)
        {
            return Err(invalid("invalid scalar settings"));
        }
        target.configs = old.configs;
        target.settings_revision = old.settings_revision;
        target.snapshot(desc, module.fingerprint)
    }

    /// Offline conversion only: a restored settings-only stream into a fresh
    /// program. Never transfer schedule cursors or change either live runtime.
    pub fn migrated_settings_checkpoint(&self, old: &Self) -> Result<Vec<u8>> {
        let from = old
            .context_runtime
            .as_ref()
            .ok_or_else(|| invalid("missing old context"))?;
        let mut to = self
            .context_runtime
            .as_deref()
            .cloned()
            .ok_or_else(|| invalid("missing new context"))?;
        let module = self
            .module
            .as_ref()
            .ok_or_else(|| invalid("missing module"))?;
        let descriptors = self.settings_descriptors()?;
        if old.next_tick != 1 || self.next_tick != 1 || !from.restored_once || to.restored_once
            || !from.sequential_operator || !to.sequential_operator || to.settings_revision != 0
            || old.module.as_ref().map(|m| m.bytecode_format_version()) != Some(11)
            || module.bytecode_format_version() != 30 || from.configs.is_empty()
            || from.configs.len() != to.configs.len()
            || old.settings_descriptors()?.iter().any(|d| !matches!(d, PulseDescriptor::Config(_)))
            || descriptors.iter().any(|d| match d {
                PulseDescriptor::Config(_) | PulseDescriptor::Weekday(_) => false,
                // Only the fresh target owns solar cursors. Never import a past event.
                PulseDescriptor::Context(c) if matches!(c.definition, ScheduleDefinition::SolarContext { .. }) => false,
                PulseDescriptor::Context(c) => !matches!(&c.definition, ScheduleDefinition::Periodic { every, .. } if every.id == 0),
                _ => true,
            })
        { return Err(invalid("incompatible settings migration")); }
        for (src, dst) in from.configs.iter().zip(to.configs.iter()) {
            if src.descriptor != dst.descriptor || src.descriptor.kind == 3 || src.current.is_err()
            {
                return Err(invalid("incompatible scalar setting"));
            }
        }
        to.configs = from.configs.clone();
        to.settings_revision = from.settings_revision;
        to.last_event_position = from.last_event_position;
        let bytes = to.snapshot(descriptors, module.fingerprint)?;
        to.restored(descriptors, module.fingerprint, &bytes)?;
        Ok(bytes)
    }

    /// Validate a proposed operator batch without assigning keys or publishing an emission.
    /// The actual scan repeats these checks against its own clock and current state.
    pub fn preflight_operator_settings(
        &self,
        changes: &[SettingChange],
        trusted_wall_ms: Option<u64>,
    ) -> Result<()> {
        let context = self
            .context_runtime
            .as_ref()
            .ok_or_else(|| invalid("no context runtime"))?;
        if changes.is_empty()
            || changes.len() > context.configs.len()
            || context.settings_revision >= MAX_EXACT
            || trusted_wall_ms.is_some_and(|ms| ms > 253_402_300_799_999)
        {
            return Err(invalid("invalid operator settings batch"));
        }
        let mut seen = BTreeSet::new();
        let mut candidates = Vec::with_capacity(changes.len());
        for change in changes {
            let (index, stream) = context
                .configs
                .iter()
                .enumerate()
                .find(|(_, c)| c.descriptor.id == change.id && c.descriptor.operator_editable)
                .ok_or_else(|| invalid("unknown or readonly operator setting"))?;
            if !seen.insert(change.id) {
                return Err(invalid("duplicate operator setting"));
            }
            let (value, next_key) = change
                .result
                .as_ref()
                .ok()
                .and_then(|v| stream.validate(&change.semantic_type, v))
                .ok_or_else(|| invalid("invalid operator settings payload"))?;
            candidates.push((index, value, next_key));
        }
        context.preflight_consumers(self.settings_descriptors()?, &candidates, trusted_wall_ms)
    }

    /// Borrow the committed value, including allocated TimeSlots row keys.
    pub fn context_setting(&self, id: u32) -> Option<&ConfigValue> {
        self.context_runtime
            .as_ref()?
            .configs
            .iter()
            .find(|c| c.descriptor.id == id)?
            .current
            .as_ref()
            .ok()
    }

    /// Read the committed live UTC Range view without reconstructing a journal.
    pub fn context_live_range(&self, site: u32) -> Option<crate::context_schedule::LiveRange<'_>> {
        let index = schedules(self.settings_descriptors().ok()?).position(|d| d.site == site)?;
        self.context_runtime
            .as_ref()?
            .engines
            .get(index)?
            .live_range()
    }
}

pub(crate) struct Stage {
    pub runtime: ContextRuntime,
    pub projections: Vec<[Value; 3]>,
    pub trace: Vec<Observation>,
}

impl Stage {
    // The engine is large. Consume the result after its producer returns so
    // the push does not add another engine-sized slot to the evaluator frame.
    #[inline(never)]
    fn push_schedule(
        &mut self,
        result: Result<(crate::context_schedule::Engine, Decision)>,
    ) -> Result<()> {
        let (next, decision) = result?;
        self.runtime.engines.push(next);
        self.projections.push([
            Value::Bool(decision.due),
            Value::Bool(decision.missed),
            Value::Bool(decision.active),
        ]);
        self.trace.extend(decision.observations);
        Ok(())
    }
}

fn invalid(message: &str) -> Error {
    Error::new(message)
}
const MAX_EXACT: u64 = 9_007_199_254_740_991;
const MAX_CALENDAR_REVISIONS: usize = 128;
const MAX_CALENDAR_CELLS: usize = 8192;

fn bounded(value: &str) -> bool {
    !value.is_empty() && value.len() <= 128
}

fn calendar_binding(descriptor: &PulseDescriptor) -> Option<(&str, &str)> {
    match descriptor {
        PulseDescriptor::Calendar(d) => Some((&d.calendar, &d.timezone)),
        PulseDescriptor::Context(d) => match &d.definition {
            ScheduleDefinition::CalendarDaily {
                calendar, timezone, ..
            }
            | ScheduleDefinition::HolidayDaily {
                calendar, timezone, ..
            }
            | ScheduleDefinition::CalendarRange {
                calendar, timezone, ..
            } => Some((calendar, timezone)),
            _ => None,
        },
        _ => None,
    }
}

impl ContextRuntime {
    pub(crate) fn new(descriptors: &[PulseDescriptor], activation: &Activation) -> Result<Self> {
        if descriptors.is_empty()
            || !(1..=4096).contains(&activation.terminal_capacity)
            || activation.bindings.len() > 128
        {
            return Err(invalid("invalid context activation bounds"));
        }
        let mut names = BTreeSet::new();
        for binding in &activation.bindings {
            if binding.kind > 2
                || binding.max_uncertainty_ms > 9_007_199_254_740_991
                || [
                    &binding.provider,
                    &binding.namespace,
                    &binding.station,
                    &binding.binding_revision,
                    &binding.location,
                    &binding.timezone,
                    &binding.criteria,
                ]
                .iter()
                .any(|s| !bounded(s))
                || !names.insert(binding.provider.as_str())
            {
                return Err(invalid("invalid or duplicate provider binding"));
            }
        }
        let mut used = BTreeSet::new();
        let mut engines = Vec::with_capacity(schedules(descriptors).count());
        for descriptor in descriptors {
            let requirement = match descriptor {
                PulseDescriptor::Natural(d) => Some((
                    d.provider.as_str(),
                    if d.kind == NaturalKind::Tide { 0 } else { 1 },
                    None,
                )),
                PulseDescriptor::Accounting(_)
                | PulseDescriptor::Config(_)
                | PulseDescriptor::Weekday(_) => None,
                PulseDescriptor::Calendar(d) => {
                    Some((d.calendar.as_str(), 2, Some(d.timezone.as_str())))
                }
                PulseDescriptor::Context(d) => match &d.definition {
                    ScheduleDefinition::TideRun {
                        provider, timezone, ..
                    } => Some((provider.as_str(), 0, Some(timezone.as_str()))),
                    ScheduleDefinition::CalendarDaily {
                        calendar, timezone, ..
                    }
                    | ScheduleDefinition::HolidayDaily {
                        calendar, timezone, ..
                    }
                    | ScheduleDefinition::CalendarRange {
                        calendar, timezone, ..
                    } => Some((calendar.as_str(), 2, Some(timezone.as_str()))),
                    _ => None,
                },
                _ => {
                    return Err(invalid(
                        "context activation cannot mix legacy schedule packets",
                    ))
                }
            };
            if let Some((provider, kind, timezone)) = requirement {
                let binding = activation
                    .bindings
                    .iter()
                    .find(|b| b.provider == provider)
                    .ok_or_else(|| invalid("missing declared provider binding"))?;
                if binding.kind != kind || timezone.is_some_and(|zone| binding.timezone != zone) {
                    return Err(invalid("provider kind or timezone binding mismatch"));
                }
                used.insert(provider);
            }
            if let PulseDescriptor::Context(d) = descriptor {
                engines.push(crate::context_schedule::Engine::new(
                    d,
                    activation.boot_epoch,
                    activation.terminal_capacity,
                )?);
            }
        }
        if used.len() != activation.bindings.len() {
            return Err(invalid("unused provider activation binding"));
        }
        Ok(Self {
            engines,
            configs: descriptors
                .iter()
                .filter_map(|d| match d {
                    PulseDescriptor::Config(d) => Some(ConfigStream::new(d.clone())),
                    _ => None,
                })
                .collect::<Result<Vec<_>>>()?
                .into(),
            bindings: Arc::from(activation.bindings.as_slice()),
            boot_epoch: activation.boot_epoch,
            settings_revision: 0,
            last_event_position: None,
            event_ids: Arc::default(),
            sequential_operator: false,
            restored_once: false,
            calendar_revisions: Arc::default(),
            capacity: activation.terminal_capacity,
            clock: ScheduleClockGate::new(9_007_199_254_740_991, activation.boot_epoch)?,
        })
    }

    pub(crate) fn stage_daily_paused(
        &self,
        descriptors: &[PulseDescriptor],
        clock: ClockSnapshot<'_>,
    ) -> Result<Self> {
        let mut staged = self.clone();
        staged.clock.poll(clock)?;
        let mut observed = false;
        for (desc, engine) in schedules(descriptors).zip(&mut staged.engines) {
            if !matches!(
                desc.definition,
                ScheduleDefinition::UtcDaily { .. } | ScheduleDefinition::CivilPulse { .. }
            ) {
                continue;
            }
            observed = true;
            engine.observe_daily_paused(desc, clock)?;
        }
        if !observed {
            return Err(invalid("missing UTC Daily descriptor"));
        }
        Ok(staged)
    }

    fn validate_observation(&self, observation: &ProviderObservation) -> Result<()> {
        let binding = self
            .bindings
            .iter()
            .find(|b| b.provider == observation.binding.provider)
            .ok_or_else(|| invalid("unbound provider observation"))?;
        if binding != &observation.binding {
            return Err(invalid("provider observation binding mismatch"));
        }
        if !bounded(&observation.provider_revision)
            || observation.coverage_start_ms >= observation.coverage_end_ms
            || observation.expires_at_ms < observation.coverage_start_ms
            || observation.fault.is_some_and(|f| f > 5)
            || [
                observation.coverage_start_ms,
                observation.coverage_end_ms,
                observation.expires_at_ms,
                observation.uncertainty_ms,
            ]
            .iter()
            .any(|v| *v > MAX_EXACT)
            || observation.classifications.len() > 8
            || observation.classifications.iter().any(|s| !bounded(s))
            || observation
                .classifications
                .iter()
                .collect::<BTreeSet<_>>()
                .len()
                != observation.classifications.len()
        {
            return Err(invalid("malformed provider observation"));
        }
        Ok(())
    }

    pub(crate) fn stage(
        &self,
        descriptors: &[PulseDescriptor],
        clock: ClockSnapshot<'_>,
        facts: &Facts,
        inputs: &mut [Value],
        state: &[Value],
        trace: &mut ResultTraceBuffer,
        program_fingerprint: u64,
        position: u64,
    ) -> Result<Stage> {
        let mut staged = Stage {
            runtime: self.stage_without_engines(self.engines.len()),
            projections: Vec::with_capacity(descriptors.len()),
            trace: Vec::with_capacity(descriptors.len().saturating_sub(self.engines.len())),
        };
        staged.runtime.clock.poll(clock)?;
        let mut weekday_facts = BTreeMap::new();
        for fact in &facts.local_weekdays {
            let valid = descriptors.iter().any(|entry| {
                matches!(entry, PulseDescriptor::Weekday(d)
                    if d.site == fact.site && d.timezone == fact.timezone)
                    || matches!(entry, PulseDescriptor::Calendar(d)
                        if d.site == fact.site && d.timezone != "UTC" && d.timezone == fact.timezone)
            });
            if !valid
                || clock.trust != ClockTrust::Trusted
                || clock.wall_ms != Some(fact.wall_ms)
                || fact.local_day > 2_932_896
                || u64::from(fact.local_day).abs_diff(fact.wall_ms / 86_400_000) > 1
                || weekday_facts.insert(fact.site, fact).is_some()
            {
                return Err(invalid("invalid or duplicate local weekday fact"));
            }
        }
        for entry in descriptors {
            if let PulseDescriptor::Weekday(d) = entry {
                let fact = weekday_facts.get(&d.site);
                let value = fact.map(|date| d.mask & (1 << ((date.local_day + 4) % 7)) != 0);
                inputs[usize::from(d.ok_input)] = Value::Bool(value.is_some());
                inputs[usize::from(d.value_input)] = Value::Bool(value.unwrap_or(false));
                inputs[usize::from(d.fault_input)] = Value::Number(0.0);
                staged.trace.push(Observation {
                    site: d.site,
                    occurrence_id: format!("{}:weekday", d.site),
                    planned_ms: clock.wall_ms,
                    decision: value
                        .map_or_else(|| "Fault(ClockUnknown)".into(), |v| format!("Ok({v})")),
                    provider_revision: String::new(),
                    context_revision: d.timezone.clone(),
                    solar_fallback: None,
                    source_day: None,
                    scheduled_day: fact.map(|date| date.local_day as i32),
                    date_resolver_revision: None,
                    solar_unavailable_reason: None,
                    clock_provenance: None,
                    clock_source_revision: clock.source_revision.map(str::to_owned),
                    clock_uncertainty_ms: clock.uncertainty_ms,
                    unknown_reason: value.is_none().then(|| "ClockUnknown".into()),
                });
            }
        }
        let expected = descriptors
            .iter()
            .filter(|d| matches!(d, PulseDescriptor::Calendar(_)) || matches!(d, PulseDescriptor::Context(c) if !matches!(c.definition, ScheduleDefinition::AtPulse { .. } | ScheduleDefinition::AtWindow { .. } | ScheduleDefinition::UtcDaily { .. } | ScheduleDefinition::SolarContext { .. })))
            .count();
        if facts.schedules.len() != expected || facts.natural.len() > self.bindings.len() {
            return Err(invalid("context facts do not match installed requirements"));
        }
        let mut providers = BTreeSet::new();
        for observation in &facts.natural {
            self.validate_observation(observation)?;
            if !providers.insert(observation.binding.provider.as_str()) {
                return Err(invalid("duplicate natural observation"));
            }
            if !descriptors.iter().any(|d| matches!(d, PulseDescriptor::Natural(n) if n.provider == observation.binding.provider)) {
                return Err(invalid("unexpected natural observation"));
            }
        }
        let accounting_count = descriptors
            .iter()
            .filter(|d| matches!(d, PulseDescriptor::Accounting(_)))
            .count();
        if facts.accounting.len() != accounting_count {
            return Err(invalid("missing accounting ledger Result binding"));
        }
        let mut accounting_sites = BTreeSet::new();
        for input in &facts.accounting {
            if !accounting_sites.insert(input.site) {
                return Err(invalid("duplicate accounting Result binding"));
            }
            let d = descriptors
                .iter()
                .find_map(|d| match d {
                    PulseDescriptor::Accounting(d) if d.site == input.site => Some(d),
                    _ => None,
                })
                .ok_or_else(|| invalid("unexpected accounting Result binding"))?;
            if input.account != d.account || input.event != d.event || input.timezone != d.timezone
            {
                return Err(invalid("accounting Result identity mismatch"));
            }
            let (ok, value, fault) = match input.value {
                Ok(count) => (true, count, 0),
                Err(fault) => (false, 0, fault),
            };
            inputs[usize::from(d.ok_input)] = Value::Bool(ok);
            inputs[usize::from(d.value_input)] = Value::Int(value);
            inputs[usize::from(d.fault_input)] = Value::Number(f64::from(fault));
            staged.trace.push(Observation {
                solar_fallback: None,
                source_day: None,
                scheduled_day: None,
                date_resolver_revision: None,
                solar_unavailable_reason: None,
                clock_provenance: None,
                clock_source_revision: None,
                clock_uncertainty_ms: None,
                unknown_reason: None,
                site: d.site,
                occurrence_id: String::new(),
                planned_ms: None,
                decision: format!("{:?}", input.value),
                provider_revision: String::new(),
                context_revision: input.event.clone(),
            });
        }
        let mut sites = BTreeSet::new();
        let solar_count = descriptors
            .iter()
            .filter(|d| {
                matches!(
                    d,
                    PulseDescriptor::Context(ScheduleDescriptor {
                        definition: ScheduleDefinition::SolarContext { .. },
                        ..
                    })
                )
            })
            .count();
        if facts.solars.len() != solar_count {
            return Err(invalid("missing Solar context facts binding"));
        }
        let mut solar_sites = BTreeSet::new();
        for solar in &facts.solars {
            if !solar_sites.insert(solar.site) || !descriptors.iter().any(|d| matches!(d,
                PulseDescriptor::Context(ScheduleDescriptor { site, definition: ScheduleDefinition::SolarContext { .. }, .. }) if *site == solar.site))
            { return Err(invalid("unknown or duplicate Solar context site")); }
        }
        validate_scheduled_dates(descriptors, facts)?;
        for evidence in &facts.schedules {
            if !sites.insert(evidence.site)
                || !descriptors.iter().any(|d| {
                    matches!(
                        d,
                        PulseDescriptor::Context(_) | PulseDescriptor::Calendar(_)
                    ) && d.site() == evidence.site
                })
            {
                return Err(invalid("unknown or duplicate context schedule site"));
            }
            if evidence.rows.len() > 4096
                || evidence.coverage_start_ms >= evidence.coverage_end_ms
                || evidence.coverage_end_ms > MAX_EXACT
            {
                return Err(invalid("invalid context occurrence bounds"));
            }
            let descriptor = descriptors
                .iter()
                .find(|d| d.site() == evidence.site)
                .ok_or_else(|| invalid("unknown context schedule site"))?;
            if let Some((calendar, timezone)) = calendar_binding(descriptor) {
                if evidence.provider.is_some()
                    || matches!(descriptor, PulseDescriptor::Calendar(_))
                        && !evidence.rows.is_empty()
                {
                    return Err(invalid(
                        "unexpected calendar Result provider or occurrence payload",
                    ));
                }
                if let Some(snapshot) = &evidence.calendar {
                    if ![
                        &snapshot.calendar_id,
                        &snapshot.revision,
                        &snapshot.timezone,
                    ]
                    .iter()
                    .all(|s| bounded(s))
                        || snapshot.expires_at_ms > MAX_EXACT
                    {
                        return Err(invalid("invalid calendar snapshot bounds"));
                    }
                    crate::work_calendar::evaluate(
                        crate::work_calendar::DayQuery {
                            calendar_id: calendar,
                            timezone,
                            date: snapshot.covered_from_date,
                            selector: crate::work_calendar::DaySelector::Workday,
                            now_ms: 0,
                        },
                        Some(snapshot),
                    )
                    .map_err(|_| invalid("invalid calendar snapshot"))?;
                }
            }
            if matches!(descriptor, PulseDescriptor::Calendar(_)) {
                continue;
            }
            let definition = descriptors
                .iter()
                .find_map(|d| match d {
                    PulseDescriptor::Context(d) if d.site == evidence.site => Some(&d.definition),
                    _ => None,
                })
                .ok_or_else(|| invalid("unknown context schedule site"))?;
            match definition {
                ScheduleDefinition::SolarContext { .. } => {
                    return Err(invalid("Solar requires Solar facts, not civil evidence"))
                }
                ScheduleDefinition::AtPulse { .. }
                | ScheduleDefinition::AtWindow { .. }
                | ScheduleDefinition::UtcDaily { .. } => {
                    return Err(invalid("schedule occurrences are computed by the core"))
                }
                ScheduleDefinition::Periodic { .. } | ScheduleDefinition::UtcRange { .. } => {
                    if evidence.provider.is_some()
                        || evidence.calendar.is_some()
                        || !evidence.rows.is_empty()
                    {
                        return Err(invalid("unexpected Periodic evidence payload"));
                    }
                }
                ScheduleDefinition::TideRun { provider, .. } => {
                    if evidence.calendar.is_some()
                        || evidence
                            .provider
                            .as_ref()
                            .is_some_and(|p| p.binding.provider != *provider)
                    {
                        return Err(invalid("Tide provider payload mismatch"));
                    }
                }
                ScheduleDefinition::CalendarDaily {
                    calendar, timezone, ..
                }
                | ScheduleDefinition::HolidayDaily {
                    calendar, timezone, ..
                }
                | ScheduleDefinition::CalendarRange {
                    calendar, timezone, ..
                } => {
                    if evidence.provider.is_some() {
                        return Err(invalid("unexpected Calendar provider payload"));
                    }
                    if let Some(snapshot) = &evidence.calendar {
                        if ![
                            &snapshot.calendar_id,
                            &snapshot.revision,
                            &snapshot.timezone,
                        ]
                        .iter()
                        .all(|s| bounded(s))
                            || snapshot.expires_at_ms > MAX_EXACT
                        {
                            return Err(invalid("invalid calendar snapshot bounds"));
                        }
                        crate::work_calendar::evaluate(
                            crate::work_calendar::DayQuery {
                                calendar_id: calendar,
                                timezone,
                                date: snapshot.covered_from_date,
                                selector: crate::work_calendar::DaySelector::Workday,
                                now_ms: 0,
                            },
                            Some(snapshot),
                        )
                        .map_err(|_| invalid("invalid calendar snapshot"))?;
                    }
                }
                _ => {
                    if evidence.provider.is_some() || evidence.calendar.is_some() {
                        return Err(invalid("unexpected civil evidence payload"));
                    }
                }
            }
            if let Some(provider) = &evidence.provider {
                self.validate_observation(provider)?;
            }
        }
        // One scan observes one version of each provider. Classification payloads
        // and occurrence rows are separate views of that same immutable envelope.
        let observations: Vec<_> = facts
            .natural
            .iter()
            .chain(facts.schedules.iter().filter_map(|s| s.provider.as_ref()))
            .collect();
        for (index, observation) in observations.iter().enumerate() {
            for (prior_index, prior) in observations[..index].iter().enumerate() {
                // Empty occurrence-side labels omit the classification payload;
                // natural-side empty labels certify an empty classification set.
                let compare_classes = !observation.classifications.is_empty()
                    && (prior_index < facts.natural.len() || !prior.classifications.is_empty());
                if prior.binding.provider == observation.binding.provider
                    && (prior.binding != observation.binding
                        || prior.provider_revision != observation.provider_revision
                        || prior.coverage_start_ms != observation.coverage_start_ms
                        || prior.coverage_end_ms != observation.coverage_end_ms
                        || prior.expires_at_ms != observation.expires_at_ms
                        || prior.uncertainty_ms != observation.uncertainty_ms
                        || prior.fault != observation.fault
                        || compare_classes
                            && prior.classifications.iter().collect::<BTreeSet<_>>()
                                != observation.classifications.iter().collect::<BTreeSet<_>>())
                {
                    return Err(invalid("inconsistent shared provider snapshot"));
                }
            }
        }
        // A calendar binding is one immutable envelope for the entire scan,
        // including absence. Do not allow two sites to observe different days,
        // revisions, policies, or availability from the same binding.
        let mut calendars = BTreeMap::new();
        for evidence in &facts.schedules {
            let calendar = descriptors
                .iter()
                .find(|d| d.site() == evidence.site)
                .and_then(calendar_binding)
                .map(|(calendar, _)| calendar);
            if let Some(calendar) = calendar {
                if let Some(prior) = calendars.insert(calendar, &evidence.calendar) {
                    if prior != &evidence.calendar {
                        return Err(invalid("inconsistent shared calendar snapshot"));
                    }
                }
                if let Some(snapshot) = &evidence.calendar {
                    staged.runtime.remember_calendar(snapshot)?;
                }
            }
        }
        if let Some(event) = &facts.settings {
            if event.program_fingerprint != program_fingerprint
                || !bounded(&event.event_id)
                || event.base_revision != self.settings_revision
                || event.position != position
                || self
                    .last_event_position
                    .is_some_and(|last| event.position <= last)
                || self.event_ids.contains(&event.event_id)
                || event.changes.is_empty()
                || event.changes.len() > self.configs.len()
                || self.settings_revision >= MAX_EXACT
                || event.position > MAX_EXACT
                || if self.sequential_operator {
                    event.origin != SettingsOrigin::OperatorEdit
                        || event.event_id != format!("operator-{}", self.settings_revision)
                        || event.changes.iter().any(|change| change.result.is_err())
                } else {
                    self.event_ids.len() >= self.capacity
                }
            {
                return Err(invalid("invalid or stale settings transaction"));
            }
            let mut changes = BTreeSet::new();
            let mut candidates = Vec::new();
            let mut group_fault = None;
            let mut explicit_fault = None;
            for change in &event.changes {
                let Some((index, config)) = self
                    .configs
                    .iter()
                    .enumerate()
                    .find(|(_, c)| c.descriptor.id == change.id)
                else {
                    return Err(invalid("unknown settings stream target"));
                };
                if !changes.insert(change.id)
                    || event.origin != SettingsOrigin::ProducerObservation
                        && !config.descriptor.operator_editable
                {
                    return Err(invalid("invalid settings target"));
                }
                match &change.result {
                    Err(fault) if *fault <= SETTINGS_UNAVAILABLE => {
                        if explicit_fault.is_some_and(|old| old != *fault) {
                            return Err(invalid("conflicting explicit settings faults"));
                        }
                        explicit_fault = Some(*fault);
                    }
                    Err(_) => return Err(invalid("invalid settings fault tag")),
                    Ok(value) => {
                        if matches!(value, ConfigValue::Scalar(Value::Number(n)) if !n.is_finite())
                        {
                            return Err(invalid("nonfinite settings packet"));
                        }
                        if !bounded(&change.semantic_type)
                            || matches!(value, ConfigValue::Slots(slots) if slots.len() > 4096)
                        {
                            return Err(invalid("settings payload exceeds transport bounds"));
                        }
                        let candidate = if event.origin == SettingsOrigin::TemporaryReturn {
                            config.validate_temporary_return(&change.semantic_type, value)
                        } else {
                            config.validate(&change.semantic_type, value)
                        };
                        if let Some((value, next_key)) = candidate {
                            if !config.descriptor.operator_editable
                                && value != config.descriptor.initial
                            {
                                return Err(invalid(
                                    "producer cannot change readonly config payload",
                                ));
                            }
                            candidates.push((index, value, next_key));
                        } else {
                            group_fault = Some(SETTINGS_INVALID);
                            staged.trace.push(Observation {
                                solar_fallback: None,
                                source_day: None,
                                scheduled_day: None,
                                date_resolver_revision: None,
                                solar_unavailable_reason: None,
                                clock_provenance: None,
                                clock_source_revision: None,
                                clock_uncertainty_ms: None,
                                unknown_reason: None,
                                site: change.id,
                                occurrence_id: event.event_id.clone(),
                                planned_ms: None,
                                decision: if change.semantic_type != config.descriptor.semantic_type
                                {
                                    "SettingsTypeMismatch".into()
                                } else {
                                    "SettingsPayloadInvalid".into()
                                },
                                provider_revision: self.settings_revision.to_string(),
                                context_revision: config.descriptor.name.clone(),
                            });
                        }
                    }
                }
            }
            if group_fault.is_none() && explicit_fault.is_none() {
                let wall = clock
                    .wall_ms
                    .filter(|_| matches!(clock.trust, ClockTrust::Trusted));
                self.preflight_consumers(descriptors, &candidates, wall)?;
            } else if self.sequential_operator {
                return Err(invalid("invalid operator settings payload"));
            }
            let next_revision = self
                .settings_revision
                .checked_add(1)
                .ok_or_else(|| invalid("settings revision exhausted"))?;
            // Ticks without a settings event share the committed streams.
            // Detach before writing so a later failure leaves them untouched.
            let configs = Arc::make_mut(&mut staged.runtime.configs);
            if let Some(fault) = group_fault.or(explicit_fault) {
                for config in configs {
                    if changes.contains(&config.descriptor.id) {
                        config.current = Err(fault);
                        config.emission_revision = next_revision;
                        config.application_position = Some(event.position);
                    }
                }
            } else {
                for (index, value, next_key) in candidates {
                    let config = &mut configs[index];
                    config.current = Ok(value.clone());
                    config.emission_revision = next_revision;
                    config.application_position = Some(event.position);
                    config.last_success = value;
                    config.next_key = next_key;
                }
            }
            staged.runtime.settings_revision = next_revision;
            staged.runtime.last_event_position = Some(event.position);
            if !self.sequential_operator {
                Arc::make_mut(&mut staged.runtime.event_ids).insert(event.event_id.clone());
            }
        }
        for config in staged.runtime.configs.iter() {
            config.project(inputs);
            staged.trace.push(Observation {
                solar_fallback: None,
                source_day: None,
                scheduled_day: None,
                date_resolver_revision: None,
                solar_unavailable_reason: None,
                clock_provenance: None,
                clock_source_revision: None,
                clock_uncertainty_ms: None,
                unknown_reason: None,
                site: config.descriptor.id,
                occurrence_id: String::new(),
                planned_ms: None,
                decision: match &config.current {
                    Ok(_) => "SettingsOk".into(),
                    Err(0) => "SettingsInvalid".into(),
                    Err(_) => "SettingsUnavailable".into(),
                },
                provider_revision: staged.runtime.settings_revision.to_string(),
                context_revision: config.descriptor.name.clone(),
            });
        }
        // Calendar Results are derived from the immutable trusted clock and
        // complete calendar facts before any schedule predicate runs.
        for descriptor in descriptors {
            let PulseDescriptor::Calendar(d) = descriptor else {
                continue;
            };
            let evidence = facts
                .schedules
                .iter()
                .find(|e| e.site == d.site)
                .ok_or_else(|| invalid("missing calendar Result evidence"))?;
            let date = if d.timezone == "UTC" {
                clock.wall_ms.map(|wall| (wall / 86_400_000) as i32)
            } else {
                weekday_facts.get(&d.site).map(|fact| fact.local_day as i32)
            };
            let (ok, value, fault, decision) =
                if let (ClockTrust::Trusted, Some(wall), Some(date)) =
                    (clock.trust, clock.wall_ms, date)
                {
                    if wall > 253_402_300_799_999 {
                        return Err(invalid("calendar Result wall time is out of range"));
                    }
                    let result = crate::work_calendar::evaluate(
                        crate::work_calendar::DayQuery {
                            calendar_id: &d.calendar,
                            timezone: &d.timezone,
                            date,
                            selector: d.selector,
                            now_ms: wall,
                        },
                        evidence.calendar.as_ref(),
                    )
                    .map_err(|_| invalid("invalid calendar Result snapshot"))?;
                    match result.value {
                        Ok(value) => (true, value, 0, format!("Ok({value})")),
                        Err(crate::work_calendar::CalendarFault::CalendarMissing) => {
                            (false, false, 1, "Fault(CalendarMissing)".into())
                        }
                        Err(crate::work_calendar::CalendarFault::CalendarOutOfRange) => {
                            (false, false, 2, "Fault(CalendarOutOfRange)".into())
                        }
                    }
                } else {
                    (false, false, 0, "Fault(ClockUnknown)".into())
                };
            inputs[usize::from(d.ok_input)] = Value::Bool(ok);
            inputs[usize::from(d.value_input)] = Value::Bool(value);
            inputs[usize::from(d.fault_input)] = Value::Number(f64::from(fault));
            staged.trace.push(Observation {
                solar_fallback: None,
                source_day: None,
                scheduled_day: None,
                date_resolver_revision: None,
                solar_unavailable_reason: None,
                clock_provenance: None,
                clock_source_revision: clock.source_revision.map(str::to_owned),
                clock_uncertainty_ms: clock.uncertainty_ms,
                unknown_reason: (!ok).then_some(decision.clone()),
                site: d.site,
                occurrence_id: format!("{}:calendar", d.site),
                planned_ms: clock.wall_ms,
                decision,
                provider_revision: evidence
                    .calendar
                    .as_ref()
                    .map_or("", |c| c.revision.as_str())
                    .into(),
                context_revision: self
                    .bindings
                    .iter()
                    .find(|b| b.provider == d.calendar)
                    .map_or("", |b| b.binding_revision.as_str())
                    .into(),
            });
        }
        // Natural projections are complete before any schedule predicate runs.
        for descriptor in descriptors {
            let PulseDescriptor::Natural(d) = descriptor else {
                continue;
            };
            let binding = self
                .bindings
                .iter()
                .find(|b| b.provider == d.provider)
                .ok_or_else(|| invalid("missing natural activation"))?;
            let observation = facts
                .natural
                .iter()
                .find(|o| o.binding.provider == d.provider);
            let labels: Vec<&str> = observation.map_or_else(Vec::new, |o| {
                o.classifications.iter().map(String::as_str).collect()
            });
            let evidence = observation.map(|o| natural_context::NaturalObservation {
                kind: d.kind,
                provider: &o.binding.provider,
                binding_revision: &o.binding.binding_revision,
                provider_revision: &o.provider_revision,
                location: &o.binding.location,
                timezone: &o.binding.timezone,
                criteria: &o.binding.criteria,
                coverage_start_ms: o.coverage_start_ms,
                coverage_end_ms: o.coverage_end_ms,
                expires_at_ms: o.expires_at_ms,
                uncertainty_ms: o.uncertainty_ms,
                classifications: &labels,
                fault: o.fault.map(fault_from_code),
            });
            let result = natural_context::evaluate(
                natural_context::NaturalQuery {
                    kind: d.kind,
                    provider: &d.provider,
                    classification: &d.classification,
                    location: &binding.location,
                    timezone: &binding.timezone,
                    max_uncertainty_ms: binding.max_uncertainty_ms,
                },
                evidence.as_ref(),
                clock.wall_ms.unwrap_or(0),
                matches!(clock.trust, ClockTrust::Trusted) && clock.wall_ms.is_some(),
            )
            .map_err(|_| invalid("invalid natural context evidence"))?;
            let (ok, value, fault) = match result.value {
                NaturalValue::Ok(value) => (true, value, 0),
                NaturalValue::Fault(fault) => (false, false, fault as u8),
            };
            inputs[usize::from(d.ok_input)] = Value::Bool(ok);
            inputs[usize::from(d.value_input)] = Value::Bool(value);
            inputs[usize::from(d.fault_input)] = Value::Number(f64::from(fault));
            staged.trace.push(Observation {
                solar_fallback: None,
                source_day: None,
                scheduled_day: None,
                date_resolver_revision: None,
                solar_unavailable_reason: None,
                clock_provenance: None,
                clock_source_revision: None,
                clock_uncertainty_ms: None,
                unknown_reason: None,
                site: d.site,
                occurrence_id: String::new(),
                planned_ms: None,
                decision: format!("{:?}", result.value),
                provider_revision: result.provider_revision.unwrap_or("").into(),
                context_revision: result.binding_revision.unwrap_or("").into(),
            });
        }
        let mut engines = self.engines.iter();
        for descriptor in descriptors {
            if let PulseDescriptor::Context(d) = descriptor {
                let at_evidence = ScheduleEvidence {
                    site: d.site,
                    coverage_start_ms: 0,
                    coverage_end_ms: 253_402_300_800_000,
                    provider: None,
                    calendar: None,
                    rows: Vec::new(),
                };
                let evidence = if matches!(
                    d.definition,
                    ScheduleDefinition::AtPulse { .. }
                        | ScheduleDefinition::AtWindow { .. }
                        | ScheduleDefinition::UtcDaily { .. }
                        | ScheduleDefinition::SolarContext { .. }
                ) {
                    &at_evidence
                } else {
                    facts
                        .schedules
                        .iter()
                        .find(|e| e.site == d.site)
                        .ok_or_else(|| invalid("missing schedule evidence"))?
                };
                let evaluate = |code: &[u8], trace: &mut ResultTraceBuffer| -> Result<bool> {
                    match eval_expression_with_preludes(
                        code,
                        inputs,
                        state,
                        None,
                        trace,
                        &[],
                        &[],
                        &staged.projections,
                    )? {
                        Value::Bool(value) => Ok(value),
                        _ => Err(invalid("context predicate must be Bool")),
                    }
                };
                let when = evaluate(&d.when, trace)?;
                let cancel = evaluate(&d.cancel, trace)?;
                let config_id = match &d.definition {
                    ScheduleDefinition::Periodic { every, .. } => every.id,
                    ScheduleDefinition::UtcRange {
                        duration, start, ..
                    } => {
                        if start.id != 0 {
                            start.id
                        } else {
                            duration.id
                        }
                    }
                    ScheduleDefinition::ConfigDailySlots { config_id, .. } => *config_id,
                    _ => 0,
                };
                let config = staged
                    .runtime
                    .configs
                    .iter()
                    .find(|c| c.descriptor.id == config_id);
                let changed = facts
                    .settings
                    .as_ref()
                    .is_some_and(|e| e.changes.iter().any(|c| c.id == config_id));
                let change = if changed {
                    config.and_then(|c| match &c.current {
                        Ok(ConfigValue::Scalar(Value::Number(n))) => {
                            if c.descriptor.semantic_type == "TimeOfDay" {
                                Some(SettingValue::SharedTimeOfDay(*n as u64))
                            } else {
                                Some(SettingValue::SharedDuration(*n as u64))
                            }
                        }
                        Ok(ConfigValue::Slots(slots)) => {
                            Some(SettingValue::SharedSlots(slots.clone()))
                        }
                        _ => None,
                    })
                } else {
                    None
                };
                let engine = engines
                    .next()
                    .ok_or_else(|| invalid("context engine binding mismatch"))?;
                let dates: Vec<_> = facts
                    .scheduled_dates
                    .iter()
                    .filter(|fact| fact.site == d.site)
                    .cloned()
                    .collect();
                let result =
                    if let ScheduleDefinition::SolarContext { config_ids, .. } = &d.definition {
                        let fault = staged
                            .runtime
                            .configs
                            .iter()
                            .filter(|c| config_ids.contains(&c.descriptor.id))
                            .filter_map(|c| c.current.as_ref().err().copied())
                            .min();
                        let solar = facts
                            .solars
                            .iter()
                            .find(|s| s.site == d.site)
                            .ok_or_else(|| invalid("missing Solar context facts"))?;
                        engine.stage_solar_with_dates(d, clock, solar, when, fault, &dates)
                    } else if let Some(Err(fault)) = config.map(|c| &c.current) {
                        engine.stage_settings_fault(d, clock, evidence, *fault)
                    } else {
                        engine.stage_with_dates(
                            d,
                            clock,
                            evidence,
                            when,
                            cancel,
                            change.as_ref(),
                            staged.runtime.settings_revision,
                            &dates,
                        )
                    };
                staged.push_schedule(result)?;
            } else {
                staged.projections.push([Value::Bool(false); 3]);
            }
        }
        if engines.next().is_some() {
            return Err(invalid("context engine binding mismatch"));
        }
        Ok(staged)
    }
}

impl ContextRuntime {
    fn remember_calendar(
        &mut self,
        snapshot: &crate::work_calendar::WorkCalendarSnapshot,
    ) -> Result<()> {
        let key = (snapshot.calendar_id.clone(), snapshot.revision.clone());
        if let Some(prior) = self.calendar_revisions.get(&key) {
            if prior != snapshot {
                return Err(invalid("calendar revision contents changed"));
            }
        } else {
            let cells: usize = self
                .calendar_revisions
                .values()
                .map(|s| s.holidays.len() + s.exceptions.len())
                .sum();
            if self.calendar_revisions.len() >= self.capacity.min(MAX_CALENDAR_REVISIONS)
                || cells + snapshot.holidays.len() + snapshot.exceptions.len() > MAX_CALENDAR_CELLS
            {
                return Err(invalid("calendar revision capacity exceeded"));
            }
            Arc::make_mut(&mut self.calendar_revisions).insert(key, snapshot.clone());
        }
        Ok(())
    }
}

fn fault_from_code(code: u8) -> NaturalFault {
    match code {
        0 => NaturalFault::ClockUnknown,
        1 => NaturalFault::LocationUnknown,
        2 => NaturalFault::EventUnavailable,
        3 => NaturalFault::PredictionMissing,
        4 => NaturalFault::PredictionStale,
        _ => NaturalFault::ZoneUnsupported,
    }
}

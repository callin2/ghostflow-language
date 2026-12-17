//! Context schedule state. Each scan clones the engine; the caller commits the
//! staged clone only after the whole VM scan succeeds.

use crate::context_vm::{
    Decision, Observation, ScheduleDefinition, ScheduleDescriptor, ScheduleEvidence,
    ScheduledLocalDateFact, SettingValue,
};
use crate::cron_schedule::{CivilSlot, CronFields, RepeatedPolicy};
use crate::range_schedule::{RangeDecision, RangeEngine, RangeFact};
use crate::schedule_clock::{ClockDisposition, ClockSnapshot, ClockTrust, ScheduleClockGate};
use crate::work_calendar::{self, DayQuery, DaySelector};
use crate::{Error, Result};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone)]
pub struct Engine {
    solar: Option<crate::solar_admission::SolarPulseEngine>,
    solar_settings_baseline: bool,
    clock: ScheduleClockGate,
    terminal: BTreeSet<String>,
    capacity: usize,
    phase_revision: u64,
    interval_ms: Option<u64>,
    range_start_ms: Option<u64>,
    slots: Vec<(u64, u16)>,
    next_slot_key: u64,
    added_at_wall: BTreeMap<u64, u64>,
    active_run: Option<ActiveRun>,
    daily_paused: bool,
    last_plan: BTreeMap<String, u64>,
    pending_grace: BTreeMap<String, (u64, String, String)>,
    range: Option<RangeEngine>,
    keyed_range: bool,
    // Sequential hosts cannot reintroduce deleted keys. For each remaining
    // row, all UTC days through its latest consumed occurrence are closed.
    consumed_days: Option<BTreeMap<u64, u64>>,
    range_clock_revision: Option<String>,
    range_calendar_revision: Option<String>,
    civil_evidence: Option<ScheduleEvidence>,
    weekday_mask: Option<u8>,
    date_history: BTreeMap<(String, u64, String, String, String), ScheduledLocalDateFact>,
}

/// Read-only view of a sequential UTC Range. A paused occurrence can resume
/// in this boot only. Consumption survives both clock rollback and reboot.
pub struct LiveRange<'a> {
    days: &'a BTreeMap<u64, u64>,
    pub active: bool,
    pub paused: bool,
    pub occurrence: Option<&'a RangeFact>,
}

impl LiveRange<'_> {
    pub fn consumed(&self, utc_day: u64, key: u64) -> bool {
        self.days.get(&key).is_some_and(|last| utc_day <= *last)
    }
}

fn day_and_key(id: &str) -> (u64, u64) {
    // Only constructed by utc_range or validated by Engine::restore.
    let mut parts = id.split(':').skip(1);
    (
        parts.next().unwrap().parse().unwrap(),
        parts.next().unwrap().parse().unwrap(),
    )
}

#[derive(Clone)]
struct ActiveRun {
    id: String,
    end_monotonic_ms: u64,
    planned_ms: u64,
    provider_revision: String,
    context_revision: String,
    source_day: Option<i32>,
    scheduled_day: Option<i32>,
    date_resolver_revision: Option<String>,
}

fn invalid(message: &str) -> Error {
    Error::new(message)
}

fn write_len(bytes: &mut Vec<u8>, len: usize) -> Result<()> {
    let value =
        u16::try_from(len).map_err(|_| invalid("context checkpoint collection exceeds bound"))?;
    bytes.extend_from_slice(&value.to_le_bytes());
    Ok(())
}

fn write_string(bytes: &mut Vec<u8>, value: &str) -> Result<()> {
    if value.len() > 1024 {
        return Err(invalid("context checkpoint identity exceeds bound"));
    }
    write_len(bytes, value.len())?;
    bytes.extend_from_slice(value.as_bytes());
    Ok(())
}

fn write_date_history(
    bytes: &mut Vec<u8>,
    history: &BTreeMap<(String, u64, String, String, String), ScheduledLocalDateFact>,
) -> Result<()> {
    write_len(bytes, history.len())?;
    for fact in history.values() {
        write_string(bytes, &fact.source_key)?;
        bytes.extend_from_slice(&fact.source_day.to_le_bytes());
        write_string(bytes, &fact.timezone)?;
        bytes.extend_from_slice(&fact.planned_wall_ms.to_le_bytes());
        bytes.push(u8::from(fact.scheduled_day.is_some()));
        bytes.extend_from_slice(&fact.scheduled_day.unwrap_or(0).to_le_bytes());
        for value in [
            &fact.provider_revision,
            &fact.context_revision,
            &fact.resolver_revision,
        ] {
            write_string(bytes, value)?;
        }
    }
    Ok(())
}

struct SnapshotReader<'a> {
    bytes: &'a [u8],
    at: usize,
}

impl<'a> SnapshotReader<'a> {
    fn take(&mut self, len: usize) -> Result<&'a [u8]> {
        let end = self
            .at
            .checked_add(len)
            .ok_or_else(|| invalid("context checkpoint length overflow"))?;
        let result = self
            .bytes
            .get(self.at..end)
            .ok_or_else(|| invalid("truncated context checkpoint"))?;
        self.at = end;
        Ok(result)
    }
    fn u8(&mut self) -> Result<u8> {
        Ok(self.take(1)?[0])
    }
    fn u16(&mut self) -> Result<u16> {
        Ok(u16::from_le_bytes(self.take(2)?.try_into().unwrap()))
    }
    fn u64(&mut self) -> Result<u64> {
        Ok(u64::from_le_bytes(self.take(8)?.try_into().unwrap()))
    }
    fn i32(&mut self) -> Result<i32> {
        Ok(i32::from_le_bytes(self.take(4)?.try_into().unwrap()))
    }
    fn string(&mut self) -> Result<String> {
        let len = self.u16()? as usize;
        if len > 1024 {
            return Err(invalid("context checkpoint identity exceeds bound"));
        }
        let bytes = self.take(len)?;
        String::from_utf8(bytes.to_vec()).map_err(|_| invalid("invalid context checkpoint UTF-8"))
    }
}

fn read_date_history(
    reader: &mut SnapshotReader<'_>,
    desc: &ScheduleDescriptor,
    capacity: usize,
) -> Result<BTreeMap<(String, u64, String, String, String), ScheduledLocalDateFact>> {
    let count = usize::from(reader.u16()?);
    if count > capacity {
        return Err(invalid("scheduled date checkpoint capacity"));
    }
    let timezone = match &desc.definition {
        ScheduleDefinition::SolarContext {
            timezone,
            weekday_mask: Some(_),
            ..
        }
        | ScheduleDefinition::TideRun {
            timezone,
            weekday_mask: Some(_),
            ..
        } => timezone,
        _ => return Err(invalid("unexpected scheduled date checkpoint")),
    };
    let prefix = if matches!(desc.definition, ScheduleDefinition::SolarContext { .. }) {
        "solar:"
    } else {
        "tide:"
    };
    let mut history = BTreeMap::new();
    for _ in 0..count {
        let source_key = reader.string()?;
        let source_day = reader.i32()?;
        let fact_timezone = reader.string()?;
        let planned_wall_ms = reader.u64()?;
        let known = reader.u8()?;
        let day = reader.i32()?;
        let provider_revision = reader.string()?;
        let context_revision = reader.string()?;
        let resolver_revision = reader.string()?;
        if !source_key.starts_with(prefix)
            || ![
                &source_key,
                &fact_timezone,
                &provider_revision,
                &context_revision,
                &resolver_revision,
            ]
            .iter()
            .all(|s| !s.is_empty() && s.len() <= 128)
            || &fact_timezone != timezone
            || !(0..=2_932_896).contains(&source_day)
            || planned_wall_ms > 253_402_300_799_999
            || known > 1
            || (known == 0 && day != 0)
            || (known == 1 && !(0..=2_932_896).contains(&day))
        {
            return Err(invalid("invalid scheduled date checkpoint fact"));
        }
        let fact = ScheduledLocalDateFact {
            site: desc.site,
            source_key: source_key.clone(),
            source_day,
            timezone: fact_timezone,
            planned_wall_ms,
            scheduled_day: (known == 1).then_some(day),
            unavailable_reason: (known == 0).then_some(0),
            provider_revision: provider_revision.clone(),
            context_revision: context_revision.clone(),
            resolver_revision: resolver_revision.clone(),
        };
        let key = (
            source_key,
            planned_wall_ms,
            provider_revision,
            context_revision,
            resolver_revision,
        );
        if history.insert(key, fact).is_some() {
            return Err(invalid("duplicate scheduled date checkpoint fact"));
        }
    }
    Ok(history)
}

impl Engine {
    fn remember_dates(&mut self, facts: &[ScheduledLocalDateFact]) -> Result<()> {
        if self.weekday_mask.is_none() && !facts.is_empty() {
            return Err(invalid("unfiltered schedule received local-date facts"));
        }
        for fact in facts {
            let key = (
                fact.source_key.clone(),
                fact.planned_wall_ms,
                fact.provider_revision.clone(),
                fact.context_revision.clone(),
                fact.resolver_revision.clone(),
            );
            match self.date_history.get(&key) {
                Some(prior) if prior != fact => {
                    return Err(invalid("conflicting scheduled local-date revision"))
                }
                Some(_) => {}
                None => {
                    if self.date_history.len() >= self.capacity {
                        return Err(invalid("scheduled local-date ledger capacity exceeded"));
                    }
                    self.date_history.insert(key, fact.clone());
                }
            }
        }
        Ok(())
    }

    pub(crate) fn settings_key_allocator(&self) -> u64 {
        self.next_slot_key
    }

    pub(crate) fn enable_sequential_range(&mut self) {
        if !self.keyed_range && self.range_start_ms.is_none() {
            return;
        }
        let range = self.range.as_mut().unwrap();
        let mut days = BTreeMap::new();
        for id in range.terminal_keys() {
            let (day, key) = day_and_key(id);
            if !self.keyed_range || self.slots.iter().any(|(k, _)| *k == key) {
                let last = days.entry(key).or_insert(day);
                *last = (*last).max(day);
            }
        }
        self.consumed_days = Some(days);
        range.project_terminals(Vec::new());
    }

    pub(crate) fn live_range(&self) -> Option<LiveRange<'_>> {
        let range = self.range.as_ref()?;
        Some(LiveRange {
            days: self.consumed_days.as_ref()?,
            active: range.active_fact().is_some() && !range.paused(),
            paused: range.paused(),
            occurrence: range.active_fact(),
        })
    }

    pub fn effective_setting(&self, desc: &ScheduleDescriptor) -> Option<SettingValue> {
        match desc.definition {
            ScheduleDefinition::Periodic { .. } => self.interval_ms.map(SettingValue::Duration),
            ScheduleDefinition::UtcRange {
                ref duration,
                ref start,
                ..
            } => {
                if start.id != 0 {
                    self.range_start_ms.map(SettingValue::TimeOfDay)
                } else if duration.id != 0 {
                    self.interval_ms.map(SettingValue::Duration)
                } else {
                    None
                }
            }
            ScheduleDefinition::ConfigDailySlots { .. } => {
                Some(SettingValue::Slots(self.slots.clone()))
            }
            _ => None,
        }
    }

    pub fn snapshot(&self) -> Result<Vec<u8>> {
        if let Some(solar) = &self.solar {
            let mut bytes = if self.weekday_mask.is_some() {
                b"GFES\x04".to_vec()
            } else {
                b"GFES\x03".to_vec()
            };
            write_len(&mut bytes, solar.terminal_identities().len())?;
            for (day, _, _) in solar.terminal_identities() {
                bytes.extend_from_slice(&day.to_le_bytes());
            }
            if self.weekday_mask.is_some() {
                write_date_history(&mut bytes, &self.date_history)?;
            }
            if bytes.len() > 1_048_576 {
                return Err(invalid("Solar context checkpoint exceeds bound"));
            }
            return Ok(bytes);
        }
        if let Some(range) = &self.range {
            // Only consumed identities are durable. Active monotonic references
            // cannot be transferred to a new boot and are never resumed.
            let live_interval = self.interval_ms;
            let live_start = self.range_start_ms;
            let mut bytes = if self.keyed_range {
                let mut bytes = b"GFES\x02GFRG\x04".to_vec();
                write_len(&mut bytes, self.slots.len())?;
                for &(key, minute) in &self.slots {
                    bytes.extend_from_slice(&key.to_le_bytes());
                    bytes.extend_from_slice(&minute.to_le_bytes());
                }
                bytes.extend_from_slice(&self.next_slot_key.to_le_bytes());
                write_len(&mut bytes, self.added_at_wall.len())?;
                for (&key, &at) in &self.added_at_wall {
                    bytes.extend_from_slice(&key.to_le_bytes());
                    bytes.extend_from_slice(&at.to_le_bytes());
                }
                bytes
            } else if live_start.is_some() {
                let mut bytes = b"GFES\x02GFRG\x03".to_vec();
                bytes.push(u8::from(live_interval.is_some()));
                bytes.extend_from_slice(&live_interval.unwrap_or(0).to_le_bytes());
                bytes.push(1);
                bytes.extend_from_slice(&live_start.unwrap().to_le_bytes());
                bytes
            } else if let Some(live_interval) = live_interval {
                let mut bytes = b"GFES\x02GFRG\x02".to_vec();
                bytes.extend_from_slice(&live_interval.to_le_bytes());
                bytes
            } else {
                b"GFES\x02GFRG\x01".to_vec()
            };
            if let Some(days) = &self.consumed_days {
                bytes[4] = 6; // GFES6: typed per-row UTC watermarks, no textual terminal list
                write_len(&mut bytes, days.len())?;
                for (key, day) in days {
                    bytes.extend_from_slice(&key.to_le_bytes());
                    bytes.extend_from_slice(&day.to_le_bytes());
                }
                return Ok(bytes);
            }
            write_len(&mut bytes, range.terminal_keys().len())?;
            for key in range.terminal_keys() {
                write_string(&mut bytes, key)?;
            }
            return Ok(bytes);
        }
        let mut bytes = Vec::new();
        bytes.extend_from_slice(b"GFES");
        bytes.push(if self.weekday_mask.is_some() { 5 } else { 1 });
        bytes.extend_from_slice(&self.phase_revision.to_le_bytes());
        bytes.push(u8::from(self.interval_ms.is_some()));
        bytes.extend_from_slice(&self.interval_ms.unwrap_or(0).to_le_bytes());
        write_len(&mut bytes, self.slots.len())?;
        for &(key, minute) in &self.slots {
            bytes.extend_from_slice(&key.to_le_bytes());
            bytes.extend_from_slice(&minute.to_le_bytes());
        }
        bytes.extend_from_slice(&self.next_slot_key.to_le_bytes());
        write_len(&mut bytes, self.added_at_wall.len())?;
        for (&key, &at) in &self.added_at_wall {
            bytes.extend_from_slice(&key.to_le_bytes());
            bytes.extend_from_slice(&at.to_le_bytes());
        }
        write_len(&mut bytes, self.terminal.len())?;
        for id in &self.terminal {
            write_string(&mut bytes, id)?;
        }
        write_len(&mut bytes, self.last_plan.len())?;
        for (id, &planned) in &self.last_plan {
            write_string(&mut bytes, id)?;
            bytes.extend_from_slice(&planned.to_le_bytes());
        }
        if self.weekday_mask.is_some() {
            write_date_history(&mut bytes, &self.date_history)?;
        }
        if bytes.len() > 1_048_576 {
            return Err(invalid("context checkpoint exceeds bound"));
        }
        Ok(bytes)
    }

    pub fn restore(
        desc: &ScheduleDescriptor,
        boot_epoch: u64,
        capacity: usize,
        bytes: &[u8],
    ) -> Result<Self> {
        Self::restore_context(desc, boot_epoch, capacity, bytes, false)
    }

    pub(crate) fn restore_context(
        desc: &ScheduleDescriptor,
        boot_epoch: u64,
        capacity: usize,
        bytes: &[u8],
        sequential: bool,
    ) -> Result<Self> {
        if bytes.len() > 1_048_576 {
            return Err(invalid("context checkpoint exceeds bound"));
        }
        let mut reader = SnapshotReader { bytes, at: 0 };
        if matches!(desc.definition, ScheduleDefinition::SolarContext { .. }) {
            let filtered = matches!(
                desc.definition,
                ScheduleDefinition::SolarContext {
                    weekday_mask: Some(_),
                    ..
                }
            );
            if reader.take(5)? != if filtered { b"GFES\x04" } else { b"GFES\x03" } {
                return Err(invalid("invalid Solar context checkpoint version"));
            }
            let mut restored = Self::new(desc, boot_epoch, capacity)?;
            let count = usize::from(reader.u16()?);
            if count > capacity {
                return Err(invalid("Solar context checkpoint capacity exceeded"));
            }
            let mut identities = Vec::with_capacity(count);
            for _ in 0..count {
                identities.push((
                    u32::from_le_bytes(reader.take(4)?.try_into().unwrap()) as i32,
                    0,
                    0,
                ));
            }
            if filtered {
                restored.date_history = read_date_history(&mut reader, desc, capacity)?;
            }
            if reader.at != bytes.len() {
                return Err(invalid("trailing Solar context checkpoint bytes"));
            }
            restored
                .solar
                .as_mut()
                .unwrap()
                .restore_solar_identities(identities)?;
            return Ok(restored);
        }
        let range_starts_ms = match &desc.definition {
            ScheduleDefinition::UtcRange { starts_ms, .. }
            | ScheduleDefinition::CivilRange { starts_ms, .. }
            | ScheduleDefinition::CalendarRange { starts_ms, .. } => Some(starts_ms.clone()),
            ScheduleDefinition::ConfigDailySlots {
                initial_minutes,
                range_duration_ms: Some(_),
                ..
            } => Some(
                initial_minutes
                    .iter()
                    .map(|minute| u64::from(*minute) * 60_000)
                    .collect(),
            ),
            _ => None,
        };
        if let Some(starts_ms) = range_starts_ms {
            let compact = sequential
                && matches!(&desc.definition,
                ScheduleDefinition::UtcRange { start, .. } if start.id != 0)
                || sequential
                    && matches!(
                        &desc.definition,
                        ScheduleDefinition::ConfigDailySlots {
                            range_duration_ms: Some(_),
                            ..
                        }
                    );
            if reader.take(5)? != if compact { b"GFES\x06" } else { b"GFES\x02" } {
                return Err(invalid("invalid Range checkpoint version"));
            }
            let mut restored = Self::new(desc, boot_epoch, capacity)?;
            match reader.take(5)? {
                b"GFRG\x01" => {
                    if restored.interval_ms.is_some()
                        || restored.range_start_ms.is_some()
                        || restored.keyed_range
                    {
                        return Err(invalid("Range checkpoint missing live setting"));
                    }
                }
                b"GFRG\x02" => {
                    let value = reader.u64()?;
                    match &desc.definition {
                        ScheduleDefinition::UtcRange {
                            duration,
                            starts_ms,
                            ..
                        } => {
                            if duration.id == 0
                                || value < duration.min_ms
                                || value > duration.max_ms
                                || (value - duration.min_ms) % duration.step_ms != 0
                            {
                                return Err(invalid("Range checkpoint setting mismatch"));
                            }
                            crate::context_vm::validate_utc_range(starts_ms, value)?;
                            restored.interval_ms = Some(value);
                        }
                        _ => return Err(invalid("unexpected Range live interval checkpoint")),
                    }
                }
                b"GFRG\x03" => match &desc.definition {
                    ScheduleDefinition::UtcRange {
                        duration,
                        start,
                        starts_ms,
                        ..
                    } => {
                        let has_duration = reader.u8()?;
                        if has_duration > 1 {
                            return Err(invalid("invalid Range checkpoint duration tag"));
                        }
                        let duration_value = reader.u64()?;
                        let has_start = reader.u8()?;
                        if has_start > 1 {
                            return Err(invalid("invalid Range checkpoint start tag"));
                        }
                        let start_value = reader.u64()?;
                        let duration_value = if has_duration == 1 {
                            if duration.id == 0
                                || duration_value < duration.min_ms
                                || duration_value > duration.max_ms
                                || (duration_value - duration.min_ms) % duration.step_ms != 0
                            {
                                return Err(invalid("Range checkpoint setting mismatch"));
                            }
                            restored.interval_ms = Some(duration_value);
                            duration_value
                        } else if duration.id == 0 {
                            duration.initial_ms
                        } else {
                            return Err(invalid("Range checkpoint missing live duration"));
                        };
                        let starts = if has_start == 1 {
                            if start.id == 0
                                || start_value < start.min_ms
                                || start_value > start.max_ms
                                || (start_value - start.min_ms) % start.step_ms != 0
                                || start_value >= 86_400_000
                            {
                                return Err(invalid("Range checkpoint start mismatch"));
                            }
                            restored.range_start_ms = Some(start_value);
                            vec![start_value]
                        } else if start.id == 0 {
                            starts_ms.clone()
                        } else {
                            return Err(invalid("Range checkpoint missing live start"));
                        };
                        crate::context_vm::validate_utc_range(&starts, duration_value)?;
                    }
                    _ => return Err(invalid("unexpected Range live setting checkpoint")),
                },
                b"GFRG\x04" => match &desc.definition {
                    ScheduleDefinition::ConfigDailySlots {
                        grid_ms,
                        capacity: max,
                        range_duration_ms: Some(duration),
                        ..
                    } => {
                        let slot_count = reader.u16()? as usize;
                        if slot_count > usize::from(*max) {
                            return Err(invalid("context checkpoint slot capacity"));
                        }
                        restored.slots.clear();
                        let mut seen_times = BTreeSet::new();
                        let mut previous_key = 0;
                        for _ in 0..slot_count {
                            let key = reader.u64()?;
                            let minute = reader.u16()?;
                            if key <= previous_key
                                || minute >= 1440
                                || (u64::from(minute) * 60_000) % grid_ms != 0
                                || !seen_times.insert(minute)
                            {
                                return Err(invalid("invalid context checkpoint slot"));
                            }
                            previous_key = key;
                            restored.slots.push((key, minute));
                        }
                        restored.next_slot_key = reader.u64()?;
                        if restored.next_slot_key <= previous_key {
                            return Err(invalid("invalid context checkpoint key allocator"));
                        }
                        let added_count = reader.u16()? as usize;
                        if added_count > usize::from(*max) {
                            return Err(invalid("context checkpoint added-key capacity"));
                        }
                        restored.added_at_wall.clear();
                        for _ in 0..added_count {
                            let key = reader.u64()?;
                            let at = reader.u64()?;
                            if key == 0
                                || key >= restored.next_slot_key
                                || !restored.slots.iter().any(|(existing, _)| *existing == key)
                                || at > 253_402_300_799_999
                                || restored.added_at_wall.insert(key, at).is_some()
                            {
                                return Err(invalid("invalid context checkpoint added key"));
                            }
                        }
                        let mut starts: Vec<u64> = restored
                            .slots
                            .iter()
                            .map(|(_, minute)| u64::from(*minute) * 60_000)
                            .collect();
                        starts.sort_unstable();
                        crate::context_vm::validate_utc_range_allow_empty(&starts, *duration)?;
                    }
                    _ => return Err(invalid("unexpected TimeSlots Range checkpoint")),
                },
                _ => return Err(invalid("invalid Range checkpoint version")),
            }
            let count = usize::from(reader.u16()?);
            if count > capacity {
                return Err(invalid("Range checkpoint terminal capacity"));
            }
            if compact {
                let mut days = BTreeMap::new();
                let mut previous = 0;
                for _ in 0..count {
                    let key = reader.u64()?;
                    let day = reader.u64()?;
                    if key <= previous
                        || day > 2_932_896
                        || if restored.keyed_range {
                            !restored.slots.iter().any(|(k, _)| *k == key)
                        } else {
                            key != 1
                        }
                    {
                        return Err(invalid("invalid Range checkpoint watermark"));
                    }
                    days.insert(key, day);
                    previous = key;
                }
                if reader.at != bytes.len() {
                    return Err(invalid("trailing Range checkpoint bytes"));
                }
                restored.consumed_days = Some(days);
                return Ok(restored);
            }
            let mut keys = Vec::with_capacity(count);
            for _ in 0..count {
                let key = reader.string()?;
                let parts: Vec<_> = key.split(':').collect();
                let civil = matches!(desc.definition, ScheduleDefinition::CivilRange { .. });
                if parts.len() != if civil { 4 } else { 3 } {
                    return Err(invalid("invalid Range checkpoint occurrence identity"));
                }
                let site = parts[0].parse::<u32>().ok();
                let day = parts[1].parse::<u64>().ok();
                let slot = parts[2].parse::<u64>().ok();
                let suffix =
                    if let ScheduleDefinition::CivilRange { dst_repeated, .. } = desc.definition {
                        let fold = parts[3]
                            .parse::<u8>()
                            .ok()
                            .filter(|fold| *fold <= 2 && fold_allowed(*fold, dst_repeated))
                            .ok_or_else(|| invalid("invalid civil Range checkpoint fold"))?;
                        format!(":{fold}")
                    } else {
                        String::new()
                    };
                let valid_slot = match &desc.definition {
                    ScheduleDefinition::ConfigDailySlots {
                        range_duration_ms: Some(_),
                        ..
                    } => slot.is_some_and(|slot| slot > 0 && slot < restored.next_slot_key),
                    _ => slot.is_some_and(|slot| (1..=starts_ms.len() as u64).contains(&slot)),
                };
                if site != Some(desc.site)
                    || day.is_none_or(|day| day > 2_932_896)
                    || !valid_slot
                    || key != format!("{}:{}:{}{}", desc.site, day.unwrap(), slot.unwrap(), suffix)
                {
                    return Err(invalid("invalid Range checkpoint occurrence identity"));
                }
                keys.push(key);
            }
            if reader.at != bytes.len() {
                return Err(invalid("trailing Range checkpoint bytes"));
            }
            restored
                .range
                .as_mut()
                .unwrap()
                .restore_terminal_keys(keys)?;
            return Ok(restored);
        }
        let filtered = matches!(
            desc.definition,
            ScheduleDefinition::TideRun {
                weekday_mask: Some(_),
                ..
            }
        );
        if reader.take(4)? != b"GFES" || reader.u8()? != if filtered { 5 } else { 1 } {
            return Err(invalid("invalid context checkpoint version"));
        }
        let mut restored = Self::new(desc, boot_epoch, capacity)?;
        restored.phase_revision = reader.u64()?;
        let has_interval = reader.u8()?;
        if has_interval > 1 {
            return Err(invalid("invalid context checkpoint interval tag"));
        }
        let interval = reader.u64()?;
        restored.interval_ms = if has_interval == 1 {
            Some(interval)
        } else {
            None
        };
        let slot_count = reader.u16()? as usize;
        let declared_slots_capacity = match &desc.definition {
            ScheduleDefinition::ConfigDailySlots { capacity, .. } => usize::from(*capacity),
            _ => 0,
        };
        if slot_count > declared_slots_capacity {
            return Err(invalid("context checkpoint slot capacity"));
        }
        restored.slots.clear();
        let mut seen_times = BTreeSet::new();
        let mut previous_key = 0;
        for _ in 0..slot_count {
            let key = reader.u64()?;
            let minute = reader.u16()?;
            if key <= previous_key || minute >= 1440 || !seen_times.insert(minute) {
                return Err(invalid("invalid context checkpoint slot"));
            }
            previous_key = key;
            restored.slots.push((key, minute));
        }
        restored.next_slot_key = reader.u64()?;
        if restored.next_slot_key <= previous_key {
            return Err(invalid("invalid context checkpoint key allocator"));
        }
        let added_count = reader.u16()? as usize;
        if added_count > declared_slots_capacity {
            return Err(invalid("context checkpoint added-key capacity"));
        }
        restored.added_at_wall.clear();
        for _ in 0..added_count {
            let key = reader.u64()?;
            let at = reader.u64()?;
            if key == 0
                || key >= restored.next_slot_key
                || restored.added_at_wall.insert(key, at).is_some()
            {
                return Err(invalid("invalid context checkpoint added key"));
            }
        }
        let terminal_count = reader.u16()? as usize;
        if terminal_count > capacity {
            return Err(invalid("context checkpoint terminal capacity"));
        }
        restored.terminal.clear();
        for _ in 0..terminal_count {
            if !restored.terminal.insert(reader.string()?) {
                return Err(invalid("duplicate context terminal checkpoint key"));
            }
        }
        let plan_count = reader.u16()? as usize;
        if plan_count > capacity {
            return Err(invalid("context checkpoint plan capacity"));
        }
        restored.last_plan.clear();
        for _ in 0..plan_count {
            let key = reader.string()?;
            let planned = reader.u64()?;
            if restored.last_plan.insert(key, planned).is_some() {
                return Err(invalid("duplicate context plan checkpoint key"));
            }
        }
        if filtered {
            restored.date_history = read_date_history(&mut reader, desc, capacity)?;
        }
        if reader.at != bytes.len() {
            return Err(invalid("trailing context checkpoint bytes"));
        }
        match &desc.definition {
            ScheduleDefinition::UtcDaily { .. } => {
                let prefix = format!("{}:daily:", desc.site);
                if restored.terminal.len() > 1
                    || restored.terminal.iter().any(|id| {
                        id.strip_prefix(&prefix)
                            .and_then(|day| day.parse::<u32>().ok())
                            .is_none_or(|day| day > 2_932_896 || format!("{prefix}{day}") != *id)
                    })
                    || restored.interval_ms.is_some()
                    || !restored.slots.is_empty()
                    || !restored.added_at_wall.is_empty()
                    || !restored.last_plan.is_empty()
                    || restored.phase_revision != 0
                    || restored.next_slot_key != 1
                {
                    return Err(invalid("UTC Daily checkpoint identity mismatch"));
                }
            }
            ScheduleDefinition::AtPulse { .. } | ScheduleDefinition::AtWindow { .. } => {
                let identity = format!("{}:at", desc.site);
                if restored.terminal.iter().any(|id| id != &identity)
                    || restored.interval_ms.is_some()
                    || !restored.slots.is_empty()
                    || !restored.added_at_wall.is_empty()
                    || !restored.last_plan.is_empty()
                    || restored.phase_revision != 0
                    || restored.next_slot_key != 1
                {
                    return Err(invalid("At checkpoint identity mismatch"));
                }
            }
            ScheduleDefinition::Periodic { every, .. } => {
                let value = restored
                    .interval_ms
                    .ok_or_else(|| invalid("missing Periodic checkpoint interval"))?;
                if value < every.min_ms
                    || value > every.max_ms
                    || (value - every.min_ms) % every.step_ms != 0
                    || !every.operator_editable && value != every.initial_ms
                    || !restored.slots.is_empty()
                    || !restored.added_at_wall.is_empty()
                {
                    return Err(invalid("Periodic checkpoint setting mismatch"));
                }
            }
            ScheduleDefinition::ConfigDailySlots {
                grid_ms,
                capacity: max,
                operator_editable,
                initial_minutes,
                range_duration_ms,
                ..
            } => {
                if restored.interval_ms.is_some()
                    || restored.slots.len() > usize::from(*max)
                    || !operator_editable
                        && restored
                            .slots
                            .iter()
                            .map(|(_, minute)| *minute)
                            .collect::<Vec<_>>()
                            != *initial_minutes
                    || restored
                        .slots
                        .iter()
                        .any(|(_, minute)| u64::from(*minute) * 60_000 % grid_ms != 0)
                {
                    return Err(invalid("TimeSlots checkpoint setting mismatch"));
                }
                if let Some(duration) = range_duration_ms {
                    let starts: Vec<u64> = restored
                        .slots
                        .iter()
                        .map(|(_, minute)| u64::from(*minute) * 60_000)
                        .collect();
                    crate::context_vm::validate_utc_range_allow_empty(&starts, *duration)?;
                }
            }
            _ if restored.interval_ms.is_some() || !restored.slots.is_empty() => {
                return Err(invalid("unexpected context checkpoint setting"))
            }
            _ => {}
        }
        // A new run always starts with a fresh clock gate and no active Run.
        restored.active_run = None;
        restored.pending_grace.clear();
        Ok(restored)
    }

    pub fn new(desc: &ScheduleDescriptor, boot_epoch: u64, capacity: usize) -> Result<Self> {
        if capacity == 0 || capacity > 4096 {
            return Err(invalid("invalid context terminal capacity"));
        }
        let (interval_ms, range_start_ms, slots, next_slot_key) = match &desc.definition {
            ScheduleDefinition::CivilRange {
                timezone,
                starts_ms,
                duration_ms,
                dst_missing,
                dst_repeated,
            } => {
                crate::context_vm::validate_utc_range(starts_ms, *duration_ms)?;
                if timezone.is_empty()
                    || timezone == "UTC"
                    || timezone.len() > 128
                    || starts_ms.iter().any(|start| start % 900_000 != 0)
                    || *dst_missing > 1
                    || *dst_repeated > 3
                {
                    return Err(invalid("invalid civil Range definition"));
                }
                (None, None, Vec::new(), 1)
            }
            ScheduleDefinition::UtcRange {
                starts_ms,
                duration_ms,
                duration,
                start,
            } => {
                crate::context_vm::validate_utc_range(starts_ms, *duration_ms)?;
                (
                    duration.id.ne(&0).then_some(*duration_ms),
                    start.id.ne(&0).then_some(starts_ms[0]),
                    Vec::new(),
                    1,
                )
            }
            ScheduleDefinition::CalendarRange {
                timezone,
                starts_ms,
                duration_ms,
                calendar,
                ..
            } => {
                crate::context_vm::validate_utc_range(starts_ms, *duration_ms)?;
                if timezone != "UTC"
                    || calendar.is_empty()
                    || calendar.len() > 128
                    || starts_ms.len() != 1
                    || starts_ms[0] + duration_ms > 86_400_000
                {
                    return Err(invalid(
                        "calendar Range crosses midnight or has invalid binding",
                    ));
                }
                (None, None, Vec::new(), 1)
            }
            ScheduleDefinition::Periodic { every, .. } => {
                if every.initial_ms == 0
                    || every.initial_ms < every.min_ms
                    || every.initial_ms > every.max_ms
                    || every.step_ms == 0
                    || (every.initial_ms - every.min_ms) % every.step_ms != 0
                {
                    return Err(invalid("invalid Periodic setting"));
                }
                (Some(every.initial_ms), None, Vec::new(), 1)
            }
            ScheduleDefinition::ConfigDailySlots {
                initial_minutes,
                grid_ms,
                capacity: max,
                range_duration_ms,
                timezone,
                ..
            } => {
                if *max == 0
                    || initial_minutes.len() > usize::from(*max)
                    || *grid_ms == 0
                    || 86_400_000 % grid_ms != 0
                    || initial_minutes
                        .iter()
                        .any(|m| *m >= 1440 || (u64::from(*m) * 60_000) % grid_ms != 0)
                    || initial_minutes.windows(2).any(|pair| pair[0] >= pair[1])
                {
                    return Err(invalid("invalid TimeSlots initial value"));
                }
                if let Some(duration) = range_duration_ms {
                    if timezone != "UTC" {
                        return Err(invalid("TimeSlots Range requires UTC"));
                    }
                    let starts: Vec<u64> = initial_minutes
                        .iter()
                        .map(|minute| u64::from(*minute) * 60_000)
                        .collect();
                    crate::context_vm::validate_utc_range_allow_empty(&starts, *duration)?;
                }
                (
                    None,
                    None,
                    initial_minutes
                        .iter()
                        .enumerate()
                        .map(|(i, minute)| ((i + 1) as u64, *minute))
                        .collect(),
                    initial_minutes.len() as u64 + 1,
                )
            }
            _ => (None, None, Vec::new(), 1),
        };
        Ok(Self {
            solar: match &desc.definition {
                ScheduleDefinition::SolarContext {
                    timezone,
                    fallback_time_ms,
                    ..
                } => Some(
                    crate::solar_admission::SolarPulseEngine::new(
                        desc.site,
                        desc.gap_ms,
                        boot_epoch,
                        capacity,
                    )?
                    .with_policy(desc.clock_hold_ms, *fallback_time_ms)?
                    .with_fallback_timezone(timezone),
                ),
                _ => None,
            },
            solar_settings_baseline: false,
            clock: ScheduleClockGate::new(desc.gap_ms, boot_epoch)?,
            terminal: BTreeSet::new(),
            capacity,
            phase_revision: 0,
            interval_ms,
            range_start_ms,
            slots,
            next_slot_key,
            added_at_wall: BTreeMap::new(),
            active_run: None,
            daily_paused: false,
            last_plan: BTreeMap::new(),
            pending_grace: BTreeMap::new(),
            range: if matches!(
                desc.definition,
                ScheduleDefinition::UtcRange { .. }
                    | ScheduleDefinition::CivilRange { .. }
                    | ScheduleDefinition::CalendarRange { .. }
                    | ScheduleDefinition::ConfigDailySlots {
                        range_duration_ms: Some(_),
                        ..
                    }
            ) {
                Some(RangeEngine::new(desc.gap_ms, boot_epoch, capacity)?)
            } else {
                None
            },
            range_clock_revision: None,
            consumed_days: None,
            range_calendar_revision: None,
            civil_evidence: None,
            weekday_mask: match &desc.definition {
                ScheduleDefinition::SolarContext { weekday_mask, .. }
                | ScheduleDefinition::TideRun { weekday_mask, .. } => *weekday_mask,
                _ => None,
            },
            date_history: BTreeMap::new(),
            keyed_range: matches!(
                desc.definition,
                ScheduleDefinition::ConfigDailySlots {
                    range_duration_ms: Some(_),
                    ..
                }
            ),
        })
    }

    pub fn stage(
        &self,
        desc: &ScheduleDescriptor,
        clock: ClockSnapshot<'_>,
        facts: &ScheduleEvidence,
        when: bool,
        cancel: bool,
        change: Option<&SettingValue>,
        next_settings_revision: u64,
    ) -> Result<(Self, Decision)> {
        self.stage_with_dates(
            desc,
            clock,
            facts,
            when,
            cancel,
            change,
            next_settings_revision,
            &[],
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn stage_with_dates(
        &self,
        desc: &ScheduleDescriptor,
        clock: ClockSnapshot<'_>,
        facts: &ScheduleEvidence,
        when: bool,
        cancel: bool,
        change: Option<&SettingValue>,
        next_settings_revision: u64,
        dates: &[ScheduledLocalDateFact],
    ) -> Result<(Self, Decision)> {
        if facts.site != desc.site
            || facts.rows.len() > 4096
            || facts.coverage_start_ms >= facts.coverage_end_ms
        {
            return Err(invalid("invalid context schedule evidence"));
        }
        Self::validate_rows(desc, facts)?;
        if let ScheduleDefinition::CivilRange {
            starts_ms,
            duration_ms,
            dst_missing,
            dst_repeated,
            ..
        } = &desc.definition
        {
            if change.is_some() {
                return Err(invalid(
                    "immutable civil Range cannot accept settings changes",
                ));
            }
            return self.civil_range(
                desc.site,
                starts_ms,
                *duration_ms,
                *dst_missing,
                *dst_repeated,
                clock,
                facts,
                when,
                cancel,
            );
        }
        if let ScheduleDefinition::CalendarRange {
            starts_ms,
            duration_ms,
            calendar,
            timezone,
            offday,
        } = &desc.definition
        {
            if change.is_some() {
                return Err(invalid(
                    "immutable calendar Range cannot accept settings changes",
                ));
            }
            let mut eligibility = None;
            if let (ClockTrust::Trusted, Some(wall)) = (clock.trust, clock.wall_ms) {
                if wall > 253_402_300_799_999 {
                    return Err(invalid("calendar Range wall time is out of range"));
                }
                eligibility = Some(
                    work_calendar::evaluate(
                        DayQuery {
                            calendar_id: calendar,
                            timezone,
                            date: (wall / 86_400_000) as i32,
                            selector: if *offday {
                                DaySelector::Offday
                            } else {
                                DaySelector::Workday
                            },
                            now_ms: wall,
                        },
                        facts.calendar.as_ref(),
                    )
                    .map_err(|_| invalid("invalid calendar Range snapshot"))?
                    .value,
                );
            }
            let allowed = eligibility == Some(Ok(true));
            let keyed: Vec<(u64, u64)> = starts_ms
                .iter()
                .enumerate()
                .map(|(index, start)| ((index + 1) as u64, *start))
                .collect();
            let (mut staged, mut decision) = self.utc_range(
                desc.site,
                &keyed,
                *duration_ms,
                clock,
                when && allowed,
                cancel,
                false,
            )?;
            if decision.due {
                staged.range_calendar_revision =
                    facts.calendar.as_ref().map(|c| c.revision.clone());
            }
            for observation in &mut decision.observations {
                observation.provider_revision = if decision.active
                    || observation.decision == "Completed"
                    || observation.decision == "Cancelled"
                {
                    staged.range_calendar_revision.clone().unwrap_or_default()
                } else {
                    facts
                        .calendar
                        .as_ref()
                        .map_or(String::new(), |c| c.revision.clone())
                };
                if observation.decision == "Waiting" && !allowed {
                    observation.decision = match eligibility {
                        Some(Ok(false)) => "ExcludedDay".into(),
                        Some(Err(fault)) => format!("Unknown({fault:?})"),
                        _ => "Unknown(ClockUnknown)".into(),
                    };
                }
            }
            return Ok((staged, decision));
        }
        if let ScheduleDefinition::UtcRange {
            starts_ms,
            duration_ms,
            duration,
            start,
        } = &desc.definition
        {
            let (staged_setting, live_duration, live_starts) =
                self.effective_utc_range(desc, change, starts_ms, *duration_ms)?;
            let keyed: Vec<(u64, u64)> = live_starts
                .iter()
                .enumerate()
                .map(|(index, start)| ((index + 1) as u64, *start))
                .collect();
            return staged_setting.utc_range(
                desc.site,
                &keyed,
                live_duration,
                clock,
                when,
                cancel,
                (duration.id != 0 || start.id != 0) && change.is_some(),
            );
        }
        if let ScheduleDefinition::ConfigDailySlots {
            range_duration_ms: Some(duration),
            ..
        } = &desc.definition
        {
            let mut staged_setting = self.clone();
            staged_setting.apply_setting(
                desc,
                change,
                next_settings_revision,
                if matches!(clock.trust, ClockTrust::Trusted) {
                    clock.wall_ms
                } else {
                    None
                },
            )?;
            let mut starts: Vec<u64> = staged_setting
                .slots
                .iter()
                .map(|(_, minute)| u64::from(*minute) * 60_000)
                .collect();
            starts.sort_unstable();
            crate::context_vm::validate_utc_range_allow_empty(&starts, *duration)?;
            let keyed: Vec<(u64, u64)> = staged_setting
                .slots
                .iter()
                .map(|(key, minute)| (*key, u64::from(*minute) * 60_000))
                .collect();
            return staged_setting.utc_range(
                desc.site,
                &keyed,
                *duration,
                clock,
                when,
                cancel,
                change.is_some(),
            );
        }
        let mut staged = self.clone();
        staged.remember_dates(dates)?;
        staged.apply_setting(
            desc,
            change,
            next_settings_revision,
            if matches!(clock.trust, ClockTrust::Trusted) {
                clock.wall_ms
            } else {
                None
            },
        )?;
        let policy = staged.clock.poll_with_hold(clock, desc.clock_hold_ms)?;
        let observed = policy.observation;
        let mut decision = Decision::default();
        match &desc.definition {
            ScheduleDefinition::SolarContext { .. } => {
                return Err(invalid("Solar requires complete Solar facts"))
            }
            ScheduleDefinition::AtPulse { at_ms } => {
                staged.at_pulse(desc.site, *at_ms, &observed, when, &mut decision)?
            }
            ScheduleDefinition::UtcDaily { .. } => {
                staged.utc_daily(
                    desc,
                    &observed,
                    clock.monotonic_ms,
                    when,
                    cancel,
                    &mut decision,
                )?;
                staged.daily_paused = false;
            }
            ScheduleDefinition::AtWindow { at_ms, duration_ms } => staged.at_window(
                desc.site,
                *at_ms,
                *duration_ms,
                &observed,
                when,
                &mut decision,
            )?,
            ScheduleDefinition::UtcRange { .. }
            | ScheduleDefinition::CivilRange { .. }
            | ScheduleDefinition::CalendarRange { .. }
            | ScheduleDefinition::ConfigDailySlots {
                range_duration_ms: Some(_),
                ..
            } => unreachable!("Range staged before pulse clock"),
            ScheduleDefinition::Periodic {
                epoch_id,
                anchor_ms,
                ..
            } => staged.periodic(
                desc.site,
                epoch_id,
                *anchor_ms,
                &observed,
                change.is_some(),
                when,
                &mut decision,
            )?,
            ScheduleDefinition::CivilPulse {
                starts,
                weekday_mask,
                dst_repeated,
                ..
            } => {
                staged.civil(desc.site, facts, &observed, when, &mut decision, &|row| {
                    if row.fold > 2
                        || !fold_allowed(row.fold, *dst_repeated)
                        || !starts.iter().any(|&(key, ms)| {
                            u64::from(key) == row.slot_key
                                && ms / 60_000 == u64::from(row.minute_of_day)
                        })
                    {
                        return Err(invalid("civil pulse occurrence mismatch"));
                    }
                    let eligible = *weekday_mask == 0
                        || *weekday_mask & (1 << (i64::from(row.source_day) + 4).rem_euclid(7))
                            != 0;
                    Ok(Some(format!(
                        "{}{}:{}:{}:{}",
                        if eligible { "" } else { "!" },
                        desc.site,
                        row.source_day,
                        row.slot_key,
                        row.fold
                    )))
                })?;
            }
            ScheduleDefinition::Cron {
                fields,
                dst_repeated,
                ..
            } => {
                let cron =
                    CronFields::from_values(fields).map_err(|_| invalid("invalid Cron fields"))?;
                staged.civil(desc.site, facts, &observed, when, &mut decision, &|row| {
                    cron.validate_source(
                        CivilSlot {
                            source_day: row.source_day,
                            minute_of_day: row.minute_of_day,
                            fold: row.fold,
                            scheduled_wall_ms: row.instant_ms.unwrap_or(0),
                        },
                        repeated(*dst_repeated),
                    )
                    .map_err(|_| invalid("Cron occurrence does not match source fields"))?;
                    Ok(Some(format!(
                        "{}:{}:{}",
                        row.source_day, row.minute_of_day, row.fold
                    )))
                })?;
            }
            ScheduleDefinition::CalendarDaily {
                calendar,
                timezone,
                at_ms,
                dst_repeated,
                ..
            }
            | ScheduleDefinition::HolidayDaily {
                calendar,
                timezone,
                at_ms,
                dst_repeated,
                ..
            } => {
                staged.civil(desc.site, facts, &observed, when, &mut decision, &|row| {
                    if row.minute_of_day != (*at_ms / 60_000) as u16
                        || !fold_allowed(row.fold, *dst_repeated)
                        || row.slot_key != 0
                    {
                        return Err(invalid("Daily calendar occurrence mismatch"));
                    }
                    let query = DayQuery {
                        calendar_id: calendar,
                        timezone,
                        date: row.source_day,
                        selector: match desc.definition {
                            ScheduleDefinition::HolidayDaily { .. } => DaySelector::Holiday,
                            ScheduleDefinition::CalendarDaily { offday: true, .. } => {
                                DaySelector::Offday
                            }
                            _ => DaySelector::Workday,
                        },
                        now_ms: observed.current_effective_wall_ms.unwrap_or(0),
                    };
                    match work_calendar::evaluate(query, facts.calendar.as_ref()) {
                        Ok(outcome) => match outcome.value {
                            Ok(true) => Ok(Some(format!("{}:{}", row.source_day, row.fold))),
                            Ok(false) => Ok(Some(format!("!{}:{}", row.source_day, row.fold))),
                            Err(fault) => Ok(Some(format!(
                                "?{:?}:{}:{}",
                                fault, row.source_day, row.fold
                            ))),
                        },
                        Err(_) => Err(invalid("invalid WorkCalendar snapshot")),
                    }
                })?;
            }
            ScheduleDefinition::ConfigDailySlots {
                grid_ms,
                capacity,
                dst_repeated,
                range_duration_ms: None,
                ..
            } => {
                let selected_slots = staged.slots.clone();
                let added_at_wall = staged.added_at_wall.clone();
                staged.civil(desc.site, facts, &observed, when, &mut decision, &|row| {
                    if row.fold > 2
                        || !fold_allowed(row.fold, *dst_repeated)
                        || row.minute_of_day >= 1440
                        || (u64::from(row.minute_of_day) * 60_000) % grid_ms != 0
                        || !selected_slots.contains(&(row.slot_key, row.minute_of_day))
                        || selected_slots.len() > usize::from(*capacity)
                    {
                        return Err(invalid("TimeSlots occurrence mismatch"));
                    }
                    if added_at_wall
                        .get(&row.slot_key)
                        .is_some_and(|at| row.instant_ms.is_some_and(|planned| planned <= *at))
                    {
                        return Ok(None);
                    }
                    Ok(Some(format!(
                        "{}:{}:{}",
                        row.source_day, row.slot_key, row.fold
                    )))
                })?;
            }
            ScheduleDefinition::TideRun {
                provider,
                high,
                offset_ms,
                run_ms,
                within_ms,
                weekday_mask,
                ..
            } => {
                staged.tide(
                    desc.site,
                    provider,
                    *high,
                    *offset_ms,
                    *run_ms,
                    *within_ms,
                    clock.monotonic_ms,
                    facts,
                    &observed,
                    when,
                    cancel,
                    *weekday_mask,
                    dates,
                    &mut decision,
                )?;
            }
        }
        if matches!(desc.definition, ScheduleDefinition::TideRun { .. }) {
            let held = match &policy.provenance {
                crate::schedule_clock::ClockProvenance::HeldClock { source_revision } => {
                    Some(source_revision.clone())
                }
                _ => None,
            };
            if held.is_some() || observed.current_effective_wall_ms.is_none() {
                let mut evidence = Observation {
                    solar_fallback: None,
                    source_day: None,
                    scheduled_day: None,
                    date_resolver_revision: None,
                    solar_unavailable_reason: None,
                    clock_provenance: None,
                    clock_source_revision: None,
                    clock_uncertainty_ms: observed.uncertainty_ms,
                    unknown_reason: observed.unknown_reason.map(str::to_owned),
                    site: desc.site,
                    occurrence_id: String::new(),
                    planned_ms: observed.current_effective_wall_ms,
                    decision: if held.is_some() {
                        "HeldClock"
                    } else {
                        "Unknown(ClockUnknown)"
                    }
                    .into(),
                    provider_revision: String::new(),
                    context_revision: String::new(),
                };
                if let Some(revision) = held {
                    evidence.clock_provenance = Some("HeldClock".into());
                    evidence.clock_source_revision = revision;
                }
                decision.observations.push(evidence);
            }
        }
        Ok((staged, decision))
    }

    fn validate_rows(desc: &ScheduleDescriptor, facts: &ScheduleEvidence) -> Result<()> {
        if matches!(desc.definition, ScheduleDefinition::CalendarRange { .. })
            && (facts.provider.is_some() || !facts.rows.is_empty())
        {
            return Err(invalid("unexpected calendar Range occurrence payload"));
        }
        if matches!(
            desc.definition,
            ScheduleDefinition::UtcRange { .. }
                | ScheduleDefinition::AtPulse { .. }
                | ScheduleDefinition::AtWindow { .. }
                | ScheduleDefinition::UtcDaily { .. }
        ) && (facts.provider.is_some() || facts.calendar.is_some() || !facts.rows.is_empty())
        {
            return Err(invalid("unexpected UTC Range evidence payload"));
        }
        let tide = matches!(desc.definition, ScheduleDefinition::TideRun { .. });
        if matches!(
            desc.definition,
            ScheduleDefinition::Periodic { .. } | ScheduleDefinition::UtcRange { .. }
        ) && !facts.rows.is_empty()
        {
            return Err(invalid("Periodic evidence cannot contain occurrence rows"));
        }
        let mut previous_civil = None;
        let mut previous_tide: Option<&str> = None;
        for row in &facts.rows {
            if row.source_day < 0
                || row.source_day > 2_932_896
                || row.provider_revision.is_empty()
                || row.context_revision.is_empty()
                || row.provider_revision.len() > 128
                || row.context_revision.len() > 128
                || row
                    .instant_ms
                    .is_some_and(|instant| instant > 253_402_300_799_999)
            {
                return Err(invalid("invalid occurrence row"));
            }
            if tide {
                if !(1..=2).contains(&row.event_kind)
                    || row.event_id.is_empty()
                    || row.event_id.len() > 128
                    || row.slot_key != 0
                    || row.fold != 0
                    || row.minute_of_day >= 1440
                    || !row.withdrawn && row.instant_ms.is_none()
                    || previous_tide.is_some_and(|last| row.event_id.as_str() <= last)
                {
                    return Err(invalid("invalid or duplicate Tide occurrence row"));
                }
                previous_tide = Some(&row.event_id);
            } else {
                let key = (row.source_day, row.slot_key, row.minute_of_day, row.fold);
                if row.event_kind != 0
                    || !row.event_id.is_empty()
                    || row.withdrawn
                    || row.minute_of_day >= 1440
                    || row.fold > 2
                    || previous_civil.is_some_and(|last| key <= last)
                {
                    return Err(invalid("invalid or duplicate civil occurrence row"));
                }
                previous_civil = Some(key);
            }
        }
        Ok(())
    }

    fn utc_range(
        &self,
        site: u32,
        starts: &[(u64, u64)],
        duration: u64,
        clock: ClockSnapshot<'_>,
        when: bool,
        cancel: bool,
        retime: bool,
    ) -> Result<(Self, Decision)> {
        const DAY: u64 = 86_400_000;
        const MAX_WALL: u64 = 253_402_300_799_999;
        let original = self
            .range
            .as_ref()
            .ok_or_else(|| invalid("missing Range engine"))?;
        let mut plans = Vec::new();
        if let (ClockTrust::Trusted, Some(wall)) = (clock.trust, clock.wall_ms) {
            if wall > MAX_WALL {
                return Err(invalid("UTC Range wall time is out of range"));
            }
            let current_day = wall / DAY;
            for day in current_day.saturating_sub(1)..=current_day {
                for (slot_key, start) in starts {
                    let planned = day * DAY + start;
                    let occurrence_key = format!("{site}:{day}:{slot_key}");
                    if self.keyed_range
                        && self
                            .added_at_wall
                            .get(slot_key)
                            .is_some_and(|at| planned <= *at)
                        && !original
                            .active_fact()
                            .is_some_and(|active| active.occurrence_key == occurrence_key)
                    {
                        continue;
                    }
                    let _end = planned
                        .checked_add(duration)
                        .filter(|end| *end <= MAX_WALL)
                        .ok_or_else(|| invalid("UTC Range planned end is out of range"))?;
                    // Only intervals crossing midnight need a preceding-day
                    // plan. Keep them after their end too, so the exact end
                    // consumes the identity before a wall correction backward.
                    if day < current_day && start + duration <= DAY {
                        continue;
                    }
                    plans.push(RangeFact {
                        occurrence_key,
                        planned_wall_ms: planned,
                        duration_ms: duration,
                    });
                }
            }
        }
        if let Some(active) = original.active_fact() {
            if !plans
                .iter()
                .any(|fact| fact.occurrence_key == active.occurrence_key)
            {
                let mut parts = active.occurrence_key.split(':');
                let key_site = parts.next().and_then(|part| part.parse::<u32>().ok());
                let key_day = parts.next().and_then(|part| part.parse::<u64>().ok());
                let key_slot = parts.next().and_then(|part| part.parse::<u64>().ok());
                if parts.next().is_some() || key_site != Some(site) || key_slot.is_none() {
                    return Err(invalid("invalid active Range occurrence identity"));
                }
                let slot = key_slot.unwrap();
                let day =
                    key_day.ok_or_else(|| invalid("invalid active Range occurrence identity"))?;
                let planned_wall_ms =
                    if let Some((_, start)) = starts.iter().find(|(key, _)| *key == slot) {
                        day.checked_mul(DAY)
                            .and_then(|base| base.checked_add(*start))
                            .filter(|planned| {
                                planned
                                    .checked_add(duration)
                                    .is_some_and(|end| end <= MAX_WALL)
                            })
                            .ok_or_else(|| invalid("UTC Range planned end is out of range"))?
                    } else if self.slots.iter().any(|(key, _)| *key == slot) {
                        return Err(invalid("invalid active Range occurrence identity"));
                    } else {
                        active.planned_wall_ms
                    };
                plans.push(RangeFact {
                    occurrence_key: active.occurrence_key.clone(),
                    planned_wall_ms,
                    duration_ms: duration,
                });
            }
        }
        if let Some(view) = self.live_range() {
            let mut staged = self.clone();
            let consumed = plans
                .iter()
                .filter(|fact| {
                    let (day, key) = day_and_key(&fact.occurrence_key);
                    view.consumed(day, key)
                        || view
                            .occurrence
                            .is_some_and(|a| a.occurrence_key == fact.occurrence_key)
                })
                .map(|fact| fact.occurrence_key.clone())
                .collect();
            staged.range.as_mut().unwrap().project_terminals(consumed);
            let (mut staged, decision) =
                staged.range_plans(site, duration, clock, when, cancel, retime, plans)?;
            let range = staged.range.as_mut().unwrap();
            let days = staged.consumed_days.as_mut().unwrap();
            for id in range.terminal_keys() {
                let (day, key) = day_and_key(id);
                if !staged.keyed_range || staged.slots.iter().any(|(k, _)| *k == key) {
                    let last = days.entry(key).or_insert(day);
                    *last = (*last).max(day);
                }
            }
            if days.len() > self.capacity {
                return Err(invalid("Range checkpoint terminal capacity"));
            }
            range.project_terminals(Vec::new());
            return Ok((staged, decision));
        }
        self.range_plans(site, duration, clock, when, cancel, retime, plans)
    }

    fn range_plans(
        &self,
        site: u32,
        duration: u64,
        clock: ClockSnapshot<'_>,
        when: bool,
        cancel: bool,
        retime: bool,
        plans: Vec<RangeFact>,
    ) -> Result<(Self, Decision)> {
        let original = self
            .range
            .as_ref()
            .ok_or_else(|| invalid("missing Range engine"))?;
        let stage = if retime {
            original.begin_retime(clock, &plans, when, cancel)?
        } else {
            original.begin(clock, &plans, when, cancel)?
        };
        let result = stage.result.clone();
        let disposition = stage.clock_disposition;
        let previous_active = original.active_fact().cloned();
        let previous_keys = original.terminal_keys();
        let mut staged = self.clone();
        let range = staged.range.as_mut().unwrap();
        range.commit(stage);
        if result.due {
            staged.range_clock_revision =
                Some(clock.source_revision.unwrap_or("clock-unversioned").into());
        }
        let revision = staged
            .range_clock_revision
            .as_deref()
            .unwrap_or(clock.source_revision.unwrap_or("clock-unversioned"));
        let mut out = Decision {
            due: result.due,
            active: result.active,
            ..Decision::default()
        };
        for key in range
            .terminal_keys()
            .iter()
            .filter(|key| !previous_keys.contains(key))
        {
            let fact = plans
                .iter()
                .find(|fact| &fact.occurrence_key == key)
                .ok_or_else(|| invalid("missing terminal Range plan"))?;
            let decision = if result.occurrence_key.as_ref() == Some(key) && result.due {
                "Due"
            } else if clock
                .wall_ms
                .is_some_and(|wall| wall >= fact.planned_wall_ms + duration)
            {
                "LateStartExpired"
            } else {
                "Cancelled"
            };
            out.observations.push(Observation {
                solar_fallback: None,
                source_day: None,
                scheduled_day: None,
                date_resolver_revision: None,
                solar_unavailable_reason: None,
                clock_provenance: None,
                clock_source_revision: None,
                clock_uncertainty_ms: None,
                unknown_reason: None,
                site,
                occurrence_id: key.clone(),
                planned_ms: Some(fact.planned_wall_ms),
                decision: decision.into(),
                provider_revision: "utc-static-v1".into(),
                context_revision: if decision == "Due" {
                    revision
                } else {
                    clock.source_revision.unwrap_or("clock-unversioned")
                }
                .into(),
            });
        }
        if let Some(key) = &result.occurrence_key {
            if !out.observations.iter().any(|o| &o.occurrence_id == key) {
                let fact = range
                    .active_fact()
                    .or(previous_active.as_ref())
                    .ok_or_else(|| invalid("missing active Range plan"))?;
                out.observations.push(Observation {
                    solar_fallback: None,
                    source_day: None,
                    scheduled_day: None,
                    date_resolver_revision: None,
                    solar_unavailable_reason: None,
                    clock_provenance: None,
                    clock_source_revision: None,
                    clock_uncertainty_ms: None,
                    unknown_reason: None,
                    site,
                    occurrence_id: key.clone(),
                    planned_ms: Some(fact.planned_wall_ms),
                    decision: format!("{:?}", result.decision),
                    provider_revision: "utc-static-v1".into(),
                    context_revision: revision.into(),
                });
            }
        }
        if disposition == ClockDisposition::ObservationGap {
            let fact = result
                .occurrence_key
                .as_ref()
                .and_then(|key| {
                    plans
                        .iter()
                        .find(|fact| &fact.occurrence_key == key)
                        .or(range.active_fact())
                        .or(previous_active.as_ref())
                })
                .or_else(|| {
                    clock.wall_ms.and_then(|wall| {
                        plans.iter().find(|fact| {
                            wall >= fact.planned_wall_ms && wall < fact.planned_wall_ms + duration
                        })
                    })
                });
            out.observations.push(Observation {
                solar_fallback: None,
                source_day: None,
                scheduled_day: None,
                date_resolver_revision: None,
                solar_unavailable_reason: None,
                clock_provenance: None,
                clock_source_revision: None,
                clock_uncertainty_ms: None,
                unknown_reason: None,
                site,
                occurrence_id: fact.map_or_else(String::new, |fact| fact.occurrence_key.clone()),
                planned_ms: fact.map(|fact| fact.planned_wall_ms),
                decision: "ObservationGap".into(),
                provider_revision: "utc-static-v1".into(),
                context_revision: clock.source_revision.unwrap_or("clock-unversioned").into(),
            });
        } else if result.decision == RangeDecision::ClockUnknown && out.observations.is_empty() {
            out.observations.push(Observation {
                solar_fallback: None,
                source_day: None,
                scheduled_day: None,
                date_resolver_revision: None,
                solar_unavailable_reason: None,
                clock_provenance: None,
                clock_source_revision: None,
                clock_uncertainty_ms: None,
                unknown_reason: None,
                site,
                occurrence_id: String::new(),
                planned_ms: None,
                decision: "Unknown(ClockUnknown)".into(),
                provider_revision: "utc-static-v1".into(),
                context_revision: clock.source_revision.unwrap_or("clock-unversioned").into(),
            });
        }
        if out.observations.is_empty() {
            let fact = clock.wall_ms.and_then(|wall| {
                plans.iter().find(|fact| {
                    wall >= fact.planned_wall_ms && wall < fact.planned_wall_ms + duration
                })
            });
            out.observations.push(Observation {
                solar_fallback: None,
                source_day: None,
                scheduled_day: None,
                date_resolver_revision: None,
                solar_unavailable_reason: None,
                clock_provenance: None,
                clock_source_revision: None,
                clock_uncertainty_ms: None,
                unknown_reason: None,
                site,
                occurrence_id: fact.map_or_else(String::new, |fact| fact.occurrence_key.clone()),
                planned_ms: fact.map(|fact| fact.planned_wall_ms),
                decision: format!("{:?}", result.decision),
                provider_revision: "utc-static-v1".into(),
                context_revision: clock.source_revision.unwrap_or("clock-unversioned").into(),
            });
        }
        // Range .missed remains outside the current executable projection contract.
        Ok((staged, out))
    }

    fn civil_range(
        &self,
        site: u32,
        starts: &[u64],
        duration: u64,
        missing: u8,
        repeated: u8,
        clock: ClockSnapshot<'_>,
        facts: &ScheduleEvidence,
        when: bool,
        cancel: bool,
    ) -> Result<(Self, Decision)> {
        if facts.provider.is_some() || facts.calendar.is_some() {
            return Err(invalid("unexpected civil Range provider payload"));
        }
        if let (ClockTrust::Trusted, Some(wall)) = (clock.trust, clock.wall_ms) {
            if wall > 253_402_300_799_999
                || facts.coverage_start_ms > wall.saturating_sub(duration)
                || wall >= facts.coverage_end_ms
            {
                return Err(invalid(
                    "civil Range coverage must include the complete admission lookback",
                ));
            }
        }
        let key = |row: &crate::context_vm::Occurrence| {
            format!("{site}:{}:{}:{}", row.source_day, row.slot_key, row.fold)
        };
        let mut seen = BTreeSet::new();
        let mut plans = Vec::new();
        for row in &facts.rows {
            let slot = row
                .slot_key
                .checked_sub(1)
                .and_then(|index| usize::try_from(index).ok())
                .and_then(|index| starts.get(index));
            if slot != Some(&(u64::from(row.minute_of_day) * 60_000))
                || !fold_allowed(row.fold, repeated)
                // Null fold-zero rows can mark either an explicitly skipped
                // gap or a repeated slot. The host resolves which DST case it is.
                || row.instant_ms.is_none() && ((missing != 0 && repeated != 3) || row.fold != 0)
                || !seen.insert(key(row))
            {
                return Err(invalid(
                    "invalid or duplicate civil Range identity, slot or DST policy",
                ));
            }
            if facts.rows.first().is_some_and(|first| {
                first.provider_revision != row.provider_revision
                    || first.context_revision != row.context_revision
            }) {
                return Err(invalid("conflicting civil Range fact revisions"));
            }
            if facts.rows.iter().any(|other| {
                other.source_day == row.source_day
                    && other.slot_key == row.slot_key
                    && ((other.fold == 0) != (row.fold == 0)
                        || other.fold == 1 && row.fold == 2 && other.instant_ms >= row.instant_ms)
            }) {
                return Err(invalid(
                    "conflicting civil Range fold identity or instant order",
                ));
            }
            if let Some(instant) = row.instant_ms {
                if instant < facts.coverage_start_ms || instant >= facts.coverage_end_ms {
                    return Err(invalid("civil Range occurrence outside declared coverage"));
                }
                plans.push(RangeFact {
                    occurrence_key: key(row),
                    planned_wall_ms: instant,
                    duration_ms: duration,
                });
            }
        }
        // No tzdb lives in the core. We can reject contradictions of facts already
        // observed in overlapping coverage, but cannot invent missing IANA rows.
        if let Some(previous) = &self.civil_evidence {
            for old in &previous.rows {
                let current = facts.rows.iter().find(|row| key(row) == key(old));
                if current.is_some_and(|row| {
                    row.instant_ms != old.instant_ms || row.minute_of_day != old.minute_of_day
                }) || old.instant_ms.is_some_and(|instant| {
                    instant >= facts.coverage_start_ms && instant < facts.coverage_end_ms
                }) && current.is_none()
                {
                    return Err(invalid(
                        "missing or conflicting civil Range occurrence in overlapping coverage",
                    ));
                }
            }
        }
        if let Some(active) = self.range.as_ref().and_then(|range| range.active_fact()) {
            if let Some(current) = plans
                .iter()
                .find(|plan| plan.occurrence_key == active.occurrence_key)
            {
                if current != active {
                    return Err(invalid(
                        "civil Range facts cannot retime an admitted occurrence",
                    ));
                }
            } else {
                // Loss of clock trust or rolling coverage never extends the frozen
                // monotonic timer. Keep its plan for completion/cancellation evidence.
                plans.push(active.clone());
            }
        }
        plans.sort_by_key(|fact| (fact.planned_wall_ms, fact.occurrence_key.clone()));
        let (mut staged, mut decision) =
            self.range_plans(site, duration, clock, when, cancel, false, plans)?;
        for observation in &mut decision.observations {
            let row = facts
                .rows
                .iter()
                .find(|row| key(row) == observation.occurrence_id)
                .or_else(|| {
                    self.civil_evidence.as_ref().and_then(|old| {
                        old.rows
                            .iter()
                            .find(|row| key(row) == observation.occurrence_id)
                    })
                });
            observation.provider_revision =
                row.map_or(String::new(), |row| row.provider_revision.clone());
            observation.context_revision =
                row.map_or(String::new(), |row| row.context_revision.clone());
        }
        staged.civil_evidence = Some(facts.clone());
        Ok((staged, decision))
    }

    pub fn stage_settings_fault(
        &self,
        desc: &ScheduleDescriptor,
        clock: ClockSnapshot<'_>,
        facts: &ScheduleEvidence,
        fault: u8,
    ) -> Result<(Self, Decision)> {
        Self::validate_rows(desc, facts)?;
        let mut staged = self.clone();
        staged.clock.poll_with_hold(clock, desc.clock_hold_ms)?;
        Ok((
            staged,
            Decision {
                observations: vec![crate::context_vm::Observation {
                    solar_fallback: None,
                    source_day: None,
                    scheduled_day: None,
                    date_resolver_revision: None,
                    solar_unavailable_reason: None,
                    clock_provenance: None,
                    clock_source_revision: None,
                    clock_uncertainty_ms: None,
                    unknown_reason: None,
                    site: desc.site,
                    occurrence_id: String::new(),
                    planned_ms: None,
                    decision: format!(
                        "Unknown({})",
                        if fault == 0 {
                            "SettingsInvalid"
                        } else {
                            "SettingsUnavailable"
                        }
                    ),
                    provider_revision: String::new(),
                    context_revision: String::new(),
                }],
                ..Default::default()
            },
        ))
    }

    pub fn stage_solar(
        &self,
        desc: &ScheduleDescriptor,
        clock: ClockSnapshot<'_>,
        evidence: &crate::context_vm::SolarContextEvidence,
        when: bool,
        settings_fault: Option<u8>,
    ) -> Result<(Self, Decision)> {
        self.stage_solar_with_dates(desc, clock, evidence, when, settings_fault, &[])
    }

    pub fn stage_solar_with_dates(
        &self,
        desc: &ScheduleDescriptor,
        clock: ClockSnapshot<'_>,
        evidence: &crate::context_vm::SolarContextEvidence,
        when: bool,
        settings_fault: Option<u8>,
        dates: &[ScheduledLocalDateFact],
    ) -> Result<(Self, Decision)> {
        use crate::solar_admission::{SolarDecision as SD, SolarFacts};
        let ScheduleDefinition::SolarContext {
            timezone,
            latitude,
            longitude,
            event,
            offset_ms,
            weekday_mask,
            ..
        } = &desc.definition
        else {
            return Err(invalid("Solar context descriptor required"));
        };
        if evidence.site != desc.site
            || evidence.timezone != *timezone
            || evidence.latitude.to_bits() != latitude.to_bits()
            || evidence.longitude.to_bits() != longitude.to_bits()
            || evidence.event != *event
            || evidence.offset_ms != *offset_ms
            || evidence.rows.len() > 4096
            || evidence.coverage_start_ms >= evidence.coverage_end_ms
            || evidence.rows.iter().any(|r| {
                r.fold != 0
                    || r.slot_key != 0
                    || r.minute_of_day != 0
                    || r.fallback_wall_ms.is_some() && r.unavailable_reason.is_none()
                    || r.provider_revision.is_empty()
                    || r.context_revision.is_empty()
                    || r.provider_revision.len() > 128
                    || r.context_revision.len() > 128
            })
        {
            return Err(invalid("Solar context facts violate immutable descriptor"));
        }
        let facts = SolarFacts {
            coverage_from_wall_ms: evidence.coverage_start_ms,
            coverage_to_wall_ms: evidence.coverage_end_ms,
            rows: &evidence.rows,
        };
        let mut staged = self.clone();
        staged.remember_dates(dates)?;
        let engine = staged
            .solar
            .as_mut()
            .ok_or_else(|| invalid("Solar context engine absent"))?;
        let recovery = settings_fault.is_none() && staged.solar_settings_baseline;
        if recovery {
            engine.reset_observation_baseline(clock.boot_epoch)?;
        }
        let reason = settings_fault.map(|f| {
            if f == 0 {
                "SettingsInvalid"
            } else {
                "SettingsUnavailable"
            }
        });
        let stage = engine.begin_with_unknown(clock, facts, reason)?;
        let eligibility =
            if let (Some(mask), Some(source_day)) = (weekday_mask, stage.pending_source_day()) {
                let date = dates
                    .iter()
                    .find(|fact| fact.source_key == format!("solar:{source_day}"))
                    .ok_or_else(|| invalid("missing Solar scheduled local-date fact"))?;
                date.scheduled_day
                    .map(|day| mask & (1 << ((day + 4) % 7)) != 0)
            } else {
                Some(true)
            };
        let stage = stage.evaluate_with_day(when, eligibility)?;
        let result = engine.commit(stage)?;
        staged.solar_settings_baseline = settings_fault.is_some();
        let (clock_provenance, clock_source_revision) = match &result.clock_provenance {
            crate::schedule_clock::ClockProvenance::Snapshot => {
                ("Snapshot", clock.source_revision.map(str::to_owned))
            }
            crate::schedule_clock::ClockProvenance::HeldClock { source_revision } => {
                ("HeldClock", source_revision.clone())
            }
        };
        let decision_text = |decision| {
            if let Some(reason) = reason {
                format!("Unknown({reason})")
            } else if recovery && decision == SD::BootBaseline {
                "RecoveryBaseline".into()
            } else if decision == SD::Unknown {
                format!(
                    "Unknown({})",
                    result
                        .unknown_reason
                        .as_deref()
                        .unwrap_or("OccurrenceUnavailable")
                )
            } else {
                format!("{decision:?}")
            }
        };
        let mut out = Decision {
            due: result.due,
            ..Default::default()
        };
        for row in &result.observations {
            out.missed |= matches!(
                row.decision,
                SD::ConditionsFalseAtPulse
                    | SD::Missed
                    | SD::ObservationGap
                    | SD::CorrectionPastHighWater
            );
            let date = dates
                .iter()
                .find(|fact| fact.source_key == format!("solar:{}", row.source_day));
            out.observations.push(Observation {
                solar_fallback: Some(row.fallback),
                source_day: weekday_mask.map(|_| row.source_day),
                scheduled_day: date.and_then(|fact| fact.scheduled_day),
                date_resolver_revision: date.map(|fact| fact.resolver_revision.clone()),
                solar_unavailable_reason: row.unavailable_reason,
                clock_provenance: Some(clock_provenance.into()),
                clock_source_revision: clock_source_revision.clone(),
                clock_uncertainty_ms: result.clock_uncertainty_ms,
                unknown_reason: result.unknown_reason.clone(),
                site: desc.site,
                occurrence_id: format!("{}:{}:0:0", desc.site, row.source_day),
                planned_ms: row.scheduled_wall_ms,
                decision: decision_text(row.decision),
                provider_revision: row.provider_revision.clone(),
                context_revision: row.context_revision.clone(),
            });
        }
        if out.observations.is_empty() || reason.is_some() || recovery {
            out.observations.push(Observation {
                solar_fallback: None,
                source_day: None,
                scheduled_day: None,
                date_resolver_revision: None,
                solar_unavailable_reason: None,
                clock_provenance: Some(clock_provenance.into()),
                clock_source_revision: clock_source_revision.clone(),
                clock_uncertainty_ms: result.clock_uncertainty_ms,
                unknown_reason: result.unknown_reason.clone(),
                site: desc.site,
                occurrence_id: String::new(),
                planned_ms: None,
                decision: decision_text(result.decision),
                provider_revision: String::new(),
                context_revision: String::new(),
            });
        }
        Ok((staged, out))
    }

    pub(crate) fn preflight_setting(
        &self,
        desc: &ScheduleDescriptor,
        change: Option<&SettingValue>,
        wall_ms: Option<u64>,
    ) -> Result<()> {
        let Some(change) = change else {
            return Err(invalid("missing setting payload for schedule"));
        };
        if let ScheduleDefinition::UtcRange {
            starts_ms,
            duration_ms,
            ..
        } = &desc.definition
        {
            self.effective_utc_range(desc, Some(change), starts_ms, *duration_ms)?;
        } else {
            let mut staged = self.clone();
            staged.apply_setting(desc, Some(change), 0, wall_ms)?;
            if let ScheduleDefinition::ConfigDailySlots {
                range_duration_ms: Some(duration),
                ..
            } = &desc.definition
            {
                if let Some(active) = self.range.as_ref().and_then(RangeEngine::active_fact) {
                    let day = active
                        .occurrence_key
                        .split(':')
                        .nth(1)
                        .and_then(|value| value.parse::<u64>().ok())
                        .ok_or_else(|| invalid("invalid active Range occurrence identity"))?;
                    let facts: Vec<_> = staged
                        .slots
                        .iter()
                        .map(|(key, minute)| RangeFact {
                            occurrence_key: format!("{}:{day}:{key}", desc.site),
                            planned_wall_ms: day * 86_400_000 + u64::from(*minute) * 60_000,
                            duration_ms: *duration,
                        })
                        .collect();
                    self.range.as_ref().unwrap().validate_retime_facts(&facts)?;
                }
            }
        }
        Ok(())
    }

    fn effective_utc_range(
        &self,
        desc: &ScheduleDescriptor,
        change: Option<&SettingValue>,
        static_starts: &[u64],
        fallback_duration: u64,
    ) -> Result<(Self, u64, Vec<u64>)> {
        let mut staged = self.clone();
        let prior_start = staged.range_start_ms;
        staged.apply_setting(desc, change, 0, None)?;
        let duration = staged.interval_ms.unwrap_or(fallback_duration);
        let starts = staged
            .range_start_ms
            .map(|start| vec![start])
            .unwrap_or_else(|| static_starts.to_vec());
        if let Err(error) = crate::context_vm::validate_utc_range(&starts, duration) {
            staged.range_start_ms = prior_start;
            return Err(error);
        }
        Ok((staged, duration, starts))
    }

    fn apply_setting(
        &mut self,
        desc: &ScheduleDescriptor,
        change: Option<&SettingValue>,
        revision: u64,
        wall_ms: Option<u64>,
    ) -> Result<()> {
        let Some(change) = change else {
            return Ok(());
        };
        match (&desc.definition, change) {
            (
                ScheduleDefinition::Periodic { every, .. },
                SettingValue::Duration(interval) | SettingValue::SharedDuration(interval),
            )
            | (
                ScheduleDefinition::UtcRange {
                    duration: every, ..
                },
                SettingValue::Duration(interval) | SettingValue::SharedDuration(interval),
            ) => {
                if !every.operator_editable && !matches!(change, SettingValue::SharedDuration(_))
                    || *interval < every.min_ms
                    || *interval > every.max_ms
                    || (interval - every.min_ms) % every.step_ms != 0
                {
                    return Err(invalid(
                        "Periodically edited setting is unauthorized or out of range",
                    ));
                }
                self.interval_ms = Some(*interval);
                self.phase_revision = revision;
            }
            (
                ScheduleDefinition::UtcRange { start, .. },
                SettingValue::TimeOfDay(value) | SettingValue::SharedTimeOfDay(value),
            ) => {
                if start.id == 0
                    || !start.operator_editable
                        && !matches!(change, SettingValue::SharedTimeOfDay(_))
                    || *value < start.min_ms
                    || *value > start.max_ms
                    || (value - start.min_ms) % start.step_ms != 0
                    || *value >= 86_400_000
                {
                    return Err(invalid("Range start edit is unauthorized or out of range"));
                }
                self.range_start_ms = Some(*value);
                self.phase_revision = revision;
            }
            (
                ScheduleDefinition::ConfigDailySlots {
                    operator_editable,
                    grid_ms,
                    capacity,
                    range_duration_ms,
                    ..
                },
                SettingValue::Slots(entries) | SettingValue::SharedSlots(entries),
            ) => {
                if !operator_editable && !matches!(change, SettingValue::SharedSlots(_))
                    || entries.len() > usize::from(*capacity)
                {
                    return Err(invalid("TimeSlots edit unauthorized or exceeds capacity"));
                }
                let mut keys = BTreeSet::new();
                let mut times = BTreeSet::new();
                let mut updated = Vec::with_capacity(entries.len());
                for &(key, minute) in entries {
                    if minute >= 1440
                        || u64::from(minute) * 60_000 % grid_ms != 0
                        || !times.insert(minute)
                    {
                        return Err(invalid("invalid TimeSlots edit value"));
                    }
                    let resolved = if key == 0 {
                        let at = wall_ms.ok_or_else(|| {
                            invalid("TimeSlots edit requires trusted wall baseline")
                        })?;
                        let fresh = self.next_slot_key;
                        self.next_slot_key = self
                            .next_slot_key
                            .checked_add(1)
                            .ok_or_else(|| invalid("TimeSlots key exhausted"))?;
                        self.added_at_wall.insert(fresh, at);
                        fresh
                    } else if matches!(change, SettingValue::SharedSlots(_)) {
                        if !self.slots.contains(&(key, minute)) {
                            let at = if self.keyed_range {
                                wall_ms.ok_or_else(|| {
                                    invalid("TimeSlots edit requires trusted wall baseline")
                                })?
                            } else {
                                wall_ms.unwrap_or(0)
                            };
                            self.added_at_wall.insert(key, at);
                        }
                        self.next_slot_key = self.next_slot_key.max(
                            key.checked_add(1)
                                .ok_or_else(|| invalid("TimeSlots key exhausted"))?,
                        );
                        key
                    } else {
                        let Some((_, old_minute)) =
                            self.slots.iter().find(|(existing, _)| *existing == key)
                        else {
                            return Err(invalid("unknown TimeSlots key"));
                        };
                        if *old_minute != minute {
                            let at = wall_ms.ok_or_else(|| {
                                invalid("TimeSlots edit requires trusted wall baseline")
                            })?;
                            self.added_at_wall.insert(key, at);
                        }
                        key
                    };
                    if !keys.insert(resolved) {
                        return Err(invalid("duplicate TimeSlots key"));
                    }
                    updated.push((resolved, minute));
                }
                let mut starts: Vec<u64> = updated
                    .iter()
                    .map(|(_, minute)| u64::from(*minute) * 60_000)
                    .collect();
                starts.sort_unstable();
                if let Some(duration) = range_duration_ms {
                    crate::context_vm::validate_utc_range_allow_empty(&starts, *duration)?;
                }
                updated.sort_by_key(|(key, _)| *key);
                self.slots = updated;
                self.added_at_wall.retain(|key, _| keys.contains(key));
                if let Some(days) = &mut self.consumed_days {
                    days.retain(|key, _| keys.contains(key));
                }
            }
            _ => return Err(invalid("setting type does not match schedule")),
        }
        Ok(())
    }

    fn terminalize(&mut self, id: &str) -> Result<()> {
        if !self.terminal.contains(id) && self.terminal.len() >= self.capacity {
            return Err(invalid("context terminal ledger capacity exceeded"));
        }
        self.terminal.insert(id.to_owned());
        Ok(())
    }

    fn at_pulse(
        &mut self,
        site: u32,
        planned: u64,
        clock: &crate::schedule_clock::ClockObservation<'_>,
        when: bool,
        out: &mut Decision,
    ) -> Result<()> {
        let id = format!("{site}:at");
        let Some(now) = clock.current_effective_wall_ms else {
            return Ok(());
        };
        if self.terminal.contains(&id) {
            return Ok(());
        }
        let baseline = matches!(
            clock.disposition,
            ClockDisposition::BootBaseline | ClockDisposition::RecoveryBaseline
        );
        let crossed = clock
            .previous_effective_wall_ms
            .is_some_and(|previous| previous < planned && planned <= now)
            && planned > clock.previous_trusted_high_water_ms.unwrap_or(0);
        if !(baseline && planned <= now || crossed) {
            return Ok(());
        }
        let outcome = if baseline {
            "BaselinePastMissed"
        } else if clock.disposition == ClockDisposition::ObservationGap {
            "ObservationGap"
        } else if !when {
            "ConditionsFalseAtPulse"
        } else {
            "Due"
        };
        self.terminalize(&id)?;
        out.due = outcome == "Due";
        out.missed = !out.due;
        out.observations.push(Observation {
            solar_fallback: None,
            source_day: None,
            scheduled_day: None,
            date_resolver_revision: None,
            solar_unavailable_reason: None,
            clock_provenance: None,
            clock_source_revision: None,
            clock_uncertainty_ms: None,
            unknown_reason: None,
            site,
            occurrence_id: id,
            planned_ms: Some(planned),
            decision: outcome.into(),
            provider_revision: String::new(),
            context_revision: String::new(),
        });
        Ok(())
    }

    fn observe_active_run(
        &mut self,
        site: u32,
        monotonic_ms: u64,
        cancel: bool,
        out: &mut Decision,
    ) {
        if let Some(active) = self.active_run.clone() {
            if cancel || monotonic_ms >= active.end_monotonic_ms {
                self.active_run = None;
                out.observations.push(Observation {
                    solar_fallback: None,
                    source_day: active.source_day,
                    scheduled_day: active.scheduled_day,
                    date_resolver_revision: active.date_resolver_revision.clone(),
                    solar_unavailable_reason: None,
                    clock_provenance: None,
                    clock_source_revision: None,
                    clock_uncertainty_ms: None,
                    unknown_reason: None,
                    site,
                    occurrence_id: active.id,
                    planned_ms: Some(active.planned_ms),
                    decision: if cancel {
                        "Cancelled".into()
                    } else {
                        "RunEnded".into()
                    },
                    provider_revision: active.provider_revision,
                    context_revision: active.context_revision,
                });
            } else {
                out.active = true;
                out.observations.push(Observation {
                    solar_fallback: None,
                    source_day: active.source_day,
                    scheduled_day: active.scheduled_day,
                    date_resolver_revision: active.date_resolver_revision.clone(),
                    solar_unavailable_reason: None,
                    clock_provenance: None,
                    clock_source_revision: None,
                    clock_uncertainty_ms: None,
                    unknown_reason: None,
                    site,
                    occurrence_id: active.id,
                    planned_ms: Some(active.planned_ms),
                    decision: "Active".into(),
                    provider_revision: active.provider_revision,
                    context_revision: active.context_revision,
                });
            }
        }
    }

    pub(crate) fn observe_daily_paused(
        &mut self,
        desc: &ScheduleDescriptor,
        clock: ClockSnapshot<'_>,
    ) -> Result<()> {
        if matches!(desc.definition, ScheduleDefinition::CivilPulse { .. }) {
            self.clock.poll(clock)?;
            return Ok(());
        }
        self.daily_paused = true;
        let observed = self.clock.poll(clock)?;
        self.utc_daily(
            desc,
            &observed,
            clock.monotonic_ms,
            false,
            true,
            &mut Decision::default(),
        )
    }

    fn utc_daily(
        &mut self,
        desc: &ScheduleDescriptor,
        clock: &crate::schedule_clock::ClockObservation<'_>,
        monotonic_ms: u64,
        when: bool,
        cancel: bool,
        out: &mut Decision,
    ) -> Result<()> {
        let ScheduleDefinition::UtcDaily {
            at_ms: start,
            duration_ms: duration,
            run,
            weekday_mask,
            ..
        } = desc.definition
        else {
            return Err(invalid("UTC Daily schedule required"));
        };
        let site = desc.site;
        const DAY: u64 = 86_400_000;
        const MAX_WALL: u64 = 253_402_300_799_999;
        if run {
            self.observe_active_run(site, monotonic_ms, cancel, out);
        }
        let Some(now) = clock.current_effective_wall_ms else {
            out.observations.push(Observation {
                solar_fallback: None,
                source_day: None,
                scheduled_day: None,
                date_resolver_revision: None,
                solar_unavailable_reason: None,
                clock_provenance: None,
                clock_source_revision: clock.source_revision.map(str::to_owned),
                clock_uncertainty_ms: clock.uncertainty_ms,
                unknown_reason: clock.unknown_reason.map(str::to_owned),
                site,
                occurrence_id: String::new(),
                planned_ms: None,
                decision: "Unknown(ClockUnknown)".into(),
                provider_revision: String::new(),
                context_revision: String::new(),
            });
            return Ok(());
        };
        if now > MAX_WALL {
            return Err(invalid("UTC Daily wall time is out of range"));
        }
        let occurrence_at = |wall: u64| {
            let day = wall / DAY;
            if wall % DAY >= start {
                Some(day)
            } else {
                day.checked_sub(1)
            }
        };
        let Some(latest) = occurrence_at(now) else {
            return Ok(());
        };
        let baseline = matches!(
            clock.disposition,
            ClockDisposition::BootBaseline | ClockDisposition::RecoveryBaseline
        );
        if baseline && now / DAY != latest && (run || now >= latest * DAY + start + duration) {
            return Ok(());
        }
        let previous = clock.previous_effective_wall_ms.unwrap_or(now);
        let earliest = if baseline {
            latest
        } else if run {
            ((previous / DAY) + u64::from(previous % DAY >= start)).min(latest)
        } else {
            occurrence_at(previous)
                .map(|day| day + u64::from(day * DAY + start + duration <= previous))
                .unwrap_or(0)
                .min(latest)
        };
        let eligible = |day: u64| weekday_mask == 0 || weekday_mask & (1 << ((day + 4) % 7)) != 0;
        // A fixed UTC schedule needs only its newest terminal day. In a gap
        // the newest eligible occurrence also represents earlier missed days.
        let newest_eligible = |at: u64| {
            (0..7)
                .filter_map(|offset| at.checked_sub(offset))
                .find(|day| eligible(*day))
        };
        let Some(day) = newest_eligible(latest).filter(|day| *day >= earliest) else {
            return Ok(());
        };
        let terminal_day = self.terminal.first().map(|id| {
            id.rsplit(':')
                .next()
                .unwrap()
                .parse::<u64>()
                .expect("verified UTC Daily terminal identity")
        });
        if terminal_day.is_some_and(|terminal| day < terminal) {
            return Ok(());
        }
        let planned = day * DAY + start;
        let end = planned + duration;
        let observed = clock.disposition == ClockDisposition::Observed && !self.daily_paused;
        let high_water = clock.previous_trusted_high_water_ms.unwrap_or(0);
        let gap = clock.disposition == ClockDisposition::ObservationGap || self.daily_paused;
        let crossed = previous < planned && now >= planned && planned > high_water;
        let outcome = if run {
            if !crossed && !baseline {
                return Ok(());
            }
            if baseline {
                "BaselinePastMissed"
            } else if gap {
                "ObservationGap"
            } else if day
                .checked_sub(1)
                .and_then(newest_eligible)
                .is_some_and(|day| day >= earliest && day * DAY + start > high_water)
            {
                "MultipleCrossingsMissed"
            } else if cancel || !when || out.active || !observed {
                "ConditionsFalseAtPulse"
            } else {
                "Due"
            }
        } else {
            out.active = day == latest && when && now < end && observed && now >= high_water;
            if baseline {
                "BaselinePastMissed"
            } else if gap && previous < end {
                "ObservationGap"
            } else if now >= end {
                "LateStartExpired"
            } else if !out.active || previous >= end {
                return Ok(());
            } else {
                "Due"
            }
        };
        if terminal_day == Some(day) {
            return Ok(());
        }
        let id = format!("{site}:daily:{day}");
        self.terminal.clear();
        self.terminalize(&id)?;
        out.due = outcome == "Due";
        out.missed = !out.due;
        if run && out.due {
            self.active_run = Some(ActiveRun {
                id: id.clone(),
                end_monotonic_ms: monotonic_ms
                    .checked_add(duration)
                    .ok_or_else(|| invalid("Daily Run end overflow"))?,
                planned_ms: planned,
                provider_revision: String::new(),
                context_revision: String::new(),
                source_day: Some(day as i32),
                scheduled_day: Some(day as i32),
                date_resolver_revision: None,
            });
            out.active = true;
        }
        out.observations.push(Observation {
            solar_fallback: None,
            source_day: Some(day as i32),
            scheduled_day: Some(day as i32),
            date_resolver_revision: None,
            solar_unavailable_reason: None,
            clock_provenance: None,
            clock_source_revision: clock.source_revision.map(str::to_owned),
            clock_uncertainty_ms: clock.uncertainty_ms,
            unknown_reason: None,
            site,
            occurrence_id: id,
            planned_ms: Some(planned),
            decision: outcome.into(),
            provider_revision: String::new(),
            context_revision: String::new(),
        });
        Ok(())
    }

    fn at_window(
        &mut self,
        site: u32,
        planned: u64,
        duration: u64,
        clock: &crate::schedule_clock::ClockObservation<'_>,
        when: bool,
        out: &mut Decision,
    ) -> Result<()> {
        let Some(now) = clock.current_effective_wall_ms else {
            return Ok(());
        };
        let end = planned
            .checked_add(duration)
            .ok_or_else(|| invalid("At Window end overflow"))?;
        out.active = planned <= now && now < end && when;
        let id = format!("{site}:at");
        if self.terminal.contains(&id) || now < planned {
            return Ok(());
        }
        let previous = clock.previous_effective_wall_ms;
        let gap_overlaps = clock.disposition == ClockDisposition::ObservationGap
            && previous.is_some_and(|before| before < end);
        let outcome = if gap_overlaps {
            Some("ObservationGap")
        } else if matches!(
            clock.disposition,
            ClockDisposition::BootBaseline | ClockDisposition::RecoveryBaseline
        ) {
            Some("BaselinePastMissed")
        } else if now >= end {
            Some("LateStartExpired")
        } else if clock.disposition == ClockDisposition::Observed
            && previous.is_some_and(|before| before < end)
            && now >= clock.previous_trusted_high_water_ms.unwrap_or(0)
            && when
        {
            Some("Due")
        } else {
            None
        };
        let Some(outcome) = outcome else {
            return Ok(());
        };
        self.terminalize(&id)?;
        out.due = outcome == "Due";
        out.missed = !out.due;
        out.observations.push(Observation {
            solar_fallback: None,
            source_day: None,
            scheduled_day: None,
            date_resolver_revision: None,
            solar_unavailable_reason: None,
            clock_provenance: None,
            clock_source_revision: None,
            clock_uncertainty_ms: None,
            unknown_reason: None,
            site,
            occurrence_id: id,
            planned_ms: Some(planned),
            decision: outcome.into(),
            provider_revision: String::new(),
            context_revision: String::new(),
        });
        Ok(())
    }

    fn end_pending(&mut self, site: u32, reason: &str, out: &mut Decision) -> Result<()> {
        let pending = std::mem::take(&mut self.pending_grace);
        for (id, (planned, provider_revision, context_revision)) in pending {
            if self.terminal.contains(&id) {
                continue;
            }
            self.terminalize(&id)?;
            out.missed = true;
            out.observations.push(Observation {
                solar_fallback: None,
                source_day: None,
                scheduled_day: None,
                date_resolver_revision: None,
                solar_unavailable_reason: None,
                clock_provenance: None,
                clock_source_revision: None,
                clock_uncertainty_ms: None,
                unknown_reason: None,
                site,
                occurrence_id: id,
                planned_ms: Some(planned),
                decision: reason.into(),
                provider_revision,
                context_revision,
            });
        }
        Ok(())
    }

    fn periodic(
        &mut self,
        site: u32,
        epoch: &str,
        anchor: u64,
        clock: &crate::schedule_clock::ClockObservation<'_>,
        edited: bool,
        when: bool,
        out: &mut Decision,
    ) -> Result<()> {
        let interval = self
            .interval_ms
            .ok_or_else(|| invalid("missing Periodic interval"))?;
        let Some(now) = clock.current_effective_wall_ms else {
            return Ok(());
        };
        if edited
            || !matches!(
                clock.disposition,
                ClockDisposition::Observed | ClockDisposition::ObservationGap
            )
        {
            return Ok(());
        }
        let previous = clock.previous_effective_wall_ms.unwrap_or(now);
        if now <= previous || now < anchor {
            return Ok(());
        }
        let first = if previous < anchor {
            0
        } else {
            (previous - anchor) / interval + 1
        };
        let last = (now - anchor) / interval;
        if last < first {
            return Ok(());
        }
        let count = last - first + 1;
        if count > self.capacity as u64 {
            return Err(invalid("Periodic occurrence batch exceeds capacity"));
        }
        for ordinal in first..=last {
            let id = format!("{site}:{epoch}:{}:{ordinal}", self.phase_revision);
            let planned = anchor
                .checked_add(
                    ordinal
                        .checked_mul(interval)
                        .ok_or_else(|| invalid("Periodic instant overflow"))?,
                )
                .ok_or_else(|| invalid("Periodic instant overflow"))?;
            if planned > 253_402_300_799_999 {
                return Err(invalid("Periodic instant out of range"));
            }
            if self.terminal.contains(&id)
                || planned <= clock.previous_trusted_high_water_ms.unwrap_or(0)
            {
                continue;
            }
            let outcome = if clock.disposition == ClockDisposition::ObservationGap {
                "ObservationGap"
            } else if count > 1 {
                "MultipleCrossingsMissed"
            } else if !when {
                "ConditionsFalseAtPulse"
            } else {
                "Due"
            };
            self.terminalize(&id)?;
            out.due |= outcome == "Due";
            out.missed |= outcome != "Due";
            out.observations.push(Observation {
                solar_fallback: None,
                source_day: None,
                scheduled_day: None,
                date_resolver_revision: None,
                solar_unavailable_reason: None,
                clock_provenance: None,
                clock_source_revision: None,
                clock_uncertainty_ms: None,
                unknown_reason: None,
                site,
                occurrence_id: id,
                planned_ms: Some(planned),
                decision: outcome.into(),
                provider_revision: String::new(),
                context_revision: String::new(),
            });
        }
        Ok(())
    }

    // Share the crossing, rollback and terminal logic across all civil sources.
    #[inline(never)]
    fn civil(
        &mut self,
        site: u32,
        facts: &ScheduleEvidence,
        clock: &crate::schedule_clock::ClockObservation<'_>,
        when: bool,
        out: &mut Decision,
        classify: &dyn Fn(&crate::context_vm::Occurrence) -> Result<Option<String>>,
    ) -> Result<()> {
        let classified = facts
            .rows
            .iter()
            .map(&classify)
            .collect::<Result<Vec<_>>>()?;
        let Some(now) = clock.current_effective_wall_ms else {
            return Ok(());
        };
        let Some(previous) = clock.previous_effective_wall_ms else {
            return Ok(());
        };
        if !matches!(
            clock.disposition,
            ClockDisposition::Observed | ClockDisposition::ObservationGap
        ) {
            return Ok(());
        }
        if previous < facts.coverage_start_ms || now >= facts.coverage_end_ms {
            return Ok(());
        }
        let mut crossed = Vec::new();
        for (row, id) in facts.rows.iter().zip(classified) {
            let Some(planned) = row.instant_ms else {
                continue;
            };
            let Some(id) = id else { continue };
            if planned > previous && planned <= now {
                if let Some(fault) = id.strip_prefix('?') {
                    let reason = fault.split(':').next().unwrap_or("CalendarMissing");
                    out.observations.push(Observation {
                        solar_fallback: None,
                        source_day: None,
                        scheduled_day: None,
                        date_resolver_revision: None,
                        solar_unavailable_reason: None,
                        clock_provenance: None,
                        clock_source_revision: None,
                        clock_uncertainty_ms: None,
                        unknown_reason: None,
                        site,
                        occurrence_id: format!("{site}:calendar"),
                        planned_ms: Some(planned),
                        decision: format!("Unknown({reason})"),
                        provider_revision: row.provider_revision.clone(),
                        context_revision: facts
                            .calendar
                            .as_ref()
                            .map_or(String::new(), |c| c.revision.clone()),
                    });
                    continue;
                }
                if let Some(ineligible) = id.strip_prefix('!') {
                    if !self.terminal.contains(ineligible) {
                        self.terminalize(ineligible)?;
                        out.observations.push(Observation {
                            solar_fallback: None,
                            source_day: None,
                            scheduled_day: None,
                            date_resolver_revision: None,
                            solar_unavailable_reason: None,
                            clock_provenance: None,
                            clock_source_revision: None,
                            clock_uncertainty_ms: None,
                            unknown_reason: None,
                            site,
                            occurrence_id: ineligible.into(),
                            planned_ms: Some(planned),
                            decision: "DayIneligible".into(),
                            provider_revision: row.provider_revision.clone(),
                            context_revision: facts
                                .calendar
                                .as_ref()
                                .map_or(String::new(), |c| c.revision.clone()),
                        });
                    }
                    continue;
                }
                crossed.push((id, row, planned));
            }
        }
        let many = crossed.len() > 1;
        for (id, row, planned) in crossed {
            if self.terminal.contains(&id)
                || planned <= clock.previous_trusted_high_water_ms.unwrap_or(0)
            {
                continue;
            }
            self.terminalize(&id)?;
            let outcome = if clock.disposition == ClockDisposition::ObservationGap {
                "ObservationGap"
            } else if many {
                "MultipleCrossingsMissed"
            } else if !when {
                "ConditionsFalseAtPulse"
            } else {
                "Due"
            };
            out.due |= outcome == "Due";
            out.missed |= outcome != "Due";
            out.observations.push(Observation {
                solar_fallback: None,
                source_day: None,
                scheduled_day: None,
                date_resolver_revision: None,
                solar_unavailable_reason: None,
                clock_provenance: None,
                clock_source_revision: None,
                clock_uncertainty_ms: None,
                unknown_reason: None,
                site,
                occurrence_id: id,
                planned_ms: Some(planned),
                decision: outcome.into(),
                provider_revision: row.provider_revision.clone(),
                context_revision: row.context_revision.clone(),
            });
        }
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    fn tide(
        &mut self,
        site: u32,
        provider: &str,
        high: bool,
        offset: i64,
        run: u64,
        within: u64,
        monotonic: u64,
        facts: &ScheduleEvidence,
        clock: &crate::schedule_clock::ClockObservation<'_>,
        when: bool,
        cancel: bool,
        weekday_mask: Option<u8>,
        dates: &[ScheduledLocalDateFact],
        out: &mut Decision,
    ) -> Result<()> {
        if clock.disposition != ClockDisposition::Observed {
            self.end_pending(
                site,
                if clock.disposition == ClockDisposition::ObservationGap {
                    "ObservationGap"
                } else {
                    "BaselineNoCatchup"
                },
                out,
            )?;
        }
        self.observe_active_run(site, monotonic, cancel, out);
        let Some(now) = clock.current_effective_wall_ms else {
            return Ok(());
        };
        let previous = clock.previous_effective_wall_ms.unwrap_or(now);
        if previous < facts.coverage_start_ms || now >= facts.coverage_end_ms {
            self.end_pending(site, "IncompleteCoverage", out)?;
            out.observations.push(Observation {
                solar_fallback: None,
                source_day: None,
                scheduled_day: None,
                date_resolver_revision: None,
                solar_unavailable_reason: None,
                clock_provenance: None,
                clock_source_revision: None,
                clock_uncertainty_ms: None,
                unknown_reason: None,
                site,
                occurrence_id: format!("{site}:coverage"),
                planned_ms: None,
                decision: "Unknown(IncompleteCoverage)".into(),
                provider_revision: String::new(),
                context_revision: String::new(),
            });
            return Ok(());
        }
        let Some(observation) = facts.provider.as_ref() else {
            self.end_pending(site, "PredictionMissing", out)?;
            out.observations.push(Observation {
                solar_fallback: None,
                source_day: None,
                scheduled_day: None,
                date_resolver_revision: None,
                solar_unavailable_reason: None,
                clock_provenance: None,
                clock_source_revision: None,
                clock_uncertainty_ms: None,
                unknown_reason: None,
                site,
                occurrence_id: format!("{site}:provider"),
                planned_ms: None,
                decision: "Unknown(PredictionMissing)".into(),
                provider_revision: String::new(),
                context_revision: String::new(),
            });
            return Ok(());
        };
        if observation.binding.provider != provider
            || observation.binding.kind != 0
            || now < observation.coverage_start_ms
            || now >= observation.coverage_end_ms
            || now >= observation.expires_at_ms
            || observation.fault.is_some()
            || observation.uncertainty_ms > observation.binding.max_uncertainty_ms
        {
            self.end_pending(site, "PredictionStale", out)?;
            out.observations.push(Observation {
                solar_fallback: None,
                source_day: None,
                scheduled_day: None,
                date_resolver_revision: None,
                solar_unavailable_reason: None,
                clock_provenance: None,
                clock_source_revision: None,
                clock_uncertainty_ms: None,
                unknown_reason: None,
                site,
                occurrence_id: format!("{site}:provider"),
                planned_ms: None,
                decision: "Unknown(PredictionStale)".into(),
                provider_revision: observation.provider_revision.clone(),
                context_revision: observation.binding.binding_revision.clone(),
            });
            return Ok(());
        }
        let mut candidates = Vec::new();
        for row in &facts.rows {
            if row.event_kind != if high { 1 } else { 2 } {
                continue;
            }
            let id = format!(
                "{}:{}:{}",
                observation.binding.namespace, observation.binding.station, row.event_id
            );
            if row.withdrawn {
                if !self.terminal.contains(&id) {
                    self.pending_grace.remove(&id);
                    self.terminalize(&id)?;
                    out.missed = true;
                    out.observations.push(Observation {
                        solar_fallback: None,
                        source_day: None,
                        scheduled_day: None,
                        date_resolver_revision: None,
                        solar_unavailable_reason: None,
                        clock_provenance: None,
                        clock_source_revision: None,
                        clock_uncertainty_ms: None,
                        unknown_reason: None,
                        site,
                        occurrence_id: id,
                        planned_ms: None,
                        decision: "EventWithdrawn".into(),
                        provider_revision: row.provider_revision.clone(),
                        context_revision: row.context_revision.clone(),
                    });
                }
                continue;
            }
            let instant = row
                .instant_ms
                .ok_or_else(|| invalid("Tide event lacks instant"))?;
            let planned = instant
                .checked_add_signed(offset)
                .ok_or_else(|| invalid("Tide offset out of range"))?;
            if self.terminal.contains(&id) {
                continue;
            }
            let date = if weekday_mask.is_some() {
                Some(
                    dates
                        .iter()
                        .find(|fact| fact.source_key == format!("tide:{}", row.event_id))
                        .ok_or_else(|| invalid("missing Tide scheduled local-date fact"))?,
                )
            } else {
                None
            };
            if !self.last_plan.contains_key(&id) && self.last_plan.len() >= self.capacity {
                return Err(invalid("Tide plan ledger capacity exceeded"));
            }
            let previous_plan = self.last_plan.insert(id.clone(), planned);
            if previous_plan.is_some_and(|old| old != planned) {
                self.pending_grace.remove(&id);
            }
            let was_pending = self
                .pending_grace
                .get(&id)
                .is_some_and(|(at, _, _)| *at == planned);
            if let Some(old) = previous_plan {
                if old != planned
                    && planned <= clock.previous_trusted_high_water_ms.unwrap_or(0)
                    && !self.terminal.contains(&id)
                {
                    self.terminalize(&id)?;
                    out.missed = true;
                    out.observations.push(Observation {
                        solar_fallback: None,
                        source_day: None,
                        scheduled_day: None,
                        date_resolver_revision: None,
                        solar_unavailable_reason: None,
                        clock_provenance: None,
                        clock_source_revision: None,
                        clock_uncertainty_ms: None,
                        unknown_reason: None,
                        site,
                        occurrence_id: id,
                        planned_ms: Some(planned),
                        decision: "CorrectionPastHighWater".into(),
                        provider_revision: row.provider_revision.clone(),
                        context_revision: row.context_revision.clone(),
                    });
                    continue;
                }
            }
            if planned <= now && clock.disposition != ClockDisposition::Observed {
                self.terminalize(&id)?;
                out.missed = true;
                out.observations.push(Observation {
                    solar_fallback: None,
                    source_day: None,
                    scheduled_day: None,
                    date_resolver_revision: None,
                    solar_unavailable_reason: None,
                    clock_provenance: None,
                    clock_source_revision: None,
                    clock_uncertainty_ms: None,
                    unknown_reason: None,
                    site,
                    occurrence_id: id,
                    planned_ms: Some(planned),
                    decision: if clock.disposition == ClockDisposition::ObservationGap {
                        "ObservationGap".into()
                    } else {
                        "BaselineNoCatchup".into()
                    },
                    provider_revision: row.provider_revision.clone(),
                    context_revision: row.context_revision.clone(),
                });
                continue;
            }
            if planned <= previous && !was_pending {
                self.terminalize(&id)?;
                out.missed = true;
                out.observations.push(Observation {
                    solar_fallback: None,
                    source_day: None,
                    scheduled_day: None,
                    date_resolver_revision: None,
                    solar_unavailable_reason: None,
                    clock_provenance: None,
                    clock_source_revision: None,
                    clock_uncertainty_ms: None,
                    unknown_reason: None,
                    site,
                    occurrence_id: id,
                    planned_ms: Some(planned),
                    decision: "PastHighWater".into(),
                    provider_revision: row.provider_revision.clone(),
                    context_revision: row.context_revision.clone(),
                });
                continue;
            }
            if planned <= now && now >= planned.saturating_add(within) {
                self.terminalize(&id)?;
                out.missed = true;
                out.observations.push(Observation {
                    solar_fallback: None,
                    source_day: None,
                    scheduled_day: None,
                    date_resolver_revision: None,
                    solar_unavailable_reason: None,
                    clock_provenance: None,
                    clock_source_revision: None,
                    clock_uncertainty_ms: None,
                    unknown_reason: None,
                    site,
                    occurrence_id: id,
                    planned_ms: Some(planned),
                    decision: "GraceExpired".into(),
                    provider_revision: row.provider_revision.clone(),
                    context_revision: row.context_revision.clone(),
                });
                continue;
            }
            if !self.terminal.contains(&id)
                && planned <= now
                && now < planned.saturating_add(within)
                && (planned > previous || was_pending && now > previous)
            {
                if cancel && date.is_some_and(|fact| fact.scheduled_day.is_none()) {
                    self.pending_grace.remove(&id);
                    self.terminalize(&id)?;
                    out.observations.push(Observation {
                        solar_fallback: None,
                        source_day: Some(row.source_day),
                        scheduled_day: None,
                        date_resolver_revision: date.map(|fact| fact.resolver_revision.clone()),
                        solar_unavailable_reason: None,
                        clock_provenance: None,
                        clock_source_revision: None,
                        clock_uncertainty_ms: None,
                        unknown_reason: None,
                        site,
                        occurrence_id: id,
                        planned_ms: Some(planned),
                        decision: "Cancelled".into(),
                        provider_revision: row.provider_revision.clone(),
                        context_revision: row.context_revision.clone(),
                    });
                    continue;
                }
                if let (Some(mask), Some(date)) = (weekday_mask, date) {
                    let Some(day) = date.scheduled_day else {
                        self.pending_grace.insert(
                            id.clone(),
                            (
                                planned,
                                row.provider_revision.clone(),
                                row.context_revision.clone(),
                            ),
                        );
                        out.observations.push(Observation {
                            solar_fallback: None,
                            source_day: Some(row.source_day),
                            scheduled_day: None,
                            date_resolver_revision: Some(date.resolver_revision.clone()),
                            solar_unavailable_reason: None,
                            clock_provenance: None,
                            clock_source_revision: None,
                            clock_uncertainty_ms: None,
                            unknown_reason: Some("CivilDateUnavailable".into()),
                            site,
                            occurrence_id: id,
                            planned_ms: Some(planned),
                            decision: "Unknown(CivilDateUnavailable)".into(),
                            provider_revision: row.provider_revision.clone(),
                            context_revision: row.context_revision.clone(),
                        });
                        continue;
                    };
                    if mask & (1 << ((day + 4) % 7)) == 0 {
                        self.pending_grace.remove(&id);
                        self.terminalize(&id)?;
                        out.observations.push(Observation {
                            solar_fallback: None,
                            source_day: Some(row.source_day),
                            scheduled_day: Some(day),
                            date_resolver_revision: Some(date.resolver_revision.clone()),
                            solar_unavailable_reason: None,
                            clock_provenance: None,
                            clock_source_revision: None,
                            clock_uncertainty_ms: None,
                            unknown_reason: None,
                            site,
                            occurrence_id: id,
                            planned_ms: Some(planned),
                            decision: "DayIneligible".into(),
                            provider_revision: row.provider_revision.clone(),
                            context_revision: row.context_revision.clone(),
                        });
                        continue;
                    }
                }
                candidates.push((id, row, planned, date));
            }
        }
        if candidates.len() > 1 {
            for (id, row, planned, _) in candidates {
                self.pending_grace.remove(&id);
                self.terminalize(&id)?;
                out.missed = true;
                out.observations.push(Observation {
                    solar_fallback: None,
                    source_day: None,
                    scheduled_day: None,
                    date_resolver_revision: None,
                    solar_unavailable_reason: None,
                    clock_provenance: None,
                    clock_source_revision: None,
                    clock_uncertainty_ms: None,
                    unknown_reason: None,
                    site,
                    occurrence_id: id,
                    planned_ms: Some(planned),
                    decision: "MultipleCrossingsMissed".into(),
                    provider_revision: row.provider_revision.clone(),
                    context_revision: row.context_revision.clone(),
                });
            }
        } else if let Some((id, row, planned, date)) = candidates.pop() {
            if cancel {
                self.pending_grace.remove(&id);
                self.terminalize(&id)?;
                out.observations.push(Observation {
                    solar_fallback: None,
                    source_day: None,
                    scheduled_day: None,
                    date_resolver_revision: None,
                    solar_unavailable_reason: None,
                    clock_provenance: None,
                    clock_source_revision: None,
                    clock_uncertainty_ms: None,
                    unknown_reason: None,
                    site,
                    occurrence_id: id,
                    planned_ms: Some(planned),
                    decision: "Cancelled".into(),
                    provider_revision: row.provider_revision.clone(),
                    context_revision: row.context_revision.clone(),
                });
            } else if when {
                self.pending_grace.remove(&id);
                self.terminalize(&id)?;
                out.due = true;
                out.active = true;
                let end = monotonic
                    .checked_add(run)
                    .ok_or_else(|| invalid("Tide Run end overflow"))?;
                self.active_run = Some(ActiveRun {
                    id: id.clone(),
                    end_monotonic_ms: end,
                    planned_ms: planned,
                    provider_revision: row.provider_revision.clone(),
                    context_revision: row.context_revision.clone(),
                    source_day: date.map(|_| row.source_day),
                    scheduled_day: date.and_then(|fact| fact.scheduled_day),
                    date_resolver_revision: date.map(|fact| fact.resolver_revision.clone()),
                });
                out.observations.push(Observation {
                    solar_fallback: None,
                    source_day: None,
                    scheduled_day: None,
                    date_resolver_revision: None,
                    solar_unavailable_reason: None,
                    clock_provenance: None,
                    clock_source_revision: None,
                    clock_uncertainty_ms: None,
                    unknown_reason: None,
                    site,
                    occurrence_id: id,
                    planned_ms: Some(planned),
                    decision: "Due".into(),
                    provider_revision: row.provider_revision.clone(),
                    context_revision: row.context_revision.clone(),
                });
            } else {
                self.pending_grace.insert(
                    id,
                    (
                        planned,
                        row.provider_revision.clone(),
                        row.context_revision.clone(),
                    ),
                );
            }
        }
        if weekday_mask.is_some() {
            let rows: BTreeMap<_, _> = facts
                .rows
                .iter()
                .filter(|row| row.event_kind == if high { 1 } else { 2 })
                .map(|row| {
                    (
                        format!(
                            "{}:{}:{}",
                            observation.binding.namespace,
                            observation.binding.station,
                            row.event_id
                        ),
                        row,
                    )
                })
                .collect();
            for trace in &mut out.observations {
                if trace.source_day.is_some() {
                    continue;
                }
                let Some(row) = rows.get(&trace.occurrence_id) else {
                    continue;
                };
                let date = dates
                    .iter()
                    .find(|fact| fact.source_key == format!("tide:{}", row.event_id));
                trace.source_day = Some(row.source_day);
                trace.scheduled_day = date.and_then(|fact| fact.scheduled_day);
                trace.date_resolver_revision = date.map(|fact| fact.resolver_revision.clone());
            }
        }
        Ok(())
    }
}

fn repeated(policy: u8) -> RepeatedPolicy {
    match policy {
        0 => RepeatedPolicy::First,
        1 => RepeatedPolicy::Second,
        2 => RepeatedPolicy::Both,
        _ => RepeatedPolicy::Skip,
    }
}
fn fold_allowed(fold: u8, policy: u8) -> bool {
    match policy {
        0 => fold != 2,
        1 => fold != 1,
        2 => fold <= 2,
        _ => fold == 0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::context_vm::{DurationSetting, Occurrence, ProviderBinding, ProviderObservation};
    use crate::schedule_clock::ClockTrust;

    #[test]
    fn utc_daily_checkpoint_preserves_admission_without_resuming_run() {
        let desc = ScheduleDescriptor {
            site: 7,
            name: "morning".into(),
            gap_ms: 100,
            clock_hold_ms: None,
            definition: ScheduleDefinition::UtcDaily {
                at_ms: 1_000,
                duration_ms: 100,
                run: true,
                dst_missing: 0,
                dst_repeated: 0,
                weekday_mask: 0,
            },
            when: vec![],
            cancel: vec![],
        };
        let evidence = facts(7);
        let initial = Engine::new(&desc, 1, 8).unwrap();
        let (baseline, _) = initial
            .stage(&desc, clock(999), &evidence, true, false, None, 0)
            .unwrap();
        let (admitted, decision) = baseline
            .stage(&desc, clock(1_000), &evidence, true, false, None, 0)
            .unwrap();
        assert!(decision.due && decision.active);

        let mut running = admitted;
        for day in 1..=100 {
            let planned = day * 86_400_000 + 1_000;
            let (baseline, decision) = running
                .stage(&desc, clock(planned - 1), &evidence, true, false, None, 0)
                .unwrap();
            assert!(!decision.due && !decision.active);
            let (next, decision) = baseline
                .stage(&desc, clock(planned), &evidence, true, false, None, 0)
                .unwrap();
            assert!(decision.due && decision.active);
            assert_eq!(next.terminal.len(), 1);
            running = next;
        }
        let checkpoint = running.snapshot().unwrap();
        let restored = Engine::restore(&desc, 2, 8, &checkpoint).unwrap();
        let reboot_clock = |wall_ms, monotonic_ms| ClockSnapshot {
            wall_ms: Some(wall_ms),
            monotonic_ms,
            boot_epoch: 2,
            ..clock(0)
        };
        let (baseline, decision) = restored
            .stage(&desc, reboot_clock(999, 0), &evidence, true, false, None, 0)
            .unwrap();
        assert!(!decision.due && !decision.active);
        let (crossed, decision) = baseline
            .stage(
                &desc,
                reboot_clock(1_000, 1),
                &evidence,
                true,
                false,
                None,
                0,
            )
            .unwrap();
        assert!(!decision.due && !decision.active);
        let (next_baseline, _) = crossed
            .stage(
                &desc,
                reboot_clock(101 * 86_400_000 + 999, 86_400_000),
                &evidence,
                true,
                false,
                None,
                0,
            )
            .unwrap();
        let (_, decision) = next_baseline
            .stage(
                &desc,
                reboot_clock(101 * 86_400_000 + 1_000, 86_400_001),
                &evidence,
                true,
                false,
                None,
                0,
            )
            .unwrap();
        assert!(decision.due && decision.active);
    }

    fn range_desc(starts: Vec<u64>, duration: u64) -> ScheduleDescriptor {
        ScheduleDescriptor {
            clock_hold_ms: None,
            site: 7,
            name: "planned".into(),
            gap_ms: 100,
            definition: ScheduleDefinition::UtcRange {
                starts_ms: starts,
                duration_ms: duration,
                duration: DurationSetting {
                    id: 0,
                    name: String::new(),
                    operator_editable: false,
                    initial_ms: duration,
                    min_ms: duration,
                    max_ms: duration,
                    step_ms: 1,
                },
                start: DurationSetting {
                    id: 0,
                    name: String::new(),
                    operator_editable: false,
                    initial_ms: 0,
                    min_ms: 0,
                    max_ms: 0,
                    step_ms: 1,
                },
            },
            when: vec![],
            cancel: vec![],
        }
    }

    #[test]
    fn utc_range_late_recovery_gap_cancel_and_monotonic_end() {
        let desc = range_desc(vec![1_000, 2_000], 600);
        let evidence = facts(7);
        let engine = Engine::new(&desc, 1, 8).unwrap();
        let unknown = ClockSnapshot {
            trust: ClockTrust::Unknown("lost"),
            ..clock(1_240)
        };
        let (engine, unknown_result) = engine
            .stage(&desc, unknown, &evidence, true, false, None, 0)
            .unwrap();
        assert!(!unknown_result.due && !unknown_result.active);
        let admitted_clock = ClockSnapshot {
            monotonic_ms: 1_250,
            wall_ms: Some(1_240),
            ..clock(1_250)
        };
        let (engine, admitted) = engine
            .stage(&desc, admitted_clock, &evidence, true, false, None, 0)
            .unwrap();
        assert!(admitted.due && admitted.active && !admitted.missed);
        assert_eq!(admitted.observations[0].occurrence_id, "7:0:1");
        assert_eq!(admitted.observations[0].planned_ms, Some(1_000));
        let (engine, continuing) = engine
            .stage(
                &desc,
                ClockSnapshot {
                    monotonic_ms: 1_609,
                    wall_ms: Some(9_000),
                    ..clock(1_609)
                },
                &evidence,
                false,
                false,
                None,
                0,
            )
            .unwrap();
        assert!(continuing.active && !continuing.due);
        assert!(continuing
            .observations
            .iter()
            .any(|o| o.decision == "ObservationGap"));
        let (engine, completed) = engine
            .stage(
                &desc,
                ClockSnapshot {
                    trust: ClockTrust::Unknown("lost"),
                    ..clock(1_610)
                },
                &evidence,
                true,
                false,
                None,
                0,
            )
            .unwrap();
        assert!(!completed.active);
        let (engine, next) = engine
            .stage(
                &desc,
                ClockSnapshot {
                    monotonic_ms: 1_611,
                    wall_ms: Some(2_400),
                    ..clock(1_611)
                },
                &evidence,
                true,
                false,
                None,
                0,
            )
            .unwrap();
        assert!(next.due && next.active);
        let (engine, cancelled) = engine
            .stage(
                &desc,
                ClockSnapshot {
                    monotonic_ms: 1_612,
                    wall_ms: Some(2_401),
                    ..clock(1_612)
                },
                &evidence,
                true,
                true,
                None,
                0,
            )
            .unwrap();
        assert!(!cancelled.active);
        assert!(cancelled
            .observations
            .iter()
            .any(|o| o.decision == "Cancelled"));
        let (_, no_rearm) = engine
            .stage(
                &desc,
                ClockSnapshot {
                    monotonic_ms: 1_613,
                    wall_ms: Some(2_402),
                    ..clock(1_613)
                },
                &evidence,
                true,
                false,
                None,
                0,
            )
            .unwrap();
        assert!(!no_rearm.due && !no_rearm.active);
    }

    #[test]
    fn utc_range_previous_day_open_exact_end_and_terminal_checkpoint() {
        const DAY: u64 = 86_400_000;
        let desc = range_desc(vec![DAY - 300], 600);
        let evidence = facts(7);
        let engine = Engine::new(&desc, 1, 8).unwrap();
        let (engine, admitted) = engine
            .stage(
                &desc,
                ClockSnapshot {
                    monotonic_ms: 0,
                    wall_ms: Some(DAY + 100),
                    ..clock(0)
                },
                &evidence,
                true,
                false,
                None,
                0,
            )
            .unwrap();
        assert!(admitted.due && admitted.active);
        assert_eq!(admitted.observations[0].occurrence_id, "7:0:1");
        let checkpoint = engine.snapshot().unwrap();
        assert!(checkpoint.starts_with(b"GFES\x02GFRG\x01"));
        let restored = Engine::restore(&desc, 2, 8, &checkpoint).unwrap();
        let (_, no_resume) = restored
            .stage(
                &desc,
                ClockSnapshot {
                    boot_epoch: 2,
                    monotonic_ms: 0,
                    wall_ms: Some(DAY + 101),
                    ..clock(0)
                },
                &evidence,
                true,
                false,
                None,
                0,
            )
            .unwrap();
        assert!(!no_resume.due && !no_resume.active);
        assert_eq!(restored.snapshot().unwrap(), checkpoint);
        assert!(Engine::restore(&desc, 2, 8, &checkpoint[..checkpoint.len() - 1]).is_err());
        let mut trailing = checkpoint.clone();
        trailing.push(0);
        assert!(Engine::restore(&desc, 2, 8, &trailing).is_err());
        let mut wrong_version = checkpoint.clone();
        wrong_version[4] = 1;
        assert!(Engine::restore(&desc, 2, 8, &wrong_version).is_err());
        let mut wrong_site = checkpoint.clone();
        wrong_site[14] = b'8';
        assert!(Engine::restore(&desc, 2, 8, &wrong_site).is_err());
        let mut duplicate = checkpoint.clone();
        duplicate[10..12].copy_from_slice(&2u16.to_le_bytes());
        duplicate.extend_from_slice(&checkpoint[12..]);
        assert!(Engine::restore(&desc, 2, 8, &duplicate).is_err());
        let fresh = Engine::new(&desc, 1, 8).unwrap();
        let (closed, exact_end) = fresh
            .stage(
                &desc,
                ClockSnapshot {
                    monotonic_ms: 0,
                    wall_ms: Some(DAY - 300 + 600),
                    ..clock(0)
                },
                &evidence,
                true,
                false,
                None,
                0,
            )
            .unwrap();
        assert!(!exact_end.due && !exact_end.active);
        assert_eq!(exact_end.observations[0].decision, "LateStartExpired");
        let (_, corrected_back) = closed
            .stage(
                &desc,
                ClockSnapshot {
                    monotonic_ms: 1,
                    wall_ms: Some(DAY + 100),
                    ..clock(1)
                },
                &evidence,
                true,
                false,
                None,
                0,
            )
            .unwrap();
        assert!(!corrected_back.due && !corrected_back.active);
        let same_day_desc = range_desc(vec![1_000], 600);
        let fresh = Engine::new(&same_day_desc, 1, 8).unwrap();
        let (_, expired) = fresh
            .stage(
                &same_day_desc,
                clock(1_600),
                &evidence,
                true,
                false,
                None,
                0,
            )
            .unwrap();
        assert_eq!(expired.observations[0].decision, "LateStartExpired");
        assert_eq!(expired.observations[0].occurrence_id, "7:0:1");
        assert!(!expired.missed);
    }

    #[test]
    fn utc_range_capacity_and_malformed_inputs_reject_atomically() {
        let desc = range_desc(vec![1_000, 2_000], 600);
        let evidence = facts(7);
        let engine = Engine::new(&desc, 1, 1).unwrap();
        assert!(engine
            .stage(&desc, clock(1_240), &evidence, true, false, None, 0)
            .is_err());
        assert_eq!(engine.snapshot().unwrap(), b"GFES\x02GFRG\x01\0\0");
        let engine = Engine::new(&desc, 1, 8).unwrap();
        assert!(engine
            .stage(&desc, clock(u64::MAX), &evidence, true, false, None, 0)
            .is_err());
        assert!(engine
            .stage(
                &desc,
                clock(1_240),
                &evidence,
                true,
                false,
                Some(&SettingValue::Duration(1)),
                1
            )
            .is_err());
        assert!(Engine::new(&range_desc(vec![0, 86_399_999], 2), 1, 8).is_err());
        assert!(Engine::restore(
            &desc,
            2,
            8,
            &Engine::new(&periodic(false), 1, 8)
                .unwrap()
                .snapshot()
                .unwrap()
        )
        .is_err());
        let single = range_desc(vec![1_000], 600);
        let engine = Engine::new(&single, 1, 1).unwrap();
        let (engine, _) = engine
            .stage(&single, clock(1_240), &evidence, true, false, None, 0)
            .unwrap();
        let checkpoint = engine.snapshot().unwrap();
        assert!(engine
            .stage(&single, clock(86_401_240), &evidence, true, false, None, 0)
            .is_err());
        assert_eq!(engine.snapshot().unwrap(), checkpoint);
    }

    fn solar_desc(fallback_time_ms: Option<u64>) -> ScheduleDescriptor {
        ScheduleDescriptor {
            clock_hold_ms: Some(1_000),
            site: 7,
            name: "solar".into(),
            gap_ms: 10_000,
            definition: ScheduleDefinition::SolarContext {
                timezone: "UTC".into(),
                latitude: 37.0,
                longitude: 127.0,
                event: 0,
                offset_ms: 0,
                fallback_time_ms,
                config_ids: vec![],
                weekday_mask: None,
            },
            when: vec![1, 1],
            cancel: vec![1, 0],
        }
    }
    fn solar_facts() -> crate::context_vm::SolarContextEvidence {
        crate::context_vm::SolarContextEvidence {
            site: 7,
            timezone: "UTC".into(),
            latitude: 37.0,
            longitude: 127.0,
            event: 0,
            offset_ms: 0,
            coverage_start_ms: 0,
            coverage_end_ms: 1_000,
            rows: vec![crate::solar_admission::SolarFact::available(
                0, 100, "p1", "c1",
            )],
        }
    }

    #[test]
    fn solar_context_reuses_fallback_and_bounded_clock_hold_with_complete_trace() {
        use crate::solar_admission::SolarFactAvailability;
        let desc = solar_desc(Some(100));
        let mut evidence = solar_facts();
        evidence.rows[0].availability = SolarFactAvailability::Unavailable;
        evidence.rows[0].scheduled_wall_ms = None;
        evidence.rows[0].fallback_wall_ms = Some(100);
        evidence.rows[0].unavailable_reason = Some(2);
        let engine = Engine::new(&desc, 1, 8).unwrap();
        let (baseline, _) = engine
            .stage_solar(
                &desc,
                ClockSnapshot {
                    monotonic_ms: 0,
                    wall_ms: Some(90),
                    ..clock(0)
                },
                &evidence,
                true,
                None,
            )
            .unwrap();
        let (due, result) = baseline
            .stage_solar(
                &desc,
                ClockSnapshot {
                    monotonic_ms: 10,
                    wall_ms: None,
                    trust: ClockTrust::Unknown("TrustExpired"),
                    source_revision: None,
                    ..clock(0)
                },
                &evidence,
                true,
                None,
            )
            .unwrap();
        assert!(result.due);
        assert!(result.observations.iter().any(|o| o.decision == "Due"
            && o.solar_fallback == Some(true)
            && o.solar_unavailable_reason == Some(2)
            && o.clock_provenance.as_deref() == Some("HeldClock")
            && o.clock_source_revision.as_deref() == Some("clock-1")));
        let (_, expired) = due
            .stage_solar(
                &desc,
                ClockSnapshot {
                    monotonic_ms: 1_001,
                    wall_ms: None,
                    trust: ClockTrust::Unknown("TrustExpired"),
                    source_revision: None,
                    ..clock(0)
                },
                &evidence,
                true,
                None,
            )
            .unwrap();
        assert!(!expired.due);
        assert!(expired
            .observations
            .iter()
            .any(|o| o.decision.starts_with("Unknown(")));
        let forbidden = solar_desc(None);
        assert!(Engine::new(&forbidden, 1, 8)
            .unwrap()
            .stage_solar(&forbidden, clock(90), &evidence, true, None)
            .is_err());
        let mismatched = solar_desc(Some(101));
        assert!(Engine::new(&mismatched, 1, 8)
            .unwrap()
            .stage_solar(&mismatched, clock(90), &evidence, true, None)
            .is_err());
    }

    #[test]
    fn solar_context_false_condition_and_checkpoint_capacity_fail_closed() {
        let desc = solar_desc(None);
        let evidence = solar_facts();
        let initial = Engine::new(&desc, 1, 1).unwrap();
        let (baseline, _) = initial
            .stage_solar(&desc, clock(90), &evidence, true, None)
            .unwrap();
        let (consumed, result) = baseline
            .stage_solar(&desc, clock(100), &evidence, false, None)
            .unwrap();
        assert!(!result.due && result.missed);
        assert_eq!(result.observations[0].decision, "ConditionsFalseAtPulse");
        let (_, repeat) = consumed
            .stage_solar(&desc, clock(101), &evidence, true, None)
            .unwrap();
        assert!(!repeat.due);
        let checkpoint = consumed.snapshot().unwrap();
        let restored = Engine::restore(&desc, 2, 1, &checkpoint).unwrap();
        let (baseline, _) = restored
            .stage_solar(
                &desc,
                ClockSnapshot {
                    boot_epoch: 2,
                    ..clock(90)
                },
                &evidence,
                true,
                None,
            )
            .unwrap();
        assert!(
            !baseline
                .stage_solar(
                    &desc,
                    ClockSnapshot {
                        boot_epoch: 2,
                        ..clock(100)
                    },
                    &evidence,
                    true,
                    None
                )
                .unwrap()
                .1
                .due
        );
        for mutation in 0..4 {
            let mut malformed = checkpoint.clone();
            match mutation {
                0 => malformed[4] = 1,
                1 => malformed[5..7].copy_from_slice(&2u16.to_le_bytes()),
                2 => malformed[7..11].copy_from_slice(&u32::MAX.to_le_bytes()),
                _ => malformed.push(0),
            }
            assert!(Engine::restore(&desc, 2, 1, &malformed).is_err());
        }
        let mut too_many = evidence.clone();
        too_many
            .rows
            .push(crate::solar_admission::SolarFact::available(
                1, 200, "p1", "c1",
            ));
        let before = initial.snapshot().unwrap();
        assert!(initial
            .stage_solar(&desc, clock(90), &too_many, true, None)
            .is_err());
        assert_eq!(initial.snapshot().unwrap(), before);
    }

    fn clock(at: u64) -> ClockSnapshot<'static> {
        ClockSnapshot {
            monotonic_ms: at,
            boot_epoch: 1,
            wall_ms: Some(at),
            trust: ClockTrust::Trusted,
            uncertainty_ms: Some(0),
            source_revision: Some("clock-1"),
        }
    }
    fn facts(site: u32) -> ScheduleEvidence {
        ScheduleEvidence {
            site,
            coverage_start_ms: 0,
            coverage_end_ms: 10_000,
            provider: None,
            calendar: None,
            rows: Vec::new(),
        }
    }
    fn periodic(editable: bool) -> ScheduleDescriptor {
        ScheduleDescriptor {
            clock_hold_ms: None,
            site: 1,
            name: "cycle".into(),
            gap_ms: 10_000,
            definition: ScheduleDefinition::Periodic {
                epoch_id: "instant:1000".into(),
                anchor_ms: 1_000,
                every: DurationSetting {
                    id: 1,
                    name: "interval".into(),
                    operator_editable: editable,
                    initial_ms: 1_000,
                    min_ms: 1_000,
                    max_ms: 3_000,
                    step_ms: 1_000,
                },
            },
            when: vec![],
            cancel: vec![],
        }
    }

    #[test]
    fn periodic_crossing_is_once_and_live_edit_uses_new_phase() {
        let desc = periodic(true);
        let evidence = facts(1);
        let mut engine = Engine::new(&desc, 1, 8).unwrap();
        let (next, first) = engine
            .stage(&desc, clock(0), &evidence, true, false, None, 0)
            .unwrap();
        assert!(!first.due);
        engine = next;
        let (next, due) = engine
            .stage(&desc, clock(1_000), &evidence, true, false, None, 0)
            .unwrap();
        assert!(due.due);
        assert_eq!(due.observations.len(), 1);
        engine = next;
        let (next, edit) = engine
            .stage(
                &desc,
                clock(2_500),
                &evidence,
                true,
                false,
                Some(&SettingValue::Duration(2_000)),
                1,
            )
            .unwrap();
        assert!(!edit.due);
        engine = next;
        let (_, new_phase) = engine
            .stage(&desc, clock(3_000), &evidence, true, false, None, 1)
            .unwrap();
        assert!(new_phase.due);
        assert_ne!(
            due.observations[0].occurrence_id,
            new_phase.observations[0].occurrence_id
        );
    }

    #[test]
    fn periodic_rejects_unauthorized_edit_without_mutating_original() {
        let desc = periodic(false);
        let evidence = facts(1);
        let engine = Engine::new(&desc, 1, 8).unwrap();
        assert!(engine
            .stage(
                &desc,
                clock(0),
                &evidence,
                true,
                false,
                Some(&SettingValue::Duration(2_000)),
                1
            )
            .is_err());
        let (next, _) = engine
            .stage(&desc, clock(0), &evidence, true, false, None, 0)
            .unwrap();
        assert!(
            next.stage(&desc, clock(1_000), &evidence, true, false, None, 0)
                .unwrap()
                .1
                .due
        );
    }

    #[test]
    fn checkpoint_restores_setting_phase_and_terminal_without_catchup() {
        let desc = periodic(true);
        let evidence = facts(1);
        let engine = Engine::new(&desc, 1, 8).unwrap();
        let (engine, _) = engine
            .stage(&desc, clock(0), &evidence, true, false, None, 0)
            .unwrap();
        let (engine, due) = engine
            .stage(&desc, clock(1_000), &evidence, true, false, None, 0)
            .unwrap();
        assert!(due.due);
        let (engine, _) = engine
            .stage(
                &desc,
                clock(1_500),
                &evidence,
                true,
                false,
                Some(&SettingValue::Duration(2_000)),
                7,
            )
            .unwrap();
        let checkpoint = engine.snapshot().unwrap();
        let restored = Engine::restore(&desc, 2, 8, &checkpoint).unwrap();
        assert_eq!(
            restored.effective_setting(&desc),
            Some(SettingValue::Duration(2_000))
        );
        let reboot_clock = ClockSnapshot {
            boot_epoch: 2,
            ..clock(3_000)
        };
        let (restored, baseline) = restored
            .stage(&desc, reboot_clock, &evidence, true, false, None, 7)
            .unwrap();
        assert!(!baseline.due);
        let next_clock = ClockSnapshot {
            boot_epoch: 2,
            ..clock(5_000)
        };
        let (_, due) = restored
            .stage(&desc, next_clock, &evidence, true, false, None, 7)
            .unwrap();
        assert!(due.due);
        assert_ne!(due.observations[0].occurrence_id, "1:instant:1000:0:0");
        assert!(Engine::restore(&desc, 2, 8, &checkpoint[..checkpoint.len() - 1]).is_err());
    }

    #[test]
    fn periodic_gap_and_false_condition_are_distinct() {
        let desc = periodic(false);
        let evidence = facts(1);
        let engine = Engine::new(&desc, 1, 8).unwrap();
        let (engine, _) = engine
            .stage(&desc, clock(0), &evidence, true, false, None, 0)
            .unwrap();
        let (engine, false_pulse) = engine
            .stage(&desc, clock(1_000), &evidence, false, false, None, 0)
            .unwrap();
        assert!(!false_pulse.due && false_pulse.missed);
        assert_eq!(
            false_pulse.observations[0].decision,
            "ConditionsFalseAtPulse"
        );
        let (_, gap) = engine
            .stage(&desc, clock(8_000), &evidence, true, false, None, 0)
            .unwrap();
        assert!(gap.missed);
        assert!(gap
            .observations
            .iter()
            .all(|o| o.decision == "MultipleCrossingsMissed"));
    }

    #[test]
    fn tide_cancel_wins_first_admissible_tick_and_never_rearms() {
        let desc = ScheduleDescriptor {
            clock_hold_ms: None,
            site: 2,
            name: "tide".into(),
            gap_ms: 10_000,
            definition: ScheduleDefinition::TideRun {
                timezone: "UTC".into(),
                provider: "harbor".into(),
                high: true,
                offset_ms: 0,
                run_ms: 600,
                within_ms: 300,
                weekday_mask: None,
            },
            when: vec![],
            cancel: vec![],
        };
        let binding = ProviderBinding {
            provider: "harbor".into(),
            kind: 0,
            namespace: "ns".into(),
            station: "station".into(),
            binding_revision: "b1".into(),
            location: "site".into(),
            timezone: "UTC".into(),
            criteria: "criteria".into(),
            max_uncertainty_ms: 10,
        };
        let provider = ProviderObservation {
            binding,
            provider_revision: "r1".into(),
            coverage_start_ms: 0,
            coverage_end_ms: 10_000,
            expires_at_ms: 10_000,
            uncertainty_ms: 0,
            fault: None,
            classifications: Vec::new(),
        };
        let row = Occurrence {
            source_day: 0,
            slot_key: 0,
            minute_of_day: 0,
            fold: 0,
            event_id: "event-1".into(),
            event_kind: 1,
            instant_ms: Some(1_000),
            withdrawn: false,
            provider_revision: "r1".into(),
            context_revision: "b1".into(),
        };
        let mut evidence = facts(2);
        evidence.provider = Some(provider);
        evidence.rows.push(row);
        let engine = Engine::new(&desc, 1, 8).unwrap();
        let (baseline, _) = engine
            .stage(&desc, clock(900), &evidence, true, false, None, 0)
            .unwrap();
        let (cancelled, result) = baseline
            .stage(&desc, clock(1_000), &evidence, true, true, None, 0)
            .unwrap();
        assert!(!result.due && !result.active);
        assert_eq!(result.observations[0].decision, "Cancelled");
        let (_, later) = cancelled
            .stage(&desc, clock(1_100), &evidence, true, false, None, 0)
            .unwrap();
        assert!(!later.due && !later.active);

        let (_, exact_end) = baseline
            .stage(&desc, clock(1_300), &evidence, true, false, None, 0)
            .unwrap();
        assert!(!exact_end.due && exact_end.missed);
        assert_eq!(exact_end.observations[0].decision, "GraceExpired");

        let (_, past_baseline) = engine
            .stage(&desc, clock(1_100), &evidence, true, false, None, 0)
            .unwrap();
        assert!(!past_baseline.due && past_baseline.missed);
        assert_eq!(past_baseline.observations[0].decision, "BaselineNoCatchup");

        let mut duplicate = evidence.clone();
        duplicate.rows.push(duplicate.rows[0].clone());
        assert!(engine
            .stage(&desc, clock(900), &duplicate, true, false, None, 0)
            .is_err());

        let mut missing = evidence.clone();
        missing.provider = None;
        let (_, unknown) = baseline
            .stage(&desc, clock(1_000), &missing, true, false, None, 0)
            .unwrap();
        assert!(!unknown.due && !unknown.missed);
        assert_eq!(
            unknown.observations[0].decision,
            "Unknown(PredictionMissing)"
        );
        let (stale_crossing, _) = baseline
            .stage(&desc, clock(1_000), &missing, true, false, None, 0)
            .unwrap();
        let (_, refreshed) = stale_crossing
            .stage(&desc, clock(1_100), &evidence, true, false, None, 0)
            .unwrap();
        assert!(!refreshed.due && refreshed.missed);
        assert_eq!(refreshed.observations[0].decision, "PastHighWater");

        let (pending, blocked) = baseline
            .stage(&desc, clock(1_000), &evidence, false, false, None, 0)
            .unwrap();
        assert!(!blocked.due && !blocked.missed);
        let (_, admitted_late) = pending
            .stage(&desc, clock(1_100), &evidence, true, false, None, 0)
            .unwrap();
        assert!(admitted_late.due && admitted_late.active);
        let mut incomplete = evidence.clone();
        incomplete.coverage_end_ms = 1_100;
        let (interrupted, interrupted_decision) = pending
            .stage(&desc, clock(1_100), &incomplete, true, false, None, 0)
            .unwrap();
        assert!(!interrupted_decision.due && interrupted_decision.missed);
        let (_, resumed) = interrupted
            .stage(&desc, clock(1_200), &evidence, true, false, None, 0)
            .unwrap();
        assert!(!resumed.due);

        let (admitted, due) = baseline
            .stage(&desc, clock(1_000), &evidence, true, false, None, 0)
            .unwrap();
        assert!(due.due && due.active);
        let mut withdrawn = evidence.clone();
        withdrawn.rows[0].withdrawn = true;
        withdrawn.rows[0].instant_ms = None;
        let (_, active) = admitted
            .stage(&desc, clock(1_100), &withdrawn, true, false, None, 0)
            .unwrap();
        assert!(active.active && !active.missed);
        assert!(active
            .observations
            .iter()
            .all(|item| item.decision != "EventWithdrawn"));
        assert_eq!(active.observations[0].planned_ms, Some(1_000));
        assert_eq!(active.observations[0].provider_revision, "r1");
        let (_, completed) = admitted
            .stage(&desc, clock(1_600), &withdrawn, true, false, None, 0)
            .unwrap();
        assert!(!completed.active);
        assert_eq!(completed.observations[0].decision, "RunEnded");
        assert_eq!(completed.observations[0].planned_ms, Some(1_000));
        let held_desc = ScheduleDescriptor {
            clock_hold_ms: Some(200),
            ..desc.clone()
        };
        let held_engine = Engine::new(&held_desc, 1, 8).unwrap();
        let (held_baseline, _) = held_engine
            .stage(&held_desc, clock(900), &evidence, true, false, None, 0)
            .unwrap();
        let unknown_clock = |at| ClockSnapshot {
            trust: ClockTrust::Unknown("TrustExpired"),
            wall_ms: None,
            ..clock(at)
        };
        let (held_run, held_due) = held_baseline
            .stage(
                &held_desc,
                unknown_clock(1_000),
                &evidence,
                true,
                false,
                None,
                0,
            )
            .unwrap();
        assert!(held_due.due && held_due.active);
        let held_trace = held_due
            .observations
            .iter()
            .find(|row| row.decision == "HeldClock")
            .unwrap();
        assert_eq!(held_trace.clock_source_revision.as_deref(), Some("clock-1"));
        assert_eq!(held_trace.unknown_reason.as_deref(), Some("TrustExpired"));
        let (expired_run, expired_decision) = held_run
            .stage(
                &held_desc,
                unknown_clock(1_100),
                &evidence,
                true,
                false,
                None,
                0,
            )
            .unwrap();
        assert!(expired_decision.active && !expired_decision.due);
        let (_, ended) = expired_run
            .stage(
                &held_desc,
                unknown_clock(1_600),
                &evidence,
                true,
                false,
                None,
                0,
            )
            .unwrap();
        assert!(!ended.active && !ended.due);
        assert!(ended
            .observations
            .iter()
            .any(|row| row.decision == "RunEnded"));
        let saved = held_run.snapshot().unwrap();
        let restarted = Engine::restore(&held_desc, 2, 8, &saved).unwrap();
        assert!(restarted.active_run.is_none());
        let (_, cancelled_run) = admitted
            .stage(&desc, clock(1_100), &withdrawn, true, true, None, 0)
            .unwrap();
        assert!(!cancelled_run.active);
        assert_eq!(cancelled_run.observations[0].decision, "Cancelled");
        assert_eq!(cancelled_run.observations[0].provider_revision, "r1");

        let narrow = Engine::new(&desc, 1, 1).unwrap();
        let mut two_plans = evidence.clone();
        two_plans.rows.push(Occurrence {
            event_id: "event-2".into(),
            instant_ms: Some(2_000),
            ..evidence.rows[0].clone()
        });
        assert!(narrow
            .stage(&desc, clock(900), &two_plans, true, false, None, 0)
            .is_err());
        assert!(narrow
            .stage(&desc, clock(900), &evidence, true, false, None, 0)
            .is_ok());
    }

    #[test]
    fn cron_wrong_source_and_duplicate_rows_reject_at_boot_baseline() {
        let desc = ScheduleDescriptor {
            clock_hold_ms: None,
            site: 3,
            name: "morning".into(),
            gap_ms: 10_000,
            definition: ScheduleDefinition::Cron {
                timezone: "UTC".into(),
                fields: [
                    vec![0],
                    vec![6],
                    (1..=31).collect(),
                    (1..=12).collect(),
                    vec![5],
                ],
                dst_missing: 0,
                dst_repeated: 0,
            },
            when: vec![],
            cancel: vec![],
        };
        let row = Occurrence {
            source_day: 0,
            slot_key: 0,
            minute_of_day: 360,
            fold: 0,
            event_id: String::new(),
            event_kind: 0,
            instant_ms: Some(1_000),
            withdrawn: false,
            provider_revision: "iana-1".into(),
            context_revision: "tzdb-1".into(),
        };
        let mut evidence = facts(3);
        evidence.rows.push(row);
        let engine = Engine::new(&desc, 1, 8).unwrap();
        assert!(engine
            .stage(&desc, clock(900), &evidence, true, false, None, 0)
            .is_err());
        evidence.rows[0].source_day = 1;
        evidence.rows.push(evidence.rows[0].clone());
        assert!(engine
            .stage(&desc, clock(900), &evidence, true, false, None, 0)
            .is_err());
    }

    #[test]
    fn timeslots_live_edit_uses_opaque_keys_and_restores_effective_setting() {
        let desc = ScheduleDescriptor {
            clock_hold_ms: None,
            site: 4,
            name: "starts".into(),
            gap_ms: 10_000,
            definition: ScheduleDefinition::ConfigDailySlots {
                config_id: 3,
                timezone: "UTC".into(),
                setting: "watering_slots".into(),
                operator_editable: true,
                grid_ms: 900_000,
                capacity: 3,
                initial_minutes: vec![360],
                range_duration_ms: None,
                dst_missing: 0,
                dst_repeated: 0,
            },
            when: vec![],
            cancel: vec![],
        };
        let engine = Engine::new(&desc, 1, 1).unwrap();
        let empty = facts(4);
        let edit = SettingValue::Slots(vec![(1, 375), (0, 390)]);
        let (changed, decision) = engine
            .stage(&desc, clock(900), &empty, true, false, Some(&edit), 1)
            .unwrap();
        assert!(!decision.due);
        assert_eq!(
            changed.effective_setting(&desc),
            Some(SettingValue::Slots(vec![(1, 375), (2, 390)]))
        );
        let bytes = changed.snapshot().unwrap();
        let restored = Engine::restore(&desc, 2, 1, &bytes).unwrap();
        assert_eq!(
            restored.effective_setting(&desc),
            changed.effective_setting(&desc)
        );
        let removed = SettingValue::Slots(vec![(2, 390)]);
        let (removed_engine, _) = changed
            .stage(&desc, clock(950), &empty, true, false, Some(&removed), 2)
            .unwrap();
        let mut stale = facts(4);
        stale.rows.push(Occurrence {
            source_day: 0,
            slot_key: 1,
            minute_of_day: 375,
            fold: 0,
            event_id: String::new(),
            event_kind: 0,
            instant_ms: Some(1_000),
            withdrawn: false,
            provider_revision: "iana-1".into(),
            context_revision: "tzdb-1".into(),
        });
        assert!(removed_engine
            .stage(&desc, clock(1_000), &stale, true, false, None, 2)
            .is_err());
        assert!(changed
            .stage(
                &desc,
                clock(950),
                &empty,
                true,
                false,
                Some(&SettingValue::Slots(vec![(99, 390)])),
                2
            )
            .is_err());
    }
}

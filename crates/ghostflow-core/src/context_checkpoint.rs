//! Bounded durable context checkpoint, scoped to one exact Program and bindings.
use super::*;
use crate::Reader;
use std::fmt::Write;

pub const MAX_CHECKPOINT: usize = 4 * 1024 * 1024;

fn append(out: &mut Vec<u8>, bytes: &[u8]) -> Result<()> {
    if out
        .len()
        .checked_add(bytes.len())
        .is_none_or(|n| n > MAX_CHECKPOINT - 4)
    {
        return Err(invalid("context checkpoint capacity exceeded"));
    }
    out.extend_from_slice(bytes);
    Ok(())
}
fn text(out: &mut Vec<u8>, value: &str) -> Result<()> {
    let count = u16::try_from(value.len()).map_err(|_| invalid("checkpoint text exceeds bound"))?;
    append(out, &count.to_le_bytes())?;
    append(out, value.as_bytes())
}
fn blob(out: &mut Vec<u8>, bytes: &[u8]) -> Result<()> {
    let count = u32::try_from(bytes.len()).map_err(|_| invalid("checkpoint blob exceeds bound"))?;
    append(out, &count.to_le_bytes())?;
    append(out, bytes)
}
fn bindings(bindings: &[ProviderBinding]) -> Result<Vec<u8>> {
    let mut sorted: Vec<_> = bindings.iter().collect();
    // Activation guarantees unique provider names.
    sorted.sort_unstable_by(|a, b| a.provider.cmp(&b.provider));
    let mut out = Vec::new();
    append(&mut out, &(sorted.len() as u16).to_le_bytes())?;
    for binding in sorted {
        append(&mut out, &[binding.kind])?;
        for value in [
            &binding.provider,
            &binding.namespace,
            &binding.station,
            &binding.binding_revision,
            &binding.location,
            &binding.timezone,
            &binding.criteria,
        ] {
            text(&mut out, value)?;
        }
        append(&mut out, &binding.max_uncertainty_ms.to_le_bytes())?;
    }
    Ok(out)
}
fn crc32(bytes: &[u8]) -> u32 {
    let mut crc = !0u32;
    for byte in bytes {
        crc ^= u32::from(*byte);
        for _ in 0..8 {
            crc = (crc >> 1) ^ (0xedb8_8320u32 & 0u32.wrapping_sub(crc & 1));
        }
    }
    !crc
}
fn read_blob<'a>(reader: &mut Reader<'a>) -> Result<Vec<u8>> {
    let length = reader.u32()? as usize;
    if length > MAX_CHECKPOINT {
        return Err(invalid("checkpoint section exceeds bound"));
    }
    Ok(reader.take(length)?.to_vec())
}

fn write_value(out: &mut Vec<u8>, value: &ConfigValue) -> Result<()> {
    match value {
        ConfigValue::Scalar(Value::Bool(v)) => append(out, &[0, u8::from(*v)]),
        ConfigValue::Scalar(Value::Int(v)) => {
            append(out, &[1])?;
            append(out, &v.to_le_bytes())
        }
        ConfigValue::Scalar(Value::Number(v)) => {
            append(out, &[2])?;
            append(out, &v.to_le_bytes())
        }
        ConfigValue::Slots(slots) => {
            append(out, &[3])?;
            append(out, &(slots.len() as u16).to_le_bytes())?;
            for (key, minute) in slots {
                append(out, &key.to_le_bytes())?;
                append(out, &minute.to_le_bytes())?;
            }
            Ok(())
        }
    }
}
fn write_public_value(out: &mut String, value: &ConfigValue) -> Result<()> {
    match value {
        ConfigValue::Scalar(Value::Bool(v)) => out.push_str(if *v { "true" } else { "false" }),
        ConfigValue::Scalar(Value::Int(v)) => {
            write!(out, "{v}").map_err(|_| invalid("context state formatting"))?
        }
        ConfigValue::Scalar(Value::Number(v)) => {
            write!(out, "{v}").map_err(|_| invalid("context state formatting"))?
        }
        ConfigValue::Slots(slots) => {
            out.push_str("{\"kind\":\"slots\",\"entries\":[");
            for (index, (key, minute)) in slots.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                write!(out, "{{\"key\":{key},\"minuteOfDay\":{minute}}}")
                    .map_err(|_| invalid("context state formatting"))?;
            }
            out.push_str("]}");
        }
    }
    Ok(())
}

fn read_value(reader: &mut Reader<'_>) -> Result<ConfigValue> {
    let kind = reader.u8()?;
    if kind != 3 {
        return crate::settings_stream::read_scalar(reader, kind).map(ConfigValue::Scalar);
    }
    let count = reader.u16()?;
    if count > 4096 {
        return Err(invalid("checkpoint slots capacity"));
    }
    let mut slots = Vec::new();
    for _ in 0..count {
        slots.push((reader.u64()?, reader.u16()?));
    }
    Ok(ConfigValue::Slots(slots))
}

fn write_calendar(
    out: &mut Vec<u8>,
    snapshot: &crate::work_calendar::WorkCalendarSnapshot,
) -> Result<()> {
    for value in [
        &snapshot.calendar_id,
        &snapshot.revision,
        &snapshot.timezone,
    ] {
        text(out, value)?;
    }
    append(out, &snapshot.covered_from_date.to_le_bytes())?;
    append(out, &snapshot.covered_to_date_exclusive.to_le_bytes())?;
    append(out, &snapshot.expires_at_ms.to_le_bytes())?;
    append(
        out,
        &[
            snapshot.weekly_work_mask,
            u8::from(snapshot.holiday_policy == crate::work_calendar::DayClass::Off),
        ],
    )?;
    append(out, &(snapshot.holidays.len() as u16).to_le_bytes())?;
    for date in &snapshot.holidays {
        append(out, &date.to_le_bytes())?;
    }
    append(out, &(snapshot.exceptions.len() as u16).to_le_bytes())?;
    for entry in &snapshot.exceptions {
        append(out, &entry.date.to_le_bytes())?;
        append(
            out,
            &[u8::from(entry.class == crate::work_calendar::DayClass::Off)],
        )?;
    }
    Ok(())
}

fn read_class(reader: &mut Reader<'_>) -> Result<crate::work_calendar::DayClass> {
    match reader.u8()? {
        0 => Ok(crate::work_calendar::DayClass::Work),
        1 => Ok(crate::work_calendar::DayClass::Off),
        _ => Err(invalid("invalid checkpoint calendar class")),
    }
}
fn calendar_text(reader: &mut Reader<'_>) -> Result<String> {
    let count = usize::from(reader.u16()?);
    if !(1..=128).contains(&count) {
        return Err(invalid("invalid checkpoint calendar text bound"));
    }
    std::str::from_utf8(reader.take(count)?)
        .map(str::to_owned)
        .map_err(|_| invalid("invalid checkpoint calendar text"))
}

fn read_calendar(
    reader: &mut Reader<'_>,
    remaining_cells: usize,
) -> Result<crate::work_calendar::WorkCalendarSnapshot> {
    let mut snapshot = crate::work_calendar::WorkCalendarSnapshot {
        calendar_id: calendar_text(reader)?,
        revision: calendar_text(reader)?,
        timezone: calendar_text(reader)?,
        covered_from_date: reader.i32()?,
        covered_to_date_exclusive: reader.i32()?,
        expires_at_ms: reader.u64()?,
        weekly_work_mask: reader.u8()?,
        holiday_policy: read_class(reader)?,
        holidays: Vec::new(),
        exceptions: Vec::new(),
    };
    let count = usize::from(reader.u16()?);
    if count > 4096 || count > remaining_cells {
        return Err(invalid("checkpoint calendar holiday capacity"));
    }
    for _ in 0..count {
        snapshot.holidays.push(reader.i32()?);
    }
    let count = usize::from(reader.u16()?);
    if count > 4096 || count > remaining_cells - snapshot.holidays.len() {
        return Err(invalid("checkpoint calendar exception capacity"));
    }
    for _ in 0..count {
        snapshot
            .exceptions
            .push(crate::work_calendar::DayException {
                date: reader.i32()?,
                class: read_class(reader)?,
            });
    }
    if [
        &snapshot.calendar_id,
        &snapshot.revision,
        &snapshot.timezone,
    ]
    .iter()
    .any(|s| !bounded(s))
        || snapshot.expires_at_ms > MAX_EXACT
    {
        return Err(invalid("invalid checkpoint calendar bounds"));
    }
    crate::work_calendar::evaluate(
        crate::work_calendar::DayQuery {
            calendar_id: &snapshot.calendar_id,
            timezone: &snapshot.timezone,
            date: snapshot.covered_from_date,
            selector: crate::work_calendar::DaySelector::Workday,
            now_ms: 0,
        },
        Some(&snapshot),
    )
    .map_err(|_| invalid("invalid checkpoint calendar snapshot"))?;
    Ok(snapshot)
}

impl ContextRuntime {
    pub(crate) fn snapshot(
        &self,
        descriptors: &[PulseDescriptor],
        fingerprint: u64,
    ) -> Result<Vec<u8>> {
        let mut out = if self.sequential_operator {
            b"GFCX\x05\x00"
        } else {
            b"GFCX\x04\x00"
        }
        .to_vec();
        append(&mut out, &fingerprint.to_le_bytes())?;
        blob(&mut out, &bindings(&self.bindings)?)?;
        append(
            &mut out,
            &(self.calendar_revisions.len() as u16).to_le_bytes(),
        )?;
        for snapshot in self.calendar_revisions.values() {
            write_calendar(&mut out, snapshot)?;
        }
        append(&mut out, &self.settings_revision.to_le_bytes())?;
        if self.sequential_operator {
            // Exactly one event per revision; no strings or lossy ID eviction.
            append(&mut out, b"OPSEQ\x01")?;
        } else {
            append(&mut out, &(self.event_ids.len() as u16).to_le_bytes())?;
            for event in self.event_ids.iter() {
                text(&mut out, event)?;
            }
        }
        append(&mut out, &(self.configs.len() as u16).to_le_bytes())?;
        for config in self.configs.iter() {
            append(&mut out, &config.descriptor.id.to_le_bytes())?;
            append(&mut out, &config.next_key.to_le_bytes())?;
            append(&mut out, &config.emission_revision.to_le_bytes())?;
            append(
                &mut out,
                &config
                    .application_position
                    .unwrap_or(u64::MAX)
                    .to_le_bytes(),
            )?;
            write_value(&mut out, &config.last_success)?;
            match &config.current {
                Ok(value) => {
                    append(&mut out, &[0])?;
                    write_value(&mut out, value)?;
                }
                Err(fault) => append(&mut out, &[1, *fault])?,
            }
        }
        append(&mut out, &(descriptors.len() as u16).to_le_bytes())?;
        let mut engines = self.engines.iter();
        for descriptor in descriptors {
            append(&mut out, &descriptor.site().to_le_bytes())?;
            if matches!(descriptor, PulseDescriptor::Context(_)) {
                let engine = engines
                    .next()
                    .ok_or_else(|| invalid("context engine binding mismatch"))?;
                blob(&mut out, &engine.snapshot()?)?;
            } else {
                blob(&mut out, &[])?;
            }
        }
        if engines.next().is_some() {
            return Err(invalid("context engine binding mismatch"));
        }
        let checksum = crc32(&out);
        out.extend_from_slice(&checksum.to_le_bytes());
        Ok(out)
    }

    pub(crate) fn restored(
        &self,
        descriptors: &[PulseDescriptor],
        fingerprint: u64,
        bytes: &[u8],
    ) -> Result<Self> {
        if bytes.len() < 18 || bytes.len() > MAX_CHECKPOINT {
            return Err(invalid("invalid context checkpoint size"));
        }
        let (payload, checksum) = bytes.split_at(bytes.len() - 4);
        let checksum = u32::from_le_bytes(
            checksum
                .try_into()
                .map_err(|_| invalid("invalid context checkpoint checksum"))?,
        );
        if crc32(payload) != checksum {
            return Err(invalid("corrupt context checkpoint"));
        }
        let mut reader = Reader::new(payload);
        let magic = reader.take(4)?;
        let version = reader.u16()?;
        if magic != b"GFCX"
            || !(version == 4 || version == 5 && self.sequential_operator)
            || reader.u64()? != fingerprint
        {
            return Err(invalid("context checkpoint Program identity mismatch"));
        }
        if read_blob(&mut reader)? != bindings(&self.bindings)? {
            return Err(invalid("context checkpoint provider identity mismatch"));
        }
        let mut restored = self.stage_without_engines(schedules(descriptors).count());
        if self.sequential_operator && self.restored_once {
            return Err(invalid("sequential checkpoint already restored"));
        }
        restored.restored_once = true;
        let count = usize::from(reader.u16()?);
        if count > self.capacity.min(MAX_CALENDAR_REVISIONS) {
            return Err(invalid("checkpoint calendar revision capacity"));
        }
        restored.calendar_revisions = Arc::default();
        let mut previous = None;
        let mut remaining_cells = MAX_CALENDAR_CELLS;
        for _ in 0..count {
            let snapshot = read_calendar(&mut reader, remaining_cells)?;
            remaining_cells -= snapshot.holidays.len() + snapshot.exceptions.len();
            if !self.bindings.iter().any(|b| {
                b.kind == 2 && b.provider == snapshot.calendar_id && b.timezone == snapshot.timezone
            }) {
                return Err(invalid("checkpoint calendar binding mismatch"));
            }
            let key = (snapshot.calendar_id.clone(), snapshot.revision.clone());
            if previous.as_ref().is_some_and(|prior| prior >= &key) {
                return Err(invalid(
                    "duplicate or unordered checkpoint calendar revision",
                ));
            }
            previous = Some(key);
            restored.remember_calendar(&snapshot)?;
        }
        restored.settings_revision = reader.u64()?;
        if restored.settings_revision > MAX_EXACT {
            return Err(invalid("context checkpoint settings bound"));
        }
        restored.event_ids = Arc::default();
        if version == 5 {
            if reader.take(6)? != b"OPSEQ\x01" {
                return Err(invalid("invalid sequential checkpoint"));
            }
        } else {
            let count = usize::from(reader.u16()?);
            if count > self.capacity || restored.settings_revision != count as u64 {
                return Err(invalid("checkpoint config revision/count mismatch"));
            }
            let ids = Arc::make_mut(&mut restored.event_ids);
            for _ in 0..count {
                let event = reader.string()?;
                if !bounded(&event) || !ids.insert(event) {
                    return Err(invalid("invalid checkpoint event identity"));
                }
            }
            if self.sequential_operator {
                if !(0..count).all(|n| ids.contains(&format!("operator-{n}"))) {
                    return Err(invalid(
                        "checkpoint is not a complete sequential operator history",
                    ));
                }
                ids.clear();
            }
        }
        if usize::from(reader.u16()?) != restored.configs.len() {
            return Err(invalid("checkpoint config revision/count mismatch"));
        }
        for config in Arc::make_mut(&mut restored.configs) {
            if reader.u32()? != config.descriptor.id {
                return Err(invalid("checkpoint config identity mismatch"));
            }
            config.next_key = reader.u64()?;
            config.emission_revision = reader.u64()?;
            let position = reader.u64()?;
            config.application_position = if position == u64::MAX {
                None
            } else {
                Some(position)
            };
            config.last_success = read_value(&mut reader)?;
            if config.next_key == 0
                || config.next_key > MAX_EXACT
                || config.emission_revision > restored.settings_revision
                || (config.emission_revision == 0) != config.application_position.is_none()
                || config
                    .application_position
                    .is_some_and(|position| position > MAX_EXACT)
                || matches!(&config.last_success, ConfigValue::Slots(slots) if slots.iter().any(|(key,_)| *key == 0 || *key >= config.next_key))
            {
                return Err(invalid("invalid checkpoint config allocator/provenance"));
            }
            if config
                .validate(&config.descriptor.semantic_type, &config.last_success)
                .as_ref()
                .map(|(v, _)| v)
                != Some(&config.last_success)
            {
                return Err(invalid("invalid checkpoint historical config"));
            }
            config.current = match reader.u8()? {
                0 => {
                    let value = read_value(&mut reader)?;
                    if value != config.last_success {
                        return Err(invalid("checkpoint config success mismatch"));
                    }
                    Ok(value)
                }
                1 => {
                    let fault = reader.u8()?;
                    if fault > 1 {
                        return Err(invalid("invalid checkpoint SettingsFault"));
                    }
                    Err(fault)
                }
                _ => return Err(invalid("invalid checkpoint config Result tag")),
            };
            if self.sequential_operator
                && (config.current.is_err()
                    || config.application_position == Some(0)
                    || !config.descriptor.operator_editable && config.emission_revision != 0)
            {
                return Err(invalid("invalid sequential operator provenance"));
            }
            if config.emission_revision == 0 {
                let expected_next_key = match &config.descriptor.initial {
                    ConfigValue::Slots(slots) => slots.len() as u64 + 1,
                    _ => 1,
                };
                if config.current != Ok(config.descriptor.initial.clone())
                    || config.last_success != config.descriptor.initial
                    || config.next_key != expected_next_key
                {
                    return Err(invalid("checkpoint initial config provenance mismatch"));
                }
            }
            if !config.descriptor.operator_editable
                && config.last_success != config.descriptor.initial
            {
                return Err(invalid("checkpoint changes immutable config"));
            }
        }
        if restored.settings_revision > 0
            && !restored
                .configs
                .iter()
                .any(|config| config.emission_revision == restored.settings_revision)
        {
            return Err(invalid("checkpoint latest settings revision absent"));
        }
        let mut revision_positions = std::collections::BTreeMap::new();
        for config in restored.configs.iter() {
            if config.emission_revision == 0 {
                continue;
            }
            match revision_positions.insert(config.emission_revision, config.application_position) {
                Some(prior) if prior != config.application_position => {
                    return Err(invalid("checkpoint atomic settings position mismatch"));
                }
                _ => {}
            }
        }
        if usize::from(reader.u16()?) != descriptors.len() {
            return Err(invalid("checkpoint descriptor count mismatch"));
        }
        for descriptor in descriptors {
            if reader.u32()? != descriptor.site() {
                return Err(invalid("checkpoint site mismatch"));
            }
            let bytes = read_blob(&mut reader)?;
            match descriptor {
                PulseDescriptor::Context(d) => {
                    let mut engine = crate::context_schedule::Engine::restore_context(
                        d,
                        self.boot_epoch,
                        self.capacity,
                        &bytes,
                        version == 5,
                    )?;
                    if self.sequential_operator && version == 4 {
                        engine.enable_sequential_range();
                    }
                    restored.engines.push(engine);
                }
                _ if bytes.is_empty() => {}
                _ => return Err(invalid("unexpected checkpoint engine state")),
            }
        }
        if reader.at != payload.len() {
            return Err(invalid("trailing context checkpoint bytes"));
        }
        for (d, engine) in schedules(descriptors).zip(&restored.engines) {
            let (id, semantic_type) = match &d.definition {
                ScheduleDefinition::Periodic { every, .. } => (every.id, "Duration".to_owned()),
                ScheduleDefinition::UtcRange {
                    duration, start, ..
                } => {
                    if start.id != 0 {
                        (start.id, "TimeOfDay".to_owned())
                    } else {
                        (duration.id, "Duration".to_owned())
                    }
                }
                ScheduleDefinition::ConfigDailySlots {
                    config_id,
                    grid_ms,
                    capacity,
                    ..
                } => (*config_id, format!("TimeSlots<{grid_ms}ms,{capacity}>")),
                _ => (0, String::new()),
            };
            if id == 0 {
                continue;
            }
            let config = restored
                .configs
                .iter()
                .find(|c| c.descriptor.id == id)
                .ok_or_else(|| invalid("checkpoint config consumer identity"))?;
            if config.descriptor.semantic_type != semantic_type {
                return Err(invalid("checkpoint config consumer descriptor mismatch"));
            }
            let expected = match (&config.last_success, semantic_type.as_str()) {
                (ConfigValue::Scalar(Value::Number(n)), "TimeOfDay") => {
                    SettingValue::TimeOfDay(*n as u64)
                }
                (ConfigValue::Scalar(Value::Number(n)), "Duration") => {
                    SettingValue::Duration(*n as u64)
                }
                (ConfigValue::Slots(slots), ty) if ty.starts_with("TimeSlots<") => {
                    SettingValue::Slots(slots.clone())
                }
                _ => return Err(invalid("checkpoint config consumer type")),
            };
            if engine.effective_setting(d) != Some(expected) {
                return Err(invalid("checkpoint config consumer value mismatch"));
            }
            if matches!(
                d.definition,
                ScheduleDefinition::ConfigDailySlots {
                    range_duration_ms: Some(_),
                    ..
                }
            ) && engine.settings_key_allocator() != config.next_key
            {
                return Err(invalid("checkpoint config consumer key allocator mismatch"));
            }
        }
        // Event positions and clocks are run-local; durable identities are not.
        restored.last_event_position = None;
        restored.clock = ScheduleClockGate::new(9_007_199_254_740_991, self.boot_epoch)?;
        Ok(restored)
    }

    pub(crate) fn state_json(
        &self,
        _descriptors: &[PulseDescriptor],
        fingerprint: u64,
    ) -> Result<String> {
        let mut out = format!("{{\"programFingerprint\":\"{fingerprint:016x}\",\"settingsRevision\":{},\"settings\":[", self.settings_revision);
        let mut first = true;
        for config in self.configs.iter() {
            if !first {
                out.push(',');
            }
            first = false;
            write!(out, "{{\"id\":{},\"name\":", config.descriptor.id)
                .map_err(|_| invalid("context state formatting"))?;
            crate::trace_json::text(&mut out, &config.descriptor.name)
                .map_err(|_| invalid("context state formatting"))?;
            out.push_str(",\"type\":");
            crate::trace_json::text(&mut out, &config.descriptor.semantic_type)
                .map_err(|_| invalid("context state formatting"))?;
            out.push_str(",\"defaultValue\":");
            write_public_value(&mut out, &config.descriptor.initial)?;
            write!(
                out,
                ",\"emissionRevision\":{},\"applicationPosition\":",
                config.emission_revision
            )
            .map_err(|_| invalid("context state formatting"))?;
            if let Some(position) = config.application_position {
                write!(out, "{position}").map_err(|_| invalid("context state formatting"))?;
            } else {
                out.push_str("null");
            }
            let value = match &config.current {
                Err(fault) => {
                    out.push_str(if *fault == 0 {
                        ",\"result\":{\"ok\":false,\"fault\":\"SettingsInvalid\"}}"
                    } else {
                        ",\"result\":{\"ok\":false,\"fault\":\"SettingsUnavailable\"}}"
                    });
                    continue;
                }
                Ok(value) => {
                    write!(out, ",\"override\":{}", config.emission_revision != 0)
                        .map_err(|_| invalid("context state formatting"))?;
                    out.push_str(",\"result\":{\"ok\":true,\"value\":");
                    value
                }
            };
            match value {
                ConfigValue::Scalar(Value::Bool(v)) => {
                    out.push_str(if *v { "true" } else { "false" })
                }
                ConfigValue::Scalar(Value::Int(v)) => {
                    write!(out, "{v}").map_err(|_| invalid("context state formatting"))?
                }
                ConfigValue::Scalar(Value::Number(v)) => {
                    write!(out, "{v}").map_err(|_| invalid("context state formatting"))?
                }
                ConfigValue::Slots(slots) => {
                    out.push_str("{\"kind\":\"slots\",\"entries\":[");
                    for (index, (key, minute)) in slots.iter().enumerate() {
                        if index > 0 {
                            out.push(',');
                        }
                        write!(out, "{{\"key\":{key},\"minuteOfDay\":{minute}}}")
                            .map_err(|_| invalid("context state formatting"))?;
                    }
                    out.push_str("]}");
                }
            }
            out.push_str("}}");
        }
        out.push_str("]}");
        Ok(out)
    }
}

use ghostflow_core::signals::{Filter, Sample, Sensor, SensorConfig};
use ghostflow_core::{
    scan::{ScanFrameV1, ScanInput},
    Capability, Module, Runtime, Type, Value,
};
use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::Cell;

thread_local! {
    static TRACK: Cell<bool> = const { Cell::new(false) };
    static ALLOCATIONS: Cell<usize> = const { Cell::new(0) };
}

struct CountingAllocator;
fn record_allocation() {
    let _ = TRACK.try_with(|track| {
        if track.get() {
            ALLOCATIONS.with(|count| count.set(count.get() + 1));
        }
    });
}
unsafe impl GlobalAlloc for CountingAllocator {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        record_allocation();
        System.alloc(layout)
    }
    unsafe fn realloc(&self, pointer: *mut u8, layout: Layout, size: usize) -> *mut u8 {
        record_allocation();
        System.realloc(pointer, layout, size)
    }
    unsafe fn dealloc(&self, pointer: *mut u8, layout: Layout) {
        System.dealloc(pointer, layout);
    }
}
#[global_allocator]
static ALLOCATOR: CountingAllocator = CountingAllocator;

fn allocations(run: impl FnOnce()) -> usize {
    ALLOCATIONS.with(|count| count.set(0));
    TRACK.with(|track| track.set(true));
    run();
    TRACK.with(|track| track.set(false));
    ALLOCATIONS.with(Cell::get)
}

#[test]
fn single_record_scans_validate_without_allocating_and_reuse_snapshot_storage() {
    let module = Module::load(include_bytes!("../../../build/irrigation.gfb")).unwrap();
    let mut frame = ScanFrameV1 {
        scan_id: 0,
        logical_time_ms: 0,
        inputs: module
            .input_fields()
            .map(|(name, ty)| ScanInput {
                name: name.to_owned(),
                value: match ty {
                    Type::Bool => Value::Bool(
                        name.starts_with("__gf_sensor_ok_") || name == "__gf_sensor_value_start",
                    ),
                    Type::Number => Value::Number(0.0),
                    Type::Int => unreachable!(),
                },
            })
            .collect(),
    };
    let mut runtime = Runtime::new(1);
    runtime.install(module, false);
    for name in ["pump", "valve"] {
        runtime
            .add_capability(Capability::new("actuator", name, Type::Bool))
            .unwrap();
    }
    runtime.activate().unwrap();
    let mut driver = runtime.into_scan_driver();
    driver.scan_committed(&frame).unwrap();
    assert_eq!(driver.runtime().intent("pump"), Some(Value::Bool(true)));
    for id in 1..=32 {
        frame.scan_id = id;
        frame.logical_time_ms = id * 10;
        frame.inputs.reverse();
        let stop = id % 2 != 0;
        let input = frame
            .inputs
            .iter_mut()
            .find(|i| i.name == "__gf_sensor_value_stop")
            .unwrap();
        input.value = Value::Bool(stop);
        let validation = allocations(|| driver.validate_scan_frame(&frame).unwrap());
        let scan = allocations(|| driver.scan_committed(&frame).unwrap());
        let journal = driver.runtime().journal();
        assert_eq!(journal.len(), 1);
        let record = journal.back().unwrap();
        assert_eq!(record.tick, id + 1);
        assert_eq!(record.state_before["watering"], Value::Bool(stop));
        assert_eq!(record.state_after["watering"], Value::Bool(!stop));
        assert_eq!(record.inputs["__gf_sensor_value_stop"], Value::Bool(stop));
        assert_eq!(record.safe_intents["pump"], Value::Bool(!stop));
        assert_eq!(driver.runtime().intent("pump"), Some(Value::Bool(!stop)));
        // One record stays readable during evaluation. After the second scan
        // the evicted Result trace is available for the next transaction.
        assert!(
            validation == 0 && (id == 1 || scan == 0),
            "heap allocations: validation={validation}, committed scan={scan}"
        );
        assert_eq!(journal.capacity(), 1);
    }
}

#[test]
fn conditioning_and_snapshot_restore_allocate_no_heap_per_sample() {
    for filter in [
        Filter::Median(31),
        Filter::MovingAverage(31),
        Filter::Ema(0.5),
    ] {
        let mut sensor = Sensor::new(
            SensorConfig::new(filter, 0.0, 100.0, 1000, 2).with_hysteresis(30.0, 40.0, false),
        )
        .unwrap();
        ALLOCATIONS.with(|count| count.set(0));
        TRACK.with(|track| track.set(true));
        for id in 0..200 {
            let checkpoint = sensor.clone();
            let _ = sensor.update(Sample::good(1, id, id, (id % 100) as f64), id);
            let _ = sensor.read(id);
            let _ = sensor.read_hysteresis(id);
            if id % 3 == 0 {
                sensor = checkpoint;
            }
        }
        TRACK.with(|track| track.set(false));
        assert_eq!(ALLOCATIONS.with(Cell::get), 0, "{filter:?}");
    }
}

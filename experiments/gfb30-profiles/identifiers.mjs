// Fixed, reviewed input to both the witness search and the generated Lean
// declaration check. Reference §1.3 and §2 plus reserved fault/output names
// in the current control frontend. Contextual words such as import stay legal.
const reserved = new Set(`
  control fn input output state config let type sensor signal schedule timer calendar provider event
  require mutex if then else case in true false div ok fault syntax adapt constraints check limit
  quote instance connect elapsed purefn enum next ifthenelse not and or is isnt _
  Bool Int Number Percent Duration Result SensorFault Expr Date TimeOfDay DateTime TimeSlots
  WorkCalendar HolidayCalendar TidePredictions LunarEphemeris BoolActuator Event ClockFault
  CalendarFault TemporalContextFault AccountingFault SettingsFault
  Temperature TemperatureDelta RelativeHumidity Pressure VaporPressureDeficit CO2Concentration
  FlowRate Volume Length Irradiance PPFD Energy Power ElectricalCurrent Voltage Conductivity Acidity
  number int_exact int_floor int_ceil int_trunc int_nearest_even median hysteresis date time
  datetime cron5 sun tide day moon continuous_true instant civil on_time count_events local_day_is
  calendar_is tide_is moon_is used rolling local_day map and_then recover below
  Disconnected Stale Invalid NotReady ClockUnknown ZoneUnsupported CalendarMissing CalendarOutOfRange
  LocationUnknown EventUnavailable PredictionMissing PredictionStale LedgerMissing LedgerCorrupt
  LedgerIncomplete CountOverflow SettingsInvalid SettingsUnavailable
  OutputStatus OutputHealth OutputCompletion OutputFault output_status output_health output_completion
  output_fault OutputInitial OutputPending OutputCompleted OutputFailed OutputUnknown OutputInitializing
  OutputHealthy OutputFaulted CompletionNone HostWrite DeviceAck DeviceReadback NoOutputFault
  OutputUnavailable OutputTimeout OutputProtocolError OutputDriverError OutputObservationLost
`.trim().split(/\s+/u));

export const reservedNamesLean = JSON.stringify([...reserved]);
export const isProfileName = value => typeof value === 'string' && /^[A-Za-z_][A-Za-z_0-9]{0,95}$/u.test(value)
  && !value.startsWith('__gf_') && !reserved.has(value);

// The declaration parser dispatches on the first token before checking for
// a state update or an output connection. These remain legal input names.
const declarationHeads = new Set(['parameter', 'resource', 'resource_policy', 'account',
  'objective', 'degraded', 'adapt_setting']);
export const declarationHeadsLean = JSON.stringify([...declarationHeads]);
export const isAssignmentName = value => isProfileName(value) && !declarationHeads.has(value);

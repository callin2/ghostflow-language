// Shared by the two point-observation v1 contracts and the temporal checker.
// v1 observations are deliberately closed; sensors need a separate provenance
// record from a live conditioner, which old scenario reports do not contain.
export const scanFields = Object.freeze({
  requested: 'requestedVirtualIntent', safe: 'safeVirtualIntent',
  stateBefore: 'stateBefore', stateAfter: 'stateAfter', faults: 'faults',
});

export function readScanField(scan, { field, name }) {
  const values = scan?.[scanFields[field]];
  if (field === 'faults') return Array.isArray(values) ? values : undefined;
  if (values && typeof values === 'object' && !Array.isArray(values) && Object.hasOwn(values, name)) {
    return values[name];
  }
}

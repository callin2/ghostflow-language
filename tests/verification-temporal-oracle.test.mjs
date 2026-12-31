import { test } from 'node:test';
import assert from 'node:assert/strict';
import { monitor } from '../tools/verification/monitor.mjs';

const values = [false, true, null];
const scan = (scanId, logicalTimeMs) => ({ scanId, logicalTimeMs, actionIndex: scanId, runId: 'trace', epoch: 0 });

// Quantify over candidate witnesses and all intervening reset
// observations, independently of the monitor's running state.
function before(rows) {
  const triggers = rows.filter(row => row.hit);
  let missing = !triggers.length;
  for (const { scanId } of triggers) {
    const candidates = rows.slice(0, scanId);
    const possible = candidates.some(r => r.test !== false &&
      rows.slice(r.scanId, scanId + 1).every(entry => entry.reset !== true));
    if (!possible) return { status: 'violated', at: scanId };
    const certain = candidates.some(r => r.test === true &&
      rows.slice(r.scanId, scanId + 1).every(entry => entry.reset === false));
    if (!certain) missing = true;
  }
  return { status: missing ? 'unknown' : 'satisfied' };
}

test('before agrees with witness enumeration for 111,150 histories with unknown observations', () => {
  const bound = { op: 'before', when: r => r.hit, test: r => r.test, reset: r => r.reset };
  let checked = 0;
  for (let length = 1; length <= 4; length++) {
    // 2 trigger values × 3 test values × 3 reset values.
    for (let code = 0; code < 18 ** length; code++) {
      const rows = Array.from({ length }, (_, i) => {
        const digit = Math.floor(code / 18 ** i) % 18;
        return { ...scan(i, Math.floor(i / 2)), hit: digit >= 9,
          test: values[digit % 3], reset: values[Math.floor(digit / 3) % 3] };
      });
      const expected = before(rows), actual = monitor(bound, rows);
      if (actual.status !== expected.status || actual.violation?.at.scanId !== expected.at) {
        assert.fail(JSON.stringify({ rows, expected, actual }));
      }
      checked++;
    }
  }
  assert.equal(checked, 111150);
});

// Inspect each obligation's own closed time window, including additional
// scans at its end. The first later scan is the earliest possible failure.
function within(rows, ms) {
  const triggers = rows.filter((r, i) => i > 0 && rows[i - 1].after && r.hit);
  let missing = !triggers.length;
  for (const trigger of triggers) {
    const deadline = trigger.logicalTimeMs + ms;
    const window = rows.slice(trigger.scanId).filter(r => r.logicalTimeMs <= deadline);
    if (window.some(r => r.test === true)) continue;
    const expired = rows.find(r => r.logicalTimeMs > deadline);
    if (expired && window.every(r => r.test === false)) {
      return { status: 'violated', at: expired.scanId, trigger: trigger.scanId };
    }
    missing = true;
  }
  return { status: missing ? 'unknown' : 'satisfied' };
}

test('after and within agree with 82,944 independently enumerated transition histories', () => {
  const bound = { op: 'within', rule: { then: { ms: 1 } },
    when: r => r.hit, after: r => r.after, test: r => r.test };
  let checked = 0;
  for (const times of [[0, 0, 1, 2], [0, 1, 1, 3], [0, 1, 2, 4], [1, 1, 1, 1]]) {
    for (let code = 0; code < 12 ** times.length; code++) {
      const rows = times.map((time, i) => {
        const digit = Math.floor(code / 12 ** i) % 12;
        return { ...scan(i, time), hit: Boolean(digit & 1), after: Boolean(digit & 2),
          test: values[Math.floor(digit / 4)] };
      });
      const expected = within(rows, 1), actual = monitor(bound, rows);
      if (actual.status !== expected.status || actual.violation?.at.scanId !== expected.at ||
          actual.violation?.trigger.scanId !== expected.trigger) {
        assert.fail(JSON.stringify({ rows, expected, actual }));
      }
      checked++;
    }
  }
  assert.equal(checked, 82944);
});

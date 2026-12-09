// V5.2-G3: isolated review of the refusal-audit limiter (current behaviour).
//
// These tests pin down what probe/v5-audit.js actually does today with a virtual
// clock and an in-memory append sink. They never touch a real Host, state file
// or WebView. Spec gaps live in v52g3-audit-spec.test.mjs.
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  AUDIT_WINDOW_MS,
  AUDIT_MAX_PER_WINDOW,
  AUDIT_WINDOW_HISTORY,
  createRefusalAudit,
  safeCommandId,
  fingerprint,
} from '../v5-audit.js'

function harness({ start = 1_700_000_000_000, maxPerWindow, historyLimit = AUDIT_WINDOW_HISTORY, append } = {}) {
  let t = start
  const entries = []
  const sink = append ?? ((file, entry) => { entries.push({ file, entry }) })
  const audit = createRefusalAudit({
    append: sink,
    now: () => t,
    maxPerWindow,
    historyLimit,
  })
  const advance = (ms) => { t += ms }
  return { audit, entries, advance, now: () => t }
}

test('1st, 30th persist; 31st is suppressed', () => {
  const { audit, entries } = harness()
  for (let i = 1; i <= 30; i += 1) {
    const out = audit.refuse({ event: 'channel-release-refused', code: 'RELEASE_DISABLED' })
    assert.equal(out.written, true, `#${i}`)
  }
  const out31 = audit.refuse({ event: 'channel-release-refused', code: 'RELEASE_DISABLED' })
  assert.equal(out31.written, false)
  assert.equal(out31.suppressed, true)
  assert.equal(entries.length, 30)
  const stats = audit.stats()
  assert.equal(stats.total, 31)
  assert.equal(stats.written, 30)
  assert.equal(stats.suppressed, 1)
  assert.equal(stats.maxPerWindow, AUDIT_MAX_PER_WINDOW)
})

test('window boundary: 59999 ms still counts, 60000 ms rotates', () => {
  const { audit, entries, advance } = harness()
  audit.refuse({ event: 'channel-release-refused' })
  advance(AUDIT_WINDOW_MS - 1)
  audit.refuse({ event: 'channel-release-refused' })
  assert.equal(audit.stats().written, 2)
  advance(1) // exactly at 60000
  audit.refuse({ event: 'channel-release-refused' })
  const stats = audit.stats()
  assert.equal(stats.written, 1)
  assert.equal(stats.retainedWindows, 1)
  assert.deepEqual(stats.history[0], { windowStart: new Date(1_700_000_000_000).toISOString(), written: 2, suppressed: 0, failed: 0 })
  assert.equal(entries.length, 3)
})

test('consecutive windows reset counters and keep one entry per rotation', () => {
  const { audit, advance } = harness()
  for (let w = 0; w < 3; w += 1) {
    for (let i = 0; i < 5; i += 1) audit.refuse({ event: 'channel-release-refused' })
    advance(AUDIT_WINDOW_MS)
  }
  const stats = audit.stats()
  // Rotation happens lazily on the next refusal; after the last advance the
  // current window still holds its five entries.
  assert.equal(stats.written, 5)
  assert.equal(stats.retainedWindows, 2)
  assert.deepEqual(stats.history.map((h) => h.written), [5, 5])
  assert.equal(stats.total, 15)
})

test('history is capped at 20 windows; 21st rotation drops the oldest', () => {
  const { audit, advance } = harness()
  for (let i = 0; i <= 21; i += 1) {
    audit.refuse({ event: 'channel-release-refused' })
    advance(AUDIT_WINDOW_MS)
  }
  const stats = audit.stats()
  assert.equal(stats.historyLimit, 20)
  assert.equal(stats.retainedWindows, 20)
  assert.equal(stats.history.length, 20)
})

test('a burst of 100 in one window persists 30 and suppresses 70', () => {
  const { audit, entries } = harness()
  for (let i = 0; i < 100; i += 1) audit.refuse({ event: 'channel-release-refused' })
  assert.equal(entries.length, 30)
  const stats = audit.stats()
  assert.equal(stats.total, 100)
  assert.equal(stats.written, 30)
  assert.equal(stats.suppressed, 70)
  assert.equal(stats.droppedInCurrentWindow, 70)
})

test('refusal entries never carry reason, Authorization or raw identity', () => {
  const { audit, entries } = harness()
  const reason = 'v5.2g3 super-secret reason'
  audit.refuse({
    event: 'channel-release-refused',
    code: 'RELEASE_DISABLED',
    commandId: 'cmd-abc',
    clientId: 'client-abc',
    epoch: 'client-abc-e1',
  })
  const entry = entries[0].entry
  const raw = JSON.stringify(entry)
  assert.equal(raw.includes(reason), false)
  assert.equal(/authorization|bearer/i.test(raw), false)
  assert.equal(Object.hasOwn(entry, 'reason'), false)
  assert.equal(entry.commandIdHash, fingerprint('cmd-abc'))
  assert.equal(entry.clientIdHash, fingerprint('client-abc'))
  assert.equal(entry.epochHash, fingerprint('client-abc-e1'))
  assert.equal(Object.keys(entry).some((k) => k === 'commandId' || k === 'clientId' || k === 'epoch'), false)
})

test('safeCommandId: absent, invalid and valid shapes', () => {
  assert.deepEqual(safeCommandId(undefined), { present: false, format: 'absent', hash: null })
  assert.deepEqual(safeCommandId(null), { present: false, format: 'absent', hash: null })
  assert.equal(safeCommandId('').format, 'invalid')
  assert.equal(safeCommandId('bad space').format, 'invalid')
  assert.equal(safeCommandId('x'.repeat(65)).format, 'invalid')
  assert.equal(safeCommandId(-1).format, 'invalid')
  const ok = safeCommandId('v5-abc_1:2')
  assert.equal(ok.present, true)
  assert.equal(ok.format, 'valid')
  assert.match(ok.hash, /^[0-9a-f]{12}$/)
})

test('both refusal events share one counter budget', () => {
  const { audit, entries } = harness({ maxPerWindow: 2 })
  audit.refuse({ event: 'channel-release-refused' })
  audit.refuse({ event: 'identity-refused' })
  const third = audit.refuse({ event: 'channel-release-refused' })
  assert.equal(third.written, false)
  assert.equal(entries.length, 2)
  assert.equal(audit.stats().suppressed, 1)
})

test('time going backwards does not rotate and elapsed stays >= 0', () => {
  let t = 1_700_000_000_000
  const entries = []
  const audit = createRefusalAudit({ append: (f, e) => entries.push(e), now: () => t })
  audit.refuse({ event: 'channel-release-refused' })
  t -= 30_000
  audit.refuse({ event: 'channel-release-refused' })
  const stats = audit.stats()
  assert.equal(stats.written, 2)
  assert.equal(stats.retainedWindows, 0)
  assert.equal(stats.windowElapsedMs, 0)
  assert.equal(entries.length, 2)
})

test('invalid clock (NaN) fails closed instead of throwing (V5.2-G3.3 / D4)', () => {
  const audit = createRefusalAudit({ append: () => {}, now: () => Number.NaN })
  // Contract changed by design: refuse() no longer throws; it counts the
  // request as failed and writes nothing, so the limiter cannot be bypassed.
  const out = audit.refuse({ event: 'channel-release-refused' })
  assert.equal(out.reason, 'clock-invalid')
  assert.equal(out.failed, true)
  const stats = audit.stats()
  assert.equal(stats.clockValid, false)
  assert.equal(stats.written, 0)
  assert.equal(stats.failed, 1)
  assert.equal(stats.windowStart, null)
})

test('append failure is counted as failed and not thrown (V5.2-G3.1)', () => {
  const audit = createRefusalAudit({
    append: () => { throw new Error('disk full') },
    now: () => 1_700_000_000_000,
  })
  const out = audit.refuse({ event: 'channel-release-refused' })
  assert.equal(out.written, false)
  assert.equal(out.failed, true)
  assert.equal(out.error, 'disk full')
  const stats = audit.stats()
  assert.equal(stats.written, 0)
  assert.equal(stats.failed, 1)
  assert.equal(stats.total, 1)
})

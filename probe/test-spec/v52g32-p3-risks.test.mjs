// V5.2-G3.2 findings, re-run against the V5.2-G3.3 fix.
//
// The pre-fix characterisation output is preserved verbatim in
// docs/probe/evidence/V5.2-G3.2-risk-tests.txt (11 pass / 3 todo). These tests
// now assert the hardened contract: a partial append is rolled back and an
// invalid clock fails closed instead of throwing.
//
// Isolated only: virtual clock, in-memory sink with injected size/truncate,
// temp directory, no Host, queue, lock, WebView or network.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, appendFileSync, readFileSync, rmSync, writeFileSync, statSync, truncateSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRefusalAudit, AUDIT_MAX_PER_WINDOW, AUDIT_WINDOW_MS, AUDIT_WINDOW_HISTORY } from '../v5-audit.js'

const T0 = 1_700_000_000_000

function parseNdjson(text) {
  return text.split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line))
}

function memorySink() {
  let text = ''
  let mode = 'ok'
  return {
    get text() { return text },
    setMode(next) { mode = next },
    append(file, entry) {
      const line = JSON.stringify(entry) + '\n'
      if (mode === 'partial') {
        text += line.slice(0, line.length - 5)
        mode = 'throw'
        throw new Error('ENOSPC after partial write')
      }
      if (mode === 'throw') throw new Error('EIO')
      text += line
    },
    sizeOf() { return Buffer.byteLength(text, 'utf8') },
    truncateTo(file, size) { text = Buffer.from(text, 'utf8').subarray(0, size).toString('utf8') },
  }
}

function auditWith(sink, now = () => T0) {
  return createRefusalAudit({
    append: (file, entry) => sink.append(file, entry),
    sizeOf: () => sink.sizeOf(),
    truncateTo: (file, size) => sink.truncateTo(file, size),
    now,
  })
}

// ---------------------------------------------------------------------------
// D3 — partial write
// ---------------------------------------------------------------------------

test('D3 FIXED: a half-written line is truncated away, the file stays parseable', () => {
  const sink = memorySink()
  sink.setMode('partial')
  const audit = auditWith(sink)
  const first = audit.refuse({ event: 'channel-release-refused' })
  assert.equal(first.failed, true)
  assert.equal(first.rollback, 'ok')
  assert.equal(audit.stats().written, 0)

  sink.setMode('ok')
  const second = audit.refuse({ event: 'channel-release-refused' })
  assert.equal(second.written, true)
  assert.deepEqual(parseNdjson(sink.text).map((r) => r.event), ['channel-release-refused'])
  assert.equal(audit.stats().written, 1)
})

test('D3 FIXED: a partial write against a real file is rolled back byte-for-byte', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'v5g32-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'v5-commands.ndjson')
  const before = '{"prior":"record"}\n'
  writeFileSync(file, before, 'utf8')

  const audit = createRefusalAudit({
    append: (name, entry) => {
      const line = JSON.stringify(entry) + '\n'
      appendFileSync(file, line.slice(0, 12), 'utf8')
      throw new Error('ENOSPC mid-write')
    },
    sizeOf: () => statSync(file).size,
    truncateTo: (name, size) => truncateSync(file, size),
    now: () => T0,
  })
  const out = audit.refuse({ event: 'channel-release-refused' })
  assert.equal(out.failed, true)
  assert.equal(out.rollback, 'ok')
  assert.equal(readFileSync(file, 'utf8'), before, 'real file restored byte-for-byte')
  assert.deepEqual(parseNdjson(readFileSync(file, 'utf8')), [{ prior: 'record' }])
})

test('D3 FIXED: the 30-slot budget only counts writes that actually persisted', () => {
  const sink = memorySink()
  sink.setMode('throw')
  const audit = auditWith(sink)
  for (let i = 0; i < 40; i += 1) audit.refuse({ event: 'channel-release-refused' })
  assert.equal(audit.stats().written, 0)
  assert.equal(audit.stats().failed, 40)

  sink.setMode('ok')
  for (let i = 0; i < AUDIT_MAX_PER_WINDOW; i += 1) {
    assert.equal(audit.refuse({ event: 'channel-release-refused' }).written, true)
  }
  assert.equal(audit.refuse({ event: 'channel-release-refused' }).suppressed, true)
  assert.equal(audit.stats().written, AUDIT_MAX_PER_WINDOW)
})

// ---------------------------------------------------------------------------
// D4 — invalid clock
// ---------------------------------------------------------------------------

test('D4 FIXED: NaN / ±Infinity never throw', () => {
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    const audit = createRefusalAudit({ append: () => {}, now: () => bad })
    assert.doesNotThrow(() => audit.refuse({ event: 'channel-release-refused' }))
    assert.doesNotThrow(() => audit.stats())
    const out = audit.refuse({ event: 'channel-release-refused' })
    assert.equal(out.reason, 'clock-invalid')
    assert.equal(audit.stats().written, 0)
    assert.equal(audit.stats().suppressed, 0)
    assert.equal(audit.stats().failed, 2)
  }
})

test('D4 FIXED: a backwards clock still does not rotate', () => {
  let t = T0
  const audit = auditWith(memorySink(), () => t)
  audit.refuse({ event: 'channel-release-refused' })
  t -= 5_000
  audit.refuse({ event: 'channel-release-refused' })
  const stats = audit.stats()
  assert.equal(stats.written, 2)
  assert.equal(stats.retainedWindows, 0)
  assert.equal(stats.windowElapsedMs, 0)
})

test('D4 FIXED: a huge forward jump archives one window', () => {
  let t = T0
  const audit = auditWith(memorySink(), () => t)
  audit.refuse({ event: 'channel-release-refused' })
  t += AUDIT_WINDOW_MS * 100
  audit.refuse({ event: 'channel-release-refused' })
  assert.equal(audit.stats().retainedWindows, 1)
})

test('D4 FIXED: invalid clock is fail-closed, not a limiter bypass', () => {
  let t = Number.NaN
  const audit = auditWith(memorySink(), () => t)
  for (let i = 0; i < 100; i += 1) audit.refuse({ event: 'channel-release-refused' })
  const stats = audit.stats()
  assert.equal(stats.written, 0)
  assert.equal(stats.failed, 100)
  t = T0
  for (let i = 0; i < AUDIT_MAX_PER_WINDOW; i += 1) {
    assert.equal(audit.refuse({ event: 'channel-release-refused' }).written, true)
  }
  assert.equal(audit.refuse({ event: 'channel-release-refused' }).suppressed, true)
})

// ---------------------------------------------------------------------------
// D5 — statistics semantics
// ---------------------------------------------------------------------------

test('D5: total is process-lifetime, the window counters are per-window', () => {
  let t = T0
  const audit = auditWith(memorySink(), () => t)
  audit.refuse({ event: 'channel-release-refused' })
  audit.refuse({ event: 'channel-release-refused' })
  t += AUDIT_WINDOW_MS
  audit.refuse({ event: 'channel-release-refused' })
  const stats = audit.stats()
  assert.equal(stats.total, 3)
  assert.equal(stats.written, 1)
  assert.equal(stats.written + stats.suppressed + stats.failed, 1)
  assert.deepEqual(Object.keys(stats.history[0]).sort(), ['failed', 'suppressed', 'windowStart', 'written'])
})

test('D5: history keeps only 20 windows, so lifetime reconciliation is impossible', () => {
  let t = T0
  const audit = auditWith(memorySink(), () => t)
  for (let i = 0; i < 25; i += 1) {
    audit.refuse({ event: 'channel-release-refused' })
    t += AUDIT_WINDOW_MS
  }
  const stats = audit.stats()
  assert.equal(stats.historyLimit, AUDIT_WINDOW_HISTORY)
  assert.equal(stats.retainedWindows, AUDIT_WINDOW_HISTORY)
  assert.equal(stats.total, 25)
  const archivedSum = stats.history.reduce((sum, h) => sum + h.written + h.suppressed + h.failed, 0)
  assert.ok(archivedSum < stats.total)
})

// V5.2-G3.2: isolated risk review for D3 (partial write), D4 (invalid clock)
// and D5 (statistics semantics).
//
// Two kinds of tests live here:
//  - CHARACTERISATION (green): pin down what the current `v5-audit.js` actually
//    does, so the report cites behaviour rather than guesses.
//  - DESIRED (todo): the contract we would like after a fix. They are marked
//    `todo` on purpose — production code must not change in this review stage,
//    so a failing todo documents the gap without breaking the runner.
//
// Isolated only: virtual clock, in-memory sink, temp directory, no Host, no
// queue, no lock, no WebView, no network.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, appendFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRefusalAudit, AUDIT_MAX_PER_WINDOW, AUDIT_WINDOW_MS, AUDIT_WINDOW_HISTORY } from '../v5-audit.js'

const T0 = 1_700_000_000_000

function parseNdjson(text) {
  const lines = text.split('\n').filter((line) => line.trim() !== '')
  return lines.map((line) => JSON.parse(line))
}

// ---------------------------------------------------------------------------
// D3 — partial write
// ---------------------------------------------------------------------------

test('D3 CURRENT: a half-written line makes the next record unreadable, but written still ticks', () => {
  let text = ''
  let mode = 'partial'
  const audit = createRefusalAudit({
    append: (file, entry) => {
      const line = JSON.stringify(entry) + '\n'
      if (mode === 'partial') {
        mode = 'ok'
        text += line.slice(0, line.length - 5) // truncate: no trailing newline
        throw new Error('ENOSPC after partial write')
      }
      text += line
    },
    now: () => T0,
  })

  const first = audit.refuse({ event: 'channel-release-refused' })
  assert.equal(first.failed, true, 'the truncated append is counted as failed')
  assert.equal(audit.stats().written, 0)

  // Next healthy record is appended right after the residue, so the two are one line.
  const second = audit.refuse({ event: 'channel-release-refused' })
  assert.equal(second.written, true)
  assert.equal(audit.stats().written, 1, 'written counts a record that the file cannot parse')

  // Defect D3: the file is not parseable as NDJSON any more.
  assert.throws(() => parseNdjson(text), /JSON/, 'residue + next line cannot be parsed')
})

test('D3 CURRENT: a real temp file shows the same residue problem', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'v5g32-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'v5-commands.ndjson')

  // Emulate a crash in the middle of a line.
  appendFileSync(file, '{"at":"2026-12-09T12:00:00.000Z","event":"channel-release-refu', 'utf8')

  const audit = createRefusalAudit({
    append: (name, entry) => appendFileSync(file, JSON.stringify(entry) + '\n', 'utf8'),
    now: () => T0,
  })
  audit.refuse({ event: 'channel-release-refused' })
  assert.equal(audit.stats().written, 1)

  const text = readFileSync(file, 'utf8')
  assert.throws(() => parseNdjson(text), /JSON/, 'real file is corruptible the same way')
  // The defect is about file integrity, not about counting: the record was genuinely appended.
})

test('D3 CURRENT: a corrupt record still consumes one of the 30 write slots', () => {
  let text = ''
  const audit = createRefusalAudit({
    append: (file, entry) => { text += JSON.stringify(entry) + '\n' },
    now: () => T0,
  })
  for (let i = 0; i < AUDIT_MAX_PER_WINDOW; i += 1) audit.refuse({ event: 'channel-release-refused' })
  const out = audit.refuse({ event: 'channel-release-refused' })
  assert.equal(out.suppressed, true)
  assert.equal(audit.stats().written, AUDIT_MAX_PER_WINDOW)
  // With a residue the "written" records may not be readable at all, while the
  // limiter still treats them as spent. Documented as part of D3's blast radius.
  assert.ok(text.length > 0)
})

test('D3 DESIRED: a truncated append must not leave unreadable residue', { todo: 'D3 fix not applied in this review stage' }, () => {
  let text = ''
  let mode = 'partial'
  const audit = createRefusalAudit({
    append: (file, entry) => {
      const line = JSON.stringify(entry) + '\n'
      if (mode === 'partial') {
        mode = 'ok'
        text += line.slice(0, line.length - 5)
        throw new Error('ENOSPC')
      }
      text += line
    },
    now: () => T0,
  })
  audit.refuse({ event: 'channel-release-refused' })
  audit.refuse({ event: 'channel-release-refused' })
  // Minimal acceptable contract: whatever ends up in the file parses, or the
  // writer guarantees line atomicity (temp file + rename / truncate rollback).
  assert.doesNotThrow(() => parseNdjson(text))
})

// ---------------------------------------------------------------------------
// D4 — invalid clock
// ---------------------------------------------------------------------------

function auditAt(clock) {
  return createRefusalAudit({ append: () => {}, now: () => clock() })
}

test('D4 CURRENT: a NaN clock throws out of refuse()', () => {
  const audit = auditAt(() => Number.NaN)
  assert.throws(() => audit.refuse({ event: 'channel-release-refused' }), RangeError)
})

test('D4 CURRENT: +Infinity throws out of refuse()', () => {
  const audit = auditAt(() => Number.POSITIVE_INFINITY)
  assert.throws(() => audit.refuse({ event: 'channel-release-refused' }), RangeError)
})

test('D4 CURRENT: -Infinity throws out of refuse()', () => {
  const audit = auditAt(() => Number.NEGATIVE_INFINITY)
  assert.throws(() => audit.refuse({ event: 'channel-release-refused' }), RangeError)
})

test('D4 CURRENT: stats() also throws when the clock is invalid', () => {
  // Even if refuse() were guarded, stats() formats windowStart through
  // Date.toISOString(), so an invalid clock breaks the status endpoint too.
  const audit = auditAt(() => Number.NaN)
  assert.throws(() => audit.stats(), RangeError)
})

test('D4 CURRENT: a backwards clock does not throw and does not rotate', () => {
  let t = T0
  const audit = auditAt(() => t)
  audit.refuse({ event: 'channel-release-refused' })
  t -= 5_000
  audit.refuse({ event: 'channel-release-refused' })
  const stats = audit.stats()
  assert.equal(stats.written, 2)
  assert.equal(stats.retainedWindows, 0)
  assert.equal(stats.history.length, 0)
  assert.equal(stats.windowElapsedMs, 0, 'negative elapsed is clamped to 0')
})

test('D4 CURRENT: a huge forward jump archives only one window', () => {
  let t = T0
  const audit = auditAt(() => t)
  audit.refuse({ event: 'channel-release-refused' })
  t += AUDIT_WINDOW_MS * 100
  audit.refuse({ event: 'channel-release-refused' })
  const stats = audit.stats()
  assert.equal(stats.retainedWindows, 1, 'the skipped windows are not materialised')
  assert.equal(stats.history[0].written, 1)
  assert.equal(stats.written, 1)
  assert.equal(stats.total, 2)
})

test('D4 CURRENT: an invalid clock in release handler would surface as HTTP 500', { todo: 'D4 fix not applied in this review stage' }, async () => {
  // No HTTP here: the handler path calls audit.refuse() inside its own try, so
  // the observable outcome is a thrown exception pre-response. This todo pins
  // the desired contract: refuse() must never throw, and must still count the
  // request against the limiter budget.
  const audit = auditAt(() => Number.NaN)
  assert.doesNotThrow(() => audit.refuse({ event: 'channel-release-refused' }))
})

test('D4 DESIRED: invalid clock must not be a limiter bypass', { todo: 'D4 fix not applied in this review stage' }, () => {
  // Attacker keeps the clock invalid and floods: a "skip counting" fix would be
  // worse than the throw. The desired contract is bounded writes OR suppression.
  let bad = Number.NaN
  const audit = auditAt(() => bad)
  let thrown = 0
  for (let i = 0; i < 100; i += 1) {
    try { audit.refuse({ event: 'channel-release-refused' }) } catch { thrown += 1 }
  }
  const stats = audit.stats()
  assert.equal(thrown, 0)
  assert.ok(stats.written <= AUDIT_MAX_PER_WINDOW)
  assert.ok(stats.suppressed > 0 || stats.failed > 0 || stats.written === 0)
})

// ---------------------------------------------------------------------------
// D5 — statistics semantics
// ---------------------------------------------------------------------------

test('D5: total is process-lifetime, the window counters are per-window', () => {
  let t = T0
  const audit = auditAt(() => t)
  audit.refuse({ event: 'channel-release-refused' })
  audit.refuse({ event: 'channel-release-refused' })
  t += AUDIT_WINDOW_MS
  audit.refuse({ event: 'channel-release-refused' })
  const stats = audit.stats()
  assert.equal(stats.total, 3)
  assert.equal(stats.written, 1)
  assert.equal(stats.suppressed, 0)
  assert.equal(stats.failed, 0)
  assert.equal(stats.retainedWindows, 1)
  assert.deepEqual(Object.keys(stats.history[0]).sort(), ['failed', 'suppressed', 'windowStart', 'written'])
})

test('D5: history keeps only the last 20 windows, so lifetime reconciliation is impossible', () => {
  let t = T0
  const audit = auditAt(() => t)
  for (let i = 0; i < 25; i += 1) {
    audit.refuse({ event: 'channel-release-refused' })
    t += AUDIT_WINDOW_MS
  }
  const stats = audit.stats()
  assert.equal(stats.historyLimit, AUDIT_WINDOW_HISTORY)
  assert.equal(stats.retainedWindows, AUDIT_WINDOW_HISTORY, 'only 20 archived windows are kept')
  // 25 refusals happened, but history can only account for the archived part.
  assert.equal(stats.total, 25)
  const archivedSum = stats.history.reduce((sum, h) => sum + h.written + h.suppressed + h.failed, 0)
  assert.ok(archivedSum < stats.total, 'archived windows cannot reconcile the process lifetime')
})

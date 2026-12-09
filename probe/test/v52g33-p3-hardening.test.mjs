// V5.2-G3.3: regression for the P3 hardening of the refusal audit.
//
// D3 — a partial append is rolled back with truncate, so a residue can never
//      glue onto the next record.
// D4 — a broken clock (NaN / ±Infinity / invalid Date) never throws, never
//      writes, never advances the window, and never uncaps the limiter.
// D5 — the counter semantics are pinned per window and across windows.
//
// Isolated: in-memory sink with injected sizeOf/truncateTo, virtual clock,
// local http for the handler path. No Host, queue, lock, state file or WebView.
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import {
  createRefusalAudit,
  finiteOrNull,
  isoOrNull,
  AUDIT_WINDOW_MS,
  AUDIT_MAX_PER_WINDOW,
} from '../v5-audit.js'
import { createReleaseHandler } from '../v5-release.js'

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
      if (mode === 'throw') throw new Error('EIO')
      if (mode === 'partial') {
        text += line.slice(0, line.length - 5)
        mode = 'throw'
        throw new Error('ENOSPC after partial write')
      }
      text += line
    },
    sizeOf() { return Buffer.byteLength(text, 'utf8') },
    truncateTo(file, size) {
      text = Buffer.from(text, 'utf8').subarray(0, size).toString('utf8')
    },
  }
}

function auditWithSink(sink, { now = () => T0, ...rest } = {}) {
  return createRefusalAudit({
    append: (file, entry) => sink.append(file, entry),
    sizeOf: () => sink.sizeOf(),
    truncateTo: (file, size) => sink.truncateTo(file, size),
    now,
    ...rest,
  })
}

// ---------------------------------------------------------------------------
// D3 — partial write rollback
// ---------------------------------------------------------------------------

test('1. append fails before writing anything: failed, rollback ok, written unchanged', () => {
  const sink = memorySink()
  sink.setMode('throw')
  const audit = auditWithSink(sink)
  const out = audit.refuse({ event: 'channel-release-refused' })
  assert.equal(out.written, false)
  assert.equal(out.failed, true)
  assert.equal(out.reason, 'append-failed')
  assert.equal(out.rollback, 'ok')
  assert.equal(audit.stats().written, 0)
  assert.equal(audit.stats().failed, 1)
  assert.equal(sink.text, '')
})

test('2. append writes a partial line then fails: rollback removes the residue', () => {
  const sink = memorySink()
  sink.setMode('partial')
  const audit = auditWithSink(sink)
  const out = audit.refuse({ event: 'channel-release-refused' })
  assert.equal(out.failed, true)
  assert.equal(out.rollback, 'ok')
  assert.equal(sink.text, '', 'the half line was truncated back to the original size')
})

test('3. rollback itself fails: failed, rollback failure reported, no throw', () => {
  const audit = createRefusalAudit({
    append: () => { throw new Error('EIO') },
    sizeOf: () => 42,
    truncateTo: () => { throw new Error('EPERM') },
    now: () => T0,
  })
  const out = audit.refuse({ event: 'channel-release-refused' })
  assert.equal(out.failed, true)
  assert.equal(out.rollback, 'failed')
  assert.equal(audit.stats().failed, 1)
})

test('4. after a rolled-back partial write the next append succeeds and the file parses', () => {
  const sink = memorySink()
  sink.setMode('partial')
  const audit = auditWithSink(sink)
  audit.refuse({ event: 'channel-release-refused' })
  sink.setMode('ok')
  const ok = audit.refuse({ event: 'channel-release-refused' })
  assert.equal(ok.written, true)
  assert.equal(audit.stats().written, 1)
  assert.equal(audit.stats().failed, 1)
  assert.deepEqual(Object.keys(parseNdjson(sink.text)[0]).length > 0, true, 'file is valid NDJSON again')
})

test('5. an absent file is not created by a failed append', () => {
  const calls = []
  const audit = createRefusalAudit({
    append: () => { throw new Error('ENOENT?') },
    sizeOf: () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }) },
    truncateTo: (file, size) => {
      calls.push([file, size])
      throw Object.assign(new Error('missing'), { code: 'ENOENT' })
    },
    now: () => T0,
  })
  const out = audit.refuse({ event: 'channel-release-refused' })
  assert.equal(out.failed, true)
  assert.equal(out.rollback, 'ok', 'ENOENT during rollback means nothing to undo')
  assert.equal(calls.length, 1)
})

test('6. stat failure aborts the write instead of appending blind (V5.2-G3.3.1)', () => {
  let appends = 0
  let truncates = 0
  const audit = createRefusalAudit({
    append: () => {
      appends += 1
    },
    sizeOf: () => {
      const error = new Error('device busy')
      error.code = 'EBUSY'
      throw error
    },
    truncateTo: () => {
      truncates += 1
    },
    now: () => T0,
  })
  const out = audit.refuse({ event: 'channel-release-refused' })
  assert.equal(out.written, false)
  assert.equal(out.reason, 'stat-failed')
  assert.equal(appends, 0, 'append must not run when the pre-append size is unknown')
  assert.equal(truncates, 0, 'an unknown size must never truncate')
  const stats = audit.stats()
  assert.equal(stats.written, 0)
  assert.equal(stats.failed, 1)
  assert.equal(stats.total, 1)
})

test('7. release handler stays 403 when append fails', async () => {
  const audit = createRefusalAudit({
    append: () => { throw new Error('EIO') },
    sizeOf: () => 0,
    truncateTo: () => {},
    now: () => T0,
  })
  const endpoints = {
    release: () => ({
      status: 403,
      body: { ok: false, code: 'RELEASE_DISABLED' },
      audit: { event: 'channel-release-refused', authorized: false, code: 'RELEASE_DISABLED', reason: 'x', operator: null },
    }),
  }
  const handler = createReleaseHandler({ endpoints, audit, append: () => {} })
  const server = http.createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  try {
    const response = await fetch(`http://127.0.0.1:${port}/v5/release-channel`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'x' }),
    })
    assert.equal(response.status, 403)
    assert.equal((await response.json()).code, 'RELEASE_DISABLED')
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

// ---------------------------------------------------------------------------
// D4 — invalid clock fail-closed
// ---------------------------------------------------------------------------

test('8. constructor with an invalid clock leaves a usable, non-throwing audit', () => {
  const audit = createRefusalAudit({ append: () => {}, now: () => Number.NaN })
  const stats = audit.stats()
  assert.equal(stats.windowStart, null)
  assert.equal(stats.windowElapsedMs, 0)
  assert.equal(stats.clockValid, false)
})

test('9. refuse with an invalid clock counts failed, not written/suppressed', () => {
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    const audit = createRefusalAudit({ append: () => {}, now: () => bad })
    const out = audit.refuse({ event: 'channel-release-refused' })
    assert.equal(out.reason, 'clock-invalid')
    assert.equal(out.failed, true)
    const stats = audit.stats()
    assert.equal(stats.total, 1)
    assert.equal(stats.failed, 1)
    assert.equal(stats.written, 0)
    assert.equal(stats.suppressed, 0)
    assert.equal(stats.retainedWindows, 0, 'no rotation on a broken clock')
  }
})

test('10. stats stays usable when the clock breaks after a healthy start', () => {
  let t = T0
  const audit = createRefusalAudit({ append: () => {}, now: () => t })
  audit.refuse({ event: 'channel-release-refused' })
  t = Number.NaN
  const stats = audit.stats()
  assert.equal(stats.windowStart, new Date(T0).toISOString())
  assert.equal(stats.windowElapsedMs, 0)
  assert.equal(stats.total, 1)
})

test('11. clock recovery re-establishes the window and keeps writing', () => {
  let t = Number.NaN
  const audit = createRefusalAudit({ append: () => {}, now: () => t })
  audit.refuse({ event: 'channel-release-refused' })
  t = T0
  const out = audit.refuse({ event: 'channel-release-refused' })
  assert.equal(out.written, true)
  const stats = audit.stats()
  assert.equal(stats.clockValid, true)
  assert.equal(stats.windowStart, new Date(T0).toISOString())
  assert.equal(stats.written, 1)
  assert.equal(stats.failed, 1, 'the clock-invalid refusal stays counted')
  assert.equal(stats.total, 2)
})

test('12. a broken clock cannot bypass the 30-slot budget', () => {
  let t = Number.NaN
  const audit = createRefusalAudit({ append: () => {}, now: () => t })
  for (let i = 0; i < 100; i += 1) audit.refuse({ event: 'channel-release-refused' })
  assert.equal(audit.stats().written, 0)
  assert.equal(audit.stats().failed, 100)
  t = T0
  for (let i = 0; i < AUDIT_MAX_PER_WINDOW; i += 1) {
    assert.equal(audit.refuse({ event: 'channel-release-refused' }).written, true)
  }
  const out = audit.refuse({ event: 'channel-release-refused' })
  assert.equal(out.suppressed, true, 'budget is still 30 successful writes')
})

test('13. an extreme forward jump archives exactly one window', () => {
  let t = T0
  const audit = createRefusalAudit({ append: () => {}, now: () => t })
  audit.refuse({ event: 'channel-release-refused' })
  t += AUDIT_WINDOW_MS * 1000
  audit.refuse({ event: 'channel-release-refused' })
  const stats = audit.stats()
  assert.equal(stats.retainedWindows, 1)
  assert.equal(stats.history[0].written, 1)
  assert.equal(stats.written, 1)
})

test('14. helper guards', () => {
  assert.equal(finiteOrNull(Number.NaN), null)
  assert.equal(finiteOrNull(Number.POSITIVE_INFINITY), null)
  assert.equal(finiteOrNull(0), 0)
  assert.equal(isoOrNull(Number.NaN), null)
  assert.equal(isoOrNull(T0), new Date(T0).toISOString())
})

// ---------------------------------------------------------------------------
// D5 — counter semantics
// ---------------------------------------------------------------------------

test('15. per-window relation and process-wide total', () => {
  let t = T0
  const audit = createRefusalAudit({ append: () => {}, now: () => t })
  audit.refuse({ event: 'channel-release-refused' })
  audit.refuse({ event: 'channel-release-refused' })
  t += AUDIT_WINDOW_MS
  audit.refuse({ event: 'channel-release-refused' })
  const stats = audit.stats()
  assert.equal(stats.total, 3)
  assert.equal(stats.written, 1)
  assert.equal(stats.written + stats.suppressed + stats.failed, 1)
  assert.deepEqual(Object.keys(stats.history[0]).sort(), ['failed', 'suppressed', 'windowStart', 'written'])
  assert.ok(stats.total > stats.written + stats.suppressed + stats.failed, 'total is not the window sum')
})

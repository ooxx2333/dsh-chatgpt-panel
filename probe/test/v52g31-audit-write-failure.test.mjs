// V5.2-G3.1: regression for the append-failure fix in probe/v5-audit.js.
//
// Isolated only: virtual clock, in-memory sink, local http server for the
// release handler. No real Host, queue, lock or state file is touched.
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createRefusalAudit, AUDIT_WINDOW_MS, AUDIT_MAX_PER_WINDOW } from '../v5-audit.js'
import { createReleaseHandler, RELEASE_REASON_MAX_LENGTH } from '../v5-release.js'

const NOW = 1_700_000_000_000

function auditWith(append, { maxPerWindow } = {}) {
  let t = NOW
  const audit = createRefusalAudit({ append, maxPerWindow, now: () => t })
  return { audit, advance: (ms) => { t += ms }, clock: () => t }
}

test('1. append success: written +1, failed unchanged', () => {
  const entries = []
  const { audit } = auditWith((f, e) => entries.push(e))
  const out = audit.refuse({ event: 'channel-release-refused' })
  assert.equal(out.written, true)
  assert.equal(out.failed, false)
  const stats = audit.stats()
  assert.equal(stats.written, 1)
  assert.equal(stats.failed, 0)
  assert.equal(stats.total, 1)
})

test('2. append throws: written unchanged, failed +1', () => {
  const { audit } = auditWith(() => { throw new Error('disk full') })
  const out = audit.refuse({ event: 'channel-release-refused' })
  assert.equal(out.written, false)
  assert.equal(out.failed, true)
  const stats = audit.stats()
  assert.equal(stats.written, 0)
  assert.equal(stats.failed, 1)
  assert.equal(stats.total, 1)
})

test('3. repeated append failures do not throw (handler survives)', () => {
  const { audit } = auditWith(() => { throw new Error('EIO') })
  for (let i = 0; i < 50; i += 1) audit.refuse({ event: 'channel-release-refused' })
  const stats = audit.stats()
  assert.equal(stats.failed, 50)
  assert.equal(stats.written, 0)
  assert.equal(stats.suppressed, 0)
  assert.equal(stats.total, 50)
})

test('4. refusal with failing audit still answers 403 + RELEASE_DISABLED', async () => {
  const audit = createRefusalAudit({ append: () => { throw new Error('disk full') }, now: () => NOW })
  const calls = []
  const endpoints = {
    release: (input) => {
      calls.push(input)
      return {
        status: 403,
        body: { ok: false, code: 'RELEASE_DISABLED', reason: 'v5.2g3.1' },
        audit: { event: 'channel-release-refused', authorized: false, code: 'RELEASE_DISABLED', reason: 'v5.2g3.1', operator: null },
      }
    },
  }
  const appended = []
  const handler = createReleaseHandler({ endpoints, audit, append: (f, e) => appended.push(e) })
  const server = http.createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  try {
    const response = await fetch(`http://127.0.0.1:${port}/v5/release-channel`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'v5.2g3.1' }),
    })
    assert.equal(response.status, 403)
    const body = await response.json()
    assert.equal(body.ok, false)
    assert.equal(body.code, 'RELEASE_DISABLED')
    assert.equal(calls.length, 1, 'endpoints.release called exactly once')
    assert.equal(appended.length, 0, 'no fallback append of the raw reason')
    assert.equal(audit.stats().failed, 1)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('5. audit failure never produces a channel-released record', async () => {
  const audit = createRefusalAudit({ append: () => { throw new Error('disk full') }, now: () => NOW })
  let releaseCalls = 0
  const endpoints = {
    release: () => {
      releaseCalls += 1
      return {
        status: 403,
        body: { ok: false, code: 'RELEASE_DISABLED' },
        audit: { event: 'channel-release-refused', authorized: false, code: 'RELEASE_DISABLED', reason: 'r', operator: null },
      }
    },
  }
  const appended = []
  const handler = createReleaseHandler({ endpoints, audit, append: (f, e) => appended.push(e) })
  const server = http.createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  try {
    await fetch(`http://127.0.0.1:${port}/v5/release-channel`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"reason":"r"}',
    })
    assert.equal(releaseCalls, 1)
    assert.equal(appended.filter((e) => e.event === 'channel-released').length, 0)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('6. success after a failure restores counters', () => {
  let failNext = true
  const entries = []
  const { audit } = auditWith((f, e) => {
    if (failNext) { failNext = false; throw new Error('disk full') }
    entries.push(e)
  })
  audit.refuse({ event: 'channel-release-refused' })
  audit.refuse({ event: 'channel-release-refused' })
  const stats = audit.stats()
  assert.equal(stats.written, 1)
  assert.equal(stats.failed, 1)
  assert.equal(stats.total, 2)
  assert.equal(entries.length, 1)
})

test('7. failed is archived with the window on rotation', () => {
  const { audit, advance } = auditWith(() => { throw new Error('disk full') })
  audit.refuse({ event: 'channel-release-refused' })
  audit.refuse({ event: 'channel-release-refused' })
  advance(AUDIT_WINDOW_MS)
  // Lazy rotation: the next refusal archives the failed window and starts a new one.
  audit.refuse({ event: 'channel-release-refused' })
  const stats = audit.stats()
  assert.equal(stats.retainedWindows, 1)
  assert.equal(stats.history[0].failed, 2)
  assert.equal(stats.history[0].written, 0)
  assert.equal(stats.failed, 1)
  assert.equal(stats.total, 3)
})

test('8. 30 successful writes, 31st suppressed', () => {
  const entries = []
  const { audit } = auditWith((f, e) => entries.push(e))
  for (let i = 0; i < AUDIT_MAX_PER_WINDOW; i += 1) assert.equal(audit.refuse({ event: 'channel-release-refused' }).written, true)
  const out = audit.refuse({ event: 'channel-release-refused' })
  assert.equal(out.suppressed, true)
  assert.equal(out.written, false)
  assert.equal(entries.length, AUDIT_MAX_PER_WINDOW)
  assert.equal(audit.stats().suppressed, 1)
})

test('9. failed writes do not consume the 30-slot budget', () => {
  let healthy = false
  const entries = []
  const { audit } = auditWith((f, e) => {
    if (!healthy) throw new Error('disk full')
    entries.push(e)
  })
  for (let i = 0; i < 30; i += 1) assert.equal(audit.refuse({ event: 'channel-release-refused' }).failed, true)
  healthy = true
  const out = audit.refuse({ event: 'channel-release-refused' })
  assert.equal(out.written, true, 'still has all 30 slots')
  const stats = audit.stats()
  assert.equal(stats.written, 1)
  assert.equal(stats.failed, 30)
  assert.equal(stats.total, 31)
})

test('10. total = written + suppressed + failed in mixed windows', () => {
  let t = NOW
  let mode = 'fail'
  const audit = createRefusalAudit({
    append: () => { if (mode === 'fail') throw new Error('disk full') },
    now: () => t,
  })
  // window A: 2 failed
  audit.refuse({ event: 'channel-release-refused' })
  audit.refuse({ event: 'channel-release-refused' })
  t += AUDIT_WINDOW_MS
  // window B: 35 calls -> 30 written, 5 suppressed
  mode = 'ok'
  for (let i = 0; i < 35; i += 1) audit.refuse({ event: 'channel-release-refused' })
  const stats = audit.stats()
  assert.equal(stats.written, 30)
  assert.equal(stats.suppressed, 5)
  assert.equal(stats.failed, 0)
  assert.equal(stats.written + stats.suppressed + stats.failed, 35)
  const prev = stats.history.find((h) => h.failed === 2)
  assert.ok(prev, 'failed window archived')
  assert.equal(prev.written + prev.suppressed + prev.failed, 2)
  assert.equal(stats.total, 37)
  // Per-window relation holds by construction; total spans both windows.
  assert.equal(stats.total, 2 + 35)
  assert.ok(RELEASE_REASON_MAX_LENGTH > 0)
})

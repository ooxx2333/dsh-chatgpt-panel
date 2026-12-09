// V5.2-C: refusal-audit abuse protection.
//
// Drives the production createResultHandler() over a real HTTP server and the
// production createRefusalAudit(); the only injection is the clock and the
// append sink, so window/suppression behaviour is asserted deterministically.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import http from 'node:http'

const here = dirname(fileURLToPath(import.meta.url))
const { createQueue } = await import('../queue.js')
const { createEndpoints } = await import('../v5-endpoints.js')
const { createResultHandler } = await import('../v5-http.js')
const { createRefusalAudit, safeCommandId, AUDIT_MAX_PER_WINDOW, AUDIT_WINDOW_HISTORY } = await import('../v5-audit.js')

const BUILD = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8')).version
const CONV = '6b182e40-3f88-83ec-bd17-ebba2ff9f25b'
const CLIENT = 'client-a'
const EPOCH = 'e1'

function makeClock(start = Date.parse('2026-12-09T10:00:00.000Z')) {
  let current = start
  return { now: () => current, advance: (ms) => (current += ms) }
}

async function harness({ clock = makeClock(), auditOptions = {} } = {}) {
  const queue = createQueue({ leaseMs: 60_000 })
  const endpoints = createEndpoints({ queue, version: BUILD, env: {}, config: {} })
  const results = []
  const seenReplies = new Map()
  const appended = []
  const append = (file, entry) => appended.push({ file, entry })
  const audit = createRefusalAudit({ append, now: clock.now, ...auditOptions })
  const resultHandler = createResultHandler({
    endpoints: {
      finish: (input) => endpoints.finish(input),
      authorizeResult: (input) => endpoints.authorizeResult(input),
    },
    append,
    results,
    seenReplies,
    audit,
  })
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    if (url.pathname.endsWith('/v5/result')) return resultHandler(req, res)
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
      const send = (out) => {
        res.writeHead(out.status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(out.body))
      }
      if (url.pathname.endsWith('/v5/next')) {
        return send(endpoints.next({ build: url.searchParams.get('build') ?? '', clientId: url.searchParams.get('clientId'), epoch: url.searchParams.get('epoch') }))
      }
      if (url.pathname.endsWith('/v5/start')) return send(endpoints.start(body))
      if (url.pathname.endsWith('/v5/renew')) return send(endpoints.renew(body))
      res.writeHead(404).end()
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { queue, endpoints, results, seenReplies, appended, audit, clock, server, base: `http://127.0.0.1:${server.address().port}` }
}

async function postJson(base, path, body) {
  const response = await fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  let json = null
  try {
    json = await response.json()
  } catch {
    json = null
  }
  return { status: response.status, body: json }
}

const RESULT = '/plugins/dsh-chatgpt-bridge-probe/v5/result'

function refusals(h) {
  return h.appended.filter((item) => item.file === 'v5-commands.ndjson' && item.entry.event === 'result-refused')
}

function claimFor(h, { clientId = CLIENT, epoch = EPOCH } = {}) {
  const out = h.endpoints.next({ build: BUILD, clientId, epoch })
  assert.equal(out.body.ok, true)
  return out.body.command
}

test('C1 overlong commandId is never written to the audit file', async () => {
  const h = await harness()
  try {
    const long = 'a'.repeat(5000)
    const out = await postJson(h.base, RESULT, { commandId: long, clientId: 'x', epoch: 'e1', status: 'completed' })
    assert.equal(out.status, 409)
    const rows = refusals(h)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].entry.commandIdPresent, true)
    assert.equal(rows[0].entry.commandIdFormat, 'invalid')
    assert.equal('commandId' in rows[0].entry, false)
    assert.equal('commandIdHash' in rows[0].entry, false)
    assert.equal(JSON.stringify(h.appended).includes(long), false)
  } finally {
    h.server.close()
  }
})

test('C2 non-string commandId is not coerced into the audit file', async () => {
  const h = await harness()
  try {
    for (const value of [{ id: 'c1' }, ['c1'], 42, true]) {
      await postJson(h.base, RESULT, { commandId: value, status: 'completed' })
    }
    const rows = refusals(h)
    assert.equal(rows.length, 4)
    for (const row of rows) {
      assert.equal(row.entry.commandIdFormat, 'invalid')
      assert.equal('commandId' in row.entry, false)
    }
    const serialised = JSON.stringify(h.appended)
    assert.equal(serialised.includes('[object Object]'), false)
    for (const row of rows) assert.equal('commandId' in row.entry, false)
  } finally {
    h.server.close()
  }
})

test('C3 illegal characters in commandId are not written verbatim', async () => {
  const h = await harness()
  try {
    const evil = 'c1"\n{"event":"channel-released","reason":"forged"}'
    await postJson(h.base, RESULT, { commandId: evil, status: 'completed' })
    const rows = refusals(h)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].entry.commandIdFormat, 'invalid')
    const serialised = JSON.stringify(h.appended)
    assert.equal(serialised.includes('channel-released'), false)
    assert.equal(serialised.includes('forged'), false)
  } finally {
    h.server.close()
  }
})

test('C4 a high-frequency refusal burst is globally rate-limited', async () => {
  const h = await harness()
  try {
    for (let index = 0; index < 200; index += 1) {
      await postJson(h.base, RESULT, { commandId: `flood-${index}`, status: 'completed' })
    }
    const stats = h.audit.stats()
    assert.equal(stats.total, 200)
    assert.equal(stats.written, AUDIT_MAX_PER_WINDOW)
    assert.equal(stats.suppressed, 200 - AUDIT_MAX_PER_WINDOW)
    assert.equal(refusals(h).length, AUDIT_MAX_PER_WINDOW)
  } finally {
    h.server.close()
  }
})

test('C5 many distinct commandIds cannot bypass the limiter', async () => {
  const h = await harness()
  try {
    for (let index = 0; index < 120; index += 1) {
      await postJson(h.base, RESULT, { commandId: `distinct-${index}-${index * 7}`, status: 'completed' })
    }
    assert.equal(h.audit.stats().written, AUDIT_MAX_PER_WINDOW)
    assert.ok(refusals(h).length <= AUDIT_MAX_PER_WINDOW)
  } finally {
    h.server.close()
  }
})

test('C6 limiter memory stays bounded across many windows', async () => {
  const clock = makeClock()
  const h = await harness({ clock })
  try {
    for (let window = 0; window < 30; window += 1) {
      for (let index = 0; index < 40; index += 1) {
        await postJson(h.base, RESULT, { commandId: `w${window}-${index}`, status: 'completed' })
      }
      clock.advance(60_000)
    }
    const stats = h.audit.stats()
    assert.equal(stats.history.length <= AUDIT_WINDOW_HISTORY, true)
    assert.equal(stats.retainedWindows <= AUDIT_WINDOW_HISTORY, true)
    assert.equal(stats.persisted, false)
  } finally {
    h.server.close()
  }
})

test('C7 the window resets and the limiter reopens', async () => {
  const clock = makeClock()
  const h = await harness({ clock })
  try {
    for (let index = 0; index < 60; index += 1) {
      await postJson(h.base, RESULT, { commandId: `r-${index}`, status: 'completed' })
    }
    assert.equal(h.audit.stats().written, AUDIT_MAX_PER_WINDOW)
    clock.advance(60_000)
    await postJson(h.base, RESULT, { commandId: 'after-reset', status: 'completed' })
    const stats = h.audit.stats()
    assert.equal(stats.written, 1)
    assert.equal(stats.total, 61)
  } finally {
    h.server.close()
  }
})

test('C8 suppressed refusals are counted, not silently lost', async () => {
  const h = await harness()
  try {
    for (let index = 0; index < 55; index += 1) {
      await postJson(h.base, RESULT, { commandId: `s-${index}`, status: 'completed' })
    }
    const stats = h.audit.stats()
    assert.equal(stats.total, stats.written + stats.suppressed)
    assert.equal(stats.suppressed > 0, true)
    assert.ok(stats.lastSuppressedAt)
  } finally {
    h.server.close()
  }
})

test('C9 legitimate results are not affected by an exhausted limiter', async () => {
  const h = await harness()
  try {
    for (let index = 0; index < 80; index += 1) {
      await postJson(h.base, RESULT, { commandId: `noise-${index}`, status: 'completed' })
    }
    h.queue.submit({ id: 'c1', conversationId: CONV, text: 'hi' })
    claimFor(h)
    h.endpoints.start({ commandId: 'c1', clientId: CLIENT, epoch: EPOCH })
    const out = await postJson(h.base, RESULT, { commandId: 'c1', clientId: CLIENT, epoch: EPOCH, status: 'completed', markdown: 'ok' })
    assert.equal(out.status, 200)
    assert.equal(out.body.accepted, true)
    assert.equal(h.results.length, 1)
    assert.equal(h.queue.state().commands[0].status, 'completed')
  } finally {
    h.server.close()
  }
})

test('C10 unauthorized requests still cannot pollute results or the dedupe map', async () => {
  const h = await harness()
  try {
    h.queue.submit({ id: 'c1', conversationId: CONV, text: 'hi' })
    claimFor(h)
    h.endpoints.start({ commandId: 'c1', clientId: CLIENT, epoch: EPOCH })
    await postJson(h.base, RESULT, { commandId: 'c1', clientId: 'other', epoch: EPOCH, status: 'completed', assistantMessageId: 'forged' })
    assert.equal(h.results.length, 0)
    assert.equal(h.seenReplies.size, 0)
    assert.equal(h.queue.state().commands[0].status, 'sending')
  } finally {
    h.server.close()
  }
})

test('C11 legal completed and duplicate completed keep their semantics', async () => {
  const h = await harness()
  try {
    h.queue.submit({ id: 'c1', conversationId: CONV, text: 'hi' })
    claimFor(h)
    h.endpoints.start({ commandId: 'c1', clientId: CLIENT, epoch: EPOCH })
    const first = await postJson(h.base, RESULT, { commandId: 'c1', clientId: CLIENT, epoch: EPOCH, status: 'completed', markdown: 'ok' })
    const second = await postJson(h.base, RESULT, { commandId: 'c1', clientId: CLIENT, epoch: EPOCH, status: 'completed', markdown: 'ok' })
    assert.equal(first.body.accepted, true)
    assert.equal(second.status, 200)
    assert.equal(second.body.queue.duplicate, true)
  } finally {
    h.server.close()
  }
})

test('C12 a fresh audit instance after restart stays bounded (no unlimited recovery)', async () => {
  const h = await harness()
  try {
    for (let index = 0; index < 90; index += 1) {
      await postJson(h.base, RESULT, { commandId: `first-${index}`, status: 'completed' })
    }
    assert.equal(h.audit.stats().written, AUDIT_MAX_PER_WINDOW)
  } finally {
    h.server.close()
  }
  // Simulated Host restart: a brand-new limiter, no persisted state to restore.
  const clock = makeClock()
  const appended = []
  const fresh = createRefusalAudit({ append: (file, entry) => appended.push({ file, entry }), now: clock.now })
  for (let index = 0; index < 90; index += 1) {
    fresh.refuse({ event: 'result-refused', code: 'STALE_EXECUTOR', commandId: `second-${index}` })
  }
  const stats = fresh.stats()
  assert.equal(stats.written, AUDIT_MAX_PER_WINDOW)
  assert.equal(stats.persisted, false)
  assert.ok(stats.suppressed > 0)
})

test('C13 safeCommandId is the single shape gate', () => {
  const valid = safeCommandId('c1')
  assert.equal(valid.present, true)
  assert.equal(valid.format, 'valid')
  assert.match(valid.hash, /^[0-9a-f]{12}$/)
  assert.equal(safeCommandId('c1').hash, valid.hash)
  assert.equal(safeCommandId('a'.repeat(65)).format, 'invalid')
  assert.equal(safeCommandId(7).format, 'invalid')
  assert.equal(safeCommandId(null).format, 'absent')
  assert.equal(safeCommandId('ok-1').format, 'valid')
})

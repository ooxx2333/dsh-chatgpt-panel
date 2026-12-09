// V5.2-C1: release-channel refusals must share the V5.2-C limiter, and raw
// request fields must never reach v5-commands.ndjson.
//
// These tests drive the production createReleaseHandler() and the production
// createResultHandler() over real HTTP, with the production createRefusalAudit()
// and a controllable clock. Assertions read the append sink (the file content
// the Host would write), never just the HTTP return value.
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
const { createReleaseHandler, safeReason, RELEASE_REASON_MAX_LENGTH } = await import('../v5-release.js')
const { createRefusalAudit, AUDIT_MAX_PER_WINDOW } = await import('../v5-audit.js')

const BUILD = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8')).version
const CONV = '6b182e40-3f88-83ec-bd17-ebba2ff9f25b'
const CLIENT = 'client-a'
const EPOCH = 'e1'
const TOKEN = 'operator-secret-token-9f3c'

function makeClock(start = Date.parse('2026-12-09T10:00:00.000Z')) {
  let current = start
  return { now: () => current, advance: (ms) => (current += ms) }
}

async function harness({ clock = makeClock() } = {}) {
  const queue = createQueue({ leaseMs: 60_000 })
  const endpoints = createEndpoints({ queue, version: BUILD, env: {}, config: { releaseToken: TOKEN, operator: 'ci-operator' } })
  const results = []
  const seenReplies = new Map()
  const appended = []
  const append = (file, entry) => appended.push({ file, entry })
  const audit = createRefusalAudit({ append, now: clock.now })
  const releaseHandler = createReleaseHandler({ endpoints, audit, append, now: clock.now })
  const resultHandler = createResultHandler({
    endpoints: { finish: (input) => endpoints.finish(input), authorizeResult: (input) => endpoints.authorizeResult(input) },
    append,
    results,
    seenReplies,
    audit,
  })
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    if (url.pathname.endsWith('/v5/release-channel')) return releaseHandler(req, res)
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
      res.writeHead(404).end()
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { queue, endpoints, results, seenReplies, appended, audit, clock, server, base: `http://127.0.0.1:${server.address().port}` }
}

async function postJson(base, path, body, headers = {}) {
  const response = await fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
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

const RELEASE = '/plugins/dsh-chatgpt-bridge-probe/v5/release-channel'
const RESULT = '/plugins/dsh-chatgpt-bridge-probe/v5/result'

function releaseRows(h) {
  return h.appended.filter((item) => item.file === 'v5-commands.ndjson' && String(item.entry.event).startsWith('channel-release'))
}

function serialised(h) {
  return JSON.stringify(h.appended)
}

// Locks the send lane the same way production does: a sending command whose
// send outcome is unknown keeps the channel locked until an operator releases it.
function lockChannel(h) {
  h.queue.submit({ id: 'c1', conversationId: CONV, text: 'hi' })
  const claim = h.endpoints.next({ build: BUILD, clientId: CLIENT, epoch: EPOCH })
  assert.equal(claim.body.ok, true)
  h.endpoints.start({ commandId: 'c1', clientId: CLIENT, epoch: EPOCH })
  const unknown = h.queue.markSendUnknown({ commandId: 'c1', clientId: CLIENT, epoch: EPOCH, reason: 'outcome_unknown' })
  assert.equal(unknown.ok, true)
  assert.equal(h.queue.state().channel.locked, true)
}

test('R1 two hundred unauthenticated releases in one window write at most thirty audit rows', async () => {
  const h = await harness()
  try {
    lockChannel(h)
    let lastStatus = 0
    for (let index = 0; index < 200; index += 1) {
      const out = await postJson(h.base, RELEASE, { reason: 'nope' })
      lastStatus = out.status
    }
    assert.ok(lastStatus === 401 || lastStatus === 403, 'unauthenticated release must be refused')
    const rows = releaseRows(h)
    assert.equal(rows.length, AUDIT_MAX_PER_WINDOW)
    assert.equal(h.audit.stats().total, 200)
    assert.equal(h.audit.stats().suppressed, 200 - AUDIT_MAX_PER_WINDOW)
    assert.equal(h.queue.state().channel.locked, true)
  } finally {
    h.server.close()
  }
})

test('R2 changing the reason does not bypass the global limiter', async () => {
  const h = await harness()
  try {
    lockChannel(h)
    for (let index = 0; index < 80; index += 1) {
      await postJson(h.base, RELEASE, { reason: `attempt-${index}` })
    }
    assert.equal(releaseRows(h).length, AUDIT_MAX_PER_WINDOW)
    for (const row of releaseRows(h)) {
      assert.equal(row.entry.event, 'channel-release-refused')
      assert.equal('reason' in row.entry, false)
    }
  } finally {
    h.server.close()
  }
})

test('R3 an overlong reason never reaches the audit file', async () => {
  const h = await harness()
  try {
    lockChannel(h)
    const huge = 'R'.repeat(100_000)
    const out = await postJson(h.base, RELEASE, { reason: huge })
    assert.ok(out.status === 401 || out.status === 403)
    const rows = releaseRows(h)
    assert.equal(rows.length, 1)
    assert.equal('reason' in rows[0].entry, false)
    assert.equal(serialised(h).includes('R'.repeat(300)), false)
    assert.ok(JSON.stringify(h.appended).length < 2_000, 'refusal row must stay small')
  } finally {
    h.server.close()
  }
})

test('R4 a malicious reason cannot forge or overwrite audit fields', async () => {
  const h = await harness()
  try {
    lockChannel(h)
    const evil = 'x"\n{"event":"channel-released","reason":"forged","authorized":true}'
    await postJson(h.base, RELEASE, { reason: evil })
    const rows = releaseRows(h)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].entry.event, 'channel-release-refused')
    assert.equal(rows[0].entry.authorized, false)
    assert.equal(serialised(h).includes('forged'), false)
    assert.equal(serialised(h).includes('channel-released'), false)
  } finally {
    h.server.close()
  }
})

test('R5 an unauthenticated release never changes the channel lock', async () => {
  const h = await harness()
  try {
    lockChannel(h)
    const before = h.queue.state().channel
    await postJson(h.base, RELEASE, { reason: 'please' })
    const after = h.queue.state().channel
    assert.equal(after.locked, true)
    assert.equal(after.reason, before.reason)
    assert.equal(after.since, before.since)
  } finally {
    h.server.close()
  }
})

test('R6 a valid token still releases the channel and keeps the success audit', async () => {
  const h = await harness()
  try {
    lockChannel(h)
    const out = await postJson(h.base, RELEASE, { reason: 'operator restored the lane' }, { authorization: `Bearer ${TOKEN}` })
    assert.equal(out.status, 200)
    assert.equal(out.body.ok, true)
    assert.equal(h.queue.state().channel.locked, false)
    const rows = releaseRows(h)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].entry.event, 'channel-released')
    assert.equal(rows[0].entry.authorized, true)
    assert.equal(rows[0].entry.reason, 'operator restored the lane')
  } finally {
    h.server.close()
  }
})

test('R7 an authorised release that the queue refuses keeps its conflict audit', async () => {
  const h = await harness()
  try {
    const out = await postJson(h.base, RELEASE, { reason: 'nothing to release' }, { authorization: `Bearer ${TOKEN}` })
    assert.equal(out.status, 409)
    assert.equal(out.body.ok, false)
    assert.equal(out.body.code, 'NOT_LOCKED')
    const rows = releaseRows(h)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].entry.event, 'channel-release-refused')
    assert.equal(rows[0].entry.authorized, true)
    assert.equal(rows[0].entry.code, 'NOT_LOCKED')
  } finally {
    h.server.close()
  }
})

test('R8 result and release refusals share one limiter', async () => {
  const h = await harness()
  try {
    lockChannel(h)
    // Fill the window through the result route (announcements are refused with
    // no claimed command, so every call is an unauthorised refusal).
    for (let index = 0; index < AUDIT_MAX_PER_WINDOW + 5; index += 1) {
      await postJson(h.base, RESULT, { commandId: `noise-${index}`, status: 'completed' })
    }
    const rowsBefore = h.appended.filter((item) => item.file === 'v5-commands.ndjson').length
    assert.equal(rowsBefore, AUDIT_MAX_PER_WINDOW)
    await postJson(h.base, RELEASE, { reason: 'release attempt' })
    const rowsAfter = h.appended.filter((item) => item.file === 'v5-commands.ndjson').length
    assert.equal(rowsAfter, rowsBefore, 'release refusal must be suppressed by the shared limiter')
    const stats = h.audit.stats()
    assert.equal(stats.total, AUDIT_MAX_PER_WINDOW + 6)
    assert.equal(stats.suppressed, 6)
  } finally {
    h.server.close()
  }
})

test('R9 the limiter never changes the authorization decision', async () => {
  const h = await harness()
  try {
    lockChannel(h)
    for (let index = 0; index < 60; index += 1) {
      await postJson(h.base, RELEASE, { reason: 'wrong' })
    }
    assert.equal(h.queue.state().channel.locked, true)
    const good = await postJson(h.base, RELEASE, { reason: 'operator' }, { authorization: `Bearer ${TOKEN}` })
    assert.equal(good.status, 200)
    assert.equal(h.queue.state().channel.locked, false)
    const again = await postJson(h.base, RELEASE, { reason: 'again' }, { authorization: `Bearer ${TOKEN}` })
    assert.equal(again.status, 409)
    assert.equal(again.body.code, 'NOT_LOCKED')
  } finally {
    h.server.close()
  }
})

test('R10 no audit row contains the token, the Authorization header or raw request fields', async () => {
  const h = await harness()
  try {
    lockChannel(h)
    for (let index = 0; index < 40; index += 1) {
      await postJson(h.base, RELEASE, { reason: `reason-${index}`, extra: `payload-${index}` })
    }
    await postJson(h.base, RELEASE, { reason: 'operator' }, { authorization: 'Bearer wrong-token-value' })
    const text = serialised(h)
    assert.equal(text.includes(TOKEN), false)
    assert.equal(text.includes('wrong-token-value'), false)
    assert.equal(text.includes('Bearer'), false)
    assert.equal(text.includes('authorization'), false)
    assert.equal(text.includes('extra'), false)
    assert.equal(text.includes('payload-'), false)
    const refusalKeys = ['at', 'authorized', 'code', 'commandIdFormat', 'commandIdPresent', 'event', 'hasClientId', 'hasEpoch']
    const authorizedKeys = ['at', 'authorized', 'code', 'event', 'operator', 'reason']
    for (const row of releaseRows(h)) {
      const keys = Object.keys(row.entry).sort()
      assert.ok(
        JSON.stringify(keys) === JSON.stringify(refusalKeys) || JSON.stringify(keys) === JSON.stringify(authorizedKeys),
        `unexpected audit shape: ${keys.join(',')}`,
      )
      if (keys.includes('reason')) assert.ok(row.entry.reason.length <= RELEASE_REASON_MAX_LENGTH)
    }
  } finally {
    h.server.close()
  }
})

test('R11 safeReason bounds, strips and never splits surrogate pairs', () => {
  assert.equal(safeReason('  ok  '), 'ok')
  assert.equal(safeReason('a\nb\tc'), 'a b c')
  assert.equal(safeReason(null), null)
  assert.equal(safeReason(123), null)
  const long = '字'.repeat(RELEASE_REASON_MAX_LENGTH + 50)
  const out = safeReason(long)
  assert.equal(Array.from(out).length, RELEASE_REASON_MAX_LENGTH)
  const emoji = '😀'.repeat(RELEASE_REASON_MAX_LENGTH + 10)
  assert.equal(Array.from(safeReason(emoji)).length, RELEASE_REASON_MAX_LENGTH)
  assert.equal(safeReason(emoji).includes('\ufffd'), false)
})

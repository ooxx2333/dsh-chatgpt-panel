// V5.2-C1.1: the refusal-audit evidence has to come from a real NDJSON file,
// not from an in-memory array. These tests mirror the production append()
// (mkdir + appendFileSync of JSON.stringify(entry) + '\n'), drive the real
// handlers over HTTP, then read the file back from a temporary directory.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readFileSync as readPackage } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname } from 'node:path'
import http from 'node:http'

const here = dirname(fileURLToPath(import.meta.url))
const { createQueue } = await import('../queue.js')
const { createEndpoints } = await import('../v5-endpoints.js')
const { createReleaseHandler, RELEASE_REASON_MAX_LENGTH } = await import('../v5-release.js')
const { createRefusalAudit, AUDIT_MAX_PER_WINDOW } = await import('../v5-audit.js')

const BUILD = JSON.parse(readPackage(join(here, '..', 'package.json'), 'utf8')).version
const CONV = '6b182e40-3f88-83ec-bd17-ebba2ff9f25b'
const CLIENT = 'client-a'
const EPOCH = 'e1'
const TOKEN = 'operator-secret-token-9f3c'
const LOG = 'v5-commands.ndjson'

// Byte-for-byte the production writer: probe/index.js append().
function productionAppend(dir) {
  return (file, entry) => {
    mkdirSync(dir, { recursive: true })
    appendFileSync(join(dir, file), JSON.stringify(entry) + '\n')
  }
}

function readRows(dir) {
  const text = readFileSync(join(dir, LOG), 'utf8')
  return text
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line))
}

async function harness(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-v52c1.1-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const append = productionAppend(dir)
  const queue = createQueue({ leaseMs: 60_000 })
  const endpoints = createEndpoints({ queue, version: BUILD, env: {}, config: { releaseToken: TOKEN, operator: 'ci-operator' } })
  const audit = createRefusalAudit({ append })
  const releaseHandler = createReleaseHandler({ endpoints, audit, append })
  const server = http.createServer((req, res) => {
    if (new URL(req.url, 'http://127.0.0.1').pathname.endsWith('/v5/release-channel')) return releaseHandler(req, res)
    res.writeHead(404).end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(
    () =>
      new Promise((resolve) => {
        server.close(resolve)
        // fetch() keeps its sockets alive; close them so teardown cannot hang.
        server.closeAllConnections()
      }),
  )
  return { dir, queue, endpoints, audit, server, base: `http://127.0.0.1:${server.address().port}` }
}

async function postJson(base, body, headers = {}) {
  const response = await fetch(base + '/plugins/dsh-chatgpt-bridge-probe/v5/release-channel', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
  return { status: response.status, body: await response.json() }
}

async function postRaw(base, raw, headers = {}) {
  const response = await fetch(base + '/plugins/dsh-chatgpt-bridge-probe/v5/release-channel', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: raw,
  })
  return { status: response.status, body: await response.json() }
}

function lockChannel(h) {
  h.queue.submit({ id: 'c1', conversationId: CONV, text: 'hi' })
  const claim = h.endpoints.next({ build: BUILD, clientId: CLIENT, epoch: EPOCH })
  assert.equal(claim.body.ok, true)
  h.endpoints.start({ commandId: 'c1', clientId: CLIENT, epoch: EPOCH })
  const unknown = h.queue.markSendUnknown({ commandId: 'c1', clientId: CLIENT, epoch: EPOCH, reason: 'outcome_unknown' })
  assert.equal(unknown.ok, true)
  assert.equal(h.queue.state().channel.locked, true)
}

test('F1 two hundred unauthenticated releases in one window persist at most thirty parseable NDJSON lines', async (t) => {
  const h = await harness(t)
  lockChannel(h)
  for (let index = 0; index < 200; index += 1) {
    const out = await postJson(h.base, { reason: 'nope' })
    assert.ok(out.status === 401 || out.status === 403)
  }
  const rows = readRows(h.dir)
  assert.equal(rows.length, AUDIT_MAX_PER_WINDOW)
  assert.equal(rows.filter((row) => row.event === 'channel-release-refused').length, AUDIT_MAX_PER_WINDOW)
  assert.ok(rows.every((row) => row.authorized === false))
  // Every line was independently parsed by readRows(), so this asserts the
  // file is real NDJSON rather than one pretty-printed JSON document.
  assert.ok(statSync(join(h.dir, LOG)).size > 0)
})

test('F2 the file never receives the raw reason, the Authorization header or the token', async (t) => {
  const h = await harness(t)
  lockChannel(h)
  const raw = `RAW-SECRET-REASON-${'x'.repeat(5000)}`
  const out = await postJson(h.base, { reason: raw, operator: 'attacker', code: 'FORGED' }, { authorization: 'Basic dXNlcjpwYXNz' })
  assert.ok(out.status === 401 || out.status === 403)
  const text = readFileSync(join(h.dir, LOG), 'utf8')
  assert.equal(text.includes('RAW-SECRET-REASON'), false)
  assert.equal(text.includes('dXNlcjpwYXNz'), false)
  assert.equal(text.includes('Basic '), false)
  assert.equal(text.includes(TOKEN), false)
  assert.equal(text.includes('authorization'), false)
  const [row] = readRows(h.dir)
  assert.deepEqual(Object.keys(row).sort(), ['at', 'authorized', 'code', 'commandIdFormat', 'commandIdPresent', 'event', 'hasClientId', 'hasEpoch'])
})

test('F3 a failed file write does not change the refusal status or crash the handler', async (t) => {
  const h = await harness(t)
  lockChannel(h)
  // Occupy the log path with a directory so appendFileSync() fails with EISDIR.
  mkdirSync(join(h.dir, LOG))
  const out = await postJson(h.base, { reason: 'write fails' })
  // V5.2-G3.1/D2: the audit failure is counted and swallowed, so the refusal
  // keeps its own status instead of turning into a 500.
  assert.ok(out.status === 401 || out.status === 403)
  assert.equal(out.body.ok, false)
  // The handler survived: a later request is still answered the same way.
  const again = await postJson(h.base, { reason: 'still fails' })
  assert.equal(again.status, out.status)
  assert.equal(again.body.ok, false)
})

test('F4 an authorised over-long reason is bounded in the file and in the queue state', async (t) => {
  const h = await harness(t)
  lockChannel(h)
  const huge = 'R'.repeat(100_000)
  const out = await postJson(h.base, { reason: huge }, { authorization: `Bearer ${TOKEN}` })
  assert.equal(out.status, 200)
  const rows = readRows(h.dir)
  const released = rows.find((row) => row.event === 'channel-released')
  assert.ok(released, 'channel-released row must exist')
  assert.equal(released.authorized, true)
  assert.ok(released.reason.length <= RELEASE_REASON_MAX_LENGTH)
  assert.ok(released.reason.length > 0)
  // The queue keeps its own audit of the release reason; it must be bounded too.
  const state = h.queue.state()
  const entry = state.audit.find((item) => item.type === 'channel-released')
  assert.ok(entry, 'queue audit must record the release')
  assert.ok(String(entry.releasedReason).length <= RELEASE_REASON_MAX_LENGTH)
  assert.equal(h.queue.state().channel.locked, false)
})

test('F5 an empty reason keeps the channel locked and writes no release row', async (t) => {
  const h = await harness(t)
  lockChannel(h)
  const out = await postJson(h.base, { reason: '   ' }, { authorization: `Bearer ${TOKEN}` })
  assert.equal(out.status, 409)
  assert.equal(out.body.code, 'RELEASE_REASON_REQUIRED')
  assert.equal(h.queue.state().channel.locked, true)
  const rows = readRows(h.dir)
  assert.equal(rows.filter((row) => row.event === 'channel-released').length, 0)
})

test('F6 a normal authorised release lands as one parseable row with its reason', async (t) => {
  const h = await harness(t)
  lockChannel(h)
  const out = await postJson(h.base, { reason: 'operator noted: maintenance window' }, { authorization: `Bearer ${TOKEN}` })
  assert.equal(out.status, 200)
  const rows = readRows(h.dir)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].event, 'channel-released')
  assert.equal(rows[0].reason, 'operator noted: maintenance window')
  assert.equal(rows[0].authorized, true)
})

test('F7 malformed JSON is refused with 400 and writes nothing', async (t) => {
  const h = await harness(t)
  lockChannel(h)
  const out = await postRaw(h.base, '{"reason": ')
  assert.equal(out.status, 400)
  assert.equal(out.body.error, 'BAD_JSON')
  assert.equal(h.queue.state().channel.locked, true)
  assert.equal(existsSync(join(h.dir, LOG)) ? readRows(h.dir).length : 0, 0)
})


// V5.1.2 protocol-closure tests.
//
// Unlike the V5.1.1 unit tests, these drive the *real* client module
// (probe/client.js, loaded the same way the browser loads it) against the *real*
// Host dispatch (probe/v5-endpoints.js over probe/queue.js) through a real HTTP
// server. Only the network address is injected; neither side is a mock.
//
// Coverage maps to the V5.1.2 acceptance spec:
//   B. Host + Client identity integration
//   C. finish() identity-before-idempotency ordering
//   D. release-channel operator authorisation
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import http from 'node:http'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const clientSource = readFileSync(join(here, '..', 'client.js'), 'utf8')
const { createQueue } = await import('../queue.js')
const { createEndpoints } = await import('../v5-endpoints.js')
const { createResultHandler } = await import('../v5-http.js')
const { createRefusalAudit } = await import('../v5-audit.js')

const BUILD = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8')).version
const TOKEN = 'v512-test-token-0123456789abcdef'
const CONV = '6b182e40-3f88-83ec-bd17-ebba2ff9f25b'

function harness({ releaseToken = TOKEN, env = {} } = {}) {
  const queue = createQueue({ leaseMs: 60_000 })
  const endpoints = createEndpoints({ queue, version: BUILD, env, config: releaseToken ? { releaseToken, operator: 'ci-operator' } : {} })
  // The result route is the production handler (probe/v5-http.js), the same one
  // index.js serves; only the queue-side call is wired in here.
  const resultHandler = createResultHandler({
    endpoints: {
      finish: (input) => endpoints.finish(input),
      authorizeResult: (input) => endpoints.authorizeResult(input),
    },
    append: () => {},
    results: [],
    seenReplies: new Map(),
    audit: createRefusalAudit({ append: () => {} }),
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
        return send(
          endpoints.next({
            build: url.searchParams.get('build') ?? '',
            clientId: url.searchParams.get('clientId'),
            epoch: url.searchParams.get('epoch'),
          }),
        )
      }
      if (url.pathname.endsWith('/v5/start')) return send(endpoints.start(body))
      if (url.pathname.endsWith('/v5/renew')) return send(endpoints.renew(body))
      if (url.pathname.endsWith('/v5/release-channel')) return send(endpoints.release({ authorization: req.headers.authorization ?? null, body }))
      res.writeHead(404).end()
    })
  })
  return { queue, endpoints, server }
}

function clientAgainst(server) {
  const { port } = server.address()
  const base = `http://127.0.0.1:${port}`
  let captured = null
  const sandbox = {
    window: { __ModuleLoader__: { load(config) { captured = config } } },
    // The client bundle only needs these globals at import time (the protocol
    // path exercised here never touches the DOM).
    document: { querySelectorAll: () => [], querySelector: () => null, createElement: () => ({}) },
    location: { href: base + '/' },
    fetch: (path, options) => fetch(base + path, options),
    setTimeout,
    clearTimeout,
    console,
    URL,
    Date,
    Math,
    JSON,
  }
  sandbox.globalThis = sandbox
  vm.runInNewContext(clientSource, sandbox, { filename: 'probe/client.js' })
  assert.ok(captured, 'client bundle must register with __ModuleLoader__')
  return captured.factory()
}

function submitted(queue, id = 'c1') {
  assert.equal(queue.submit({ id, conversationId: CONV, text: 'hi' }).ok, true)
}

// ---------- B. Host + Client identity integration ----------

test('B1 integration: real client claims, starts, renews and completes', async () => {
  const h = harness()
  await new Promise((resolve) => h.server.listen(0, '127.0.0.1', resolve))
  try {
    submitted(h.queue)
    const mod = clientAgainst(h.server)
    const v5 = mod.__v5
    const claim = await v5.claimNext()
    assert.ok(claim.command, 'client must receive the pending command')
    assert.equal(claim.identity.clientId, v5.CLIENT_ID)
    assert.equal(claim.identity.commandId, 'c1')
    assert.equal((await v5.postStart()).body.ok, true)
    assert.equal((await v5.postRenew()).body.ok, true)
    const done = await v5.postFinish({ status: 'completed', payload: { text: 'ok' } })
    assert.equal(done.body.ok, true)
    assert.equal(h.queue.state().commands[0].status, 'completed')
    assert.equal(v5.currentIdentity(), null, 'identity is cleared once terminal')
  } finally {
    h.server.close()
  }
})

test('B2 integration: missing client identity is refused by the Host', async () => {
  const h = harness()
  const out = h.endpoints.next({ build: BUILD, clientId: undefined, epoch: 'e1' })
  assert.equal(out.status, 400)
  assert.equal(out.body.code, 'CLIENT_ID_INVALID')
})

test('B3 integration: malformed client identity is refused', async () => {
  const h = harness()
  const out = h.endpoints.next({ build: BUILD, clientId: 'bad id!', epoch: 'e1' })
  assert.equal(out.status, 400)
  assert.equal(out.body.code, 'CLIENT_ID_INVALID')
  assert.equal(h.endpoints.next({ build: BUILD, clientId: 'client-a', epoch: 'nope nope' }).body.code, 'EPOCH_INVALID')
})

test('B4 integration: another clientId cannot start the claimed command', async () => {
  const h = harness()
  submitted(h.queue)
  h.endpoints.next({ build: BUILD, clientId: 'client-a', epoch: 'e1' })
  const out = h.endpoints.start({ commandId: 'c1', clientId: 'client-b', epoch: 'e1' })
  assert.equal(out.body.code, 'STALE_EXECUTOR')
})

test('B5 integration: another epoch cannot start the claimed command', async () => {
  const h = harness()
  submitted(h.queue)
  h.endpoints.next({ build: BUILD, clientId: 'client-a', epoch: 'e1' })
  const out = h.endpoints.start({ commandId: 'c1', clientId: 'client-a', epoch: 'e2' })
  assert.equal(out.body.code, 'EPOCH_MISMATCH')
})

test('B6 integration: old-epoch late result is rejected after completion', async () => {
  const h = harness()
  submitted(h.queue)
  h.endpoints.next({ build: BUILD, clientId: 'client-a', epoch: 'e1' })
  h.endpoints.start({ commandId: 'c1', clientId: 'client-a', epoch: 'e1' })
  assert.equal(h.endpoints.finish({ commandId: 'c1', clientId: 'client-a', epoch: 'e1', status: 'completed', payload: { text: 'ok' } }).body.ok, true)
  // Same payload, same terminal status, but from a newer epoch: identity wins.
  const late = h.endpoints.finish({ commandId: 'c1', clientId: 'client-a', epoch: 'e2', status: 'completed', payload: { text: 'ok' } })
  assert.equal(late.body.code, 'EPOCH_MISMATCH')
})

test('B7 integration: a restarted client cannot continue the old claim', async () => {
  const h = harness()
  await new Promise((resolve) => h.server.listen(0, '127.0.0.1', resolve))
  try {
    submitted(h.queue)
    const first = clientAgainst(h.server)
    await first.__v5.claimNext()
    await first.__v5.postStart()
    const restarted = clientAgainst(h.server)
    assert.notEqual(restarted.__v5.CLIENT_ID, first.__v5.CLIENT_ID)
    // The new client cannot adopt a command claimed by the old identity.
    const poll = await restarted.__v5.claimNext()
    assert.equal(poll.code, 'BUSY')
    // Nor can it forge the old identity: its own clientId is rejected.
    const stolen = h.endpoints.finish({ commandId: 'c1', clientId: restarted.__v5.CLIENT_ID, epoch: 'e1', status: 'completed' })
    assert.equal(stolen.body.code, 'STALE_EXECUTOR')
  } finally {
    h.server.close()
  }
})

test('B8 integration: duplicate claim of one command is refused (BUSY)', async () => {
  const h = harness()
  submitted(h.queue)
  assert.equal(h.endpoints.next({ build: BUILD, clientId: 'client-a', epoch: 'e1' }).body.command.id, 'c1')
  const again = h.endpoints.next({ build: BUILD, clientId: 'client-b', epoch: 'e2' })
  assert.equal(again.body.command, null)
  assert.equal(again.body.code, 'BUSY')
})

test('B9 integration: start before claim is refused', async () => {
  const h = harness()
  submitted(h.queue)
  assert.equal(h.endpoints.start({ commandId: 'c1', clientId: 'client-a', epoch: 'e1' }).body.code, 'NOT_CLAIMED')
})

test('B10 integration: finish before claim is refused', async () => {
  const h = harness()
  submitted(h.queue)
  assert.equal(h.endpoints.finish({ commandId: 'c1', clientId: 'client-a', epoch: 'e1', status: 'completed' }).body.code, 'NOT_CLAIMED')
})

test('B11 integration: a claim that never sends can still converge to a terminal state', async () => {
  // Snapshot commands never touch the page, but they hold the claim while they
  // run: if they did not finish, the lease would expire and lock the channel.
  const h = harness()
  await new Promise((resolve) => h.server.listen(0, '127.0.0.1', resolve))
  try {
    submitted(h.queue)
    const v5 = clientAgainst(h.server).__v5
    const claim = await v5.claimNext()
    assert.equal(claim.command.id, 'c1')
    const done = await v5.postFinish({ status: 'completed', payload: { step: 'snapshot' } })
    assert.equal(done.body.ok, true)
    assert.equal(h.queue.state().commands[0].status, 'completed')
    assert.equal(h.queue.state().channel.locked, false)
  } finally {
    h.server.close()
  }
})

// ---------- C. finish(): identity before terminal idempotency ----------

function completed() {
  const h = harness()
  submitted(h.queue)
  h.endpoints.next({ build: BUILD, clientId: 'client-a', epoch: 'e1' })
  h.endpoints.start({ commandId: 'c1', clientId: 'client-a', epoch: 'e1' })
  h.endpoints.finish({ commandId: 'c1', clientId: 'client-a', epoch: 'e1', status: 'completed', payload: { text: 'ok' } })
  return h
}

test('C1 finish: same identity + same terminal payload is idempotent', () => {
  const h = completed()
  const out = h.endpoints.finish({ commandId: 'c1', clientId: 'client-a', epoch: 'e1', status: 'completed', payload: { text: 'ok' } })
  assert.equal(out.body.ok, true)
  assert.equal(out.body.duplicate, true)
})

test('C2 finish: wrong clientId replaying the same terminal payload is refused', () => {
  const h = completed()
  const out = h.endpoints.finish({ commandId: 'c1', clientId: 'client-b', epoch: 'e1', status: 'completed', payload: { text: 'ok' } })
  assert.equal(out.body.ok, false)
  assert.equal(out.body.code, 'STALE_EXECUTOR')
})

test('C3 finish: wrong epoch replaying the same terminal payload is refused', () => {
  const h = completed()
  const out = h.endpoints.finish({ commandId: 'c1', clientId: 'client-a', epoch: 'e9', status: 'completed', payload: { text: 'ok' } })
  assert.equal(out.body.ok, false)
  assert.equal(out.body.code, 'EPOCH_MISMATCH')
})

test('C4 finish: same identity + different payload is refused', () => {
  const h = completed()
  const out = h.endpoints.finish({ commandId: 'c1', clientId: 'client-a', epoch: 'e1', status: 'completed', payload: { text: 'other' } })
  assert.equal(out.body.code, 'ALREADY_TERMINAL')
})

test('C5 finish: same identity + different terminal status is refused', () => {
  const h = completed()
  const out = h.endpoints.finish({ commandId: 'c1', clientId: 'client-a', epoch: 'e1', status: 'failed', payload: { text: 'ok' } })
  assert.equal(out.body.code, 'ALREADY_TERMINAL')
})

test('C6 finish: unclaimed command reports NOT_CLAIMED even for a terminal-looking payload', () => {
  const h = harness()
  submitted(h.queue)
  const out = h.endpoints.finish({ commandId: 'c1', clientId: 'client-a', epoch: 'e1', status: 'completed' })
  assert.equal(out.body.code, 'NOT_CLAIMED')
})

// ---------- D. release-channel operator authorisation ----------

function locked() {
  const h = harness()
  submitted(h.queue)
  h.endpoints.next({ build: BUILD, clientId: 'client-a', epoch: 'e1' })
  h.endpoints.start({ commandId: 'c1', clientId: 'client-a', epoch: 'e1' })
  const out = h.queue.markSendUnknown({ commandId: 'c1', clientId: 'client-a', epoch: 'e1', reason: 'test-lock' })
  assert.equal(out.ok, true)
  return h
}

test('D1 release: not configured -> disabled, channel stays locked', () => {
  const h = locked()
  // Same queue, but a Host configured without a release token (default off).
  const disabled = createEndpoints({ queue: h.queue, version: BUILD, env: {}, config: {} })
  const out = disabled.release({ authorization: `Bearer ${TOKEN}`, body: { reason: 'why' } })
  assert.equal(out.status, 403)
  assert.equal(out.body.code, 'RELEASE_DISABLED')
  assert.equal(h.queue.state().channel.locked, true)
})

test('D2 release: configured but no Authorization header -> 401', () => {
  const h = locked()
  const out = h.endpoints.release({ authorization: null, body: { reason: 'why' } })
  assert.equal(out.status, 401)
  assert.equal(out.body.code, 'RELEASE_TOKEN_REQUIRED')
  assert.equal(h.queue.state().channel.locked, true)
})

test('D3 release: wrong token -> 401 and no state change', () => {
  const h = locked()
  const out = h.endpoints.release({ authorization: 'Bearer wrong-token-0123456789abcdef', body: { reason: 'why' } })
  assert.equal(out.status, 401)
  assert.equal(out.body.code, 'RELEASE_TOKEN_INVALID')
  assert.equal(h.queue.state().channel.locked, true)
})

test('D4 release: right token but empty reason -> 409', () => {
  const h = locked()
  const out = h.endpoints.release({ authorization: `Bearer ${TOKEN}`, body: { reason: '   ' } })
  assert.equal(out.status, 409)
  assert.equal(out.body.code, 'RELEASE_REASON_REQUIRED')
  assert.equal(h.queue.state().channel.locked, true)
})

test('D5 release: right token + reason -> unlocked with audit, no secret', () => {
  const h = locked()
  const out = h.endpoints.release({ authorization: `Bearer ${TOKEN}`, body: { reason: 'manual audit done' } })
  assert.equal(out.status, 200)
  assert.equal(out.body.ok, true)
  assert.equal(h.queue.state().channel.locked, false)
  const audit = h.queue.state().audit.filter((entry) => entry.type === 'channel-released')
  assert.equal(audit.length, 1)
  assert.equal(audit[0].releasedReason, 'manual audit done')
  assert.equal(audit[0].operator, 'ci-operator')
  assert.equal(audit[0].authorizedBy, 'bearer-token')
  assert.equal(JSON.stringify(h.queue.state()).includes(TOKEN), false, 'state must never contain the token')
})

test('D6 release: unauthorised request never changes the channel', () => {
  const h = locked()
  h.endpoints.release({ authorization: 'Bearer nope', body: { reason: 'x' } })
  h.endpoints.release({ authorization: null, body: { reason: 'x' } })
  assert.equal(h.queue.state().channel.locked, true)
  assert.equal(h.queue.state().audit.filter((entry) => entry.type === 'channel-released').length, 0)
})

test('D7 release: state view exposes only whether the token is configured', () => {
  const h = locked()
  const view = h.endpoints.state()
  assert.equal(view.release.enabled, true)
  assert.equal(view.release.operator, 'ci-operator')
  assert.equal(JSON.stringify(view).includes(TOKEN), false)
})

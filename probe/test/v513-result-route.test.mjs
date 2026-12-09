// V5.1.3 result-route consistency tests.
//
// Two defects are pinned here:
//   * the Host answered a refused finish with HTTP 200 + outer `ok:true`, so
//     callers could not tell "request handled" from "queue accepted";
//   * the client then cleared its executor identity on that outer `ok`, i.e.
//     after a refusal it forgot which claim it still owned.
//
// A. Host route: the *production* `createResultHandler` from probe/v5-http.js
//    (the function index.js serves) over a real HTTP server, backed by the real
//    endpoints/queue. No response shape is re-implemented in the test.
// B. Client: the real probe/client.js loaded the way the browser loads it, with
//    only the network address injected. Identity clearing is observed through
//    `__v5.currentIdentity()`.
// C. Full protocol: real client -> real HTTP route -> real endpoint -> real
//    queue, including the original-defect regression.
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
const CONV = '6b182e40-3f88-83ec-bd17-ebba2ff9f25b'
const CLIENT = 'client-a'
const EPOCH = 'e1'

async function harness({ leaseMs = 60_000 } = {}) {
  const queue = createQueue({ leaseMs })
  const endpoints = createEndpoints({ queue, version: BUILD, env: {}, config: {} })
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
        return send(endpoints.next({ build: url.searchParams.get('build') ?? '', clientId: url.searchParams.get('clientId'), epoch: url.searchParams.get('epoch') }))
      }
      if (url.pathname.endsWith('/v5/start')) return send(endpoints.start(body))
      if (url.pathname.endsWith('/v5/renew')) return send(endpoints.renew(body))
      res.writeHead(404).end()
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  return { queue, endpoints, server, base }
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

function loadClient({ base = null, fetchImpl = null, timeoutMs = null } = {}) {
  let captured = null
  const sandbox = {
    window: { __ModuleLoader__: { load(config) { captured = config } } },
    document: { querySelectorAll: () => [], querySelector: () => null, createElement: () => ({}) },
    location: { href: (base ?? 'http://127.0.0.1:1') + '/' },
    fetch: fetchImpl ?? ((path, options) => fetch(base + path, options)),
    setTimeout,
    clearTimeout,
    console,
    URL,
    Date,
    Math,
    JSON,
    AbortController,
  }
  if (timeoutMs !== null) sandbox.__webcodeIdentityTimeoutMs = timeoutMs
  sandbox.globalThis = sandbox
  vm.runInNewContext(clientSource, sandbox, { filename: 'probe/client.js' })
  assert.ok(captured, 'client bundle must register with __ModuleLoader__')
  return captured.factory()
}

// A fake Host used to replay a *different* answer shape than the current one
// (older build, refusal, transport failure). It still performs a real claim so
// the client adopts a real identity before posting the result.
async function fakeHost({ result }) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
      if (url.pathname.endsWith('/v5/next')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            ok: true,
            command: {
              id: 'c1',
              conversationId: CONV,
              text: 'hi',
              timeoutMs: 60_000,
              claimedBy: { clientId: url.searchParams.get('clientId'), epoch: url.searchParams.get('epoch') },
            },
          }),
        )
        return
      }
      if (url.pathname.endsWith('/v5/start') || url.pathname.endsWith('/v5/renew')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }
      return result(res, body)
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { server, base: `http://127.0.0.1:${server.address().port}` }
}

function claimFor(h, { clientId = CLIENT, epoch = EPOCH } = {}) {
  const out = h.endpoints.next({ build: BUILD, clientId, epoch })
  assert.equal(out.body.ok, true, 'claim must succeed')
  return out.body.command
}

// ---------- A. Host result route over HTTP ----------

test('A1 route: accepted completed is 200 + accepted + queue.ok', async () => {
  const h = await harness()
  try {
    h.queue.submit({ id: 'c1', conversationId: CONV, text: 'hi' })
    claimFor(h)
    h.endpoints.start({ commandId: 'c1', clientId: CLIENT, epoch: EPOCH })
    const out = await postJson(h.base, '/plugins/dsh-chatgpt-bridge-probe/v5/result', {
      commandId: 'c1',
      requestId: 'c1',
      clientId: CLIENT,
      epoch: EPOCH,
      status: 'completed',
      assistantMessageId: 'a1',
      markdown: 'ok',
    })
    assert.equal(out.status, 200)
    assert.equal(out.body.ok, true)
    assert.equal(out.body.accepted, true)
    assert.equal(out.body.queue.ok, true)
    assert.equal(out.body.queue.status, 'completed')
    assert.equal(h.queue.state().commands[0].status, 'completed')
  } finally {
    h.server.close()
  }
})

test('A2 route: accepted failed keeps the specific terminal status', async () => {
  const h = await harness()
  try {
    h.queue.submit({ id: 'c1', conversationId: CONV, text: 'hi' })
    claimFor(h)
    h.endpoints.start({ commandId: 'c1', clientId: CLIENT, epoch: EPOCH })
    const out = await postJson(h.base, '/plugins/dsh-chatgpt-bridge-probe/v5/result', {
      commandId: 'c1', requestId: 'c1', clientId: CLIENT, epoch: EPOCH, status: 'failed', error: 'boom', failureMode: 'definite',
    })
    assert.equal(out.status, 200)
    assert.equal(out.body.accepted, true)
    assert.equal(h.queue.state().commands[0].status, 'failed')
  } finally {
    h.server.close()
  }
})

test('A3 route: wrong clientId is a refusal, not a 200', async () => {
  const h = await harness()
  try {
    h.queue.submit({ id: 'c1', conversationId: CONV, text: 'hi' })
    claimFor(h)
    h.endpoints.start({ commandId: 'c1', clientId: CLIENT, epoch: EPOCH })
    const out = await postJson(h.base, '/plugins/dsh-chatgpt-bridge-probe/v5/result', {
      commandId: 'c1', requestId: 'c1', clientId: 'client-b', epoch: EPOCH, status: 'completed',
    })
    assert.notEqual(out.status, 200)
    assert.equal(out.status, 409)
    assert.equal(out.body.ok, false)
    assert.equal(out.body.accepted, false)
    assert.equal(out.body.queue.ok, false)
    assert.equal(out.body.queue.code, 'STALE_EXECUTOR')
    assert.equal(h.queue.state().commands[0].status, 'sending')
  } finally {
    h.server.close()
  }
})

test('A4 route: wrong epoch is a refusal', async () => {
  const h = await harness()
  try {
    h.queue.submit({ id: 'c1', conversationId: CONV, text: 'hi' })
    claimFor(h)
    h.endpoints.start({ commandId: 'c1', clientId: CLIENT, epoch: EPOCH })
    const out = await postJson(h.base, '/plugins/dsh-chatgpt-bridge-probe/v5/result', {
      commandId: 'c1', requestId: 'c1', clientId: CLIENT, epoch: 'e2', status: 'completed',
    })
    assert.equal(out.status, 409)
    assert.equal(out.body.queue.code, 'EPOCH_MISMATCH')
  } finally {
    h.server.close()
  }
})

test('A5 route: expired lease is refused with LEASE_EXPIRED', async () => {
  const h = await harness({ leaseMs: 15 })
  try {
    h.queue.submit({ id: 'c1', conversationId: CONV, text: 'hi' })
    claimFor(h)
    h.endpoints.start({ commandId: 'c1', clientId: CLIENT, epoch: EPOCH })
    await new Promise((resolve) => setTimeout(resolve, 60))
    const out = await postJson(h.base, '/plugins/dsh-chatgpt-bridge-probe/v5/result', {
      commandId: 'c1', requestId: 'c1', clientId: CLIENT, epoch: EPOCH, status: 'completed',
    })
    assert.equal(out.status, 409)
    assert.equal(out.body.queue.code, 'LEASE_EXPIRED')
    h.queue.sweep()
    assert.equal(h.queue.state().commands[0].status, 'outcome_unknown')
    assert.equal(h.queue.state().channel.locked, true)
  } finally {
    h.server.close()
  }
})

test('A6 route: invalid status is refused', async () => {
  const h = await harness()
  try {
    h.queue.submit({ id: 'c1', conversationId: CONV, text: 'hi' })
    claimFor(h)
    h.endpoints.start({ commandId: 'c1', clientId: CLIENT, epoch: EPOCH })
    const out = await postJson(h.base, '/plugins/dsh-chatgpt-bridge-probe/v5/result', {
      commandId: 'c1', requestId: 'c1', clientId: CLIENT, epoch: EPOCH, status: 'bogus',
    })
    assert.equal(out.status, 409)
    assert.equal(out.body.queue.code, 'INVALID_STATUS')
  } finally {
    h.server.close()
  }
})

test('A7 route: identical terminal replay is an idempotent acceptance', async () => {
  const h = await harness()
  try {
    h.queue.submit({ id: 'c1', conversationId: CONV, text: 'hi' })
    claimFor(h)
    h.endpoints.start({ commandId: 'c1', clientId: CLIENT, epoch: EPOCH })
    const body = { commandId: 'c1', requestId: 'c1', clientId: CLIENT, epoch: EPOCH, status: 'completed', markdown: 'same' }
    const first = await postJson(h.base, '/plugins/dsh-chatgpt-bridge-probe/v5/result', body)
    const second = await postJson(h.base, '/plugins/dsh-chatgpt-bridge-probe/v5/result', body)
    assert.equal(first.status, 200)
    assert.equal(second.status, 200)
    assert.equal(second.body.accepted, true)
    assert.equal(second.body.queue.ok, true)
    assert.equal(second.body.queue.duplicate, true)
  } finally {
    h.server.close()
  }
})

test('A8 route: different payload for a terminal command is refused', async () => {
  const h = await harness()
  try {
    h.queue.submit({ id: 'c1', conversationId: CONV, text: 'hi' })
    claimFor(h)
    h.endpoints.start({ commandId: 'c1', clientId: CLIENT, epoch: EPOCH })
    await postJson(h.base, '/plugins/dsh-chatgpt-bridge-probe/v5/result', {
      commandId: 'c1', requestId: 'c1', clientId: CLIENT, epoch: EPOCH, status: 'completed', markdown: 'one',
    })
    const out = await postJson(h.base, '/plugins/dsh-chatgpt-bridge-probe/v5/result', {
      commandId: 'c1', requestId: 'c1', clientId: CLIENT, epoch: EPOCH, status: 'completed', markdown: 'two',
    })
    assert.equal(out.status, 409)
    assert.equal(out.body.accepted, false)
    assert.equal(out.body.queue.code, 'ALREADY_TERMINAL')
  } finally {
    h.server.close()
  }
})

test('A9 route: response structure is stable across accept and refuse', async () => {
  const h = await harness()
  try {
    h.queue.submit({ id: 'c1', conversationId: CONV, text: 'hi' })
    claimFor(h)
    const refused = await postJson(h.base, '/plugins/dsh-chatgpt-bridge-probe/v5/result', {
      commandId: 'c1', requestId: 'c1', clientId: CLIENT, epoch: EPOCH, status: 'completed',
    })
    for (const key of ['ok', 'accepted', 'queue']) assert.ok(key in refused.body, 'refusal must carry ' + key)
    assert.equal(typeof refused.body.ok, 'boolean')
    assert.equal(typeof refused.body.accepted, 'boolean')
    assert.equal(typeof refused.body.queue.ok, 'boolean')
  } finally {
    h.server.close()
  }
})

test('A10 route: an authorized non-terminal report is recorded but not accepted', async () => {
  const h = await harness()
  try {
    // V5.2-B: non-terminal reports now pass the same executor gate as terminal
    // ones, so the fixture claims the command first.
    h.queue.submit({ id: 'c1', conversationId: CONV, text: 'hi' })
    claimFor(h)
    h.endpoints.start({ commandId: 'c1', clientId: CLIENT, epoch: EPOCH })
    const out = await postJson(h.base, '/plugins/dsh-chatgpt-bridge-probe/v5/result', {
      commandId: 'c1', clientId: CLIENT, epoch: EPOCH, phase: 'V4', requestId: 'r1', assistantMessageId: 'a1', markdown: 'x',
    })
    assert.equal(out.status, 200)
    assert.equal(out.body.ok, true)
    assert.equal(out.body.accepted, false)
    assert.equal(out.body.recorded, true)
    assert.equal(out.body.queue, null)
  } finally {
    h.server.close()
  }
})

// ---------- B. Client identity clearing ----------

function clientWith(h) {
  const client = loadClient({ base: h.base })
  return client.__v5
}

async function claimedClient(h) {
  h.queue.submit({ id: 'c1', conversationId: CONV, text: 'hi' })
  const v5 = clientWith(h)
  const claim = await v5.claimNext()
  assert.equal(claim.command.id, 'c1')
  return v5
}

test('B1 client: accepted terminal clears the identity', async () => {
  const h = await harness()
  try {
    const v5 = await claimedClient(h)
    await v5.postStart()
    const out = await v5.postFinish({ status: 'completed', markdown: 'ok' })
    assert.equal(out.accepted, true)
    assert.equal(v5.currentIdentity(), null)
  } finally {
    h.server.close()
  }
})

test('B2 client: HTTP 200 with queue.ok=false does not clear', async () => {
  const s = await fakeHost({
    result: (res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, duplicate: 'none', queue: { ok: false, code: 'LEASE_EXPIRED' } }))
    },
  })
  try {
    const v5 = loadClient({ base: s.base }).__v5
    assert.equal((await v5.claimNext()).command.id, 'c1')
    const out = await v5.postFinish({ status: 'completed' })
    assert.equal(out.accepted, false)
    assert.equal(v5.currentIdentity()?.commandId, 'c1')
  } finally {
    s.server.close()
  }
})

test('B3 client: outer ok:true without accepted does not clear', async () => {
  const s = await fakeHost({
    result: (res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, duplicate: 'none', queue: { ok: true } }))
    },
  })
  try {
    const v5 = loadClient({ base: s.base }).__v5
    assert.equal((await v5.claimNext()).command.id, 'c1')
    const out = await v5.postFinish({ status: 'completed' })
    assert.equal(out.accepted, false)
    assert.equal(v5.currentIdentity()?.commandId, 'c1')
  } finally {
    s.server.close()
  }
})

test('B4 client: 409 refusal keeps the identity', async () => {
  const s = await fakeHost({
    result: (res) => {
      res.writeHead(409, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: 'QUEUE_REJECTED', accepted: false, duplicate: 'none', queue: { ok: false, code: 'STALE_EXECUTOR' } }))
    },
  })
  try {
    const v5 = loadClient({ base: s.base }).__v5
    assert.equal((await v5.claimNext()).command.id, 'c1')
    const out = await v5.postFinish({ status: 'completed' })
    assert.equal(out.status, 409)
    assert.equal(out.accepted, false)
    assert.equal(v5.currentIdentity()?.commandId, 'c1')
  } finally {
    s.server.close()
  }
})

test('B5 client: network error keeps the identity', async () => {
  const s = await fakeHost({ result: (res) => res.destroy() })
  try {
    const v5 = loadClient({ base: s.base }).__v5
    assert.equal((await v5.claimNext()).command.id, 'c1')
    const out = await v5.postFinish({ status: 'completed' })
    assert.equal(out.status, 0)
    assert.equal(out.body.code, 'TRANSPORT_ERROR')
    assert.equal(v5.currentIdentity()?.commandId, 'c1')
  } finally {
    s.server.close()
  }
})

test('B6 client: timeout keeps the identity', async () => {
  const s = await fakeHost({ result: () => {} })
  try {
    const v5 = loadClient({ base: s.base, timeoutMs: 30 }).__v5
    assert.equal((await v5.claimNext()).command.id, 'c1')
    const started = Date.now()
    const out = await v5.postFinish({ status: 'completed' })
    assert.equal(out.status, 0)
    assert.equal(out.body.code, 'TIMEOUT')
    assert.ok(Date.now() - started < 2000)
    assert.equal(v5.currentIdentity()?.commandId, 'c1')
  } finally {
    s.server.close()
  }
})

test('B7 client: malformed response keeps the identity', async () => {
  const s = await fakeHost({
    result: (res) => {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('not json')
    },
  })
  try {
    const v5 = loadClient({ base: s.base }).__v5
    assert.equal((await v5.claimNext()).command.id, 'c1')
    const out = await v5.postFinish({ status: 'completed' })
    assert.equal(out.body, null)
    assert.equal(out.accepted, false)
    assert.equal(v5.currentIdentity()?.commandId, 'c1')
  } finally {
    s.server.close()
  }
})

test('B9 client: idempotent acceptance clears the retired command only', async () => {
  const s = await fakeHost({
    result: (res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, accepted: true, duplicate: 'same-request', queue: { ok: true, duplicate: true } }))
    },
  })
  try {
    const v5 = loadClient({ base: s.base }).__v5
    assert.equal((await v5.claimNext()).command.id, 'c1')
    const out = await v5.postFinish({ status: 'completed' })
    assert.equal(out.accepted, true)
    assert.equal(v5.currentIdentity(), null)
  } finally {
    s.server.close()
  }
})

test('B8 client: identity scoping only clears the retired command', () => {
  const core = loadClient({ base: 'http://127.0.0.1:1' }).__core
  assert.equal(core.clearsIdentity({ commandId: 'c1' }, 'c1'), true)
  assert.equal(core.clearsIdentity({ commandId: 'c1' }, 'c2'), false)
  assert.equal(core.clearsIdentity({ commandId: 'c1' }, undefined), false)
  assert.equal(core.clearsIdentity(null, 'c1'), false)
  assert.equal(core.finishAccepted({ status: 200, body: { ok: true, accepted: true, queue: { ok: true } } }), true)
  assert.equal(core.finishAccepted({ status: 200, body: { ok: true, queue: { ok: false, code: 'X' } } }), false)
  assert.equal(core.finishAccepted({ status: 200, body: { ok: true } }), false)
  assert.equal(core.finishAccepted({ status: 409, body: { ok: true, accepted: true, queue: { ok: true } } }), false)
  assert.equal(core.finishAccepted({ status: 0, body: { ok: false } }), false)
})

// ---------- C. Full protocol + original-defect regression ----------

test('C1 regression: refused finish over real HTTP keeps the client identity', async () => {
  const h = await harness({ leaseMs: 10 })
  try {
    const v5 = await claimedClient(h)
    await v5.postStart()
    await new Promise((resolve) => setTimeout(resolve, 60))
    const out = await v5.postFinish({ status: 'completed', markdown: 'late' })
    assert.equal(out.status, 409)
    assert.equal(out.accepted, false)
    assert.equal(out.body.queue.code, 'LEASE_EXPIRED')
    const kept = v5.currentIdentity()
    assert.ok(kept, 'identity must survive a refused finish')
    assert.equal(kept.commandId, 'c1')
    h.queue.sweep()
    assert.equal(h.queue.state().commands[0].status, 'outcome_unknown')
  } finally {
    h.server.close()
  }
})

test('C2 full protocol: claim -> start -> renew -> finish(accepted) -> identity retired', async () => {
  const h = await harness()
  try {
    h.queue.submit({ id: 'c1', conversationId: CONV, text: 'hi' })
    const v5 = loadClient({ base: h.base }).__v5
    const claim = await v5.claimNext()
    assert.equal(claim.command.id, 'c1')
    assert.equal((await v5.postStart()).body.ok, true)
    assert.equal((await v5.postRenew()).body.ok, true)
    const out = await v5.postFinish({ status: 'completed', markdown: 'ok', assistantMessageId: 'a1' })
    assert.equal(out.status, 200)
    assert.equal(out.body.queue.ok, true)
    assert.equal(v5.currentIdentity(), null)
    assert.equal(h.queue.state().commands[0].status, 'completed')
  } finally {
    h.server.close()
  }
})

test('C3 full protocol: second request completes independently', async () => {
  const h = await harness()
  try {
    h.queue.submit({ id: 'c1', conversationId: CONV, text: 'one' })
    const v5 = loadClient({ base: h.base }).__v5
    await v5.claimNext()
    await v5.postStart()
    await v5.postFinish({ status: 'completed', markdown: 'one' })
    h.queue.submit({ id: 'c2', conversationId: CONV, text: 'two' })
    const claim = await v5.claimNext()
    assert.equal(claim.command.id, 'c2')
    await v5.postStart()
    const out = await v5.postFinish({ status: 'failed', error: 'two', failureMode: 'definite' })
    assert.equal(out.accepted, true)
    assert.equal(v5.currentIdentity(), null)
    const state = h.queue.state()
    assert.equal(state.commands.find((c) => c.id === 'c1').status, 'completed')
    assert.equal(state.commands.find((c) => c.id === 'c2').status, 'failed')
  } finally {
    h.server.close()
  }
})

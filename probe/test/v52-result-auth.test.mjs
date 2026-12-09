// V5.2-B: the result route must prove executor identity before it touches
// dedupe state, the in-memory results or v5-results.ndjson.
//
// Every test here drives the production createResultHandler() over a real HTTP
// server and the production createQueue()/createEndpoints(); nothing is mocked
// except the append sink and the two in-memory collections the route owns.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const { createQueue } = await import('../queue.js')
const { createEndpoints } = await import('../v5-endpoints.js')
const { createResultHandler } = await import('../v5-http.js')
const { createRefusalAudit } = await import('../v5-audit.js')
import http from 'node:http'

const BUILD = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8')).version
const CONV = '6b182e40-3f88-83ec-bd17-ebba2ff9f25b'
const CLIENT = 'client-a'
const EPOCH = 'e1'

async function harness({ leaseMs = 60_000 } = {}) {
  const queue = createQueue({ leaseMs })
  const endpoints = createEndpoints({ queue, version: BUILD, env: {}, config: {} })
  const results = []
  const seenReplies = new Map()
  const appended = []
  const append = (file, entry) => appended.push({ file, entry })
  const audit = createRefusalAudit({ append })
  const resultHandler = createResultHandler({
    endpoints: { finish: (input) => endpoints.finish(input), authorizeResult: (input) => endpoints.authorizeResult(input) },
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
  return { queue, endpoints, results, seenReplies, appended, server, base: `http://127.0.0.1:${server.address().port}` }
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

function claimFor(h, { clientId = CLIENT, epoch = EPOCH } = {}) {
  const out = h.endpoints.next({ build: BUILD, clientId, epoch })
  assert.equal(out.body.ok, true, 'claim must succeed')
  return out.body.command
}

function resultPath(h) {
  return h.base + '/plugins/dsh-chatgpt-bridge-probe/v5/result'
}

function assertUntouched(h) {
  assert.equal(h.results.length, 0, 'results must stay empty')
  assert.equal(h.seenReplies.size, 0, 'dedupe map must stay empty')
  assert.equal(h.appended.filter((item) => item.file === 'v5-results.ndjson').length, 0, 'no result row may be persisted')
}

test('U1 unauthorized terminal: refusal leaves results, dedupe and log untouched', async () => {
  const h = await harness()
  try {
    h.queue.submit({ id: 'c1', conversationId: CONV, text: 'hi' })
    claimFor(h)
    h.endpoints.start({ commandId: 'c1', clientId: CLIENT, epoch: EPOCH })
    const out = await postJson(h.base, '/plugins/dsh-chatgpt-bridge-probe/v5/result', {
      commandId: 'c1', requestId: 'c1', clientId: 'other-client', epoch: EPOCH, status: 'completed', assistantMessageId: 'a1',
    })
    assert.equal(out.status, 409)
    assert.equal(out.body.queue.code, 'STALE_EXECUTOR')
    assertUntouched(h)
    assert.equal(h.queue.state().commands[0].status, 'sending')
  } finally {
    h.server.close()
  }
})

test('U2 wrong epoch: no state pollution', async () => {
  const h = await harness()
  try {
    h.queue.submit({ id: 'c1', conversationId: CONV, text: 'hi' })
    claimFor(h)
    h.endpoints.start({ commandId: 'c1', clientId: CLIENT, epoch: EPOCH })
    const out = await postJson(h.base, '/plugins/dsh-chatgpt-bridge-probe/v5/result', {
      commandId: 'c1', clientId: CLIENT, epoch: 'e9', status: 'completed',
    })
    assert.equal(out.status, 409)
    assert.equal(out.body.queue.code, 'EPOCH_MISMATCH')
    assertUntouched(h)
  } finally {
    h.server.close()
  }
})

test('U3 unknown command: no state pollution', async () => {
  const h = await harness()
  try {
    const out = await postJson(h.base, '/plugins/dsh-chatgpt-bridge-probe/v5/result', {
      commandId: 'nope', clientId: CLIENT, epoch: EPOCH, status: 'completed',
    })
    assert.equal(out.status, 409)
    assert.equal(out.body.queue.code, 'UNKNOWN_COMMAND')
    assertUntouched(h)
  } finally {
    h.server.close()
  }
})

test('U4 unauthorized non-terminal report cannot bypass the gate', async () => {
  const h = await harness()
  try {
    h.queue.submit({ id: 'c1', conversationId: CONV, text: 'hi' })
    claimFor(h)
    h.endpoints.start({ commandId: 'c1', clientId: CLIENT, epoch: EPOCH })
    const out = await postJson(h.base, '/plugins/dsh-chatgpt-bridge-probe/v5/result', {
      commandId: 'c1', clientId: 'other-client', epoch: EPOCH, step: 'generating', assistantMessageId: 'forged',
    })
    assert.equal(out.status, 409)
    assertUntouched(h)
  } finally {
    h.server.close()
  }
})

test('U5 forged assistantMessageId cannot poison the dedupe map', async () => {
  const h = await harness()
  try {
    h.queue.submit({ id: 'c1', conversationId: CONV, text: 'hi' })
    claimFor(h)
    h.endpoints.start({ commandId: 'c1', clientId: CLIENT, epoch: EPOCH })
    await postJson(h.base, '/plugins/dsh-chatgpt-bridge-probe/v5/result', {
      commandId: 'c1', clientId: 'other-client', epoch: EPOCH, status: 'completed', assistantMessageId: 'a-forged',
    })
    assert.equal(h.seenReplies.has('a-forged'), false)
    // A later legitimate report for the same id is still "new".
    const out = await postJson(h.base, '/plugins/dsh-chatgpt-bridge-probe/v5/result', {
      commandId: 'c1', clientId: CLIENT, epoch: EPOCH, status: 'completed', assistantMessageId: 'a-forged',
    })
    assert.equal(out.status, 200)
    assert.equal(out.body.duplicate, 'new')
  } finally {
    h.server.close()
  }
})

test('U6 authorized non-terminal report is recorded', async () => {
  const h = await harness()
  try {
    h.queue.submit({ id: 'c1', conversationId: CONV, text: 'hi' })
    claimFor(h)
    h.endpoints.start({ commandId: 'c1', clientId: CLIENT, epoch: EPOCH })
    const out = await postJson(h.base, '/plugins/dsh-chatgpt-bridge-probe/v5/result', {
      commandId: 'c1', clientId: CLIENT, epoch: EPOCH, step: 'generating', assistantMessageId: 'a1',
    })
    assert.equal(out.status, 200)
    assert.equal(out.body.recorded, true)
    assert.equal(h.results.length, 1)
    assert.equal(h.seenReplies.get('a1'), 'c1')
  } finally {
    h.server.close()
  }
})

test('U7 authorized completed finishes and records', async () => {
  const h = await harness()
  try {
    h.queue.submit({ id: 'c1', conversationId: CONV, text: 'hi' })
    claimFor(h)
    h.endpoints.start({ commandId: 'c1', clientId: CLIENT, epoch: EPOCH })
    const out = await postJson(h.base, '/plugins/dsh-chatgpt-bridge-probe/v5/result', {
      commandId: 'c1', clientId: CLIENT, epoch: EPOCH, status: 'completed', markdown: 'ok',
    })
    assert.equal(out.status, 200)
    assert.equal(out.body.accepted, true)
    assert.equal(h.queue.state().commands[0].status, 'completed')
    assert.equal(h.results.length, 1)
  } finally {
    h.server.close()
  }
})

test('U8 authorized duplicate completed keeps idempotency and records', async () => {
  const h = await harness()
  try {
    h.queue.submit({ id: 'c1', conversationId: CONV, text: 'hi' })
    claimFor(h)
    h.endpoints.start({ commandId: 'c1', clientId: CLIENT, epoch: EPOCH })
    const first = await postJson(h.base, '/plugins/dsh-chatgpt-bridge-probe/v5/result', {
      commandId: 'c1', clientId: CLIENT, epoch: EPOCH, status: 'completed', markdown: 'ok',
    })
    const second = await postJson(h.base, '/plugins/dsh-chatgpt-bridge-probe/v5/result', {
      commandId: 'c1', clientId: CLIENT, epoch: EPOCH, status: 'completed', markdown: 'ok',
    })
    assert.equal(first.status, 200)
    assert.equal(second.status, 200)
    assert.equal(second.body.accepted, true)
    assert.equal(second.body.queue.duplicate, true)
    assert.equal(h.results.length, 2)
  } finally {
    h.server.close()
  }
})

test('U9 stale epoch late result cannot touch the current command', async () => {
  const h = await harness()
  try {
    h.queue.submit({ id: 'c1', conversationId: CONV, text: 'first' })
    const first = claimFor(h)
    assert.equal(first.id, 'c1')
    h.endpoints.start({ commandId: 'c1', clientId: CLIENT, epoch: EPOCH })
    await postJson(h.base, '/plugins/dsh-chatgpt-bridge-probe/v5/result', { commandId: 'c1', clientId: CLIENT, epoch: EPOCH, status: 'completed' })

    h.queue.submit({ id: 'c2', conversationId: '6b183111-2222-3333-4444-555566667777', text: 'second' })
    const second = claimFor(h, { clientId: 'client-b', epoch: 'e2' })
    assert.equal(second.id, 'c2')
    h.endpoints.start({ commandId: 'c2', clientId: 'client-b', epoch: 'e2' })
    const resultsBefore = h.results.length
    const out = await postJson(h.base, '/plugins/dsh-chatgpt-bridge-probe/v5/result', {
      commandId: 'c2', clientId: 'client-b', epoch: EPOCH, status: 'completed',
    })
    assert.equal(out.status, 409)
    assert.equal(out.body.queue.code, 'EPOCH_MISMATCH')
    assert.equal(h.results.length, resultsBefore)
    const c2 = h.queue.state().commands.find((command) => command.id === 'c2')
    assert.equal(c2.status, 'sending')
  } finally {
    h.server.close()
  }
})

test('U10 unauthorized refusal metadata carries no payload or identity values', async () => {
  const h = await harness()
  try {
    h.queue.submit({ id: 'c1', conversationId: CONV, text: 'hi' })
    claimFor(h)
    h.endpoints.start({ commandId: 'c1', clientId: CLIENT, epoch: EPOCH })
    await postJson(h.base, '/plugins/dsh-chatgpt-bridge-probe/v5/result', {
      commandId: 'c1', clientId: 'other-client', epoch: 'e7', status: 'completed', markdown: 'secret-body', assistantMessageId: 'a1',
    })
    const refused = h.appended.filter((item) => item.file === 'v5-commands.ndjson' && item.entry.event === 'result-refused')
    assert.equal(refused.length, 1)
    const entry = refused[0].entry
    assert.equal(entry.code, 'STALE_EXECUTOR')
    // V5.2-C: the log carries a shape verdict and a short fingerprint, never the
    // raw commandId / clientId / epoch or any payload value.
    assert.equal(entry.commandIdPresent, true)
    assert.equal(entry.commandIdFormat, 'valid')
    assert.match(entry.commandIdHash, /^[0-9a-f]{12}$/)
    assert.equal('markdown' in entry, false)
    assert.equal('assistantMessageId' in entry, false)
    assert.equal('clientId' in entry, false)
    assert.equal('epoch' in entry, false)
    const serialised = JSON.stringify(entry)
    assert.equal(serialised.includes('secret-body'), false)
    assert.equal(serialised.includes('other-client'), false)
    assert.equal(serialised.includes('"c1"'), false)
  } finally {
    h.server.close()
  }
})

test('U11 route and pure gate agree on the refusal code', async () => {
  const h = await harness()
  try {
    h.queue.submit({ id: 'c1', conversationId: CONV, text: 'hi' })
    claimFor(h)
    const pure = h.endpoints.authorizeResult({ commandId: 'c1', clientId: 'other-client', epoch: EPOCH })
    const httpOut = await postJson(h.base, '/plugins/dsh-chatgpt-bridge-probe/v5/result', {
      commandId: 'c1', clientId: 'other-client', epoch: EPOCH, status: 'completed',
    })
    assert.equal(pure.ok, false)
    assert.equal(pure.status, 409)
    assert.equal(pure.body.code, 'STALE_EXECUTOR')
    assert.equal(httpOut.status, pure.status)
    assert.equal(httpOut.body.queue.code, pure.body.code)
  } finally {
    h.server.close()
  }
})

test('U12 a terminal command still accepts an identical replay after the gate', async () => {
  const h = await harness()
  try {
    h.queue.submit({ id: 'c1', conversationId: CONV, text: 'hi' })
    claimFor(h)
    h.endpoints.start({ commandId: 'c1', clientId: CLIENT, epoch: EPOCH })
    await postJson(h.base, '/plugins/dsh-chatgpt-bridge-probe/v5/result', { commandId: 'c1', clientId: CLIENT, epoch: EPOCH, status: 'completed', markdown: 'ok' })
    const out = await postJson(h.base, '/plugins/dsh-chatgpt-bridge-probe/v5/result', { commandId: 'c1', clientId: CLIENT, epoch: EPOCH, status: 'completed', markdown: 'ok' })
    assert.equal(out.status, 200)
    assert.equal(out.body.queue.duplicate, true)
    // But a wrong identity on a terminal command is still refused.
    const refused = await postJson(h.base, '/plugins/dsh-chatgpt-bridge-probe/v5/result', { commandId: 'c1', clientId: 'other-client', epoch: EPOCH, status: 'completed', markdown: 'ok' })
    assert.equal(refused.status, 409)
    assert.equal(refused.body.queue.code, 'STALE_EXECUTOR')
  } finally {
    h.server.close()
  }
})

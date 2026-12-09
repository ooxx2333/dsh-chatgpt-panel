// V5.1.4: Host compatibility 鈥?the *real* DSH WebServer route dispatcher.
//
// DSH Desktop serves plugin routes through `@deepseek-ai/dsh-host-webserver`'s
// WebServer service (`packages/host/webserver/src/index.ts`, shipped inside the
// running app.asar). This harness imports that exact compiled module (extracted
// from the installed asar) together with its real dependencies, binds it on
// loopback, registers the *production* `createResultHandler`, and drives it over
// real HTTP. Nothing about status codes, body serialization or route matching is
// re-implemented here.
//
// Host runtime modules are not npm-resolvable from this repo, so the directory
// containing @deepseek-ai/cordis + @deepseek-ai/dsh-host-webserver is injected:
//   DSH_HOST_MODULES=<dir with node_modules layout>   (default: a sibling
//   gptprobe/hostenv/node_modules in the development checkout)
// When the directory is absent the tests skip and report why.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import vm from 'node:vm'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join, resolve } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const HOST_MODULES = process.env.DSH_HOST_MODULES
  ? resolve(process.env.DSH_HOST_MODULES)
  : resolve(here, '../../../../gptprobe/hostenv/node_modules')
const hostModulesPresent =
  existsSync(join(HOST_MODULES, '@deepseek-ai/dsh-host-webserver/lib/index.js')) &&
  existsSync(join(HOST_MODULES, '@deepseek-ai/cordis/lib/index.js'))
const skip = hostModulesPresent ? false : `host runtime modules not available at ${HOST_MODULES}`

const clientSource = readFileSync(join(here, '..', 'client.js'), 'utf8')
const { createQueue } = await import('../queue.js')
const { createEndpoints } = await import('../v5-endpoints.js')
const { createResultHandler } = await import('../v5-http.js')
const { createRefusalAudit } = await import('../v5-audit.js')

const BUILD = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8')).version
const CONV = '6b182e40-3f88-83ec-bd17-ebba2ff9f25b'
const CLIENT = 'client-a'
const EPOCH = 'e1'
const BASE = '/plugins/dsh-chatgpt-bridge-probe'
const RESULT_PATH = `${BASE}/v5/result`

const load = (spec) => import(pathToFileURL(join(HOST_MODULES, spec, 'lib/index.js')).href)

// Adapter that serves the same endpoint functions index.js serves. The result
// route under test is NOT served through this: it keeps the production handler.
function bodyRoute(endpointsFn) {
  return async (req, res) => {
    const raw = await new Promise((resolve) => {
      let body = ''
      req.on('data', (chunk) => (body += chunk))
      req.on('end', () => resolve(body))
    })
    let parsed = {}
    try {
      parsed = JSON.parse(raw || '{}')
    } catch {
      parsed = {}
    }
    const out = endpointsFn(parsed)
    res.writeHead(out.status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(out.body))
  }
}

// Real host server + real production result handler backed by the real queue.
async function hostHarness() {
  const { Context, Service } = await load('@deepseek-ai/cordis')
  const { WebServer } = await load('@deepseek-ai/dsh-host-webserver')
  const ctx = new Context()
  const webServer = new WebServer(ctx, { host: '127.0.0.1', port: 0, compression: 'none' })
  // [Service.init]() binds the listener; cordis keeps the disposer internally, so
  // the harness shuts the listener down the same way that disposer does (see
  // `server.close` + `server.closeAllConnections` in lib/index.js around the
  // `webServer.listen` effect).
  await webServer[Service.init]()
  const queue = createQueue({ leaseMs: 60_000 })
  const endpoints = createEndpoints({ queue, version: BUILD, env: {}, config: {} })
  const results = []
  const seenReplies = new Map()
  const appended = []
  const resultHandler = createResultHandler({
    endpoints: {
      finish: (input) => endpoints.finish(input),
      authorizeResult: (input) => endpoints.authorizeResult(input),
    },
    append: (file, entry) => appended.push({ file, entry }),
    results,
    seenReplies,
    audit: createRefusalAudit({ append: (file, entry) => appended.push({ file, entry }) }),
  })
  webServer.register({ kind: 'exact', path: RESULT_PATH, handler: resultHandler })
  webServer.register({
    kind: 'exact',
    path: `${BASE}/v5/next`,
    handler: (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1')
      const out = endpoints.next({
        build: url.searchParams.get('build') ?? '',
        clientId: url.searchParams.get('clientId'),
        epoch: url.searchParams.get('epoch'),
      })
      res.writeHead(out.status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(out.body))
    },
  })
  webServer.register({ kind: 'exact', path: `${BASE}/v5/start`, handler: bodyRoute((body) => endpoints.start(body)) })
  webServer.register({ kind: 'exact', path: `${BASE}/v5/renew`, handler: bodyRoute((body) => endpoints.renew(body)) })
  return {
    webServer,
    queue,
    endpoints,
    results,
    seenReplies,
    appended,
    base: `http://127.0.0.1:${webServer.port}`,
    async close() {
      const server = webServer.server
      if (!server || !server.listening) return
      await new Promise((resolve) => {
        server.close(resolve)
        server.closeAllConnections()
      })
    },
  }
}

async function postJson(base, path, body, { raw = false } = {}) {
  const response = await fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: raw ? body : JSON.stringify(body),
  })
  let json = null
  try {
    json = await response.json()
  } catch {
    json = null
  }
  return { status: response.status, body: json }
}

// A claim the handler is allowed to settle, obtained through the real endpoints.
function claim(h, commandId = 'c1') {
  h.queue.submit({ id: commandId, conversationId: CONV, text: 'hi' })
  assert.equal(h.queue.claim({ clientId: CLIENT, epoch: EPOCH }).ok, true)
  assert.equal(h.queue.start({ commandId, clientId: CLIENT, epoch: EPOCH }).ok, true)
  return commandId
}

test('H1 host webserver: terminal result is 200 with accepted:true', { skip }, async () => {
  const h = await hostHarness()
  try {
    claim(h)
    const out = await postJson(h.base, RESULT_PATH, {
      commandId: 'c1', requestId: 'c1', clientId: CLIENT, epoch: EPOCH,
      status: 'completed', assistantMessageId: 'a1', markdown: 'ok',
    })
    assert.equal(out.status, 200)
    assert.equal(out.body.ok, true)
    assert.equal(out.body.accepted, true)
    assert.equal(out.body.duplicate, 'new')
    assert.equal(out.body.queue.ok, true)
    assert.equal(out.body.queue.status, 'completed')
  } finally {
    await h.close()
  }
})

test('H2 host webserver: identical replay stays 200 + accepted:true (idempotent)', { skip }, async () => {
  const h = await hostHarness()
  try {
    claim(h)
    const body = {
      commandId: 'c1', requestId: 'c1', clientId: CLIENT, epoch: EPOCH,
      status: 'completed', assistantMessageId: 'a1', markdown: 'ok',
    }
    const first = await postJson(h.base, RESULT_PATH, body)
    assert.equal(first.status, 200)
    const replay = await postJson(h.base, RESULT_PATH, { ...body })
    assert.equal(replay.status, 200)
    assert.equal(replay.body.accepted, true)
    assert.equal(replay.body.queue.status, 'completed')
  } finally {
    await h.close()
  }
})

test('H3 host webserver: conflicting payload after terminal is 409 + accepted:false', { skip }, async () => {
  const h = await hostHarness()
  try {
    claim(h)
    const base = {
      commandId: 'c1', requestId: 'c1', clientId: CLIENT, epoch: EPOCH,
      status: 'completed', assistantMessageId: 'a1', markdown: 'ok',
    }
    assert.equal((await postJson(h.base, RESULT_PATH, base)).status, 200)
    const conflict = await postJson(h.base, RESULT_PATH, { ...base, markdown: 'different' })
    assert.equal(conflict.status, 409)
    assert.equal(conflict.body.ok, false)
    assert.equal(conflict.body.accepted, false)
    assert.equal(conflict.body.queue.ok, false)
  } finally {
    await h.close()
  }
})

test('H4 host webserver: wrong executor identity is 409, no state change', { skip }, async () => {
  const h = await hostHarness()
  try {
    claim(h)
    const out = await postJson(h.base, RESULT_PATH, {
      commandId: 'c1', requestId: 'c1', clientId: 'client-b', epoch: EPOCH,
      status: 'completed', assistantMessageId: 'a1', markdown: 'ok',
    })
    assert.equal(out.status, 409)
    assert.equal(out.body.accepted, false)
    assert.equal(out.body.queue.code, 'STALE_EXECUTOR')
    assert.equal(h.queue.state().commands[0].status, 'sending')
  } finally {
    await h.close()
  }
})

test('H5 host webserver: non-terminal report is 200 + accepted:false (recorded)', { skip }, async () => {
  const h = await hostHarness()
  try {
    claim(h)
    const out = await postJson(h.base, RESULT_PATH, {
      commandId: 'c1', clientId: CLIENT, epoch: EPOCH, phase: 'progress', assistantMessageId: 'a1',
    })
    assert.equal(out.status, 200)
    assert.equal(out.body.accepted, false)
    assert.equal(out.body.recorded, true)
    assert.equal(out.body.queue, null)
  } finally {
    await h.close()
  }
})

test('H6 host webserver: malformed JSON is 400 BAD_JSON', { skip }, async () => {
  const h = await hostHarness()
  try {
    const out = await postJson(h.base, RESULT_PATH, '{nope', { raw: true })
    assert.equal(out.status, 400)
    assert.equal(out.body.error, 'BAD_JSON')
  } finally {
    await h.close()
  }
})

test('H7 host webserver: unregistered path is 404 (no catch-all rewrite)', { skip }, async () => {
  const h = await hostHarness()
  try {
    const response = await fetch(h.base + '/plugins/dsh-chatgpt-bridge-probe/nope', { method: 'POST' })
    assert.equal(response.status, 404)
  } finally {
    await h.close()
  }
})

// ---------- A. identity fields cannot be overwritten by the payload ----------

function loadClient(base, capture) {
  let captured = null
  const sandbox = {
    window: { __ModuleLoader__: { load(config) { captured = config } } },
    document: { querySelectorAll: () => [], querySelector: () => null, createElement: () => ({}) },
    location: { href: base + '/' },
    fetch: async (path, options) => {
      capture({ path, options })
      return fetch(base + path, options)
    },
    setTimeout,
    clearTimeout,
    console,
    URL,
    Date,
    Math,
    JSON,
    AbortController,
  }
  sandbox.globalThis = sandbox
  vm.runInNewContext(clientSource, sandbox, { filename: 'probe/client.js' })
  assert.ok(captured, 'client bundle must register with __ModuleLoader__')
  return captured.factory()
}

async function claimedClient(h) {
  h.queue.submit({ id: 'c1', conversationId: CONV, text: 'hi' })
  const posts = []
  const v5 = loadClient(h.base, ({ path, options }) => {
    posts.push({ path, body: options?.body ? JSON.parse(options.body) : null })
  }).__v5
  const claim = await v5.claimNext()
  assert.equal(claim.command.id, 'c1')
  return { v5, posts }
}

test('A1 client: payload cannot overwrite commandId/clientId/epoch in postFinish', { skip }, async () => {
  const h = await hostHarness()
  try {
    const { v5, posts } = await claimedClient(h)
    const mine = v5.currentIdentity()
    assert.ok(mine)
    await v5.postFinish({
      status: 'completed',
      assistantMessageId: 'a1',
      commandId: 'someone-else',
      clientId: 'client-evil',
      epoch: '999',
    })
    const finish = posts.filter((post) => post.path.includes('/v5/result')).at(-1)
    assert.equal(finish.body.commandId, mine.commandId)
    assert.equal(finish.body.requestId, mine.commandId)
    assert.equal(finish.body.clientId, mine.clientId)
    assert.equal(finish.body.epoch, mine.epoch)
    assert.equal(finish.body.assistantMessageId, 'a1')
    // and the real queue settled the command under the real claim
    assert.equal(h.queue.state().commands[0].status, 'completed')
  } finally {
    await h.close()
  }
})

test('A2 client: payload cannot smuggle a different requestId', { skip }, async () => {
  const h = await hostHarness()
  try {
    const { v5, posts } = await claimedClient(h)
    const mine = v5.currentIdentity()
    await v5.postFinish({ status: 'failed', failureMode: 'definite', requestId: 'r-evil', commandId: 'other' })
    const finish = posts.filter((post) => post.path.includes('/v5/result')).at(-1)
    assert.equal(finish.body.requestId, mine.commandId)
    assert.equal(finish.body.commandId, mine.commandId)
  } finally {
    await h.close()
  }
})



// V5.2-G3.6.6 T7.1-R5.1: the DSH-facing R5 entry points on top of the V5 queue.
//
// The test drives the real `apply()` of the probe (index.js) with a fake Cordis
// context: the plugin registers its routes on a mock webServer, and the test
// serves those routes over a real HTTP server. No WebView, no ChatGPT, no real
// $DSH_HOME (a temp dir is used), no second Host.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { buildRelease } from '../tools/t6-release.js'

const probeDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const repo = resolve(probeDir, '..')

function runGit(args) {
  try {
    const stdout = execFileSync(args[0], args.slice(1), { cwd: repo, maxBuffer: 32 * 1024 * 1024 })
    return { code: 0, stdout, stderr: '' }
  } catch (error) {
    return { code: error.status ?? 1, stdout: error.stdout ?? Buffer.alloc(0), stderr: String(error.stderr ?? error.message) }
  }
}

const head = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
// The Host fails closed unless its release directory carries release-manifest.json
// (the deployed shape). Build that exact shape from the commit into a temp dir so
// the test exercises the real trust path instead of bypassing it.
const releaseDir = mkdtempSync(join(tmpdir(), 'dsh-r51-release-'))
buildRelease({ repo, commit: head, outDir: releaseDir, run: runGit })

const home = mkdtempSync(join(tmpdir(), 'dsh-r51-'))
process.env.DSH_HOME = home

const probe = await import(pathToFileURL(join(releaseDir, 'index.js')).href)

function fakeCtx() {
  const routes = new Map()
  const effects = []
  const ctx = {
    config: {},
    effect(fn) {
      const dispose = fn()
      effects.push(dispose)
      return () => {}
    },
    inject(_services, callback) {
      callback({
        webServer: {
          register({ path, handler }) {
            assert.equal(routes.has(path), false, `duplicate route ${path}`)
            routes.set(path, handler)
            return () => routes.delete(path)
          },
        },
      })
    },
  }
  return { ctx, routes, effects }
}

const { ctx, routes, effects } = fakeCtx()
probe.apply(ctx)
assert.ok(routes.size >= 10)

const PREFIX = '/plugins/dsh-chatgpt-bridge-probe'

const server = createServer((req, res) => {
  const { pathname } = new URL(req.url, 'http://127.0.0.1')
  const handler = routes.get(pathname.startsWith(PREFIX) ? pathname : PREFIX + pathname)
  if (!handler) {
    res.writeHead(404).end('no route')
    return
  }
  Promise.resolve(handler(req, res)).catch((error) => {
    res.writeHead(500).end(String(error?.message ?? error))
  })
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${server.address().port}`

test.after(() => {
  // The plugin starts a lease sweeper (setInterval) via ctx.effect; dispose it
  // and close the sockets, or the test process never exits.
  for (const dispose of effects) {
    try {
      dispose?.()
    } catch {}
  }
  server.closeAllConnections?.()
  server.close()
  rmSync(home, { recursive: true, force: true })
  rmSync(releaseDir, { recursive: true, force: true })
})

async function json(path, options = {}) {
  const response = await fetch(base + path, options)
  const body = await response.json()
  return { status: response.status, body }
}

function post(path, payload) {
  return json(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
}

const CONVERSATION = '6b1827dd-fd8c-83e8-9b12-4216998ec631'
const CLIENT = { clientId: 'c-r51-test-1', epoch: 'e-r51-1' }

const REQUEST_ID = 'r5-r51-replay-0001'

test('R51-1 send: returns requestId + commandId, queued, one command', async () => {
  const sent = await post('/v5/r5/send', { requestId: REQUEST_ID, conversationId: CONVERSATION, text: 'R5.1 测试消息一' })
  assert.equal(sent.status, 200)
  assert.equal(sent.body.ok, true)
  assert.equal(sent.body.requestId, REQUEST_ID)
  assert.match(sent.body.commandId, /^v5-/)
  assert.equal(sent.body.status, 'queued')
  assert.equal(sent.body.duplicate, false)

  const queueFile = JSON.parse(readFileSync(join(home, 'chatgpt-bridge-probe', 'v51-queue.json'), 'utf8'))
  assert.equal(queueFile.commands.length, 1)
  assert.equal(queueFile.commands[0].id, sent.body.commandId)
})

test('R51-2 replay of the same requestId returns the same command, no second queue entry', async () => {
  const queue = JSON.parse(readFileSync(join(home, 'chatgpt-bridge-probe', 'v51-queue.json'), 'utf8'))
  const command = queue.commands[0]
  const first = await post('/v5/r5/send', { requestId: REQUEST_ID, conversationId: CONVERSATION, text: 'R5.1 测试消息一' })
  assert.equal(first.status, 200)
  assert.equal(first.body.duplicate, true)
  assert.equal(first.body.commandId, command.id)

  const again = JSON.parse(readFileSync(join(home, 'chatgpt-bridge-probe', 'v51-queue.json'), 'utf8'))
  assert.equal(again.commands.length, 1)
})

test('R51-3 same requestId with different text is refused, not silently replaced', async () => {
  const queue = JSON.parse(readFileSync(join(home, 'chatgpt-bridge-probe', 'v51-queue.json'), 'utf8'))
  const requestId = JSON.parse(readFileSync(join(home, 'chatgpt-bridge-probe', 'v5-r5-requests.json'), 'utf8')).requests
  const id = Object.keys(requestId)[0]
  const refused = await post('/v5/r5/send', { requestId: id, conversationId: CONVERSATION, text: '不同内容' })
  assert.equal(refused.status, 409)
  assert.equal(refused.body.error, 'REQUEST_ID_REUSED')
  const after = JSON.parse(readFileSync(join(home, 'chatgpt-bridge-probe', 'v51-queue.json'), 'utf8'))
  assert.equal(after.commands.length, queue.commands.length)
})

test('R51-4 result before any claim: queued, no reply fields', async () => {
  const registry = JSON.parse(readFileSync(join(home, 'chatgpt-bridge-probe', 'v5-r5-requests.json'), 'utf8')).requests
  const requestId = Object.keys(registry)[0]
  const out = await json(`/v5/r5/result?requestId=${requestId}`)
  assert.equal(out.status, 200)
  assert.equal(out.body.status, 'queued')
  assert.equal(out.body.turnKey, null)
  assert.equal(out.body.assistantMessageId, null)
  assert.equal(out.body.resend, false)
})

test('R51-5 second send while a command is active is QUEUE_BUSY, never queued', async () => {
  const busy = await post('/v5/r5/send', { conversationId: CONVERSATION, text: '第二条' })
  assert.equal(busy.status, 409)
  assert.equal(busy.body.error, 'QUEUE_BUSY')
})

test('R51-6 claim → start → finish carries turnKey / assistantMessageId / correlation into /r5/result', async () => {
  const registry = JSON.parse(readFileSync(join(home, 'chatgpt-bridge-probe', 'v5-r5-requests.json'), 'utf8')).requests
  const requestId = Object.keys(registry)[0]
  const commandId = registry[requestId].commandId

  const build = JSON.parse(readFileSync(join(probeDir, 'package.json'), 'utf8')).version
  const next = await json(`/v5/next?build=${encodeURIComponent(build)}&clientId=${CLIENT.clientId}&epoch=${CLIENT.epoch}`)
  assert.equal(next.status, 200)
  assert.equal(next.body.command.id, commandId)

  const started = await post('/v5/start', { commandId, ...CLIENT })
  assert.equal(started.status, 200)
  assert.equal(started.body.ok, true)

  const finished = await post('/v5/result', {
    commandId,
    ...CLIENT,
    status: 'completed',
    turnKey: 'turn-abc',
    assistantMessageId: 'msg-123',
    correlation: 'turn-key',
  })
  assert.equal(finished.status, 200)
  assert.equal(finished.body.accepted, true)

  const result = await json(`/v5/r5/result?requestId=${requestId}`)
  assert.equal(result.body.status, 'completed')
  assert.equal(result.body.queueStatus, 'completed')
  assert.equal(result.body.turnKey, 'turn-abc')
  assert.equal(result.body.assistantMessageId, 'msg-123')
  assert.equal(result.body.correlation, 'turn-key')
  assert.equal(result.body.unknownReason, null)
})

test('R51-7 unknown requestId / bad id / bad conversation are refused with distinct errors', async () => {
  const missing = await json('/v5/r5/result?requestId=r5-00000000-0000')
  assert.equal(missing.status, 404)
  assert.equal(missing.body.error, 'NOT_FOUND')

  const badId = await json('/v5/r5/result?requestId=not-a-request')
  assert.equal(badId.status, 400)
  assert.equal(badId.body.error, 'BAD_REQUEST_ID')

  const badConversation = await post('/v5/r5/send', { conversationId: 'x', text: 'hi' })
  assert.equal(badConversation.status, 400)
  assert.equal(badConversation.body.error, 'BAD_CONVERSATION_ID')

  const badText = await post('/v5/r5/send', { conversationId: CONVERSATION, text: '' })
  assert.equal(badText.status, 400)
  assert.equal(badText.body.error, 'BAD_TEXT_LENGTH')
})

test('R51-8 unknown list is empty when nothing is unknown, and filtered by conversation', async () => {
  const empty = await json('/v5/r5/unknown')
  assert.equal(empty.status, 200)
  assert.equal(empty.body.count, 0)
  assert.deepEqual(empty.body.items, [])

  const filtered = await json(`/v5/r5/unknown?conversationId=${CONVERSATION}`)
  assert.equal(filtered.body.count, 0)

  const bad = await json('/v5/r5/unknown?conversationId=x')
  assert.equal(bad.status, 400)
  assert.equal(bad.body.error, 'BAD_CONVERSATION_ID')
})

test('R51-9 routes are registered on the real web server (status + r5 trio)', () => {
  assert.ok(routes.has('/plugins/dsh-chatgpt-bridge-probe/v5/status'))
  assert.ok(routes.has('/plugins/dsh-chatgpt-bridge-probe/v5/r5/send'))
  assert.ok(routes.has('/plugins/dsh-chatgpt-bridge-probe/v5/r5/result'))
  assert.ok(routes.has('/plugins/dsh-chatgpt-bridge-probe/v5/r5/unknown'))
})

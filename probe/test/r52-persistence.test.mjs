// V5.2-G3.6.6 T7.1-R5.2: result persistence and request-registry consistency.
//
// Every scenario runs against the real `apply()` of the built release (the same
// shape the Host loads), on a real HTTP server, inside a temp $DSH_HOME. A
// "restart" is a second evaluation of the same release entry (`?restart=N`), so
// the in-memory state is genuinely new while the state directory is the same one.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { buildRelease } from '../tools/t6-release.js'

const probeDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const repo = resolve(probeDir, '..')
const PREFIX = '/plugins/dsh-chatgpt-bridge-probe'
const CONVERSATION = '6b1827dd-fd8c-83e8-9b12-4216998ec631'
const CLIENT = { clientId: 'c-r52-test-1', epoch: 'e-r52-1' }

function runGit(args) {
  try {
    const stdout = execFileSync(args[0], args.slice(1), { cwd: repo, maxBuffer: 32 * 1024 * 1024 })
    return { code: 0, stdout, stderr: '' }
  } catch (error) {
    return { code: error.status ?? 1, stdout: error.stdout ?? Buffer.alloc(0), stderr: String(error.stderr ?? error.message) }
  }
}

const head = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
const releaseDir = mkdtempSync(join(tmpdir(), 'dsh-r52-release-'))
buildRelease({ repo, commit: head, outDir: releaseDir, run: runGit })

const homes = []
function makeHome() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-r52-'))
  homes.push(dir)
  return dir
}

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

// Evaluate the release entry again with a different specifier so every module in
// its graph is instantiated from scratch while pointing at the same $DSH_HOME.
let instanceSeq = 0
async function boot(home) {
  process.env.DSH_HOME = home
  const spec = pathToFileURL(join(releaseDir, 'index.js')).href + `?restart=${instanceSeq++}`
  const mod = await import(spec)
  const { ctx, routes, effects } = fakeCtx()
  mod.apply(ctx)
  assert.ok(routes.size >= 10)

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
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  const base = `http://127.0.0.1:${server.address().port}`

  const json = async (path, options = {}) => {
    const response = await fetch(base + path, options)
    return { status: response.status, body: await response.json() }
  }
  const post = (path, payload) =>
    json(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })

  return {
    json,
    post,
    async close() {
      for (const dispose of effects) {
        try {
          dispose?.()
        } catch {}
      }
      server.closeAllConnections?.()
      await new Promise((done) => server.close(done))
    },
  }
}

test.after(() => {
  rmSync(releaseDir, { recursive: true, force: true })
  for (const home of homes) rmSync(home, { recursive: true, force: true })
})

const REQUEST = 'r5-r52-restart-0001'
const TURN_KEY = 'turn-r52-abc'
const MESSAGE_ID = 'msg-r52-123'

test('R52-1 finish persists the result fields under the exact commandId', async () => {
  const home = makeHome()
  const host = await boot(home)
  try {
    const sent = await host.post('/v5/r5/send', { requestId: REQUEST, conversationId: CONVERSATION, text: 'R5.2 持久化一' })
    assert.equal(sent.status, 200)
    const next = await host.json(`/v5/next?build=0.7.1&clientId=${CLIENT.clientId}&epoch=${CLIENT.epoch}`)
    assert.equal(next.body.command.id, sent.body.commandId)
    assert.equal((await host.post('/v5/start', { commandId: sent.body.commandId, ...CLIENT })).status, 200)
    const finished = await host.post('/v5/result', {
      commandId: sent.body.commandId,
      ...CLIENT,
      status: 'completed',
      turnKey: TURN_KEY,
      assistantMessageId: MESSAGE_ID,
      correlation: 'turn-key',
      basis: 'data-final-response',
    })
    assert.equal(finished.status, 200)

    const result = await host.json(`/v5/r5/result?requestId=${REQUEST}`)
    assert.equal(result.body.resultAvailable, true)
    assert.equal(result.body.turnKey, TURN_KEY)
    assert.equal(result.body.assistantMessageId, MESSAGE_ID)
    assert.equal(result.body.correlation, 'turn-key')
    assert.equal(result.body.basis, 'data-final-response')
  } finally {
    await host.close()
  }
})

test('R52-2 a new Host generation returns identical fields for the same finished command', async () => {
  // Boot 1: send + finish (same requestId as R52-1 is a fresh home, so a new registry).
  const home = makeHome()
  const first = await boot(home)
  const sent = await first.post('/v5/r5/send', { requestId: REQUEST, conversationId: CONVERSATION, text: 'R5.2 重启一致性' })
  await first.json(`/v5/next?build=0.7.1&clientId=${CLIENT.clientId}&epoch=${CLIENT.epoch}`)
  await first.post('/v5/start', { commandId: sent.body.commandId, ...CLIENT })
  await first.post('/v5/result', {
    commandId: sent.body.commandId,
    ...CLIENT,
    status: 'completed',
    turnKey: TURN_KEY,
    assistantMessageId: MESSAGE_ID,
    correlation: 'turn-key',
    basis: 'data-final-response',
  })
  const before = await first.json(`/v5/r5/result?requestId=${REQUEST}`)
  await first.close()

  // Boot 2: brand-new modules over the same state directory.
  const second = await boot(home)
  try {
    const after = await second.json(`/v5/r5/result?requestId=${REQUEST}`)
    for (const key of ['status', 'queueStatus', 'turnKey', 'assistantMessageId', 'correlation', 'basis', 'resultAvailable', 'resultAt']) {
      assert.deepEqual(after.body[key], before.body[key], `field ${key} changed across restart`)
    }
  } finally {
    await second.close()
  }
})

test('R52-3 a queued command without a persisted result reports unavailable, not a fake reply', async () => {
  const home = makeHome()
  const host = await boot(home)
  try {
    const sent = await host.post('/v5/r5/send', { requestId: 'r5-r52-nosresult-01', conversationId: CONVERSATION, text: 'R5.2 尚无结果' })
    assert.equal(sent.status, 200)
    const result = await host.json('/v5/r5/result?requestId=r5-r52-nosresult-01')
    assert.equal(result.status, 200)
    assert.equal(result.body.resultAvailable, false)
    assert.equal(result.body.turnKey, null)
    assert.equal(result.body.assistantMessageId, null)
    assert.ok(['NO_PERSISTED_RESULT', 'NOT_TERMINAL'].includes(result.body.resultUnavailableReason))
  } finally {
    await host.close()
  }
})

test('R52-4 registry write failure is surfaced (503, queued:true, no silent success)', async () => {
  const home = makeHome()
  // A directory at the registry path makes the atomic file write fail (EISDIR).
  mkdirSync(join(home, 'chatgpt-bridge-probe', 'v5-r5-requests.json'), { recursive: true })
  const host = await boot(home)
  try {
    const sent = await host.post('/v5/r5/send', { requestId: 'r5-r52-writefail-1', conversationId: CONVERSATION, text: 'R5.2 写失败' })
    assert.equal(sent.status, 503)
    assert.equal(sent.body.error, 'REGISTRY_UNAVAILABLE')
    assert.equal(sent.body.queued, true)
    assert.equal(sent.body.resend, false)
    assert.equal(sent.body.recoverable, true)
    assert.equal(typeof sent.body.commandId, 'string')

    const queue = JSON.parse(readFileSync(join(home, 'chatgpt-bridge-probe', 'v51-queue.json'), 'utf8'))
    assert.equal(queue.commands.length, 1)
  } finally {
    await host.close()
  }
})

test('R52-5 after recovery the same requestId replays as duplicate (no second queue entry)', async () => {
  const home = makeHome()
  const blocked = join(home, 'chatgpt-bridge-probe', 'v5-r5-requests.json')
  mkdirSync(blocked, { recursive: true })
  const failing = await boot(home)
  const sent = await failing.post('/v5/r5/send', { requestId: 'r5-r52-recover-01', conversationId: CONVERSATION, text: 'R5.2 恢复重放' })
  assert.equal(sent.status, 503)
  await failing.close()

  // Remove the obstruction: the audit line written before the failed registry write
  // must let the next generation rebuild the mapping.
  rmSync(blocked, { recursive: true, force: true })
  const recovered = await boot(home)
  try {
    const replay = await recovered.post('/v5/r5/send', {
      requestId: 'r5-r52-recover-01',
      conversationId: CONVERSATION,
      text: 'R5.2 恢复重放',
    })
    assert.equal(replay.status, 200)
    assert.equal(replay.body.duplicate, true)
    assert.equal(replay.body.commandId, sent.body.commandId)
    const queue = JSON.parse(readFileSync(join(home, 'chatgpt-bridge-probe', 'v51-queue.json'), 'utf8'))
    assert.equal(queue.commands.length, 1)
  } finally {
    await recovered.close()
  }
})

test('R52-6 the registry on disk is valid JSON after a successful send', async () => {
  const home = makeHome()
  const host = await boot(home)
  try {
    await host.post('/v5/r5/send', { requestId: 'r5-r52-json-0001', conversationId: CONVERSATION, text: 'R5.2 JSON' })
    const parsed = JSON.parse(readFileSync(join(home, 'chatgpt-bridge-probe', 'v5-r5-requests.json'), 'utf8'))
    assert.equal(parsed.requests['r5-r52-json-0001'].commandId.startsWith('v5-'), true)
  } finally {
    await host.close()
  }
})

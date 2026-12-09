// Host half of the ChatGPT bridge probe.
//
// V1–V4 (read-only) report their findings to /report below.
//
// V5 adds a *controlled* command queue; V5.1 moves its lifecycle into
// queue.js (single active command, claim lease, immutable terminal states,
// outcome_unknown instead of silent retry). V5.1.1 fenced every later action to
// the executor that claimed the command and added a persisted queue. V5.1.2
// closes the identity protocol: the client must present (clientId, epoch) on
// claim/start/renew/finish, finish checks identity before terminal idempotency,
// and channel release requires a configured operator token.
//
// No tools, no page access, no state outside $DSH_HOME/chatgpt-bridge-probe.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createQueue } from './queue.js'
import { createEndpoints } from './v5-endpoints.js'
import { createResultHandler } from './v5-http.js'
import { createRefusalAudit } from './v5-audit.js'

const HOME = process.env.DSH_HOME ?? join(homedir(), '.dsh')
const DIR = join(HOME, 'chatgpt-bridge-probe')
const REPORT = '/plugins/dsh-chatgpt-bridge-probe/report'
const RUN = '/plugins/dsh-chatgpt-bridge-probe/v5/run'
const NEXT = '/plugins/dsh-chatgpt-bridge-probe/v5/next'
const START = '/plugins/dsh-chatgpt-bridge-probe/v5/start'
const RENEW = '/plugins/dsh-chatgpt-bridge-probe/v5/renew'
const RESULT = '/plugins/dsh-chatgpt-bridge-probe/v5/result'
const STATE = '/plugins/dsh-chatgpt-bridge-probe/v5/state'
const STATUS = '/plugins/dsh-chatgpt-bridge-probe/v5/status'
const RELEASE = '/plugins/dsh-chatgpt-bridge-probe/v5/release-channel'

export const name = 'chatgpt-bridge-probe'

// Re-installing a bundle can leave an older client module polling in the same
// renderer. Only the client whose `?build=` matches the installed version is
// served commands, so a stale (pre-version) instance can never consume them.
const VERSION = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version

// V5.1.1: the queue is persisted, so a Host restart can recover unfinished
// commands as outcome_unknown instead of forgetting them (or reviving them).
const queue = createQueue({ leaseMs: 180_000, storePath: join(DIR, 'v51-queue.json') })
const results = []
const seenReplies = new Map()
let claimed = 0
let endpoints = createEndpoints({ queue, version: VERSION, env: process.env, config: {} })

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = ''
    req.on('data', (chunk) => {
      body += chunk
      if (body.length > 1_000_000) req.destroy()
    })
    req.on('end', () => resolve(body))
    req.on('error', reject)
  })
}

function sendJson(res, code, payload) {
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' })
  res.end(JSON.stringify(payload))
}

function append(file, entry) {
  mkdirSync(DIR, { recursive: true })
  appendFileSync(join(DIR, file), JSON.stringify(entry) + '\n')
}

// V5.2-C: refusal logs are the only thing an unauthenticated caller can write,
// so they go through the bounded, sanitising limiter instead of append().
const audit = createRefusalAudit({ append })

function reportHandler() {
  return async (req, res) => {
    try {
      const raw = await readBody(req)
      let payload
      try {
        payload = JSON.parse(raw || '{}')
      } catch {
        payload = { parseError: true, raw: raw.slice(0, 2000) }
      }
      mkdirSync(DIR, { recursive: true })
      const entry = { receivedAt: new Date().toISOString(), payload }
      writeFileSync(join(DIR, 'result.json'), JSON.stringify(entry, null, 2))
      append('events.ndjson', entry)
      if (payload && payload.phase === 'V5') {
        append('v5-events.ndjson', entry)
        if (payload.step === 'done' || payload.step === 'error' || payload.step === 'timeout') {
          append('v5-verdicts.ndjson', entry)
        }
      }
      sendJson(res, 200, { ok: true })
    } catch (error) {
      sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
    }
  }
}

function runHandler() {
  return async (req, res) => {
    try {
      const raw = await readBody(req)
      let body
      try {
        body = JSON.parse(raw || '{}')
      } catch {
        return sendJson(res, 400, { ok: false, error: 'BAD_JSON' })
      }
      const conversationId = String(body.conversationId ?? '')
      const text = String(body.text ?? '')
      const kind = body.kind === 'snapshot' ? 'snapshot' : body.kind === 'page-state' ? 'page-state' : 'send'
      const timeoutMs = Number(body.timeoutMs ?? 180_000)
      if (kind === 'send') {
        if (!/^[0-9a-zA-Z-]{8,64}$/.test(conversationId)) {
          return sendJson(res, 400, { ok: false, error: 'BAD_CONVERSATION_ID' })
        }
        if (text.length < 1 || text.length > 4000) {
          return sendJson(res, 400, { ok: false, error: 'BAD_TEXT_LENGTH', length: text.length })
        }
      }
      if (!Number.isFinite(timeoutMs) || timeoutMs < 5_000 || timeoutMs > 600_000) {
        return sendJson(res, 400, { ok: false, error: 'BAD_TIMEOUT' })
      }
      const command = {
        id: 'v5-' + randomUUID(),
        kind,
        conversationId,
        text,
        timeoutMs,
        createdAt: new Date().toISOString(),
      }
      const submitted = queue.submit(command)
      if (!submitted.ok) {
        return sendJson(res, 409, { ok: false, error: 'QUEUE_BUSY', code: submitted.code, activeId: submitted.activeId ?? null })
      }
      append('v5-commands.ndjson', { at: command.createdAt, event: 'enqueued', command })
      sendJson(res, 200, { ok: true, id: command.id, kind })
    } catch (error) {
      sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
    }
  }
}

function nextHandler() {
  return async (req, res) => {
    const params = new URL(req.url, 'http://127.0.0.1').searchParams
    const out = endpoints.next({
      build: String(params.get('build') ?? ''),
      clientId: params.get('clientId'),
      epoch: params.get('epoch'),
    })
    if (out.evidence) append('v5-commands.ndjson', { at: new Date().toISOString(), ...out.evidence })
    if (out.body?.command) claimed += 1
    sendJson(res, out.status, { ...out.body, claimed })
  }
}

function bodyHandler(dispatch) {
  return async (req, res) => {
    try {
      const raw = await readBody(req)
      let body
      try {
        body = JSON.parse(raw || '{}')
      } catch {
        return sendJson(res, 400, { ok: false, error: 'BAD_JSON' })
      }
      const out = dispatch(body)
      if (!out.body?.ok) {
        audit.refuse({
          event: 'identity-refused',
          code: out.body?.code ?? null,
          commandId: body.commandId,
          hasClientId: body.clientId !== undefined && body.clientId !== null,
          hasEpoch: body.epoch !== undefined && body.epoch !== null,
          clientId: body.clientId,
          epoch: body.epoch,
        })
      }
      sendJson(res, out.status, out.body)
    } catch (error) {
      sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
    }
  }
}

function resultHandler() {
  // The route semantics live in v5-http.js so the HTTP-level tests drive the
  // exact function that serves production traffic.
  return createResultHandler({
    endpoints: { finish: (input) => endpoints.finish(input), authorizeResult: (input) => endpoints.authorizeResult(input) },
    append,
    results,
    seenReplies,
    audit,
  })
}

function stateHandler() {
  return async (req, res) => {
    sendJson(res, 200, {
      ...endpoints.state(),
      claimed,
      audit: audit.stats(),
      results: results.slice(-10),
      seenReplies: Array.from(seenReplies.entries()).slice(-50),
    })
  }
}

// V5.2: read-only status route. It answers "which build is loaded in this host,
// and what does the queue look like" without claiming, starting, finishing or
// releasing anything -- the only endpoint the real-environment check may call
// beyond GET /report.
function statusHandler() {
  return async (req, res) => {
    const state = queue.state()
    const commands = Array.isArray(state?.commands) ? state.commands : []
    const byStatus = {}
    for (const command of commands) byStatus[command.status] = (byStatus[command.status] ?? 0) + 1
    const active = commands.find((command) => ['pending', 'claimed', 'sending'].includes(command.status)) ?? null
    sendJson(res, 200, {
      ok: true,
      name,
      version: VERSION,
      build: VERSION,
      hostLoaded: true,
      pid: process.pid,
      at: new Date().toISOString(),
      claimed,
      audit: audit.stats(),
      commands: { total: commands.length, byStatus, activeId: active?.id ?? null },
      channel: state?.channel ?? null,
      results: { stored: results.length, seenReplies: seenReplies.size },
    })
  }
}

function releaseChannelHandler() {
  return async (req, res) => {
    try {
      const raw = await readBody(req)
      const body = JSON.parse(raw || '{}')
      const out = endpoints.release({ authorization: req.headers?.authorization ?? null, body })
      append('v5-commands.ndjson', { at: new Date().toISOString(), ...out.audit })
      sendJson(res, out.status, out.body)
    } catch (error) {
      sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
    }
  }
}

// Cordis throws when a plugin reads ctx.config without a declared inject; the
// probe only needs the (optional) operator-token config, so a missing service
// must degrade to the environment-based token lookup rather than fail to mount.
function safeConfig(ctx) {
  try {
    return ctx.config ?? {}
  } catch {
    return {}
  }
}

export function apply(ctx) {
  endpoints = createEndpoints({ queue, version: VERSION, env: process.env, config: safeConfig(ctx) })

  // A claim whose lease lapsed becomes outcome_unknown: never reclaimed,
  // never retried, so a slow client cannot have its command run twice. The
  // send lane stays locked until an authorised operator releases it.
  ctx.effect(() => {
    const timer = setInterval(() => {
      for (const id of queue.sweep().expired) {
        append('v5-commands.ndjson', { at: new Date().toISOString(), event: 'lease-expired', commandId: id })
      }
    }, 15_000)
    return () => clearInterval(timer)
  }, 'chatgpt-bridge-probe: queue lease sweeper')

  ctx.inject(['webServer'], (webCtx) => {
    ctx.effect(() => {
      const disposes = [
        webCtx.webServer.register({ kind: 'exact', path: REPORT, handler: reportHandler() }),
        webCtx.webServer.register({ kind: 'exact', path: RUN, handler: runHandler() }),
        webCtx.webServer.register({ kind: 'exact', path: NEXT, handler: nextHandler() }),
        webCtx.webServer.register({ kind: 'exact', path: START, handler: bodyHandler((body) => endpoints.start(body)) }),
        webCtx.webServer.register({ kind: 'exact', path: RENEW, handler: bodyHandler((body) => endpoints.renew(body)) }),
        webCtx.webServer.register({ kind: 'exact', path: RESULT, handler: resultHandler() }),
        webCtx.webServer.register({ kind: 'exact', path: STATE, handler: stateHandler() }),
        webCtx.webServer.register({ kind: 'exact', path: STATUS, handler: statusHandler() }),
        webCtx.webServer.register({ kind: 'exact', path: RELEASE, handler: releaseChannelHandler() }),
      ]
      return () => {
        for (const dispose of disposes) dispose()
      }
    }, 'chatgpt-bridge-probe: report + v5 routes')
  })
}

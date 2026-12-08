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

const HOME = process.env.DSH_HOME ?? join(homedir(), '.dsh')
const DIR = join(HOME, 'chatgpt-bridge-probe')
const REPORT = '/plugins/dsh-chatgpt-bridge-probe/report'
const RUN = '/plugins/dsh-chatgpt-bridge-probe/v5/run'
const NEXT = '/plugins/dsh-chatgpt-bridge-probe/v5/next'
const START = '/plugins/dsh-chatgpt-bridge-probe/v5/start'
const RENEW = '/plugins/dsh-chatgpt-bridge-probe/v5/renew'
const RESULT = '/plugins/dsh-chatgpt-bridge-probe/v5/result'
const STATE = '/plugins/dsh-chatgpt-bridge-probe/v5/state'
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
      const kind = body.kind === 'snapshot' ? 'snapshot' : 'send'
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
        append('v5-commands.ndjson', {
          at: new Date().toISOString(),
          event: 'identity-refused',
          code: out.body?.code ?? null,
          commandId: body.commandId ?? null,
          clientId: body.clientId ?? null,
          epoch: body.epoch ?? null,
        })
      }
      sendJson(res, out.status, out.body)
    } catch (error) {
      sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
    }
  }
}

function resultHandler() {
  return async (req, res) => {
    try {
      const raw = await readBody(req)
      const body = JSON.parse(raw || '{}')
      const entry = { receivedAt: new Date().toISOString(), ...body }
      const assistantId = String(body.assistantMessageId ?? '')
      const requestId = String(body.requestId ?? body.commandId ?? '')
      let duplicate = 'none'
      if (assistantId) {
        const previous = seenReplies.get(assistantId)
        if (previous === undefined) {
          seenReplies.set(assistantId, requestId)
          duplicate = 'new'
        } else {
          duplicate = previous === requestId ? 'same-request' : 'duplicate-of-other-request'
          entry.previousRequestId = previous
        }
      }
      entry.duplicate = duplicate
      results.push(entry)
      append('v5-results.ndjson', entry)

      // Outcome reports converge the queue; finish() validates the executor
      // identity before anything else, so a late report from an older epoch (or
      // another client) can neither complete nor replay a terminal command.
      const status = body.status ?? (body.step === 'done' ? 'completed' : body.step === 'timeout' ? 'timeout' : undefined)
      let outcome = null
      if (status) {
        const out = endpoints.finish({ ...body, commandId: body.commandId ?? body.requestId ?? '', status, payload: entry })
        outcome = out.body
        if (!outcome?.ok) {
          append('v5-commands.ndjson', { at: new Date().toISOString(), event: 'late-result', code: outcome?.code ?? null, commandId: body.commandId ?? body.requestId ?? null })
        }
      }
      sendJson(res, 200, { ok: true, duplicate, queue: outcome ? { ok: outcome.ok, code: outcome.code ?? null } : null })
    } catch (error) {
      sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
    }
  }
}

function stateHandler() {
  return async (req, res) => {
    sendJson(res, 200, {
      ...endpoints.state(),
      claimed,
      results: results.slice(-10),
      seenReplies: Array.from(seenReplies.entries()).slice(-50),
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

export function apply(ctx) {
  endpoints = createEndpoints({ queue, version: VERSION, env: process.env, config: ctx.config ?? {} })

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
        webCtx.webServer.register({ kind: 'exact', path: RELEASE, handler: releaseChannelHandler() }),
      ]
      return () => {
        for (const dispose of disposes) dispose()
      }
    }, 'chatgpt-bridge-probe: report + v5 routes')
  })
}

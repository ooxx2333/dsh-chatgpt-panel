// Host half of the ChatGPT bridge probe.
//
// V1–V4 (read-only) report their findings to /report below.
//
// V5 adds a *controlled* command queue; V5.1 moves its lifecycle into
// queue.js (single active command, claim lease, immutable terminal states,
// outcome_unknown instead of silent retry). Every command and result is also
// appended to $DSH_HOME/chatgpt-bridge-probe/ so evidence survives.
//
// No tools, no page access, no state outside that folder.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createQueue } from './queue.js'

const HOME = process.env.DSH_HOME ?? join(homedir(), '.dsh')
const DIR = join(HOME, 'chatgpt-bridge-probe')
const REPORT = '/plugins/dsh-chatgpt-bridge-probe/report'
const RUN = '/plugins/dsh-chatgpt-bridge-probe/v5/run'
const NEXT = '/plugins/dsh-chatgpt-bridge-probe/v5/next'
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

function append(name, entry) {
  mkdirSync(DIR, { recursive: true })
  appendFileSync(join(DIR, name), JSON.stringify(entry) + '\n')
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
    const requested = String(params.get('build') ?? '')
    if (requested !== VERSION) {
      return sendJson(res, 200, {
        ok: true,
        command: null,
        claimed,
        buildMismatch: { requested, expected: VERSION },
      })
    }
    const claim = queue.claim({
      clientId: String(params.get('clientId') ?? 'unknown'),
      epoch: Number(params.get('epoch')) || null,
    })
    if (!claim.ok) return sendJson(res, 200, { ok: true, command: null, claimed, code: claim.code, reason: claim.reason ?? null, commandId: claim.commandId ?? null })
    claimed += 1
    append('v5-commands.ndjson', { at: new Date().toISOString(), event: 'claimed', commandId: claim.command.id, clientId: claim.command.claimedBy })
    sendJson(res, 200, { ok: true, command: claim.command, claimed })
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

      // Outcome reports converge the queue; a late one cannot overwrite a
      // terminal state (finish refuses it) and is simply recorded. Every report
      // must name the executor (clientId + epoch) that claimed the command.
      const status = body.status ?? (body.step === 'done' ? 'completed' : body.step === 'timeout' ? 'timeout' : undefined)
      let outcome = null
      if (status) {
        outcome = queue.finish({
          commandId: String(body.commandId ?? body.requestId ?? ''),
          clientId: String(body.clientId ?? ''),
          epoch: Number(body.epoch ?? 0),
          status,
          failureMode: body.failureMode ?? null,
          payload: entry,
        })
        if (!outcome.ok) append('v5-commands.ndjson', { at: new Date().toISOString(), event: 'late-result', code: outcome.code, commandId: body.commandId ?? body.requestId ?? null })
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
      ok: true,
      claimed,
      queue: queue.state(),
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
      const out = queue.releaseChannel({ reason: body.reason })
      append('v5-commands.ndjson', {
        at: new Date().toISOString(),
        event: out.ok ? 'channel-released' : 'channel-release-refused',
        reason: body.reason ?? null,
        code: out.code ?? null,
      })
      sendJson(res, out.ok ? 200 : 409, out)
    } catch (error) {
      sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
    }
  }
}

export function apply(ctx) {
  // A claim whose lease lapsed becomes outcome_unknown: never reclaimed,
  // never retried, so a slow client cannot have its command run twice. The
  // send lane stays locked until someone releases it with an audited reason.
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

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
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID, createHash } from 'node:crypto'
import { loadProbe } from './load-probe.js'
import { inspectRelease } from './v6-release.js'
import { inspectBuildIdentity } from './build-identity.js'
import { createR5Store } from './r5-store.js'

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
// V5.2-G3.6.6 T7.1-R5.1: the DSH-facing entry points for the R5 chain. They sit
// on top of the same queue/lifecycle as V5 — no second Host, no second channel.
const R5_SEND = '/plugins/dsh-chatgpt-bridge-probe/v5/r5/send'
const R5_RESULT = '/plugins/dsh-chatgpt-bridge-probe/v5/r5/result'
const R5_UNKNOWN = '/plugins/dsh-chatgpt-bridge-probe/v5/r5/unknown'

export const name = 'chatgpt-bridge-probe'

// Re-installing a bundle can leave an older client module polling in the same
// renderer. Only the client whose `?build=` matches the installed version is
// served commands, so a stale (pre-version) instance can never consume them.
const VERSION = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version

// V5.2-G3.5.1: the Host modules are imported dynamically so their bytes can be
// bracketed by two hashes (see load-probe.js). Top-level await makes the module
// graph load only after the first hash; `/v5/status` exposes the sealed result.
const PROBE_DIR = dirname(fileURLToPath(import.meta.url))
const {
  identity: BUILD_IDENTITY,
  mods,
  release: RELEASE_IDENTITY,
  instance: HOST_INSTANCE,
  trust: IDENTITY_TRUST,
} = await loadProbe({ root: PROBE_DIR, version: VERSION })
const { createQueue } = mods.queue
const { createEndpoints } = mods.endpoints
const { createResultHandler } = mods.http
const { createRefusalAudit } = mods.audit
const { createReleaseHandler } = mods.release
const { buildStatusBody } = mods.status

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

// V5.2-G3.6.6 T6-A: fail closed. If the release directory, the load window or
// the host instance identity cannot be established, every protected route
// answers 503 instead of operating on code the Host cannot vouch for. Only
// /v5/status and /v5/state stay readable so an operator can see why.
function protectedHandler(handler) {
  return async (req, res) => {
    if (!IDENTITY_TRUST.trusted) {
      return sendJson(res, 503, {
        ok: false,
        error: 'IDENTITY_UNTRUSTED',
        reasons: IDENTITY_TRUST.reasons,
      })
    }
    return handler(req, res)
  }
}

function append(file, entry) {
  mkdirSync(DIR, { recursive: true })
  appendFileSync(join(DIR, file), JSON.stringify(entry) + '\n')
}

// V5.2-C: refusal logs are the only thing an unauthenticated caller can write,
// so they go through the bounded, sanitising limiter instead of append().
const audit = createRefusalAudit({ append })

// V5.2-G3.6.6 T7.1-R5.1/R5.2: the queue keeps only id/kind/conversationId/
// text/timeoutMs on a command, so a DSH caller that chose its own requestId
// needs a stable mapping beside the queue. The queue stays the single source of
// truth for status; the store only answers "which command was that requestId"
// and "what did the client report for it". R5.2 moved both lookups onto disk
// (v5-results.ndjson) so a Host restart no longer loses them.
const r5Store = createR5Store({ dir: DIR })
const R5_REQUEST_ID = /^r5-[0-9a-zA-Z-]{8,64}$/

function r5Sha256(value) {
  return createHash('sha256').update(String(value ?? '')).digest('hex')
}

function r5FindCommand(requestId) {
  const entry = r5Store.get(requestId)
  if (!entry) return null
  return queue.state().commands.find((command) => command.id === entry.commandId) ?? null
}

function r5StatusOf(command) {
  switch (command.status) {
    case 'pending':
      return 'queued'
    case 'claimed':
    case 'sending':
      return 'running'
    default:
      return command.status
  }
}

function r5UnknownReason(command) {
  if (!command || command.status !== 'outcome_unknown') return null
  const event = [...(command.history ?? [])].reverse().find((entry) => entry.type === 'outcome-unknown')
  return event?.reason ?? 'unknown'
}

function r5SendHandler() {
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
      const timeoutMs = Number(body.timeoutMs ?? 180_000)
      const requested = body.requestId === undefined || body.requestId === null ? null : String(body.requestId)
      if (requested !== null && !R5_REQUEST_ID.test(requested)) {
        return sendJson(res, 400, { ok: false, error: 'BAD_REQUEST_ID' })
      }
      if (!/^[0-9a-zA-Z-]{8,64}$/.test(conversationId)) {
        return sendJson(res, 400, { ok: false, error: 'BAD_CONVERSATION_ID' })
      }
      if (text.length < 1 || text.length > 4000) {
        return sendJson(res, 400, { ok: false, error: 'BAD_TEXT_LENGTH', length: text.length })
      }
      if (!Number.isFinite(timeoutMs) || timeoutMs < 5_000 || timeoutMs > 600_000) {
        return sendJson(res, 400, { ok: false, error: 'BAD_TIMEOUT' })
      }
      const requestId = requested ?? 'r5-' + randomUUID()

      // A replay of the same requestId returns the original handle instead of
      // queueing a second message; different content under the same id is a
      // caller bug and must not silently replace the original request.
      const existing = r5Store.get(requestId)
      if (existing) {
        const command = r5FindCommand(requestId)
        const sameText = existing.textSha256 === r5Sha256(text)
        const sameConversation = existing.conversationId === conversationId
        if (!command || !sameText || !sameConversation) {
          return sendJson(res, 409, {
            ok: false,
            error: 'REQUEST_ID_REUSED',
            requestId,
            commandId: existing.commandId,
          })
        }
        return sendJson(res, 200, {
          ok: true,
          requestId,
          commandId: command.id,
          status: r5StatusOf(command),
          queueStatus: command.status,
          duplicate: true,
        })
      }

      const command = {
        id: 'v5-' + randomUUID(),
        kind: 'send',
        conversationId,
        text,
        timeoutMs,
        createdAt: new Date().toISOString(),
      }
      const submitted = queue.submit(command)
      if (!submitted.ok) {
        return sendJson(res, 409, {
          ok: false,
          error: 'QUEUE_BUSY',
          code: submitted.code,
          activeId: submitted.activeId ?? null,
        })
      }
      const mapping = {
        commandId: command.id,
        conversationId,
        textSha256: r5Sha256(text),
        createdAt: command.createdAt,
      }
      // The audit line is the recovery source if the registry write fails or the
      // process dies between the two writes, so it goes first.
      let auditOk = true
      try {
        append('v5-commands.ndjson', { at: command.createdAt, event: 'r5-enqueued', requestId, textSha256: r5Sha256(text), command })
      } catch {
        auditOk = false
      }
      const saved = r5Store.record(requestId, mapping)
      if (!saved.ok) {
        // The command is queued (the queue is authoritative), but the requestId
        // mapping is not durable. Say exactly that instead of answering "queued"
        // and losing the handle on restart. Never auto-resend.
        return sendJson(res, 503, {
          ok: false,
          error: 'REGISTRY_UNAVAILABLE',
          requestId,
          commandId: command.id,
          queued: true,
          recoverable: auditOk,
          registryError: saved.error,
          resend: false,
        })
      }
      return sendJson(res, 200, { ok: true, requestId, commandId: command.id, status: 'queued', duplicate: false })
    } catch (error) {
      return sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
    }
  }
}

function r5ResultHandler() {
  return async (req, res) => {
    const params = new URL(req.url, 'http://127.0.0.1').searchParams
    const requestId = String(params.get('requestId') ?? '')
    if (!R5_REQUEST_ID.test(requestId)) {
      return sendJson(res, 400, { ok: false, error: 'BAD_REQUEST_ID' })
    }
    const entry = r5Store.get(requestId)
    if (!entry) return sendJson(res, 404, { ok: false, error: 'NOT_FOUND', requestId })
    const command = r5FindCommand(requestId)
    if (!command) {
      return sendJson(res, 410, { ok: false, error: 'COMMAND_MISSING', requestId, commandId: entry.commandId })
    }
    const { available, summary } = r5Store.resultSummary(command.id)
    const terminal = ['replied', 'completed', 'failed', 'outcome_unknown'].includes(command.status)
    return sendJson(res, 200, {
      ok: true,
      requestId,
      commandId: command.id,
      conversationId: command.conversationId,
      status: r5StatusOf(command),
      queueStatus: command.status,
      resend: false,
      resultAvailable: available,
      // A finished command whose report is not on disk yet (or was lost) says so
      // explicitly; it never fabricates a completed reply.
      resultUnavailableReason: available ? null : terminal ? 'NO_PERSISTED_RESULT' : 'NOT_TERMINAL',
      turnKey: summary?.turnKey ?? null,
      assistantMessageId: summary?.assistantMessageId ?? null,
      correlation: summary?.correlation ?? null,
      basis: summary?.basis ?? null,
      resultAt: summary?.at ?? null,
      unknownReason: r5UnknownReason(command),
      createdAt: command.submittedAt ?? null,
      finishedAt: command.finishedAt ?? null,
    })
  }
}

function r5UnknownHandler() {
  return async (req, res) => {
    const params = new URL(req.url, 'http://127.0.0.1').searchParams
    const conversationId = params.get('conversationId')
    if (conversationId !== null && !/^[0-9a-zA-Z-]{8,64}$/.test(conversationId)) {
      return sendJson(res, 400, { ok: false, error: 'BAD_CONVERSATION_ID' })
    }
    const items = []
    for (const [requestId, entry] of Object.entries(r5Store.entries())) {
      if (conversationId !== null && entry.conversationId !== conversationId) continue
      const command = r5FindCommand(requestId)
      if (!command || command.status !== 'outcome_unknown') continue
      items.push({
        requestId,
        commandId: command.id,
        conversationId: command.conversationId,
        unknownReason: r5UnknownReason(command),
        finishedAt: command.finishedAt ?? null,
      })
    }
    return sendJson(res, 200, { ok: true, count: items.length, items })
  }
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
    // The disk recheck answers "is the directory still what the Host loaded?"
    // It is read-only and never feeds back into the load-time identity; a
    // mismatch here is evidence of a concurrent writer, not a reason to
    // silently re-trust the new bytes.
    const diskRelease = inspectRelease({ root: PROBE_DIR })
    const diskLoaded = inspectBuildIdentity({ root: PROBE_DIR })
    sendJson(res, 200, buildStatusBody({
      version: VERSION,
      pid: process.pid,
      at: new Date().toISOString(),
      claimed,
      audit: audit.stats(),
      queueState: queue.state(),
      identity: BUILD_IDENTITY,
      release: RELEASE_IDENTITY,
      instance: HOST_INSTANCE,
      trust: IDENTITY_TRUST,
      disk: {
        release: { ok: diskRelease.ok, reason: diskRelease.reason, digest: diskRelease.digest, mismatch: diskRelease.mismatch },
        loaded: { valid: diskLoaded.valid, reason: diskLoaded.reason, mismatch: diskLoaded.mismatch },
      },
      results: { stored: results.length, seenReplies: seenReplies.size },
    }))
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
        webCtx.webServer.register({ kind: 'exact', path: REPORT, handler: protectedHandler(reportHandler()) }),
        webCtx.webServer.register({ kind: 'exact', path: RUN, handler: protectedHandler(runHandler()) }),
        webCtx.webServer.register({ kind: 'exact', path: NEXT, handler: protectedHandler(nextHandler()) }),
        webCtx.webServer.register({ kind: 'exact', path: START, handler: protectedHandler(bodyHandler((body) => endpoints.start(body))) }),
        webCtx.webServer.register({ kind: 'exact', path: RENEW, handler: protectedHandler(bodyHandler((body) => endpoints.renew(body))) }),
        webCtx.webServer.register({ kind: 'exact', path: RESULT, handler: protectedHandler(resultHandler()) }),
        webCtx.webServer.register({ kind: 'exact', path: STATE, handler: stateHandler() }),
        webCtx.webServer.register({ kind: 'exact', path: STATUS, handler: statusHandler() }),
        webCtx.webServer.register({ kind: 'exact', path: RELEASE, handler: protectedHandler(createReleaseHandler({ endpoints, audit, append })) }),
        // V5.2-G3.6.6 T7.1-R5.1: DSH-facing R5 entry points (send / result /
        // unknown). Same protected gate and same queue as V5.
        webCtx.webServer.register({ kind: 'exact', path: R5_SEND, handler: protectedHandler(r5SendHandler()) }),
        webCtx.webServer.register({ kind: 'exact', path: R5_RESULT, handler: protectedHandler(r5ResultHandler()) }),
        webCtx.webServer.register({ kind: 'exact', path: R5_UNKNOWN, handler: protectedHandler(r5UnknownHandler()) }),
      ]
      return () => {
        for (const dispose of disposes) dispose()
      }
    }, 'chatgpt-bridge-probe: report + v5 routes')
  })
}

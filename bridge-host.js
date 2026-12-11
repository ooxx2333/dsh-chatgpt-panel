/**
 * Host half of the ChatGPT bridge, folded into the ChatGPT panel bundle.
 *
 * The sidebar ChatGPT tab is an Electron <webview> inside the DSH renderer. Only
 * a Client plugin (running in that renderer) can reach it, so this host half is
 * nothing but a queue + result store on the local web server:
 *
 *   POST /ask   { text, requestId?, conversationId?, url?, timeoutMs? } -> { id }
 *   GET  /job   (polled by the renderer)  -> { job|null }  ?client= &webviews= &conv=
 *   POST /done  { id, ok, reply, error, meta } -> { ok }
 *   GET  /wait  ?id=&timeoutMs=  (long poll for the caller) -> { state, reply }
 *   GET  /state ?full=1          -> counts, heartbeat, recent jobs, conversations
 *
 * Loopback only: the DSH web server is not exposed off this machine, so there is
 * deliberately no auth layer here. Anything that can reach the port could type
 * into the user's ChatGPT tab, which is the same reach the user already has.
 *
 * Three things beyond the bare queue:
 *   - idempotency: a repeated `requestId` (or the same text within 8s) returns the
 *     original job instead of sending twice;
 *   - conversation memory: an /ask without a target continues whatever
 *     conversation the page was last on, so follow-ups stay in the same thread;
 *   - rollover bookkeeping: when the client reports a context-limit continuation,
 *     the new conversation id becomes the remembered one.
 */
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'

const BASE = '/plugins/dsh-chatgpt-panel/bridge'
const ROUTES = {
  ask: BASE + '/ask',
  job: BASE + '/job',
  done: BASE + '/done',
  wait: BASE + '/wait',
  state: BASE + '/state',
  ping: BASE + '/ping',
}

const HOME = process.env.DSH_HOME ?? join(homedir(), '.dsh')
const DIR = join(HOME, 'chatgpt-panel', 'bridge')
const LOG = join(DIR, 'jobs.ndjson')

const jobs = new Map()
const MAX_JOBS = 200
/** requestId -> job id, so a retried request never sends twice. */
const byRequest = new Map()
/** conversationId -> { id, firstSeenAt, lastJobAt, jobs } */
const conversations = new Map()

let askSeq = 0
let lastClientSeenAt = null
let lastClientId = null
let lastClientWebviews = null
/** The conversation the page is currently on (reported by the client heartbeat). */
let lastConversationId = ''
/** Code tag the renderer reports, so a stale bundle is visible from /state. */
let lastClientCode = ''
/** clientId -> { code, webviews, seenAt } for the last few pollers (stale bundles are visible here). */
const seenClients = new Map()
let lastRollover = null

function log(entry) {
  try {
    mkdirSync(DIR, { recursive: true })
    appendFileSync(LOG, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n')
  } catch {
    // logging must never break the bridge
  }
}

function sendJson(res, code, payload) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(payload))
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = ''
    req.on('data', (chunk) => {
      body += chunk
      if (body.length > 400_000) req.destroy()
    })
    req.on('end', () => resolve(body))
    req.on('error', reject)
  })
}

function pruned() {
  if (jobs.size <= MAX_JOBS) return
  const finished = [...jobs.values()].filter((job) => job.state !== 'queued' && job.state !== 'claimed')
  for (const job of finished.slice(0, jobs.size - MAX_JOBS)) {
    jobs.delete(job.id)
    if (job.requestId) byRequest.delete(job.requestId)
  }
}

function fingerprint(text) {
  return createHash('sha1').update(text).digest('hex').slice(0, 16)
}

function activeJob() {
  return [...jobs.values()].find((job) => job.state === 'queued' || job.state === 'claimed') ?? null
}

function remember(conversationId, job) {
  if (!conversationId) return
  const entry = conversations.get(conversationId) ?? {
    id: conversationId,
    firstSeenAt: new Date().toISOString(),
    lastJobAt: null,
    jobs: 0,
  }
  entry.lastJobAt = new Date().toISOString()
  entry.jobs += 1
  conversations.set(conversationId, entry)
  if (conversations.size > 40) {
    const oldest = [...conversations.values()].sort((a, b) => String(a.lastJobAt).localeCompare(String(b.lastJobAt)))[0]
    if (oldest) conversations.delete(oldest.id)
  }
  if (job) log({ event: 'conversation', id: job.id, conversationId })
}

function targetOf(body) {
  const conversationId = String(body.conversationId ?? '').trim()
  const url = String(body.url ?? '').trim()
  if (conversationId && !/^[0-9a-zA-Z_-]{8,80}$/.test(conversationId)) return { error: 'BAD_CONVERSATION_ID' }
  if (url && !/^https:\/\/chatgpt\.com\//.test(url)) return { error: 'BAD_URL' }
  if (conversationId) return { conversationId, url: '' }
  if (url) return { conversationId: '', url }
  // No explicit target: continue the conversation the page was last on.
  return { conversationId: lastConversationId, url: '' }
}

async function askHandler(req, res) {
  try {
    const body = JSON.parse((await readBody(req)) || '{}')
    const text = String(body.text ?? '')
    if (text.length < 1 || text.length > 20000) {
      return sendJson(res, 400, { ok: false, error: 'BAD_TEXT_LENGTH', length: text.length })
    }
    const requestId = String(body.requestId ?? '').trim().slice(0, 120)

    // Idempotency: the same requestId always answers with the same job.
    if (requestId !== '') {
      const known = byRequest.get(requestId)
      if (known !== undefined) {
        const job = jobs.get(known)
        if (job) {
          log({ event: 'ask-duplicate', id: job.id, requestId })
          return sendJson(res, 200, { ok: true, id: job.id, duplicate: true, state: job.state })
        }
      }
    }

    const target = targetOf(body)
    if (target.error) return sendJson(res, 400, { ok: false, error: target.error })

    const active = activeJob()
    if (active) {
      // A byte-identical retry that lands while the first copy is still in flight
      // is treated as the same request, not as a second message.
      if (fingerprint(text) === active.fingerprint) {
        log({ event: 'ask-merged', id: active.id, reason: 'active-identical' })
        return sendJson(res, 200, { ok: true, id: active.id, duplicate: true, state: active.state })
      }
      return sendJson(res, 409, { ok: false, error: 'BUSY', activeId: active.id })
    }

    const recent = [...jobs.values()]
      .filter((job) => job.fingerprint === fingerprint(text) && job.createdAt && Date.now() - Date.parse(job.createdAt) < 8000)
      .pop()
    if (recent && requestId === '') {
      log({ event: 'ask-merged', id: recent.id, reason: 'recent-identical' })
      return sendJson(res, 200, { ok: true, id: recent.id, duplicate: true, state: recent.state })
    }

    const timeoutMs = Math.min(Math.max(Number(body.timeoutMs ?? 180_000), 10_000), 600_000)
    const job = {
      id: 'ask-' + randomUUID(),
      seq: ++askSeq,
      state: 'queued',
      text,
      fingerprint: fingerprint(text),
      requestId: requestId === '' ? null : requestId,
      conversationId: target.conversationId,
      url: target.url,
      timeoutMs,
      createdAt: new Date().toISOString(),
      claimedAt: null,
      finishedAt: null,
      clientId: null,
      reply: null,
      error: null,
      meta: null,
    }
    jobs.set(job.id, job)
    if (requestId !== '') byRequest.set(requestId, job.id)
    pruned()
    log({
      event: 'ask',
      id: job.id,
      chars: text.length,
      requestId: job.requestId,
      conversationId: job.conversationId || null,
      url: job.url || null,
      urlRequested: String(body.url ?? '').trim() || null,
    })
    sendJson(res, 200, { ok: true, id: job.id })
  } catch (error) {
    sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
  }
}

function jobHandler(req, res) {
  const params = new URL(req.url, 'http://127.0.0.1').searchParams
  lastClientSeenAt = new Date().toISOString()
  lastClientId = params.get('client') || null
  const webviews = Number(params.get('webviews'))
  if (Number.isFinite(webviews)) lastClientWebviews = webviews
  const conv = String(params.get('conv') ?? '').trim()
  const code = String(params.get('code') ?? '').trim()
  if (code) lastClientCode = code.slice(0, 24)
  if (lastClientId) {
    seenClients.set(lastClientId, { code: lastClientCode, webviews: lastClientWebviews, seenAt: lastClientSeenAt })
    while (seenClients.size > 6) seenClients.delete(seenClients.keys().next().value)
  }
  if (conv !== '') {
    if (conv !== lastConversationId) log({ event: 'page-conversation', conversationId: conv })
    lastConversationId = conv
  }

  const job = [...jobs.values()].find((item) => item.state === 'queued')
  if (!job) return sendJson(res, 200, { ok: true, job: null, seen: lastClientSeenAt, conversationId: lastConversationId })
  job.state = 'claimed'
  job.claimedAt = new Date().toISOString()
  job.clientId = lastClientId
  log({ event: 'claim', id: job.id, clientId: job.clientId, conversationId: job.conversationId || null })
  sendJson(res, 200, {
    ok: true,
    job: {
      id: job.id,
      text: job.text,
      conversationId: job.conversationId,
      url: job.url,
      timeoutMs: job.timeoutMs,
    },
    seen: lastClientSeenAt,
  })
}

async function pingHandler(req, res) {
  try {
    const body = JSON.parse((await readBody(req)) || '{}')
    const clientId = String(body.clientId ?? '').trim().slice(0, 64) || '(unnamed)'
    lastClientSeenAt = new Date().toISOString()
    lastClientId = clientId
    if (body.webviews !== undefined) lastClientWebviews = Number(body.webviews) || 0
    if (body.code !== undefined) lastClientCode = String(body.code ?? '').slice(0, 16)
    if (body.conv !== undefined) {
      const conv = String(body.conv ?? '')
      if (conv !== lastConversationId) {
        if (conv) log({ event: 'page-conversation', conversationId: conv })
        lastConversationId = conv
      }
    }
    seenClients.set(clientId, { code: lastClientCode, webviews: lastClientWebviews, seenAt: lastClientSeenAt })
    while (seenClients.size > 6) seenClients.delete(seenClients.keys().next().value)
    const active = activeJob()
    sendJson(res, 200, { ok: true, activeId: active?.id ?? null, activeState: active?.state ?? null })
  } catch (error) {
    sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
  }
}

/** A claimed job whose renderer stopped pinging is dead: fail it instead of waiting forever. */
const STALL_MS = 45_000

function sweepStalls() {
  const job = activeJob()
  if (!job || job.state !== 'claimed') return
  const claimed = job.claimedAt ? Date.parse(job.claimedAt) : Date.now()
  const last = lastClientSeenAt ? Date.parse(lastClientSeenAt) : claimed
  const idleMs = Date.now() - Math.max(claimed, last)
  if (idleMs < STALL_MS) return
  job.state = 'failed'
  job.finishedAt = new Date().toISOString()
  job.error = 'CLIENT_STALLED'
  job.meta = {
    idleMs,
    lastSeenAt: lastClientSeenAt,
    claimedAt: job.claimedAt,
    hint: '渲染端不再心跳：重开面板或重启 DSH；这一单不会自己恢复',
  }
  log({ event: 'stalled', id: job.id, idleMs })
}

async function doneHandler(req, res) {
  try {
    const body = JSON.parse((await readBody(req)) || '{}')
    const job = jobs.get(String(body.id ?? ''))
    if (!job) return sendJson(res, 404, { ok: false, error: 'UNKNOWN_JOB' })
    if (job.state === 'done' || job.state === 'failed') return sendJson(res, 200, { ok: true, duplicate: true })
    job.state = body.ok === true ? 'done' : 'failed'
    job.finishedAt = new Date().toISOString()
    job.reply = body.ok === true ? String(body.reply ?? '') : null
    job.error = body.ok === true ? null : String(body.error ?? 'UNKNOWN')
    job.meta = body.meta ?? null

    const usedConversation = String(job.meta?.conversationId ?? job.conversationId ?? '').trim()
    if (job.state === 'done' && usedConversation !== '') remember(usedConversation, job)

    // A context-limit continuation re-homes the thread: remember the new one.
    const rollover = job.meta?.contextLimit
    if (rollover && rollover.newConversationId) {
      lastRollover = {
        at: new Date().toISOString(),
        jobId: job.id,
        from: usedConversation || rollover.oldConversationId || null,
        to: rollover.newConversationId,
      }
      lastConversationId = rollover.newConversationId
      remember(rollover.newConversationId, job)
      log({ event: 'context-rollover', id: job.id, ...lastRollover })
    }

    log({
      event: job.state,
      id: job.id,
      chars: job.reply ? job.reply.length : 0,
      error: job.error,
      meta: job.meta,
    })
    sendJson(res, 200, { ok: true })
  } catch (error) {
    sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
  }
}

function waitHandler(req, res) {
  const params = new URL(req.url, 'http://127.0.0.1').searchParams
  const id = String(params.get('id') ?? '')
  const timeoutMs = Math.min(Math.max(Number(params.get('timeoutMs') ?? 25_000), 1_000), 120_000)
  const started = Date.now()
  const job = jobs.get(id)
  if (!job) return sendJson(res, 404, { ok: false, error: 'UNKNOWN_JOB' })
  const answer = () => {
    if (job.state === 'done' || job.state === 'failed') {
      return sendJson(res, 200, {
        ok: job.state === 'done',
        state: job.state,
        id: job.id,
        reply: job.reply,
        error: job.error,
        meta: job.meta,
        elapsedMs: Date.now() - started,
      })
    }
    if (Date.now() - started >= timeoutMs) {
      return sendJson(res, 200, { ok: true, state: job.state, id: job.id, pending: true, elapsedMs: Date.now() - started })
    }
    return setTimeout(answer, 300)
  }
  answer()
}

function stateHandler(req, res) {
  const params = new URL(req.url, 'http://127.0.0.1').searchParams
  const include = []
  if (params.get('full') === '1') {
    for (const job of [...jobs.values()].slice(-10)) include.push({ ...job, text: job.text.slice(0, 200) })
  }
  const lastDone = [...jobs.values()].filter((job) => job.state === 'done').pop() ?? null
  sendJson(res, 200, {
    ok: true,
    pid: process.pid,
    at: new Date().toISOString(),
    asks: askSeq,
    active: activeJob() === null ? 0 : 1,
    activeId: activeJob()?.id ?? null,
    client: {
      lastSeenAt: lastClientSeenAt,
      clientId: lastClientId,
      webviews: lastClientWebviews,
      conversationId: lastConversationId,
      code: lastClientCode,
      clients: [...seenClients.entries()].map(([id, item]) => ({ id, ...item })),
    },
    conversations: [...conversations.values()].slice(-10),
    rollover: lastRollover,
    lastJob: lastDone
      ? {
          id: lastDone.id,
          finishedAt: lastDone.finishedAt,
          chars: lastDone.reply ? lastDone.reply.length : 0,
          head: lastDone.reply ? lastDone.reply.replace(/\s+/g, ' ').slice(0, 160) : null,
          error: lastDone.error ?? null,
        }
      : null,
    recent: include,
    log: LOG,
  })
}

export function installBridge(ctx) {
  ctx.inject(['webServer'], (webCtx) => {
    ctx.effect(() => {
      const disposers = [
        webCtx.webServer.register({ kind: 'exact', path: ROUTES.ask, handler: askHandler }),
        webCtx.webServer.register({ kind: 'exact', path: ROUTES.job, handler: jobHandler }),
        webCtx.webServer.register({ kind: 'exact', path: ROUTES.done, handler: doneHandler }),
        webCtx.webServer.register({ kind: 'exact', path: ROUTES.wait, handler: waitHandler }),
        webCtx.webServer.register({ kind: 'exact', path: ROUTES.state, handler: stateHandler }),
        webCtx.webServer.register({ kind: 'exact', path: ROUTES.ping, handler: pingHandler }),
      ]
      return () => {
        for (const dispose of disposers) dispose()
      }
    }, 'chatgpt-panel: bridge routes')
    ctx.effect(() => {
      const timer = setInterval(sweepStalls, 5_000)
      return () => clearInterval(timer)
    }, 'chatgpt-panel: bridge stall sweep')
  })
}

// Surface the bridge route base so the panel card and docs stay in sync.
export const BRIDGE_BASE = BASE

export function bridgeVersion() {
  try {
    return JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version
  } catch {
    return 'unknown'
  }
}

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
import { appendFileSync, closeSync, copyFileSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync, writeSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'

const BASE = '/plugins/dsh-chatgpt-panel/bridge'
/**
 * Jobs are only handed to renderers running this build. Old windows stay open
 * for days and would otherwise claim jobs with their stale bundle (and hang).
 * Bump together with client.js `BUILD`.
 */
const REQUIRED_CLIENT_CODE = 'b183'
const ROUTES = {
  ask: BASE + '/ask',
  job: BASE + '/job',
  done: BASE + '/done',
  wait: BASE + '/wait',
  state: BASE + '/state',
  ping: BASE + '/ping',
  jobs: BASE + '/jobs',
  cancel: BASE + '/cancel',
  exec: BASE + '/exec',
  projects: BASE + '/projects',
}

const HOME = process.env.DSH_HOME ?? join(homedir(), '.dsh')
const DIR = join(HOME, 'chatgpt-panel', 'bridge')
const LOG = join(DIR, 'jobs.ndjson')
/** Durable conversation ledger (R7.1): survives a DSH restart so turn history is not lost. */
const LEDGER = join(DIR, 'conversations.json')
/** R7.3: durable job table, so a host restart keeps queued/terminal jobs (and does not resend). */
const JOBS_FILE = join(DIR, 'jobs-state.json')
/** R9: projects — name + repo + one ChatGPT conversation each, edited from the panel. */
const PROJECTS_FILE = join(DIR, 'projects.json')

/**
 * A project is the unit the user works in: { id, name, repo, conversationId, url }.
 * One project = one repo + one dedicated ChatGPT conversation, so contexts never mix.
 */
function readProjects() {
  try {
    const parsed = JSON.parse(readFileSync(PROJECTS_FILE, 'utf8'))
    const list = Array.isArray(parsed) ? parsed : parsed?.projects
    if (!Array.isArray(list)) return []
    return list
      .filter((item) => item && typeof item === 'object')
      .map((item) => ({
        id: String(item.id ?? '').slice(0, 60),
        name: String(item.name ?? '').slice(0, 80),
        repo: String(item.repo ?? '').slice(0, 500),
        conversationId: String(item.conversationId ?? '').slice(0, 80),
        url: String(item.url ?? '').slice(0, 400),
      }))
      .filter((item) => item.id !== '' && item.name !== '')
  } catch {
    return []
  }
}

function writeProjects(list) {
  mkdirSync(DIR, { recursive: true })
  writeFileSync(PROJECTS_FILE, JSON.stringify({ projects: list }, null, 2), 'utf8')
}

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
/** Whether the panel page is hidden (Electron throttles timers on hidden pages to ~1/min). */
let lastClientHidden = null
let lastClientView = ''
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
/**
 * R7.3: the job table is the host's source of truth, so it is written to disk on
 * every mutation (atomic tmp+rename). Only the last MAX_JOBS are kept.
 */
let saveSeq = 0
function saveJobs() {
  try {
    mkdirSync(DIR, { recursive: true })
    const list = [...jobs.values()].slice(-MAX_JOBS)
    // The retention trim must not leave byRequest pointing at dropped jobs, or a
    // replay would "hit" an index whose task is gone (R7.3 review: dangling index).
    const keptIds = new Set(list.map((job) => String(job.id)))
    const index = [...byRequest.entries()]
      .filter(([, id]) => keptIds.has(String(id)))
      .slice(-MAX_JOBS)
    const payload = { at: new Date().toISOString(), seq: ++saveSeq, jobs: list, byRequest: index }
    const tmp = JOBS_FILE + '.tmp'
    const data = JSON.stringify(payload)
    const fd = openSync(tmp, 'w')
    try {
      writeSync(fd, data)
      fsyncSync(fd) // page-level durability before the rename makes it visible
    } finally {
      closeSync(fd)
    }
    renameSync(tmp, JOBS_FILE)
  } catch (error) {
    log({ event: 'persist-failed', error: String(error?.message ?? error) })
  }
}

/**
 * Restore jobs on host start. A `claimed` job means the page was mid-flight when
 * the host died: whether the message went out is unknowable, so it is failed as
 * HOST_RESTART_UNKNOWN and never auto-resent (same rule as SEND_OUTCOME_UNKNOWN).
 * `queued` jobs stay queued; `done`/`failed`/`canceled` stay terminal.
 */
function loadJobs() {
  let raw
  let text
  try { text = readFileSync(JOBS_FILE, 'utf8') } catch { return }
  try {
    raw = JSON.parse(text)
  } catch (error) {
    // A corrupt file must not silently become an empty queue: that would lose the
    // claimed/queued evidence and invite a resend. Keep a copy and say so.
    let backup = null
    try {
      backup = JOBS_FILE + '.corrupt-' + Date.now()
      copyFileSync(JOBS_FILE, backup)
    } catch {}
    log({ event: 'jobs-state-corrupt', backup, bytes: String(text).length, error: String(error?.message ?? error) })
    return
  }
  try {
    for (const job of raw.jobs ?? []) { if (job?.id) jobs.set(String(job.id), job) }
    for (const [key, id] of raw.byRequest ?? []) byRequest.set(String(key), String(id))
    let recovered = 0
    for (const job of jobs.values()) {
      if (job.state !== 'claimed') continue
      if (!setState(job, 'failed')) continue
      job.finishedAt = new Date().toISOString()
      job.error = 'HOST_RESTART_UNKNOWN'
      job.meta = { ...(job.meta ?? {}), restart: { claimedAt: job.claimedAt ?? null, clientId: job.clientId ?? null, at: job.finishedAt } }
      recovered += 1
      log({ event: 'host-restart-unknown', id: job.id, clientId: job.clientId ?? null })
    }
    log({ event: 'jobs-restored', count: jobs.size, recovered })
  } catch (error) {
    log({ event: 'restore-failed', error: String(error?.message ?? error) })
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

/**
 * R7.2.3: the task lifecycle is a small state machine. Every state change goes
 * through setState(), so an illegal jump (done -> claimed, canceled -> done)
 * fails loudly instead of silently resurrecting a finished task.
 *   queued  -> claimed | canceled | failed
 *   claimed -> done | failed | canceled | claimed (second window takes over)
 *   done / failed / canceled are terminal.
 */
const TRANSITIONS = {
  queued: ['claimed', 'canceled', 'failed'],
  claimed: ['claimed', 'done', 'failed', 'canceled'],
  done: [],
  failed: [],
  canceled: [],
}

function setState(job, next, patch = {}) {
  const allowed = TRANSITIONS[job.state] ?? []
  if (!allowed.includes(next)) {
    log({ event: 'state-refused', id: job.id, from: job.state, to: next })
    return false
  }
  const from = job.state
  job.state = next
  Object.assign(job, patch)
  log({ event: 'state', id: job.id, from, to: next })
  saveJobs()
  return true
}

function activeJob() {
  return [...jobs.values()].find((job) => job.state === 'queued' || job.state === 'claimed') ?? null
}

/** R8: every turn that is queued or claimed, oldest first. */
function activeJobs() {
  return [...jobs.values()].filter((job) => job.state === 'queued' || job.state === 'claimed')
}

/** R8: turns actually being executed right now. */
function claimedJobs() {
  return [...jobs.values()].filter((job) => job.state === 'claimed')
}

/**
 * R8: the scheduling slot a job occupies — one per conversation. A job without a
 * conversation ([[exec]], a throwaway send) gets a private slot so two of them
 * never block each other.
 */
function slotKey(job) {
  return job.conversationId ? 'c:' + job.conversationId : 'j:' + job.id
}

/** How many conversations may run at once. Env override is for tests only. */
const MAX_INFLIGHT = Math.min(Math.max(Number(process.env.DSH_CHATGPT_MAX_INFLIGHT ?? 2) || 2, 1), 4)

/**
 * 认领后失联的窗口（崩溃/关窗）：超过 timeoutMs（至少 30s）还没 /done，判 CLAIM_LOST。
 * 只失败不重排：这一刻“发没发出去”说不清，自动重发可能让 ChatGPT 重复回答。
 */
const CLAIM_GRACE_MS = 30_000
function finishStaleClaims() {
  const now = Date.now()
  for (const job of jobs.values()) {
    if (job.state !== 'claimed' || !job.claimedAt) continue
    const limit = Math.max(Number(job.timeoutMs) || 0, CLAIM_GRACE_MS)
    const age = now - Date.parse(job.claimedAt)
    if (age <= limit) continue
    if (!setState(job, 'failed')) continue
    job.finishedAt = new Date().toISOString()
    job.error = 'CLAIM_LOST'
    job.meta = { ...(job.meta ?? {}), claimLost: { clientId: job.clientId, claimedAt: job.claimedAt, ageMs: age } }
    if (job.conversationId) remember(String(job.conversationId), job)
    log({ event: 'claim-lost', id: job.id, clientId: job.clientId, ageMs: age })
  }
}

/**
 * Every bridge request first finishes claims whose window is gone. The sweep is
 * cheap, so it is wrapped around the whole route instead of repeated inline:
 * a read (/jobs, /state) must never report a claim that is already lost.
 */
function withSweep(handler) {
  return (req, res) => {
    res.on('finish', saveJobs)
    finishStaleClaims()
    return handler(req, res)
  }
}

function ledgerEntry(conversationId) {
  return (
    conversations.get(conversationId) ?? {
      id: conversationId,
      firstSeenAt: new Date().toISOString(),
      lastJobAt: null,
      jobs: 0,
      /** R7.1: last turn seen in this conversation, so a follow-up can be tied to a turn. */
      lastTurnKey: null,
      lastMessageId: null,
      lastAssistantCount: null,
      lastDoneAt: null,
      lastError: null,
    }
  )
}

function saveLedger() {
  try {
    mkdirSync(DIR, { recursive: true })
    writeFileSync(LEDGER, JSON.stringify([...conversations.values()], null, 2))
  } catch {
    // Ledger persistence must never break a send.
  }
}

function loadLedger() {
  try {
    const rows = JSON.parse(readFileSync(LEDGER, 'utf8'))
    for (const row of Array.isArray(rows) ? rows : []) {
      if (row && typeof row.id === 'string' && row.id !== '') conversations.set(row.id, row)
    }
  } catch {
    // First run, or an unreadable ledger: start empty.
  }
}

function remember(conversationId, job) {
  if (!conversationId) return
  const entry = ledgerEntry(conversationId)
  entry.lastJobAt = new Date().toISOString()
  entry.jobs += 1
  const meta = job?.meta ?? null
  if (job?.state === 'done') {
    entry.lastDoneAt = entry.lastJobAt
    entry.lastError = null
  }
  if (job?.state === 'failed') entry.lastError = job.error || 'FAILED'
  if (meta) {
    if (meta.turnKey) entry.lastTurnKey = String(meta.turnKey).slice(0, 80)
    if (meta.messageId) entry.lastMessageId = String(meta.messageId).slice(0, 80)
    const count = Number(meta.assistantCount)
    if (Number.isFinite(count)) entry.lastAssistantCount = count
    if (meta.conversationMismatch) entry.lastError = 'CONVERSATION_MISMATCH'
  }
  conversations.set(conversationId, entry)
  if (conversations.size > 40) {
    const oldest = [...conversations.values()].sort((a, b) => String(a.lastJobAt).localeCompare(String(b.lastJobAt)))[0]
    if (oldest) conversations.delete(oldest.id)
  }
  saveLedger()
  if (job) log({ event: 'conversation', id: job.id, conversationId })
}

loadLedger()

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

const PROXY_PORT = Number(process.env.DSH_PROXY_PORT || 7891)
let proxyState = { checkedAt: 0, applied: false, server: '', note: '' }

function runPwsh(script) {
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, timeout: 25000 },
      (error, stdout, stderr) => {
        if (error) reject(new Error(String(stderr || error.message).replace(/\s+/g, ' ').trim().slice(0, 300)))
        else resolve(String(stdout).trim())
      },
    )
  })
}

/**
 * The sidebar ChatGPT tab is an Electron <webview>, and Chromium takes the proxy
 * from the Windows system settings — not from the DSH process environment. On a
 * network where chatgpt.com is only reachable through the local proxy the guest
 * otherwise lands on `chrome-error://` with -118 ERR_CONNECTION_TIMED_OUT.
 * "启动" therefore points the system proxy at the DSH proxy port first.
 */
async function ensureSystemProxy() {
  if (process.platform !== 'win32') return { skipped: 'not-win32' }
  if (Date.now() - proxyState.checkedAt < 60000) return proxyState
  const quote = "'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'"
  const script = [
    '$key = ' + quote,
    '$p = Get-ItemProperty -Path $key',
    "$want = '127.0.0.1:" + PROXY_PORT + "'",
    'if ($p.ProxyEnable -eq 1 -and $p.ProxyServer -eq $want) { "already"; exit 0 }',
    "$prev = 'enable=' + $p.ProxyEnable + ';server=' + $p.ProxyServer",
    'Set-ItemProperty -Path $key -Name ProxyEnable -Value 1',
    'Set-ItemProperty -Path $key -Name ProxyServer -Value $want',
    "Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class DshWIR { [DllImport(\"wininet.dll\")] public static extern bool InternetSetOption(IntPtr h, int o, IntPtr b, int l); }'",
    '[DshWIR]::InternetSetOption([IntPtr]::Zero, 39, [IntPtr]::Zero, 0) | Out-Null',
    '[DshWIR]::InternetSetOption([IntPtr]::Zero, 37, [IntPtr]::Zero, 0) | Out-Null',
    '"changed " + $prev',
  ].join('; ')
  try {
    const out = await runPwsh(script)
    proxyState = {
      checkedAt: Date.now(),
      applied: out.startsWith('changed'),
      server: '127.0.0.1:' + PROXY_PORT,
      note: out.slice(0, 200),
    }
  } catch (error) {
    proxyState = { checkedAt: Date.now(), applied: false, server: '127.0.0.1:' + PROXY_PORT, note: '', error: String(error.message).slice(0, 200) }
  }
  log({ event: 'ensure-proxy', ...proxyState })
  return proxyState
}

async function askHandler(req, res) {
  try {
    const body = JSON.parse((await readBody(req)) || '{}')
    const text = String(body.text ?? '')
    if (text.length < 1 || text.length > 20000) {
      return sendJson(res, 400, { ok: false, error: 'BAD_TEXT_LENGTH', length: text.length })
    }
    const requestId = String(body.requestId ?? '').trim().slice(0, 120)

    // Every round, including a hand-typed one, waits for the system proxy to be
    // pointed at the local proxy port. Cached for 60s so back-to-back sends are free.
    finishStaleClaims()
    const proxy = await ensureSystemProxy()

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

    // R8: turns are serialised per conversation, not globally. Another
    // conversation being busy no longer blocks this send; it only queues.
    const requestedConv = target.conversationId || lastConversationId
    const active = claimedJobs().find((job) => {
      const conv = job.conversationId || ''
      return conv !== '' && requestedConv !== '' && conv === requestedConv
    })
    if (active) {
      // A byte-identical retry that lands while the first copy is still in flight
      // is treated as the same request, not as a second message.
      if (fingerprint(text) === active.fingerprint) {
        log({ event: 'ask-merged', id: active.id, reason: 'active-identical' })
        return sendJson(res, 200, { ok: true, id: active.id, duplicate: true, state: active.state })
      }
      log({ event: 'ask-conversation-busy', id: active.id, requested: requestedConv, current: active.conversationId })
      return sendJson(res, 409, {
        ok: false,
        error: 'CONVERSATION_BUSY',
        activeId: active.id,
        activeConversationId: active.conversationId || null,
        requestedConversationId: requestedConv || null,
      })
    }

    const recent = [...jobs.values()]
      .filter((job) => job.fingerprint === fingerprint(text) && job.createdAt && Date.now() - Date.parse(job.createdAt) < 8000)
      .pop()
    if (recent && requestId === '') {
      log({ event: 'ask-merged', id: recent.id, reason: 'recent-identical' })
      return sendJson(res, 200, { ok: true, id: recent.id, duplicate: true, state: recent.state })
    }

    const timeoutMs = Math.min(Math.max(Number(body.timeoutMs ?? 180_000), 10_000), 600_000)
    // 谁能领这个任务：window-bound 只认发起窗口（面板「启动」），headless 允许任意在线窗口（外部脚本）。
    // 不显式声明就拒绝，别把 owner=null 悄悄解释成“谁都能领”。
    const rawPolicy = String(body.claimPolicy ?? '').trim()
    const clientId = String(body.clientId ?? '').trim().slice(0, 64) || ''
    const claimPolicy = rawPolicy || (clientId ? 'window-bound' : '')
    if (claimPolicy === '') {
      return sendJson(res, 400, { ok: false, error: 'CLAIM_POLICY_REQUIRED', hint: 'claimPolicy=window-bound|headless|refuse' })
    }
    if (claimPolicy !== 'window-bound' && claimPolicy !== 'headless' && claimPolicy !== 'refuse') {
      return sendJson(res, 400, { ok: false, error: 'CLAIM_POLICY_UNKNOWN', claimPolicy })
    }
    const job = {
      id: 'ask-' + randomUUID(),
      seq: ++askSeq,
      state: 'queued',
      text,
      fingerprint: fingerprint(text),
      requestId: requestId === '' ? null : requestId,
      /** 哪个窗口发起的：只有它自己来认领，别的窗口不能抢。 */
      owner: clientId || null,
      claimPolicy,
      conversationId: target.conversationId,
      /** R9: which project this job belongs to (UI groups running counts per project). */
      projectId: String(body.projectId ?? '').trim().slice(0, 60) || null,
      /** What the caller explicitly asked for; used to flag a page-side mismatch at /done. */
      requestedConversationId: target.conversationId || '',
      conversationIdSource: target.conversationId ? 'request' : null,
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
    const ahead = [...jobs.values()].filter((item) => item !== job && item.state === 'queued' && slotKey(item) === slotKey(job)).length
    log({
      event: 'ask',
      id: job.id,
      chars: text.length,
      requestId: job.requestId,
      conversationId: job.conversationId || null,
      url: job.url || null,
      urlRequested: String(body.url ?? '').trim() || null,
    })
    sendJson(res, 200, {
      ok: true,
      id: job.id,
      proxy,
      // R8: 1 = will be picked up next; >1 = someone is ahead in this conversation.
      position: ahead + 1,
      queued: ahead > 0,
    })
  } catch (error) {
    sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
  }
}

/** "b172" -> 172; anything unrecognised counts as 0 (oldest). */
function clientCodeNumber(code) {
  const match = /^b(\d+)$/.exec(String(code ?? '').trim())
  return match ? Number(match[1]) : 0
}

/**
 * R7.4: run arbitrary JS inside the sidebar's ChatGPT <webview>. The sidebar page
 * is an Electron guest, not the user's Chromium, so neither a browser extension
 * nor CDP can reach it; the only channel is this plugin's own client. The payload
 * is a job of the same queue, so ownership / timeouts / persistence all apply.
 *
 *   POST /exec { script, url?, clientId?, timeoutMs? } -> { id }
 *   GET  /wait?id=            -> { state, reply:{ ok, result, error } }
 */
async function execHandler(req, res) {
  try {
    const body = JSON.parse((await readBody(req)) || '{}')
    const script = String(body.script ?? '')
    if (script.length < 1 || script.length > 200_000) {
      return sendJson(res, 400, { ok: false, error: 'BAD_SCRIPT_LENGTH', length: script.length })
    }
    const busyExec = activeJobs().find((item) => item.id.startsWith('exec-'))
    if (busyExec) return sendJson(res, 409, { ok: false, error: 'BUSY', activeId: busyExec.id })
    // An old bundle would type "[[exec]] …" into the composer as a message. Only
    // hand the script to a client that knows the verb.
    if (clientCodeNumber(lastClientCode) < 172) {
      return sendJson(res, 409, { ok: false, error: 'CLIENT_TOO_OLD', clientCode: lastClientCode || null, hint: '刷新面板到 b172（或重启 DSH）后再试' })
    }
    const clientId = String(body.clientId ?? '').trim().slice(0, 64) || ''
    const timeoutMs = Math.min(Math.max(Number(body.timeoutMs ?? 120_000), 10_000), 600_000)
    const job = {
      id: 'exec-' + randomUUID(),
      seq: ++askSeq,
      state: 'queued',
      text: '[[exec]] ' + script,
      fingerprint: fingerprint(script),
      requestId: null,
      owner: clientId || null,
      claimPolicy: clientId ? 'window-bound' : 'headless',
      conversationId: '',
      requestedConversationId: '',
      conversationIdSource: null,
      url: String(body.url ?? '').trim() || '',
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
    pruned()
    saveJobs()
    log({ event: 'exec', id: job.id, chars: script.length, url: job.url || null })
    sendJson(res, 200, { ok: true, id: job.id })
  } catch (error) {
    sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
  }
}

function jobHandler(req, res) {
  finishStaleClaims()
  const params = new URL(req.url, 'http://127.0.0.1').searchParams
  lastClientSeenAt = new Date().toISOString()
  lastClientId = params.get('client') || null
  const webviews = Number(params.get('webviews'))
  if (Number.isFinite(webviews)) lastClientWebviews = webviews
  const conv = String(params.get('conv') ?? '').trim()
  const code = String(params.get('code') ?? '').trim()
  if (code) lastClientCode = code.slice(0, 24)
  if (lastClientId) {
    seenClients.set(lastClientId, { ...seenClients.get(lastClientId), code: lastClientCode, webviews: lastClientWebviews, seenAt: lastClientSeenAt, view: seenClients.get(lastClientId)?.view ?? '' })
    while (seenClients.size > 6) seenClients.delete(seenClients.keys().next().value)
  }
  if (conv !== '') {
    if (conv !== lastConversationId) log({ event: 'page-conversation', conversationId: conv })
    lastConversationId = conv
  }

  // Which pages this renderer actually has open. A window without the target
  // chat must not claim: it would sit waiting for a composer that never comes.
  const pages = String(params.get('pages') ?? '')
    .split('|')
    .map((item) => item.trim())
    .filter(Boolean)
  if (lastClientId) seenClients.set(lastClientId, { ...seenClients.get(lastClientId), pages: pages.slice(0, 3) })
  const canServe = (item) => {
    // headless 的语义就是「任何窗口都行，认领后自己导航过去」：不校验 pages。
    if (item.claimPolicy === 'headless') return true
    // 没报 pages 的窗口（旧 bundle 或一个 ChatGPT 标签都没开的面板）仍可领任务：
    // 它认领后自己会开标签导航过去。多窗口互抢由 owner + 15s 心跳兜住。
    if (pages.length === 0) return true
    const url = String(item.url ?? '')
    const cid = String(item.conversationId ?? '')
    return pages.some((page) => {
      if (cid && page.includes(cid)) return true
      if (!url) return false
      return page === url || (url.includes(cid) && page.includes(cid)) || page.startsWith(url.split('?')[0])
    })
  }
  // A stale bundle (old window left open) must not claim: it would type with
  // the old logic and then hang waiting for a page it cannot drive.
  // 用本次请求的 code 判，不用全局最后值：全局值会让旧窗口借着别人的新 code 混进来。
  if (REQUIRED_CLIENT_CODE && code < REQUIRED_CLIENT_CODE) {
    return sendJson(res, 200, { ok: true, job: null, stale: true, required: REQUIRED_CLIENT_CODE, seen: lastClientSeenAt, conversationId: lastConversationId })
  }
  // 发起窗口优先；它 15 秒没心跳了就放开，免得任务永远没人认领。
  const ownerFree = (item) => {
    if (!item.owner) return true
    if (item.owner === lastClientId) return true
    const rec = seenClients.get(item.owner)
    if (!rec) return true
    return Date.now() - Date.parse(rec.seenAt) > 15000
  }
  // 没有声明策略的任务一律不领：owner=null 不等于 owner=any。
  const policyAllows = (item) => item.claimPolicy === 'headless' || item.claimPolicy === 'window-bound'
  const policyRefuses = (item) => item.claimPolicy === 'refuse'
  // R8.2: the renderer names the webview it is about to drive. The lease is per
  // webview, not per client: one window can hold several sidebars (one webview
  // each) and they may run different conversations at the same time.
  const claimView = String(params.get('view') ?? '').trim().slice(0, 40)
  const claimed = claimedJobs()
  if (claimView && claimed.some((item) => String(item.view ?? '') === claimView)) {
    return sendJson(res, 200, { ok: true, job: null, busy: 'view', seen: lastClientSeenAt, conversationId: lastConversationId })
  }
  if (claimed.length >= MAX_INFLIGHT) {
    return sendJson(res, 200, { ok: true, job: null, busy: 'in-flight-limit', inFlight: claimed.length, seen: lastClientSeenAt, conversationId: lastConversationId })
  }
  // R8: a conversation that already has a turn in flight must not be entered twice.
  const busySlots = new Set(claimed.map(slotKey))
  const job = [...jobs.values()].find((item) => item.state === 'queued' && policyAllows(item) && !policyRefuses(item) && ownerFree(item) && canServe(item) && !busySlots.has(slotKey(item)))
  if (!job) return sendJson(res, 200, { ok: true, job: null, seen: lastClientSeenAt, conversationId: lastConversationId })
  // 接管 = 不是发起窗口自己来领（发起窗口已失联超过 15s）。记下来，便于事后审计。
  const takeover = Boolean(job.owner) && job.owner !== lastClientId
  if (!setState(job, 'claimed')) return sendJson(res, 400, { ok: false, error: 'INVALID_TRANSITION', state: job.state })
  job.claimedAt = new Date().toISOString()
  job.clientId = lastClientId
  job.view = claimView || null
  // R8.2: fencing — a later claim supersedes every older renderer for this task.
  job.leaseEpoch = (Number(job.leaseEpoch) || 0) + 1
  job.leaseClientId = lastClientId
  // R7.3: taskId (= job.id) + executionId (= job.id#尝试序号)，一次认领一条执行记录。
  const attempts = Array.isArray(job.attempts) ? job.attempts : []
  attempts.push({ executionId: job.id + '#' + (attempts.length + 1), clientId: lastClientId, at: job.claimedAt, takeover })
  job.attempts = attempts
  job.executionId = attempts[attempts.length - 1].executionId
  if (!job.conversationId && lastConversationId) {
    job.conversationId = lastConversationId
    job.conversationIdSource = 'page'
  } else if (job.conversationId && lastConversationId && job.conversationId !== lastConversationId) {
    job.conversationMismatchAtClaim = { requested: job.conversationId, page: lastConversationId }
    log({ event: 'claim-conversation-mismatch', id: job.id, requested: job.conversationId, page: lastConversationId })
  }
  if (takeover) {
    job.takenOverFrom = job.owner
    job.takenOverAt = job.claimedAt
  }
  log({ event: 'claim', id: job.id, clientId: job.clientId, claimPolicy: job.claimPolicy, takeover, conversationId: job.conversationId || null, inFlight: claimed.length + 1 })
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

/** GET /jobs?id= -> the whole job record, including reply text (so pollers don't have to /state -full). */
function jobsHandler(req, res) {
  const params = new URL(req.url, 'http://127.0.0.1').searchParams
  const id = String(params.get('id') ?? '')
  const job = jobs.get(id)
  if (!job) return sendJson(res, 404, { ok: false, error: 'UNKNOWN_JOB' })
  sendJson(res, 200, {
    ok: true,
    id: job.id,
    state: job.state,
    requestId: job.requestId,
    conversationId: job.conversationId,
    requestedConversationId: job.requestedConversationId,
    claimPolicy: job.claimPolicy,
    owner: job.owner,
    clientId: job.clientId,
    view: job.view ?? null,
    leaseEpoch: job.leaseEpoch ?? null,
    leaseClientId: job.leaseClientId ?? null,
    takenOverFrom: job.takenOverFrom,
    reply: job.reply,
    error: job.error,
    meta: job.meta,
    startedAt: job.claimedAt ?? null,
    createdAt: job.createdAt,
    finishedAt: job.finishedAt,
    elapsedMs: job.finishedAt && job.createdAt ? Date.parse(job.finishedAt) - Date.parse(job.createdAt) : null,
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
    if (body.hidden !== undefined) lastClientHidden = body.hidden === true
    if (body.view !== undefined) lastClientView = String(body.view ?? '').slice(0, 40)
    if (body.conv !== undefined) {
      const conv = String(body.conv ?? '')
      if (conv !== lastConversationId) {
        if (conv) log({ event: 'page-conversation', conversationId: conv })
        lastConversationId = conv
      }
    }
    const myView = body.view !== undefined ? String(body.view ?? '').slice(0, 40) : (seenClients.get(clientId)?.view ?? '')
    const probe = body.probe !== undefined ? String(body.probe ?? '').slice(0, 800) : undefined
    seenClients.set(clientId, { ...seenClients.get(clientId), code: lastClientCode, webviews: lastClientWebviews, seenAt: lastClientSeenAt, view: myView, ...(probe !== undefined ? { probe } : {}) })
    while (seenClients.size > 6) seenClients.delete(seenClients.keys().next().value)
    const first = activeJobs()[0]
    sendJson(res, 200, { ok: true, activeId: first?.id ?? null, activeState: first?.state ?? null, inFlight: claimedJobs().length })
  } catch (error) {
    sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
  }
}

/** A claimed job whose renderer stopped pinging is dead: fail it instead of waiting forever. */
const STALL_MS = 90_000

function sweepStalls() {
  for (const job of claimedJobs()) {
    const claimedAt = job.claimedAt ? Date.parse(job.claimedAt) : Date.now()
    const last = lastClientSeenAt ? Date.parse(lastClientSeenAt) : claimedAt
    const idleMs = Date.now() - Math.max(claimedAt, last)
    if (idleMs < STALL_MS) continue
    if (!setState(job, 'failed')) continue
    job.finishedAt = new Date().toISOString()
    job.error = 'CLIENT_STALLED'
    job.meta = {
      idleMs,
      lastSeenAt: lastClientSeenAt,
      claimedAt: job.claimedAt,
      clientHidden: lastClientHidden,
      hint: '渲染端不再心跳：重开面板或重启 DSH；这一单不会自己恢复（窗口最小化时 Electron 会把轮询节流到约 1 分钟/次）',
    }
    log({ event: 'stalled', id: job.id, idleMs })
  }
}

/**
 * GET /cancel?id= -> 强制关闭. A job that has not finished yet is marked canceled:
 * it stops being the active job (so the next 启动 is not blocked) and the page
 * will never pick it up if it was still queued.
 */
function cancelHandler(req, res) {
  try {
    const params = new URL(req.url, 'http://127.0.0.1').searchParams
    const id = String(params.get('id') ?? '')
    const job = id !== '' ? jobs.get(id) : activeJobs()[0]
    if (!job) return sendJson(res, 404, { ok: false, error: 'UNKNOWN_JOB' })
    if (job.state === 'done' || job.state === 'failed' || job.state === 'canceled') {
      return sendJson(res, 200, { ok: true, id: job.id, state: job.state, already: true })
    }
    if (!setState(job, 'canceled')) return sendJson(res, 200, { ok: true, id: job.id, state: job.state, already: true })
    job.finishedAt = new Date().toISOString()
    job.reply = null
    job.error = 'CANCELED_BY_USER'
    job.meta = { canceledAt: job.finishedAt, canceledBy: 'panel' }
    if (job.conversationId) remember(job.conversationId, job)
    log({ event: 'canceled', id: job.id, requestId: job.requestId, conversationId: job.conversationId || null })
    sendJson(res, 200, { ok: true, id: job.id, state: 'canceled' })
  } catch (error) {
    sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
  }
}

async function doneHandler(req, res) {
  try {
    const body = JSON.parse((await readBody(req)) || '{}')
    const job = jobs.get(String(body.id ?? ''))
    if (!job) return sendJson(res, 404, { ok: false, error: 'UNKNOWN_JOB' })
    // R8.2: a claim is a lease. An older renderer that comes back after a takeover
    // must not be allowed to report into the new lease.
    const reporter = String(body.clientId ?? '').trim()
    if (reporter && job.leaseClientId && reporter !== job.leaseClientId) {
      return sendJson(res, 409, { ok: false, error: 'STALE_LEASE', leaseClientId: job.leaseClientId, reporter })
    }
    if (job.state === 'done' || job.state === 'failed' || job.state === 'canceled') return sendJson(res, 200, { ok: true, duplicate: true })
    // R7.2.3: /done is only legal from queued/claimed; a terminal task never moves.
    if (!setState(job, body.ok === true ? 'done' : 'failed')) {
      return sendJson(res, 400, { ok: false, error: 'INVALID_TRANSITION', state: job.state })
    }
    job.finishedAt = new Date().toISOString()
    job.reply = body.ok === true ? String(body.reply ?? '') : null
    job.error = body.ok === true ? null : String(body.error ?? 'UNKNOWN')
    job.meta = body.meta ?? null

    const usedConversation = String(job.meta?.conversationId ?? job.conversationId ?? '').trim()
    const requestedConversation = String(job.requestedConversationId ?? '').trim()
    if (requestedConversation && usedConversation && requestedConversation !== usedConversation) {
      job.meta = { ...(job.meta ?? {}), conversationMismatch: { requested: requestedConversation, actual: usedConversation } }
      log({ event: 'conversation-mismatch', id: job.id, requested: requestedConversation, actual: usedConversation })
    }
    if (usedConversation !== '' && (job.state === 'done' || job.state === 'failed')) remember(usedConversation, job)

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
  finishStaleClaims()
  const job = jobs.get(id)
  if (!job) return sendJson(res, 404, { ok: false, error: 'UNKNOWN_JOB' })
  const answer = () => {
    if (job.state === 'done' || job.state === 'failed' || job.state === 'canceled') {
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
  finishStaleClaims()
  const lastDone = [...jobs.values()].filter((job) => job.state === 'done').pop() ?? null
  sendJson(res, 200, {
    ok: true,
    pid: process.pid,
    at: new Date().toISOString(),
    asks: askSeq,
    active: claimedJobs().length,
    activeId: claimedJobs()[0]?.id ?? null,
    maxInflight: MAX_INFLIGHT,
    inFlight: claimedJobs().map((job) => ({
      id: job.id,
      conversationId: job.conversationId || null,
      projectId: job.projectId || null,
      clientId: job.clientId,
      view: job.view || null,
      state: job.state,
      claimedAt: job.claimedAt,
      ageMs: job.claimedAt ? Date.now() - Date.parse(job.claimedAt) : null,
    })),
    client: {
      lastSeenAt: lastClientSeenAt,
      clientId: lastClientId,
      webviews: lastClientWebviews,
      conversationId: lastConversationId,
      code: lastClientCode,
      hidden: lastClientHidden,
      view: lastClientView || null,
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

/** R9: project CRUD. GET lists, POST upserts, DELETE (?id=) removes. */
async function projectsHandler(req, res) {
  try {
    const url = new URL(req.url ?? '', 'http://127.0.0.1')
    if (req.method === 'GET') return sendJson(res, 200, { ok: true, projects: readProjects() })
    if (req.method === 'DELETE' || url.searchParams.get('action') === 'delete') {
      const id = String(url.searchParams.get('id') ?? '').trim()
      const list = readProjects().filter((item) => item.id !== id)
      writeProjects(list)
      return sendJson(res, 200, { ok: true, deleted: id, projects: list })
    }
    const body = JSON.parse((await readBody(req)) || '{}')
    const name = String(body.name ?? '').trim().slice(0, 80)
    if (name === '') return sendJson(res, 400, { ok: false, error: 'NAME_REQUIRED' })
    const repo = String(body.repo ?? '').trim().slice(0, 500)
    const conversationId = String(body.conversationId ?? '').trim().slice(0, 80)
    const url2 = String(body.url ?? '').trim().slice(0, 400)
    const id = String(body.id ?? '').trim() || 'p-' + randomUUID().slice(0, 8)
    const list = readProjects()
    const index = list.findIndex((item) => item.id === id)
    const project = { id, name, repo, conversationId, url: url2 }
    if (index >= 0) list[index] = project
    else list.push(project)
    writeProjects(list)
    log({ event: 'project-upsert', id, name, repo: repo.slice(-60), conversationId })
    return sendJson(res, 200, { ok: true, project, projects: list })
  } catch (error) {
    return sendJson(res, 500, { ok: false, error: 'PROJECTS_FAILED', detail: String(error?.message ?? error).slice(0, 300) })
  }
}

export function installBridge(ctx) {
  loadJobs()
  ctx.inject(['webServer'], (webCtx) => {
    ctx.effect(() => {
      const disposers = [
        webCtx.webServer.register({ kind: 'exact', path: ROUTES.ask, handler: withSweep(askHandler) }),
        webCtx.webServer.register({ kind: 'exact', path: ROUTES.job, handler: withSweep(jobHandler) }),
        webCtx.webServer.register({ kind: 'exact', path: ROUTES.done, handler: withSweep(doneHandler) }),
        webCtx.webServer.register({ kind: 'exact', path: ROUTES.wait, handler: withSweep(waitHandler) }),
        webCtx.webServer.register({ kind: 'exact', path: ROUTES.jobs, handler: withSweep(jobsHandler) }),
        webCtx.webServer.register({ kind: 'exact', path: ROUTES.cancel, handler: withSweep(cancelHandler) }),
        webCtx.webServer.register({ kind: 'exact', path: ROUTES.exec, handler: withSweep(execHandler) }),
        webCtx.webServer.register({ kind: 'exact', path: ROUTES.state, handler: withSweep(stateHandler) }),
        webCtx.webServer.register({ kind: 'exact', path: ROUTES.ping, handler: withSweep(pingHandler) }),
        webCtx.webServer.register({ kind: 'exact', path: ROUTES.projects, handler: projectsHandler }),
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

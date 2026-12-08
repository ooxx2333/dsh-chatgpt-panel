// Host half of the ChatGPT bridge probe.
//
// V1–V4 (read-only) report their findings to /report below.
//
// V5 adds a *controlled* command queue so the authorised test run can ask the
// client half to send one message into one explicitly named conversation and
// read the reply back. The queue is in memory only; every command and result is
// also appended to $DSH_HOME/chatgpt-bridge-probe/ so evidence survives.
//
// No tools, no page access, no state outside that folder.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

const HOME = process.env.DSH_HOME ?? join(homedir(), '.dsh')
const DIR = join(HOME, 'chatgpt-bridge-probe')
const REPORT = '/plugins/dsh-chatgpt-bridge-probe/report'
const RUN = '/plugins/dsh-chatgpt-bridge-probe/v5/run'
const NEXT = '/plugins/dsh-chatgpt-bridge-probe/v5/next'
const RESULT = '/plugins/dsh-chatgpt-bridge-probe/v5/result'
const STATE = '/plugins/dsh-chatgpt-bridge-probe/v5/state'

export const name = 'chatgpt-bridge-probe'

// Re-installing a bundle can leave an older client module polling in the same
// renderer. Only the client whose `?build=` matches the installed version is
// served commands, so a stale (pre-version) instance can never consume them.
const VERSION = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version

const queue = []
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
      if (queue.some((command) => command.status === 'pending')) {
        return sendJson(res, 409, { ok: false, error: 'QUEUE_BUSY', pending: queue.filter((c) => c.status === 'pending').map((c) => c.id) })
      }
      const command = {
        id: 'v5-' + randomUUID(),
        kind,
        conversationId,
        text,
        timeoutMs,
        createdAt: new Date().toISOString(),
        status: 'pending',
      }
      queue.push(command)
      append('v5-commands.ndjson', { at: command.createdAt, event: 'enqueued', command })
      sendJson(res, 200, { ok: true, id: command.id, kind })
    } catch (error) {
      sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
    }
  }
}

function nextHandler() {
  return async (req, res) => {
    const requested = String(new URL(req.url, 'http://127.0.0.1').searchParams.get('build') ?? '')
    if (requested !== VERSION) {
      return sendJson(res, 200, {
        ok: true,
        command: null,
        claimed,
        buildMismatch: { requested, expected: VERSION },
      })
    }
    const command = queue.find((item) => item.status === 'pending')
    if (!command) return sendJson(res, 200, { ok: true, command: null, claimed })
    command.status = 'claimed'
    command.claimedAt = new Date().toISOString()
    claimed += 1
    append('v5-commands.ndjson', { at: command.claimedAt, event: 'claimed', commandId: command.id })
    sendJson(res, 200, { ok: true, command, claimed })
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
      sendJson(res, 200, { ok: true, duplicate })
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
      queue: queue.slice(-20),
      results: results.slice(-10),
      seenReplies: Array.from(seenReplies.entries()).slice(-50),
    })
  }
}

export function apply(ctx) {
  ctx.inject(['webServer'], (webCtx) => {
    ctx.effect(() => {
      const disposes = [
        webCtx.webServer.register({ kind: 'exact', path: REPORT, handler: reportHandler() }),
        webCtx.webServer.register({ kind: 'exact', path: RUN, handler: runHandler() }),
        webCtx.webServer.register({ kind: 'exact', path: NEXT, handler: nextHandler() }),
        webCtx.webServer.register({ kind: 'exact', path: RESULT, handler: resultHandler() }),
        webCtx.webServer.register({ kind: 'exact', path: STATE, handler: stateHandler() }),
      ]
      return () => {
        for (const dispose of disposes) dispose()
      }
    }, 'chatgpt-bridge-probe: report + v5 routes')
  })
}

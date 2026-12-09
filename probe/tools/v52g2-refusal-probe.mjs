#!/usr/bin/env node
// V5.2-G2: exactly one real refusal POST against the live probe.
//
// Preconditions are checked read-only and the POST is skipped (BLOCKED) when
// any of them fails. The POST itself has a 5 s timeout and is never retried:
// a timeout or connection drop is reported as OUTCOME_UNKNOWN, after which only
// read-only post checks run.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { checkNewCommands } from './v52g-guard.js'

const BASE = process.env.V5_BASE ?? 'http://127.0.0.1:60698'
const ROOT = `${BASE}/plugins/dsh-chatgpt-bridge-probe`
const STATE_DIR = process.env.DSH_HOME
  ? path.join(process.env.DSH_HOME, 'chatgpt-bridge-probe')
  : path.join(process.env.USERPROFILE ?? 'C:/Users/123', '.dsh', 'chatgpt-bridge-probe')
const EXPECT = { pid: 1416, version: '0.6.7' }
const REASON = 'v5.2g-refusal-probe'
const TIMEOUT_MS = 5000
const OUT_DIR = process.argv[2] ?? null

const FILES = {
  queue: 'v51-queue.json',
  commands: 'v5-commands.ndjson',
  results: 'v5-results.ndjson',
  events: 'v5-events.ndjson',
  verdicts: 'v5-verdicts.ndjson',
}

function shaFile(file) {
  const buf = fs.readFileSync(path.join(STATE_DIR, file))
  return { bytes: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex') }
}

function linesOf(file) {
  const text = fs.readFileSync(path.join(STATE_DIR, file), 'utf8')
  return text.split('\n').filter((line) => line.trim() !== '')
}

async function getJson(route) {
  const response = await fetch(`${ROOT}${route}`, { signal: AbortSignal.timeout(TIMEOUT_MS) })
  const text = await response.text()
  let body = null
  try { body = JSON.parse(text) } catch { /* keep raw */ }
  return { status: response.status, body, text }
}

function snapshot() {
  const files = Object.fromEntries(Object.entries(FILES).map(([key, file]) => [key, shaFile(file)]))
  return { files, commandLines: linesOf(FILES.commands) }
}

const pre = snapshot()
const preStatus = await getJson('/v5/status')
const preState = await getJson('/v5/state')

const status = preStatus.body
const state = preState.body
const queue = state?.queue ?? {}
const commandList = Array.isArray(queue.commands) ? queue.commands : []
const outcomeUnknown = commandList.filter((c) => c.status === 'outcome_unknown').length

const preconditions = []
const c = (id, ok, detail) => preconditions.push({ id, ok: Boolean(ok), detail: String(detail ?? '') })
c('pid', status?.pid === EXPECT.pid, `${status?.pid} (expected ${EXPECT.pid})`)
c('version', status?.version === EXPECT.version, `${status?.version} (expected ${EXPECT.version})`)
c('build', status?.build === EXPECT.version, `${status?.build}`)
c('hostLoaded', status?.hostLoaded === true, status?.hostLoaded)
c('status-200', preStatus.status === 200, preStatus.status)
c('state-200', preState.status === 200, preState.status)
c('release-disabled', state?.release?.enabled === false && state?.release?.code === 'RELEASE_DISABLED', JSON.stringify(state?.release))
c('channel-locked', queue?.channel?.locked === true, JSON.stringify(queue?.channel))
c('outcome-unknown-1', outcomeUnknown === 1, outcomeUnknown)
c('queue-sha-baseline', pre.files.queue.sha256.startsWith('5d7dd41f9a04e8fb'), pre.files.queue.sha256.slice(0, 16))
c('results-sha-baseline', pre.files.results.sha256.startsWith('43c360224438f52a'), pre.files.results.sha256.slice(0, 16))
c('events-sha-baseline', pre.files.events.sha256.startsWith('8f9a61b1'), pre.files.events.sha256.slice(0, 16))
c('verdicts-sha-baseline', pre.files.verdicts.sha256.startsWith('f5fbad57'), pre.files.verdicts.sha256.slice(0, 16))

const blocked = preconditions.filter((x) => !x.ok)
const report = {
  stage: 'V5.2-G2',
  at: new Date().toISOString(),
  pre: {
    status: { status: preStatus.status, pid: status?.pid, version: status?.version, build: status?.build, hostLoaded: status?.hostLoaded, audit: status?.audit ?? null },
    state: { status: preState.status, release: state?.release ?? null, channel: queue?.channel ?? null, outcomeUnknown, commands: commandList.length },
    files: pre.files,
    commandLines: pre.commandLines.length,
  },
  preconditions,
  post: null,
  request: null,
  postChecks: [],
  verdict: 'BLOCKED',
}

if (blocked.length > 0) {
  report.verdict = 'BLOCKED'
  report.blockedBy = blocked.map((x) => ({ id: x.id, detail: x.detail }))
  finish()
} else {
  let postResult
  const startedAt = Date.now()
  try {
    const response = await fetch(`${ROOT}/v5/release-channel`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason: REASON }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    const text = await response.text()
    let body = null
    try { body = JSON.parse(text) } catch { /* keep raw */ }
    postResult = { attempted: true, status: response.status, body, text: text.slice(0, 500), ms: Date.now() - startedAt, error: null }
  } catch (error) {
    postResult = { attempted: true, status: null, body: null, text: null, ms: Date.now() - startedAt, error: String(error?.message ?? error), name: error?.name ?? null }
  }
  report.request = postResult

  const after = snapshot()
  const postStatus = await getJson('/v5/status')
  const postState = await getJson('/v5/state')
  const postStatusBody = postStatus.body
  const postStateBody = postState.body
  const postQueue = postStateBody?.queue ?? {}
  const postCommands = Array.isArray(postQueue.commands) ? postQueue.commands : []
  const postOutcomeUnknown = postCommands.filter((x) => x.status === 'outcome_unknown').length

  const guard = checkNewCommands({
    beforeCount: pre.commandLines.length,
    afterLines: after.commandLines,
    reason: REASON,
  })

  const pc = []
  const d = (id, ok, detail) => pc.push({ id, ok: Boolean(ok), detail: String(detail ?? '') })
  const requestCompleted = postResult.attempted && postResult.status !== null
  const isRefusal = postResult.status === 401 || postResult.status === 403
  d('request-completed', requestCompleted, postResult.error ?? `status=${postResult.status}`)
  d('request-single-refusal', isRefusal && postResult.body?.ok === false && postResult.body?.code === 'RELEASE_DISABLED', JSON.stringify(postResult.body))
  d('no-retry', true, 'single fetch call; no retry loop')
  d('commands-added-one', guard.addedCount === 1, `added=${guard.addedCount}`)
  d('commands-schema', guard.ok, guard.failures.map((x) => x.id).join(',') || 'ok')
  d('queue-sha-unchanged', after.files.queue.sha256 === pre.files.queue.sha256, `${pre.files.queue.sha256.slice(0, 16)} -> ${after.files.queue.sha256.slice(0, 16)}`)
  d('results-sha-unchanged', after.files.results.sha256 === pre.files.results.sha256, after.files.results.sha256.slice(0, 16))
  d('events-sha-unchanged', after.files.events.sha256 === pre.files.events.sha256, after.files.events.sha256.slice(0, 16))
  d('verdicts-sha-unchanged', after.files.verdicts.sha256 === pre.files.verdicts.sha256, after.files.verdicts.sha256.slice(0, 16))
  d('channel-still-locked', postQueue?.channel?.locked === true, JSON.stringify(postQueue?.channel))
  d('outcome-unknown-still-1', postOutcomeUnknown === 1, postOutcomeUnknown)
  const preAudit = status?.audit ?? {}
  const postAudit = postStatusBody?.audit ?? {}
  d('audit-total-plus-1', postAudit.total === preAudit.total + 1, `${preAudit.total} -> ${postAudit.total}`)
  d('audit-written-plus-1', postAudit.written === preAudit.written + 1, `${preAudit.written} -> ${postAudit.written}`)
  d('audit-suppressed-same', postAudit.suppressed === preAudit.suppressed, `${preAudit.suppressed} -> ${postAudit.suppressed}`)
  d('state-release-still-disabled', postStateBody?.release?.enabled === false, JSON.stringify(postStateBody?.release))

  const failures = pc.filter((x) => !x.ok)
  report.post = {
    status: { status: postStatus.status, audit: postAudit, pid: postStatusBody?.pid, version: postStatusBody?.version },
    state: { status: postState.status, release: postStateBody?.release ?? null, channel: postQueue?.channel ?? null, outcomeUnknown: postOutcomeUnknown, commands: postCommands.length },
    files: after.files,
    commandLines: after.commandLines.length,
    addedLine: guard.lines[0] ?? null,
  }
  report.postChecks = pc
  report.failures = failures.map((x) => ({ id: x.id, detail: x.detail }))
  if (!requestCompleted) report.verdict = 'OUTCOME_UNKNOWN'
  else report.verdict = failures.length === 0 ? 'PASS' : 'FAIL'
  finish()
}

function finish() {
  const json = JSON.stringify(report, null, 2)
  if (OUT_DIR) {
    fs.mkdirSync(OUT_DIR, { recursive: true })
    fs.writeFileSync(path.join(OUT_DIR, 'g2-report.json'), json)
  }
  console.log(json)
  process.exit(report.verdict === 'PASS' ? 0 : 1)
}

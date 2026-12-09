// V5.2-G1: guarded single-shot refusal test.
// V5.2-G1.1 adds post-POST exception protection and explicit state-dir guard.
//
// Flow: read-only preconditions (13 checks) -> if any fails: BLOCKED, no POST.
// Otherwise: exactly one POST, no retry, then post invariant checks. If the
// post phase cannot complete, the verdict is INCOMPLETE or FAIL, never PASS.
//
// Default mode is DRY-RUN (no write); `--execute` performs the single POST and
// requires an explicit --state directory.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync, writeFileSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  BASELINE,
  checkPreconditions,
  checkNewCommands,
  checkPostInvariants,
  expectedRefusal,
} from './v52g-guard.js'

const FILES = ['v51-queue.json', 'v5-commands.ndjson', 'v5-results.ndjson', 'v5-events.ndjson', 'v5-verdicts.ndjson', 'events.ndjson', 'result.json']
const PROTECTED = ['v51-queue.json', 'v5-commands.ndjson', 'v5-results.ndjson', 'v5-events.ndjson', 'v5-verdicts.ndjson']
const OBSERVATIONAL = new Set(['events.ndjson', 'result.json'])
const REASON = 'v5.2g-refusal-probe'
const BODY = JSON.stringify({ reason: REASON })
const DEFAULT_STATE = 'C:\\Users\\123\\.dsh\\chatgpt-bridge-probe'

const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex')
const lineCount = (p) => readFileSync(p, 'utf8').split('\n').filter((l) => l.length > 0).length
const readLines = (p) => readFileSync(p, 'utf8').split('\n').filter((l) => l.length > 0)

function snapshotFiles(stateDir) {
  const out = {}
  const errors = []
  for (const f of FILES) {
    const p = join(stateDir, f)
    try {
      out[f] = { bytes: statSync(p).size, lines: lineCount(p), sha256: sha(p) }
    } catch (error) {
      errors.push({ file: f, error: String(error?.message ?? error) })
      out[f] = { error: String(error?.message ?? error) }
    }
  }
  return { files: out, errors }
}

async function getJson(base, path, timeoutMs) {
  const res = await fetch(base + path, { signal: AbortSignal.timeout(timeoutMs) })
  const text = await res.text()
  let body = null
  try { body = JSON.parse(text) } catch { body = { raw: text.slice(0, 300) } }
  return { http: res.status, body }
}

function safeWrite(dir, name, value, log) {
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, name), JSON.stringify(value, null, 2))
    return null
  } catch (error) {
    const message = String(error?.message ?? error)
    log(`WRITE-FAILED ${join(dir, name)}: ${message}`)
    return message
  }
}

export async function runGuardTest({
  base = 'http://127.0.0.1:60698/plugins/dsh-chatgpt-bridge-probe',
  stateDir = DEFAULT_STATE,
  stateExplicit = false,
  outDir = join(process.cwd(), 'v52g1-out'),
  execute = false,
  timeoutMs = 5000,
  baseline = BASELINE,
  log = console.log,
} = {}) {
  const request = {
    method: 'POST',
    url: base + '/v5/release-channel',
    headers: { 'content-type': 'application/json' },
    body: BODY,
    authorization: null,
    retries: 0,
    timeoutMs,
  }
  const context = {
    at: new Date().toISOString(),
    base,
    stateDir: resolve(stateDir),
    stateExplicit,
    mode: execute ? 'EXECUTE' : 'DRY-RUN',
    request,
  }
  log(`state dir: ${context.stateDir}${stateExplicit ? ' (explicit)' : ' (default)'}`)

  const finish = (result, name = 'v52g1-result.json') => {
    const writeError = safeWrite(outDir, name, result, log)
    if (writeError) result.writeError = writeError
    log(`postAttempted=${result.postAttempted} verdict=${result.verdict} outDir=${outDir}${writeError ? ' (result not written)' : ''}`)
    return result
  }

  // --- state directory guard -------------------------------------------------
  const blocked = (id, detail) => finish({ ...context, verdict: 'BLOCKED', postAttempted: false, postCount: 0, blocked: [{ id, detail }] })
  if (execute && !stateExplicit) return blocked('state-required', '--execute requires an explicit --state directory')
  if (!existsSync(stateDir) || !statSync(stateDir).isDirectory()) return blocked('state-dir-missing', context.stateDir)
  const missing = FILES.filter((f) => !existsSync(join(stateDir, f)))
  if (missing.length > 0) return blocked('state-files-missing', missing.join(','))

  const preSnapshot = snapshotFiles(stateDir)
  if (preSnapshot.errors.length > 0) return blocked('pre-snapshot-error', JSON.stringify(preSnapshot.errors))

  // --- preconditions (read-only) --------------------------------------------
  let preStatus
  let preState
  try {
    preStatus = await getJson(base, '/v5/status', timeoutMs)
  } catch (error) {
    return blocked('pre-status-failed', String(error?.message ?? error))
  }
  try {
    preState = await getJson(base, '/v5/state', timeoutMs)
  } catch (error) {
    return blocked('pre-state-failed', String(error?.message ?? error))
  }

  const pre = { at: new Date().toISOString(), status: preStatus, state: preState, files: preSnapshot.files }
  const guard = checkPreconditions({ ...pre, baseline })

  const result = {
    ...context,
    pre,
    guard,
    expected: {
      ...expectedRefusal(preState.body?.release),
      auditDelta: { total: 1, written: 1, suppressed: 0 },
      commandsAddedLines: 1,
    },
    postAttempted: false,
    postCount: 0,
    postChecksRan: false,
    postCheckErrors: [],
    baseline,
    request,
  }

  if (!guard.ok) {
    return finish({ ...result, verdict: 'BLOCKED', blocked: guard.failures })
  }

  if (!execute) {
    safeWrite(outDir, 'v52g1-plan.json', result, log)
    return finish({ ...result, verdict: 'DRY-RUN', note: 'no request sent' })
  }

  // --- exactly one POST, never retried --------------------------------------
  result.postAttempted = true
  result.postCount = 1
  const startedAt = Date.now()
  try {
    const res = await fetch(request.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: BODY,
      signal: AbortSignal.timeout(timeoutMs),
    })
    const text = await res.text()
    let body = null
    try { body = JSON.parse(text) } catch { body = { raw: text.slice(0, 300) } }
    result.actual = { http: res.status, body, elapsedMs: Date.now() - startedAt, transportError: null }
  } catch (error) {
    result.actual = { http: null, body: null, elapsedMs: Date.now() - startedAt, transportError: String(error?.message ?? error) }
  }

  // --- post phase: every step is isolated; failures -> INCOMPLETE/FAIL ------
  result.postChecksRan = true
  const note = (step, error) => result.postCheckErrors.push({ step, error: String(error?.message ?? error) })

  let postStatus = null
  try {
    postStatus = await getJson(base, '/v5/status', timeoutMs)
    if (postStatus.http !== 200) {
      note('post-status', `http=${postStatus.http}`)
      postStatus = null
    }
  } catch (error) {
    note('post-status', error)
  }
  let postState = null
  try {
    postState = await getJson(base, '/v5/state', timeoutMs)
    if (postState.http !== 200) {
      note('post-state', `http=${postState.http}`)
      postState = null
    }
  } catch (error) {
    note('post-state', error)
  }
  const postSnapshot = snapshotFiles(stateDir)
  for (const error of postSnapshot.errors) note('post-snapshot', `${error.file}: ${error.error}`)
  result.post = { at: new Date().toISOString(), status: postStatus, state: postState, files: postSnapshot.files }

  const expected = result.expected
  const checks = []
  const c = (id, ok, detail) => checks.push({ id, ok: Boolean(ok), detail })
  c('http-status', result.actual.http === expected.httpStatus, `${result.actual.http} vs ${expected.httpStatus}`)
  c('body-code', result.actual.body?.code === expected.code, String(result.actual.body?.code))
  c('body-ok-false', result.actual.body?.ok === false, String(result.actual.body?.ok))
  c('no-transport-error', result.actual.transportError === null, String(result.actual.transportError))
  c('single-post-only', result.postCount === 1, String(result.postCount))
  c('post-checks-ran', result.postChecksRan === true, '')

  let newCommands = null
  if (!postSnapshot.errors.some((e) => e.file === 'v5-commands.ndjson')) {
    try {
      newCommands = checkNewCommands({
        beforeCount: pre.files['v5-commands.ndjson'].lines,
        afterLines: readLines(join(stateDir, 'v5-commands.ndjson')),
        reason: REASON,
      })
      result.newCommands = { addedCount: newCommands.addedCount, lines: newCommands.lines, entries: newCommands.entries, checks: newCommands.checks }
    } catch (error) {
      note('commands-read', error)
    }
  }

  let invariants = null
  const canInvariants = postStatus && postState && postSnapshot.errors.length === 0 && newCommands
  if (canInvariants) {
    const auditDelta = {
      total: (postStatus.body?.audit?.total ?? 0) - (preStatus.body?.audit?.total ?? 0),
      written: (postStatus.body?.audit?.written ?? 0) - (preStatus.body?.audit?.written ?? 0),
      suppressed: (postStatus.body?.audit?.suppressed ?? 0) - (preStatus.body?.audit?.suppressed ?? 0),
    }
    result.auditDelta = auditDelta
    try {
      invariants = checkPostInvariants({ pre, post: result.post, auditDelta, newCommands })
      result.invariants = invariants.checks
    } catch (error) {
      note('invariants', error)
    }
  } else {
    note('invariants-skipped', 'post status/state/snapshot unusable')
  }

  result.checks = checks
  result.observational = Object.fromEntries([...OBSERVATIONAL].map((f) => [f, {
    before: pre.files[f]?.sha256 ?? null,
    after: result.post.files[f]?.sha256 ?? null,
    changed: pre.files[f]?.sha256 !== result.post.files[f]?.sha256,
    note: 'client-owned report file, drift allowed and not a failure',
  }]))

  const failures = [
    ...checks.filter((x) => !x.ok),
    ...(newCommands?.failures ?? []),
    ...(invariants?.failures ?? []),
  ]
  result.failed = failures.map((x) => x.id)
  if (failures.length > 0) result.verdict = 'FAIL'
  else if (result.postCheckErrors.length > 0) result.verdict = 'INCOMPLETE'
  else result.verdict = 'PASS'
  result.unverified = PROTECTED.filter((f) => !result.post.files[f]?.sha256)
  return finish(result)
}

function parseArgs(argv) {
  const has = (n) => argv.includes(n)
  const opt = (n, d) => {
    const i = argv.indexOf(n)
    return i >= 0 && argv[i + 1] ? argv[i + 1] : d
  }
  return {
    base: opt('--base', 'http://127.0.0.1:60698/plugins/dsh-chatgpt-bridge-probe'),
    stateDir: opt('--state', DEFAULT_STATE),
    stateExplicit: has('--state'),
    outDir: opt('--out', join(process.cwd(), 'v52g1-out')),
    execute: has('--execute'),
    timeoutMs: Number(opt('--timeout', '5000')),
  }
}

async function main() {
  const result = await runGuardTest({ ...parseArgs(process.argv.slice(2)), log: (line) => console.log(line) })
  const lines = [`verdict: ${result.verdict}`]
  if (result.guard) for (const x of result.guard.checks) lines.push(`${x.ok ? 'PASS' : 'FAIL'} guard:${x.id} ${x.detail}`)
  if (result.blocked) for (const x of result.blocked) lines.push(`BLOCKED ${x.id}: ${x.detail}`)
  if (result.checks) for (const x of result.checks) lines.push(`${x.ok ? 'PASS' : 'FAIL'} request:${x.id} ${x.detail}`)
  if (result.invariants) for (const x of result.invariants) lines.push(`${x.ok ? 'PASS' : 'FAIL'} post:${x.id} ${x.detail}`)
  if (result.postCheckErrors?.length) for (const e of result.postCheckErrors) lines.push(`ERROR ${e.step}: ${e.error}`)
  if (result.failed?.length) lines.push(`failed: ${result.failed.join(',')}`)
  console.log(lines.join('\n'))
  if (result.verdict === 'BLOCKED') process.exitCode = 2
  else if (result.verdict === 'FAIL') process.exitCode = 1
  else if (result.verdict === 'INCOMPLETE') process.exitCode = 3
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}

export { BASELINE }

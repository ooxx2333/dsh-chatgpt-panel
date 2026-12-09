// V5.2-G1: guarded single-shot refusal test.
//
// Flow: read-only preconditions (13 checks) -> if any fails: BLOCKED, no POST.
// Otherwise: exactly one POST, no retry, then post invariant checks.
//
// Default mode is DRY-RUN (no write); `--execute` performs the single POST.
import { createHash } from 'node:crypto'
import { readFileSync, statSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  BASELINE,
  checkPreconditions,
  checkNewCommands,
  checkPostInvariants,
  expectedRefusal,
} from './v52g-guard.js'

const FILES = ['v51-queue.json', 'v5-commands.ndjson', 'v5-results.ndjson', 'v5-events.ndjson', 'v5-verdicts.ndjson', 'events.ndjson', 'result.json']
const OBSERVATIONAL = new Set(['events.ndjson', 'result.json'])
const REASON = 'v5.2g-refusal-probe'
const BODY = JSON.stringify({ reason: REASON })

const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex')
const lineCount = (p) => readFileSync(p, 'utf8').split('\n').filter((l) => l.length > 0).length
const readLines = (p) => readFileSync(p, 'utf8').split('\n').filter((l) => l.length > 0)

function snapshotFiles(stateDir) {
  const out = {}
  for (const f of FILES) {
    const p = join(stateDir, f)
    out[f] = { bytes: statSync(p).size, lines: lineCount(p), sha256: sha(p) }
  }
  return out
}

async function getJson(base, path, timeoutMs) {
  const res = await fetch(base + path, { signal: AbortSignal.timeout(timeoutMs) })
  const text = await res.text()
  let body = null
  try { body = JSON.parse(text) } catch { body = { raw: text.slice(0, 300) } }
  return { http: res.status, body }
}

export async function runGuardTest({
  base = 'http://127.0.0.1:60698/plugins/dsh-chatgpt-bridge-probe',
  stateDir = 'C:\\Users\\123\\.dsh\\chatgpt-bridge-probe',
  outDir = join(process.cwd(), 'v52g1-out'),
  execute = false,
  timeoutMs = 5000,
  baseline = BASELINE,
} = {}) {
  mkdirSync(outDir, { recursive: true })
  const request = {
    method: 'POST',
    url: base + '/v5/release-channel',
    headers: { 'content-type': 'application/json' },
    body: BODY,
    authorization: null,
    retries: 0,
    timeoutMs,
  }
  const context = { at: new Date().toISOString(), base, mode: execute ? 'EXECUTE' : 'DRY-RUN', request }

  // --- preconditions (read-only) -------------------------------------------------
  let preStatus
  let preState
  try {
    preStatus = await getJson(base, '/v5/status', timeoutMs)
    preState = await getJson(base, '/v5/state', timeoutMs)
  } catch (error) {
    const result = {
      ...context,
      verdict: 'BLOCKED',
      postAttempted: false,
      postCount: 0,
      blocked: [{ id: 'pre-get-failed', detail: String(error?.message ?? error) }],
    }
    writeFileSync(join(outDir, 'v52g1-result.json'), JSON.stringify(result, null, 2))
    return result
  }

  const pre = { at: new Date().toISOString(), status: preStatus, state: preState, files: snapshotFiles(stateDir) }
  const guard = checkPreconditions({ ...pre, baseline })

  const dryPlan = {
    ...context,
    pre,
    guard,
    request,
    expected: { ...expectedRefusal(preState.body?.release), auditDelta: { total: 1, written: 1, suppressed: 0 }, commandsAddedLines: 1 },
  }
  writeFileSync(join(outDir, 'v52g1-plan.json'), JSON.stringify(dryPlan, null, 2))

  if (!guard.ok) {
    const result = { ...context, pre, guard, verdict: 'BLOCKED', blocked: guard.failures, postAttempted: false, postCount: 0 }
    writeFileSync(join(outDir, 'v52g1-result.json'), JSON.stringify(result, null, 2))
    return result
  }

  if (!execute) {
    const result = { ...context, pre, guard, verdict: 'DRY-RUN', postAttempted: false, postCount: 0, note: 'no request sent' }
    writeFileSync(join(outDir, 'v52g1-result.json'), JSON.stringify(result, null, 2))
    return result
  }

  // --- exactly one POST, never retried -------------------------------------------
  let postCount = 1
  const startedAt = Date.now()
  let actual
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
    actual = { http: res.status, body, elapsedMs: Date.now() - startedAt, transportError: null }
  } catch (error) {
    actual = { http: null, body: null, elapsedMs: Date.now() - startedAt, transportError: String(error?.message ?? error) }
  }

  await new Promise((resolve) => setTimeout(resolve, 400))

  const postStatus = await getJson(base, '/v5/status', timeoutMs)
  const postState = await getJson(base, '/v5/state', timeoutMs)
  const post = { at: new Date().toISOString(), status: postStatus, state: postState, files: snapshotFiles(stateDir) }

  const auditDelta = {
    total: (postStatus.body?.audit?.total ?? 0) - (preStatus.body?.audit?.total ?? 0),
    written: (postStatus.body?.audit?.written ?? 0) - (preStatus.body?.audit?.written ?? 0),
    suppressed: (postStatus.body?.audit?.suppressed ?? 0) - (preStatus.body?.audit?.suppressed ?? 0),
  }

  const expected = expectedRefusal(preState.body?.release)
  const checks = []
  const c = (id, ok, detail) => checks.push({ id, ok: Boolean(ok), detail })
  c('http-status', actual.http === expected.httpStatus, `${actual.http} vs ${expected.httpStatus}`)
  c('body-code', actual.body?.code === expected.code, String(actual.body?.code))
  c('body-ok-false', actual.body?.ok === false, String(actual.body?.ok))
  c('no-transport-error', actual.transportError === null, String(actual.transportError))
  c('single-post-only', postCount === 1, String(postCount))

  const newCommands = checkNewCommands({
    beforeCount: pre.files['v5-commands.ndjson'].lines,
    afterLines: readLines(join(stateDir, 'v5-commands.ndjson')),
    reason: REASON,
  })

  const invariants = checkPostInvariants({ pre, post, auditDelta, newCommands })

  const failures = [
    ...checks.filter((x) => !x.ok),
    ...newCommands.failures,
    ...invariants.failures,
  ]

  const result = {
    ...context,
    pre,
    post,
    actual,
    expected,
    postAttempted: true,
    postCount,
    auditDelta,
    newCommands: { addedCount: newCommands.addedCount, entries: newCommands.entries, checks: newCommands.checks },
    invariants: invariants.checks,
    checks,
    observational: Object.fromEntries([...OBSERVATIONAL].map((f) => [f, {
      before: pre.files[f].sha256,
      after: post.files[f].sha256,
      changed: pre.files[f].sha256 !== post.files[f].sha256,
      note: 'client-owned report file, drift allowed and not a failure',
    }])),
    baseline,
    verdict: failures.length === 0 ? 'PASS' : 'FAIL',
    failed: failures.map((x) => x.id),
  }
  writeFileSync(join(outDir, 'v52g1-result.json'), JSON.stringify(result, null, 2))
  return result
}

function parseArgs(argv) {
  const has = (n) => argv.includes(n)
  const opt = (n, d) => {
    const i = argv.indexOf(n)
    return i >= 0 && argv[i + 1] ? argv[i + 1] : d
  }
  return {
    base: opt('--base', 'http://127.0.0.1:60698/plugins/dsh-chatgpt-bridge-probe'),
    stateDir: opt('--state', 'C:\\Users\\123\\.dsh\\chatgpt-bridge-probe'),
    outDir: opt('--out', join(process.cwd(), 'v52g1-out')),
    execute: has('--execute'),
    timeoutMs: Number(opt('--timeout', '5000')),
  }
}

async function main() {
  const result = await runGuardTest(parseArgs(process.argv.slice(2)))
  const lines = []
  lines.push(`verdict: ${result.verdict}`)
  if (result.guard) for (const x of result.guard.checks) lines.push(`${x.ok ? 'PASS' : 'FAIL'} guard:${x.id} ${x.detail}`)
  if (result.blocked) for (const x of result.blocked) lines.push(`BLOCKED ${x.id}: ${x.detail}`)
  if (result.checks) for (const x of result.checks) lines.push(`${x.ok ? 'PASS' : 'FAIL'} request:${x.id} ${x.detail}`)
  if (result.invariants) for (const x of result.invariants) lines.push(`${x.ok ? 'PASS' : 'FAIL'} post:${x.id} ${x.detail}`)
  if (result.failed?.length) lines.push(`failed: ${result.failed.join(',')}`)
  console.log(lines.join('\n'))
  if (result.verdict === 'BLOCKED') process.exitCode = 2
  else if (result.verdict === 'FAIL') process.exitCode = 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}

export { BASELINE }


// V5.2-G: single-shot, no-retry verification of the refusal audit path.
//
// Default mode is DRY-RUN: it reads status/state + file hashes, prints the exact
// request it WOULD send, and exits without any HTTP write. Only `--execute`
// sends the one POST. The POST never carries Authorization, cookies or tokens.
//
// Usage:
//   node v52g_refusal_test.mjs                      # dry-run (no write)
//   node v52g_refusal_test.mjs --execute            # send exactly one request
//   node v52g_refusal_test.mjs --execute --base http://127.0.0.1:60698/plugins/dsh-chatgpt-bridge-probe
import { createHash } from 'node:crypto'
import { readFileSync, statSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2)
const flag = (name) => args.includes(name)
const opt = (name, fallback) => {
  const i = args.indexOf(name)
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback
}

const BASE = opt('--base', 'http://127.0.0.1:60698/plugins/dsh-chatgpt-bridge-probe')
const OUT = opt('--out', 'C:\\Users\\123\\Documents\\deepseek-harness\\default-workspace\\v52g-evidence')
const STATE = opt('--state', 'C:\\Users\\123\\.dsh\\chatgpt-bridge-probe')
const REQUEST_TIMEOUT_MS = Number(opt('--timeout', '5000'))
const EXECUTE = flag('--execute')
const REASON = 'v5.2g-refusal-probe'
const BODY = JSON.stringify({ reason: REASON })

const STRICT_FILES = ['v51-queue.json', 'v5-commands.ndjson', 'v5-results.ndjson', 'v5-events.ndjson', 'v5-verdicts.ndjson']
const OBSERVATIONAL_FILES = ['events.ndjson', 'result.json']
const ALLOWED_ENTRY_KEYS = new Set([
  'at', 'event', 'authorized', 'code',
  'commandIdPresent', 'commandIdFormat', 'hasClientId', 'hasEpoch',
  'commandIdHash', 'clientIdHash', 'epochHash',
])

const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex')
const lineCount = (p) => readFileSync(p, 'utf8').split('\n').filter((l) => l.length > 0).length

function snapshotFiles(names) {
  const out = {}
  for (const f of names) {
    const p = join(STATE, f)
    out[f] = { bytes: statSync(p).size, lines: lineCount(p), sha256: sha(p) }
  }
  return out
}

async function getJson(path) {
  const res = await fetch(BASE + path, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
  const text = await res.text()
  let body = null
  try { body = JSON.parse(text) } catch { body = { raw: text.slice(0, 500) } }
  return { status: res.status, body }
}

const pre = {
  at: new Date().toISOString(),
  base: BASE,
  dryRun: !EXECUTE,
  request: {
    method: 'POST',
    url: BASE + '/v5/release-channel',
    headers: { 'content-type': 'application/json' },
    body: BODY,
    authorization: null,
    retries: 0,
    timeoutMs: REQUEST_TIMEOUT_MS,
  },
}

pre.files = snapshotFiles([...STRICT_FILES, ...OBSERVATIONAL_FILES])
const preStatus = await getJson('/v5/status')
const preState = await getJson('/v5/state')
pre.status = { http: preStatus.status, body: preStatus.body }
pre.state = { http: preState.status, body: preState.body }

const release = preState.body?.release ?? {}
const expected = {
  httpStatus: release.enabled === false ? 403 : 401,
  code: release.enabled === false ? 'RELEASE_DISABLED' : 'UNAUTHORIZED',
  auditDelta: { total: 1, written: 1, suppressed: 0 },
  commandsDeltaLines: 1,
  newEntry: {
    event: 'channel-release-refused',
    authorized: false,
    code: release.enabled === false ? 'RELEASE_DISABLED' : 'UNAUTHORIZED',
    commandIdPresent: false,
    commandIdFormat: 'absent',
    hasClientId: false,
    hasEpoch: false,
  },
  queueShaUnchanged: true,
  channelUnchanged: true,
  resultsEventsVerdictsUnchanged: true,
  otherEndpointsUntouched: true,
}

const plan = { pre, expected, requestSpec: pre.request, willSend: EXECUTE }
mkdirSync(OUT, { recursive: true })
writeFileSync(join(OUT, 'v52g-dryrun.json'), JSON.stringify(plan, null, 2))

if (!EXECUTE) {
  console.log(JSON.stringify({ mode: 'DRY-RUN', request: pre.request, expected, preAudit: preStatus.body?.audit, note: 'no request sent' }, null, 2))
  process.exit(0)
}

// Exactly one request, no retry. Any failure is recorded, never retried.
const startedAt = Date.now()
let actual = { transportError: null }
try {
  const res = await fetch(pre.request.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: BODY,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
  const text = await res.text()
  let body = null
  try { body = JSON.parse(text) } catch { body = { raw: text.slice(0, 500) } }
  actual = { httpStatus: res.status, body, elapsedMs: Date.now() - startedAt }
} catch (error) {
  actual = { transportError: String(error?.message ?? error), elapsedMs: Date.now() - startedAt }
}

await new Promise((resolve) => setTimeout(resolve, 400))

const postStatus = await getJson('/v5/status')
const postState = await getJson('/v5/state')
const post = {
  at: new Date().toISOString(),
  files: snapshotFiles([...STRICT_FILES, ...OBSERVATIONAL_FILES]),
  status: { http: postStatus.status, body: postStatus.body },
  state: { http: postState.status, body: postState.body },
}

const newLines = {}
const commandsPath = join(STATE, 'v5-commands.ndjson')
const allLines = readFileSync(commandsPath, 'utf8').split('\n').filter((l) => l.length > 0)
const preLines = pre.files['v5-commands.ndjson'].lines
newLines['v5-commands.ndjson'] = allLines.slice(preLines)

const entry = newLines['v5-commands.ndjson'][0] ? JSON.parse(newLines['v5-commands.ndjson'][0]) : null
const entryKeys = entry ? Object.keys(entry) : []
const checks = []
const check = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail })

const auditDelta = {
  total: (postStatus.body?.audit?.total ?? 0) - (preStatus.body?.audit?.total ?? 0),
  written: (postStatus.body?.audit?.written ?? 0) - (preStatus.body?.audit?.written ?? 0),
  suppressed: (postStatus.body?.audit?.suppressed ?? 0) - (preStatus.body?.audit?.suppressed ?? 0),
}

check('http-status', actual.httpStatus === expected.httpStatus, `${actual.httpStatus} vs ${expected.httpStatus}`)
check('body-code', actual.body?.code === expected.code, String(actual.body?.code))
check('body-ok-false', actual.body?.ok === false, String(actual.body?.ok))
check('audit-total-delta', auditDelta.total === 1, String(auditDelta.total))
check('audit-written-delta', auditDelta.written === 1, String(auditDelta.written))
check('audit-suppressed-delta', auditDelta.suppressed === 0, String(auditDelta.suppressed))
check('commands-lines-delta', newLines['v5-commands.ndjson'].length === 1, String(newLines['v5-commands.ndjson'].length))
check('entry-event', entry?.event === expected.newEntry.event, String(entry?.event))
check('entry-authorized-false', entry?.authorized === false, String(entry?.authorized))
check('entry-code', entry?.code === expected.newEntry.code, String(entry?.code))
check('entry-commandId-present-false', entry?.commandIdPresent === false, String(entry?.commandIdPresent))
check('entry-commandId-format-absent', entry?.commandIdFormat === 'absent', String(entry?.commandIdFormat))
check('entry-hasClientId-false', entry?.hasClientId === false, String(entry?.hasClientId))
check('entry-hasEpoch-false', entry?.hasEpoch === false, String(entry?.hasEpoch))
check('entry-key-whitelist', entryKeys.every((k) => ALLOWED_ENTRY_KEYS.has(k)), entryKeys.join(','))
check('entry-no-raw-reason', !newLines['v5-commands.ndjson'][0]?.includes(REASON), '')
check('entry-no-authorization-text', !/authorization|bearer/i.test(newLines['v5-commands.ndjson'][0] ?? ''), '')

const strict = {}
for (const f of STRICT_FILES) {
  const a = pre.files[f]
  const b = post.files[f]
  strict[f] = { before: a.sha256, after: b.sha256, same: a.sha256 === b.sha256, linesBefore: a.lines, linesAfter: b.lines }
}
strict['v5-commands.ndjson'].expectedLinesAfter = preLines + 1

const queueSame = strict['v51-queue.json'].same
const channelSame = JSON.stringify(preState.body?.queue?.channel) === JSON.stringify(postState.body?.queue?.channel)
const outcomeBefore = preState.body?.queue?.commands?.filter((c) => c.status === 'outcome_unknown').length
const outcomeAfter = postState.body?.queue?.commands?.filter((c) => c.status === 'outcome_unknown').length

check('queue-unchanged', queueSame, strict['v51-queue.json'].after.slice(0, 12))
check('channel-unchanged', channelSame, JSON.stringify(postState.body?.queue?.channel))
check('outcome-unknown-unchanged', outcomeBefore === outcomeAfter, `${outcomeBefore} -> ${outcomeAfter}`)
check('results-unchanged', strict['v5-results.ndjson'].same, '')
check('events-unchanged', strict['v5-events.ndjson'].same, '')
check('verdicts-unchanged', strict['v5-verdicts.ndjson'].same, '')

const observational = {}
for (const f of OBSERVATIONAL_FILES) {
  const a = pre.files[f]
  const b = post.files[f]
  observational[f] = { before: a.sha256, after: b.sha256, changed: a.sha256 !== b.sha256, note: 'client-owned report file, drift allowed' }
}

const failed = checks.filter((c) => !c.ok)
const result = {
  at: new Date().toISOString(),
  mode: 'EXECUTE',
  base: BASE,
  request: {
    method: 'POST',
    url: pre.request.url,
    body: BODY,
    authorization: null,
    retries: 0,
    timeoutMs: REQUEST_TIMEOUT_MS,
  },
  expected,
  actual: { httpStatus: actual.httpStatus ?? null, body: actual.body ?? null, transportError: actual.transportError ?? null, elapsedMs: actual.elapsedMs },
  audit: { before: preStatus.body?.audit ?? null, after: postStatus.body?.audit ?? null, delta: auditDelta },
  files: { before: pre.files, after: post.files, strict, observational },
  newEntry: entry,
  checks,
  verdict: failed.length === 0 ? 'PASS' : 'FAIL',
  failed: failed.map((c) => c.name),
}
writeFileSync(join(OUT, 'v52g-result.json'), JSON.stringify(result, null, 2))
console.log(checks.map((c) => `${c.ok ? 'PASS' : 'FAIL'} ${c.name} ${c.detail}`).join('\n'))
console.log(`\nVERDICT: ${result.verdict}${failed.length ? ` (${failed.length} failed)` : ''}`)
process.exit(failed.length === 0 ? 0 : 1)

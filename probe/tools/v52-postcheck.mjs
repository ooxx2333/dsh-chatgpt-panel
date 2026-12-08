#!/usr/bin/env node
// V5.2-R post-restart check: ten strictly read-only assertions, in order. It is
// meant to be run *after* DSH Desktop was restarted by a human, to prove that
// the Host now reports the version in probe/package.json while the queue and the
// channel lock are exactly as the preflight snapshot left them.
//
// It never claims (no valid identity is ever sent), never releases the channel,
// never sends a ChatGPT message, never writes to the pages.
//
// usage:
//   node probe/tools/v52-postcheck.mjs [--base URL] [--expect 0.6.7] [--preflight file]
//
// exit code: 0 = all PASS/SKIP, 1 = any FAIL. The JSON report is written next
// to the preflight snapshot.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const args = process.argv.slice(2)
const opt = (name, fallback = null) => {
  const index = args.indexOf('--' + name)
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback
}

const DSH_HOME = process.env.DSH_HOME ?? join(homedir(), '.dsh')
const PROBE_DIR = join(DSH_HOME, 'chatgpt-bridge-probe')
const REPO = resolve(new URL('../..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
const PREFLIGHT = opt('preflight', join(PROBE_DIR, 'v52-preflight.json'))
const OUT = opt('out', join(PROBE_DIR, 'v52-postcheck.json'))
const EXPECT = opt('expect', (() => {
  try {
    return JSON.parse(readFileSync(join(REPO, 'probe', 'package.json'), 'utf8')).version
  } catch {
    return null
  }
})())

function ps(command) {
  try {
    return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { encoding: 'utf8' }).trim()
  } catch {
    return ''
  }
}

async function get(base, path) {
  const response = await fetch(base + path, { headers: { accept: 'application/json' } })
  const text = await response.text()
  let json = null
  try {
    json = JSON.parse(text)
  } catch {
    json = null
  }
  return { status: response.status, json, text }
}

// DSH picks a free port on every start, so the preflight base is only a hint:
// try it first, then every listening port owned by a DSH process.
async function discoverBase(hint) {
  const candidates = []
  if (hint) candidates.push(hint)
  const pids = ps("Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue | ForEach-Object { $_.Id }").split(/\s+/).filter(Boolean)
  if (pids.length) {
    const filter = pids.map((pid) => `$_.OwningProcess -eq ${pid}`).join(' -or ')
    const ports = ps(`Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { ${filter} } | ForEach-Object { $_.LocalPort } | Sort-Object -Unique`)
      .split(/\s+/)
      .filter(Boolean)
    for (const port of ports) candidates.push('http://127.0.0.1:' + port)
  }
  for (const base of [...new Set(candidates)]) {
    try {
      const probe = await get(base.replace(/\/$/, ''), '/plugins/dsh-chatgpt-bridge-probe/v5/status')
      if (probe.status === 200 && probe.json?.ok) return base.replace(/\/$/, '')
    } catch {
      // keep looking
    }
  }
  return (hint ?? 'http://127.0.0.1:60315').replace(/\/$/, '')
}

const preflight = existsSync(PREFLIGHT) ? JSON.parse(readFileSync(PREFLIGHT, 'utf8')) : null
const BASE = await discoverBase(opt('base', preflight?.base ?? process.env.DSH_WEB_BASE ?? 'http://127.0.0.1:60315'))

const results = []
const record = (id, title, status, detail) => results.push({ id, title, status, detail })

// 1. DSH process is up.
const processLine = ps("Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue | ForEach-Object { '{0}|{1}|{2}' -f $_.Id, $_.StartTime.ToUniversalTime().ToString('o'), $_.Path }")
  .split(/\r?\n/)
  .filter(Boolean)
record('1', 'DSH Desktop process running', processLine.length ? 'PASS' : 'FAIL', processLine)

const status = await get(BASE, '/plugins/dsh-chatgpt-bridge-probe/v5/status')
// 2. Plugin loaded.
record('2', 'probe /v5/status reachable', status.status === 200 && status.json?.ok ? 'PASS' : 'FAIL', { base: BASE, httpStatus: status.status, body: status.json ?? status.text.slice(0, 200) })
// 3. Host reports the expected version.
record('3', 'Host version is ' + EXPECT, status.json?.version === EXPECT ? 'PASS' : 'FAIL', { version: status.json?.version ?? null, expected: EXPECT })
// 4. hostLoaded.
record('4', 'hostLoaded is true', status.json?.hostLoaded === true ? 'PASS' : 'FAIL', { hostLoaded: status.json?.hostLoaded ?? null, pid: status.json?.pid ?? null })

// 5. Client build equals the Host version. The client reports its BUILD through
//    the V52 page-state report; a stale client would report an older build.
let clientBuild = null
let clientTabs = null
let clientReportAt = null
try {
  const lines = readFileSync(join(PROBE_DIR, 'events.ndjson'), 'utf8').trim().split(/\r?\n/)
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    let entry = null
    try {
      entry = JSON.parse(lines[index])
    } catch {
      continue
    }
    if (entry?.payload?.phase === 'V52') {
      clientBuild = entry.payload.build ?? null
      clientTabs = Array.isArray(entry.payload.tabs) ? entry.payload.tabs.length : null
      clientReportAt = entry.receivedAt ?? entry.payload.at ?? null
      break
    }
  }
} catch {
  clientBuild = null
}
record('5', 'client build equals Host version', clientBuild && status.json?.version ? (clientBuild === status.json.version ? 'PASS' : 'FAIL') : 'SKIP', { clientBuild, hostVersion: status.json?.version ?? null, clientTabs, clientReportAt, note: clientBuild ? null : 'no V52 report yet (client may not have posted); not a failure by itself' })

// 6. Queue and channel lock unchanged since the preflight snapshot.
const state = await get(BASE, '/plugins/dsh-chatgpt-bridge-probe/v5/state')
const now = state.json?.queue ?? null
const before = preflight?.queue?.state ?? null
const sameQueue = before && now
  ? (now.commands?.length ?? 0) === (before.commands?.length ?? 0) &&
    JSON.stringify(now.channel ?? null) === JSON.stringify(before.channel ?? null) &&
    (now.audit?.length ?? 0) === (before.auditCount ?? 0)
  : null
record('6', 'queue + channel lock unchanged', sameQueue === null ? 'SKIP' : sameQueue ? 'PASS' : 'FAIL', {
  before: before ? { commands: before.commands?.length ?? 0, channel: before.channel, audit: before.auditCount ?? 0 } : null,
  now: now ? { commands: now.commands?.length ?? 0, channel: now.channel, audit: now.audit?.length ?? 0 } : null,
  preflight: preflight ? PREFLIGHT : 'missing',
})

// 7. Build gate uses the Host version: a mismatching build never claims.
const gate = await get(BASE, '/plugins/dsh-chatgpt-bridge-probe/v5/next?build=0.0.0')
record('7', 'build mismatch never claims', gate.json?.command === null && gate.json?.buildMismatch?.expected === (status.json?.version ?? null) ? 'PASS' : 'FAIL', { httpStatus: gate.status, body: gate.json ?? gate.text.slice(0, 200) })

// 8. A matching build with no identity is still refused, and nothing is claimed.
const noIdentity = await get(BASE, '/plugins/dsh-chatgpt-bridge-probe/v5/next?build=' + encodeURIComponent(status.json?.version ?? EXPECT))
record('8', 'claim without identity refused', noIdentity.status === 400 && noIdentity.json?.code === 'CLIENT_ID_INVALID' ? 'PASS' : 'FAIL', { httpStatus: noIdentity.status, body: noIdentity.json ?? noIdentity.text.slice(0, 200) })

// 9. /v5/result without identity is still refused (identity first, terminal second).
const commandId = now?.commands?.[0]?.id ?? null
let resultBody = null
let resultStatus = null
try {
  const response = await fetch(BASE + '/plugins/dsh-chatgpt-bridge-probe/v5/result', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ commandId, status: 'completed', payload: null }),
  })
  resultStatus = response.status
  resultBody = await response.json().catch(() => null)
} catch (error) {
  resultBody = { error: String(error?.message ?? error) }
}
record('9', '/v5/result without identity refused', resultStatus === 409 && (resultBody?.queue?.code === 'CLIENT_ID_INVALID' || resultBody?.queue?.code === 'UNKNOWN_COMMAND') ? 'PASS' : 'FAIL', { httpStatus: resultStatus, commandId, body: resultBody })

// 10. Channel release without a configured token is refused and changes nothing.
let releaseStatus = null
let releaseBody = null
try {
  const response = await fetch(BASE + '/plugins/dsh-chatgpt-bridge-probe/v5/release-channel', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ reason: 'v5.2-r postcheck (read-only)' }),
  })
  releaseStatus = response.status
  releaseBody = await response.json().catch(() => null)
} catch (error) {
  releaseBody = { error: String(error?.message ?? error) }
}
const tokenConfigured = Boolean(preflight?.releaseToken?.any)
record('10', tokenConfigured ? 'release without token refused (token configured: only presence checked)' : 'release refused while no token is configured', tokenConfigured ? (releaseStatus === 401 || releaseStatus === 403 ? 'SKIP' : 'FAIL') : releaseStatus === 403 && releaseBody?.code === 'RELEASE_DISABLED' ? 'PASS' : 'FAIL', { httpStatus: releaseStatus, body: releaseBody })

const after = await get(BASE, '/plugins/dsh-chatgpt-bridge-probe/v5/state')
const report = {
  kind: 'v52-postcheck',
  at: new Date().toISOString(),
  base: BASE,
  expectedVersion: EXPECT,
  preflight: preflight ? PREFLIGHT : null,
  checks: results,
  channelAfter: after.json?.queue?.channel ?? null,
  auditAfter: after.json?.queue?.audit?.length ?? null,
  commandsAfter: after.json?.queue?.commands?.length ?? null,
}

mkdirSync(dirname(join(PROBE_DIR, 'v52-postcheck.json')), { recursive: true })
writeFileSync(OUT, JSON.stringify(report, null, 2), 'utf8')

for (const check of results) console.log(String(check.id).padStart(2), check.status.padEnd(4), check.title)
const failed = results.filter((check) => check.status === 'FAIL')
console.log('report:', OUT)
process.exit(failed.length ? 1 : 0)

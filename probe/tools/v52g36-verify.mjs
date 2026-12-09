#!/usr/bin/env node
// V5.2-G3.6.1 post-restart read-only acceptance check.
//
// Collects facts (one GET /v5/status, one GET of a guaranteed-absent path, file
// reads, optional Windows probe) and hands them to v52g36-verify-core.js, which
// owns the 24-item acceptance list. The script never POSTs, never claims,
// never releases and never writes outside --json.
//
// usage:
//   node tools/v52g36-verify.mjs --before <snapshot.json> --expect-source-commit <sha>
//        [--expect-version 0.6.7] [--expect-deploy-dir <dir>] [--expect-deploy-hash <sha256>]
//        [--host-facts <json>] [--run-host-probe] [--status-url <url>]
//        [--probe-dir <dir>] [--state <dir>] [--log <file>] [--allow-queue-recovery] [--json <out>]
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { evaluate } from './v52g36-verify-core.js'

const HERE = dirname(fileURLToPath(import.meta.url))

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, value, index, all) => {
    if (value.startsWith('--')) acc.push([value.slice(2), all[index + 1]?.startsWith('--') ? '1' : all[index + 1]])
    return acc
  }, []),
)

const beforePath = args.before
const expectSourceCommit = args['expect-source-commit']
if (!beforePath || !expectSourceCommit) {
  console.error('usage: node tools/v52g36-verify.mjs --before <snapshot.json> --expect-source-commit <sha> [--json <out>]')
  process.exit(2)
}

const before = JSON.parse(readFileSync(beforePath, 'utf8'))
const statusUrl = args['status-url'] ?? before.status?.url ?? 'http://127.0.0.1:50266/plugins/dsh-chatgpt-bridge-probe/v5/status'
const statusBase = statusUrl.replace(/\/[^/]*$/, '')
const probeDir = resolve(args['probe-dir'] ?? before.probe?.requestedPath ?? join(process.env.USERPROFILE ?? homedir(), '.dsh', 'profiles', 'desktop', 'node_modules', '@local', 'dsh-chatgpt-bridge-probe'))
const statePath = resolve(args.state ?? before.state?.path ?? join(process.env.USERPROFILE ?? homedir(), '.dsh', 'chatgpt-bridge-probe'))
const expectVersion = args['expect-version'] ?? before.status?.body?.version ?? '0.6.7'
const statusPort = Number(new URL(statusUrl).port || 80)
const allowQueueRecovery = args['allow-queue-recovery'] === '1'
const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex')

// --- HTTP facts (read-only) -------------------------------------------------
let statusHttp = null
let status = null
try {
  const response = await fetch(statusUrl, { headers: { accept: 'application/json' } })
  statusHttp = response.status
  status = await response.json()
} catch (error) {
  statusHttp = null
  status = null
  console.error(`status request failed: ${error?.message ?? error}`)
}

// A path that is certainly not registered: proves the router answers 404 for
// unknown paths without invoking any plugin handler.
let route404Status = null
try {
  const absent = `${statusBase}/__v52g36_absent_${Math.random().toString(16).slice(2)}`
  const response = await fetch(absent, { headers: { accept: 'application/json' } })
  route404Status = response.status
} catch {
  route404Status = null
}

// --- filesystem facts -------------------------------------------------------
const probeSource = existsSync(join(probeDir, 'index.js')) ? readFileSync(join(probeDir, 'index.js'), 'utf8') : null

const stateNow = { path: statePath, exists: false, files: [], queue: null, queueSha256: null }
if (existsSync(statePath)) {
  stateNow.exists = true
  for (const name of readdirSync(statePath).sort()) {
    const full = join(statePath, name)
    const info = statSync(full)
    if (!info.isFile()) continue
    stateNow.files.push({ name, size: info.size, sha256: sha256(full) })
  }
  const queueFile = join(statePath, 'v51-queue.json')
  if (existsSync(queueFile)) {
    stateNow.queueSha256 = sha256(queueFile)
    try {
      stateNow.queue = JSON.parse(readFileSync(queueFile, 'utf8'))
    } catch {
      stateNow.queue = null
    }
  }
}

// --- Windows-only facts -----------------------------------------------------
let hostFacts = null
// V5.2-G3.6.2: bind the Windows probe to the process that answered /v5/status.
// `before.host.process.pid` is the PRE-restart process and must never be used
// for the post-restart probe; an explicit --pid has to agree with status.pid.
const explicitPid = args.pid ? Number(args.pid) : null
const statusPid = typeof status?.pid === 'number' ? status.pid : null
if (explicitPid !== null && statusPid !== null && explicitPid !== statusPid) {
  console.error(`--pid ${explicitPid} does not match /v5/status pid ${statusPid}`)
}
const probePid = explicitPid ?? statusPid ?? 0
if (args['host-facts']) {
  hostFacts = JSON.parse(readFileSync(args['host-facts'], 'utf8'))
} else if (args['run-host-probe'] === '1') {
  const out = join(statePath, '..', `v52g36-host-facts-${Date.now()}.json`)
  const result = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(HERE, 'v52g36-host-probe.ps1'), '-Out', out, '-ProbePath', probeDir, '-HostPid', String(probePid)], { encoding: 'utf8' })
  if (result.status !== 0) console.error(`host probe failed: ${result.stderr || result.stdout}`)
  else if (existsSync(out)) hostFacts = JSON.parse(readFileSync(out, 'utf8'))
}

// --- optional log scan ------------------------------------------------------
let logScan = null
if (args.log && existsSync(args.log)) {
  const offset = Number(args['log-offset'] ?? before.logOffset ?? 0)
  const size = statSync(args.log).size
  const bytes = Math.max(0, size - offset)
  const text = bytes > 0 ? readFileSync(args.log).subarray(offset).toString('utf8') : ''
  const matches = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /\b(error|unhandled|failed to load|Cannot find module|SyntaxError)\b/i.test(line))
    .slice(0, 20)
  logScan = { path: args.log, offset, newBytes: bytes, matches }
}

const result = evaluate({
  before,
  statusHttp,
  status,
  statusPort,
  hostFacts,
  stateNow,
  probeSource,
  route404Status,
  logScan,
  expect: {
    version: expectVersion,
    sourceCommit: expectSourceCommit,
    generatedAt: args['expect-generated-at'] ?? before.status?.body?.identity?.generatedAt,
    deployDir: args['expect-deploy-dir'] ?? null,
    deployHash: args['expect-deploy-hash'] ?? null,
    explicitPid,
  },
})

const report = { checkedAt: new Date().toISOString(), statusUrl, expectSourceCommit, allowQueueRecovery, ...result }
for (const entry of result.checks) console.log(`${entry.ok === true ? 'PASS' : entry.ok === 'na' ? 'N/A ' : 'FAIL'} ${entry.id} :: ${entry.detail}`)
console.log(`\nverdict ${result.verdict} :: ${result.passed}/${result.total} pass, ${result.failed} fail, ${result.notApplicable} not applicable`)
if (result.manualReview.length > 0) console.log(`manual review required: ${result.manualReview.join(',')}`)
if (args.json) writeFileSync(args.json, JSON.stringify(report, null, 2) + '\n')

// 0 PASS, 1 FAIL, 2 usage, 3 REVIEW_REQUIRED, 4 BLOCKED.
const codes = { PASS: 0, PASS_WITH_LIMITATIONS: 0, FAIL: 1, REVIEW_REQUIRED: 3, BLOCKED: 4 }
process.exit(codes[result.verdict] ?? 1)


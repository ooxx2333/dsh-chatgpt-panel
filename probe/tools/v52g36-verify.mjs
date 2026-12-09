#!/usr/bin/env node
// V5.2-G3.6 post-restart read-only acceptance check.
//
// Compares a live /v5/status body and the probe state directory against a
// pre-deployment snapshot produced by v52g36-snapshot.mjs. Every check is
// read-only: one GET and file reads.
//
// usage:
//   node tools/v52g36-verify.mjs --before <snapshot.json> --expect-source-commit <sha>
//        [--status-url <url>] [--expect-version 0.6.7] [--allow-queue-recovery] [--json <out>]
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { homedir } from 'node:os'

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, value, index, all) => {
    if (value.startsWith('--')) acc.push([value.slice(2), all[index + 1]?.startsWith('--') ? '1' : all[index + 1]])
    return acc
  }, []),
)

const beforePath = args.before
const expectSourceCommit = args['expect-source-commit']
if (!beforePath || !expectSourceCommit) {
  console.error('usage: node tools/v52g36-verify.mjs --before <snapshot.json> --expect-source-commit <sha> [--allow-queue-recovery] [--json <out>]')
  process.exit(2)
}

const before = JSON.parse(readFileSync(beforePath, 'utf8'))
const statePath = resolve(args.state ?? before.state?.path ?? join(process.env.USERPROFILE ?? homedir(), '.dsh', 'chatgpt-bridge-probe'))
const statusUrl = args['status-url'] ?? before.status?.url ?? 'http://127.0.0.1:50266/plugins/dsh-chatgpt-bridge-probe/v5/status'
const expectVersion = args['expect-version'] ?? before.status?.body?.version ?? '0.6.7'
const allowQueueRecovery = args['allow-queue-recovery'] === '1'

const results = []
const check = (id, ok, detail) => results.push({ id, ok, detail })

let status
try {
  const response = await fetch(statusUrl, { headers: { accept: 'application/json' } })
  status = await response.json()
  check('status-http', response.status === 200, `HTTP ${response.status}`)
} catch (error) {
  check('status-http', false, String(error?.message ?? error))
}

const body = status ?? {}
const identity = body.identity
const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex')
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

check('status-ok', body.ok === true, `ok=${body.ok}`)
check('host-loaded', body.hostLoaded === true, `hostLoaded=${body.hostLoaded}`)
check('version', body.version === expectVersion && body.build === expectVersion, `version=${body.version} build=${body.build} expected=${expectVersion}`)
check('identity-present', identity !== undefined && identity !== null, identity ? 'present' : 'absent')
check('identity-valid', identity?.valid === true, `valid=${identity?.valid}`)
check('identity-reason', identity?.reason === 'ok', `reason=${identity?.reason}`)
check('identity-consistent', identity?.verification?.consistent === true, `consistent=${identity?.verification?.consistent}`)
check('identity-method', identity?.verification?.method === 'hash-bracket-dynamic-import', `method=${identity?.verification?.method}`)
check('identity-source-commit', identity?.sourceCommit === expectSourceCommit, `sourceCommit=${identity?.sourceCommit} expected=${expectSourceCommit}`)

const files = identity?.files && typeof identity.files === 'object' ? Object.entries(identity.files) : []
const filesAllMatch = files.length > 0 && files.every(([, entry]) => entry?.match === true)
check('identity-files-match', filesAllMatch, `files=${files.length} mismatched=${files.filter(([, entry]) => entry?.match !== true).map(([name]) => name).join(',') || 'none'}`)
check('identity-files-count', files.length === 12, `files=${files.length} expected=12`)
check('identity-has-load-probe', files.some(([name]) => name === 'load-probe.js'), `has load-probe=${files.some(([name]) => name === 'load-probe.js')}`)

const audit = body.audit
check('audit-present', audit !== undefined && audit !== null && typeof audit === 'object', audit ? 'present' : 'absent')
check('audit-shape', audit?.windowMs === 60000 && audit?.maxPerWindow === 30 && audit?.clockValid === true, `windowMs=${audit?.windowMs} max=${audit?.maxPerWindow} clockValid=${audit?.clockValid}`)

const beforePid = before.status?.body?.pid
check('pid-changed', typeof body.pid === 'number' && body.pid !== beforePid, `before=${beforePid} after=${body.pid}`)
check('status-at-newer', typeof body.at === 'string' && typeof before.takenAt === 'string' && body.at > before.takenAt, `at=${body.at} beforeTakenAt=${before.takenAt}`)

check('channel-locked', body.channel?.locked === true && body.channel?.reason === 'host-restart', `channel=${JSON.stringify(body.channel)}`)
check('channel-unchanged', same(body.channel, before.status?.body?.channel), `before=${JSON.stringify(before.status?.body?.channel)} after=${JSON.stringify(body.channel)}`)
check('commands-unchanged', same(body.commands, before.status?.body?.commands), `before=${JSON.stringify(before.status?.body?.commands)} after=${JSON.stringify(body.commands)}`)
check('results-unchanged', same(body.results, before.status?.body?.results), `before=${JSON.stringify(before.status?.body?.results)} after=${JSON.stringify(body.results)}`)

const stateNow = { files: [], queue: null }
if (existsSync(statePath)) {
  for (const name of (await import('node:fs')).readdirSync(statePath).sort()) {
    stateNow.files.push({ name, sha256: sha256(join(statePath, name)) })
  }
}
if (existsSync(join(statePath, 'v51-queue.json'))) {
  try {
    stateNow.queue = JSON.parse(readFileSync(join(statePath, 'v51-queue.json'), 'utf8'))
  } catch {
    stateNow.queue = null
  }
}
const beforeState = new Map((before.state?.files ?? []).map((entry) => [entry.name, entry.sha256]))
const stateDrift = stateNow.files.filter((entry) => entry.name !== 'v51-queue.json' && beforeState.get(entry.name) !== entry.sha256)
check('state-files-unchanged', stateDrift.length === 0, `changed=${stateDrift.map((entry) => entry.name).join(',') || 'none'}`)
check('state-queue-present', stateNow.queue !== null, stateNow.queue ? 'parsed' : 'missing')

const queueSame = same(stateNow.queue, before.state?.queue)
if (allowQueueRecovery) {
  const semantic = (queue) => JSON.stringify({ version: queue?.version, seq: queue?.seq, commands: (queue?.commands ?? []).map((cmd) => ({ id: cmd.id, status: cmd.status })), channel: queue?.channel, audit: (queue?.audit ?? []).map((entry) => entry.type) })
  check('state-queue-unchanged', same(semantic(stateNow.queue), semantic(before.state?.queue)), queueSame ? 'byte-identical' : 'semantic comparison (recovery allowed)')
} else {
  check('state-queue-unchanged', queueSame, queueSame ? 'byte-identical' : 'queue bytes changed')
}

const failed = results.filter((entry) => !entry.ok)
const report = { checkedAt: new Date().toISOString(), statusUrl, expectSourceCommit, passed: results.length - failed.length, total: results.length, results }
for (const entry of results) console.log(`${entry.ok ? 'PASS' : 'FAIL'} ${entry.id} :: ${entry.detail}`)
console.log(`\n${report.passed}/${report.total} checks passed`)
if (args.json) writeFileSync(args.json, JSON.stringify(report, null, 2) + '\n')
process.exit(failed.length === 0 ? 0 : 1)

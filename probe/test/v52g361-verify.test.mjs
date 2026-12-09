// V5.2-G3.6.1 isolation tests: the acceptance evaluator must fail closed.
//
// Everything runs against temporary directories and in-memory mocks. No Host is
// contacted; no real state file is read or written.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describeQueueRecovery, evaluate, EXPECTED_ROUTES } from '../tools/v52g36-verify-core.js'

const sha = (text) => createHash('sha256').update(text).digest('hex')
const ROUTE_CONSTANTS = EXPECTED_ROUTES.map((route, index) => `const R${index} = '${route}'`).join('\n')
const ROUTE_REGISTERS = EXPECTED_ROUTES.map((_, index) => `    webCtx.webServer.register({ kind: 'exact', path: R${index}, handler: h${index} }),`).join('\n')
const SOURCE = `import x from 'y'\n${ROUTE_CONSTANTS}\nfunction install() {\n${ROUTE_REGISTERS}\n}\n`

function fixture(overrides = {}) {
  const stateDir = mkdtempSync(join(tmpdir(), 'v52g361-'))
  const queueText = JSON.stringify({ version: 1, seq: 3, commands: [{ id: 'v5-1', status: 'outcome_unknown' }], channel: { locked: true, reason: 'host-restart', since: '2026-12-08T17:20:31.665Z', commandId: null }, audit: [{ type: 'channel-locked' }] }, null, 2)
  const files = {
    'v51-queue.json': queueText,
    'v5-commands.ndjson': '{"ok":true}\n',
    'events.ndjson': '{"a":1}\n',
  }
  for (const [name, content] of Object.entries(files)) writeFileSync(join(stateDir, name), content)
  const stateNow = {
    path: stateDir,
    exists: true,
    files: Object.entries(files).map(([name, content]) => ({ name, size: Buffer.byteLength(content), sha256: sha(content) })),
    queue: JSON.parse(queueText),
    queueSha256: sha(queueText),
  }

  const status = {
    ok: true,
    name: 'chatgpt-bridge-probe',
    version: '0.6.7',
    build: '0.6.7',
    hostLoaded: true,
    pid: 2222,
    at: '2026-12-09T12:50:00.000Z',
    claimed: 0,
    audit: { windowMs: 60000, maxPerWindow: 30, clockValid: true, total: 0, written: 0, failed: 0 },
    commands: { total: 1, byStatus: { outcome_unknown: 1 }, activeId: null },
    channel: { locked: true, reason: 'host-restart', since: '2026-12-08T17:20:31.665Z', commandId: null },
    results: { stored: 0, seenReplies: 0 },
    identity: {
      valid: true,
      reason: 'ok',
      sourceCommit: '0526262ec74b75fa18dc8b705b0156ffc464b79d',
      generatedAt: '2026-12-09T13:01:58.867Z',
      verification: { consistent: true, method: 'hash-bracket-dynamic-import', checkedAt: '2026-12-09T12:46:09.000Z', issues: [] },
      files: Object.fromEntries(['queue.js', 'v5-endpoints.js', 'v5-http.js', 'v5-audit.js', 'v5-release.js', 'v5-status.js', 'v5-queue-store.js', 'v5-auth.js', 'v5-commands.js', 'v5-results.js', 'v5-verify.js', 'load-probe.js'].map((name) => [name, { sha256: 'a'.repeat(64), match: true }])),
    },
  }

  const before = {
    takenAt: '2026-12-09T12:46:20.000Z',
    probe: { requestedPath: join(stateDir, 'probe'), realpath: join(stateDir, 'probe') },
    files: [],
    state: { path: stateDir, exists: true, files: stateNow.files, queue: JSON.parse(queueText) },
    status: { url: 'http://127.0.0.1:50266/plugins/dsh-chatgpt-bridge-probe/v5/status', httpStatus: 200, body: { ...status, pid: 1111, at: '2026-12-09T12:45:00.000Z' } },
    host: { process: { pid: 1111, startTime: '2026-12-09T12:40:00.0000000+08:00' }, listeners: [{ port: 50266, pid: 1111 }], junction: { linkType: 'Junction', target: 'C:\\deploy\\probe-1' }, deployDir: { hash: 'h1' } },
    logOffset: 0,
  }

  const hostFacts = {
    process: { pid: 2222, startTime: '2026-12-09T12:49:30.0000000+08:00' },
    listeners: [{ port: 50266, pid: 2222 }, { port: 17891, pid: 2222 }],
    junction: { linkType: 'Junction', target: 'C:\\deploy\\probe-2' },
    deployDir: { hash: 'h2' },
  }

  const input = {
    before,
    statusHttp: 200,
    status,
    statusPort: 50266,
    hostFacts,
    stateNow,
    probeSource: SOURCE,
    route404Status: 404,
    logScan: { path: 'host.log', offset: 0, newBytes: 120, matches: [] },
    expect: {
      version: '0.6.7',
      sourceCommit: '0526262ec74b75fa18dc8b705b0156ffc464b79d',
      generatedAt: '2026-12-09T13:01:58.867Z',
      deployDir: 'C:\\deploy\\probe-2',
      deployHash: 'h2',
    },
  }
  const merged = { ...input, ...overrides }
  return { input: merged, before, status, hostFacts, stateNow, stateDir, statusDir: stateDir }
}

const check = (result, id) => result.checks.find((entry) => entry.id === id)
const cleanup = (dir) => rmSync(dir, { recursive: true, force: true })

test('happy path passes every check', () => {
  const f = fixture()
  const result = evaluate(f.input)
  assert.equal(result.verdict, 'PASS', JSON.stringify(result.checks.filter((c) => c.ok !== true), null, 2))
  assert.equal(result.failed, 0)
  cleanup(f.stateDir)
})

test('unchanged Host pid fails', () => {
  const f = fixture()
  const result = evaluate({ ...f.input, status: { ...f.status, pid: 1111 } })
  assert.equal(check(result, 'pid-changed').ok, false)
  assert.equal(result.verdict, 'FAIL')
  cleanup(f.stateDir)
})

test('unchanged Host start time fails', () => {
  const f = fixture()
  const result = evaluate({ ...f.input, hostFacts: { ...f.hostFacts, process: { pid: 2222, startTime: '2026-12-09T12:40:00.0000000+08:00' } } })
  assert.equal(check(result, 'start-time-changed').ok, false)
  cleanup(f.stateDir)
})

test('port owned by another pid fails', () => {
  const f = fixture()
  const result = evaluate({ ...f.input, hostFacts: { ...f.hostFacts, listeners: [{ port: 50266, pid: 9999 }] } })
  assert.equal(check(result, 'port-owner').ok, false)
  cleanup(f.stateDir)
})

test('wrong junction target and wrong link type fail', () => {
  const f = fixture()
  const wrongTarget = evaluate({ ...f.input, hostFacts: { ...f.hostFacts, junction: { linkType: 'Junction', target: 'C:\\elsewhere' } } })
  assert.equal(check(wrongTarget, 'junction-target').ok, false)
  const wrongType = evaluate({ ...f.input, hostFacts: { ...f.hostFacts, junction: { linkType: 'SymbolicLink', target: 'C:\\deploy\\probe-2' } } })
  assert.equal(check(wrongType, 'junction-type').ok, false)
  cleanup(f.stateDir)
})

test('changed deployment directory hash fails', () => {
  const f = fixture()
  const result = evaluate({ ...f.input, hostFacts: { ...f.hostFacts, deployDir: { hash: 'h3' } } })
  assert.equal(check(result, 'deploy-dir-hash').ok, false)
  cleanup(f.stateDir)
})

test('added, removed and modified state files each fail', () => {
  const f = fixture()
  const added = { ...f.stateNow, files: [...f.stateNow.files, { name: 'new.ndjson', size: 1, sha256: sha('x') }] }
  const resultAdded = evaluate({ ...f.input, stateNow: added })
  assert.equal(check(resultAdded, 'state-files-set').ok, false)
  assert.match(check(resultAdded, 'state-files-set').detail, /added=new\.ndjson/)

  const removed = { ...f.stateNow, files: f.stateNow.files.filter((entry) => entry.name !== 'events.ndjson') }
  const resultRemoved = evaluate({ ...f.input, stateNow: removed })
  assert.equal(check(resultRemoved, 'state-files-set').ok, false)
  assert.match(check(resultRemoved, 'state-files-set').detail, /removed=events\.ndjson/)

  const modified = { ...f.stateNow, files: f.stateNow.files.map((entry) => entry.name === 'v5-commands.ndjson' ? { ...entry, sha256: sha('tampered') } : entry) }
  const resultModified = evaluate({ ...f.input, stateNow: modified })
  assert.equal(check(resultModified, 'state-files-set').ok, false)
  assert.match(check(resultModified, 'state-files-set').detail, /changed=v5-commands\.ndjson/)
  cleanup(f.stateDir)
})

test('missing status field fails the shape check', () => {
  const f = fixture()
  const { audit, ...withoutAudit } = f.status
  const result = evaluate({ ...f.input, status: withoutAudit })
  assert.equal(check(result, 'status-shape').ok, false)
  assert.match(check(result, 'status-shape').detail, /audit/)
  cleanup(f.stateDir)
})

test('identity file mismatch (partial) fails', () => {
  const f = fixture()
  const files = { ...f.status.identity.files, 'v5-audit.js': { sha256: 'b'.repeat(64), match: false } }
  const result = evaluate({ ...f.input, status: { ...f.status, identity: { ...f.status.identity, files } } })
  assert.equal(check(result, 'identity-files-match').ok, false)
  assert.match(check(result, 'identity-files-match').detail, /v5-audit\.js/)
  cleanup(f.stateDir)
})

test('missing route fails the source inventory check', () => {
  const f = fixture()
  const source = SOURCE.replace(/^const R8 = .*$/m, '').replace(/^    webCtx\.webServer\.register\(\{ kind: 'exact', path: R8.*$/m, '')
  const result = evaluate({ ...f.input, probeSource: source })
  assert.equal(check(result, 'routes-source').ok, false)
  cleanup(f.stateDir)
})

test('unregistered path not answering 404 fails', () => {
  const f = fixture()
  const result = evaluate({ ...f.input, route404Status: 200 })
  assert.equal(check(result, 'route-404-unregistered').ok, false)
  cleanup(f.stateDir)
})

test('new log errors fail; missing log is not-applicable, never pass', () => {
  const f = fixture()
  const withErrors = evaluate({ ...f.input, logScan: { path: 'host.log', offset: 10, newBytes: 80, matches: ['Error: cannot find module'] } })
  assert.equal(check(withErrors, 'log-new-errors').ok, false)
  const noLog = evaluate({ ...f.input, logScan: null })
  assert.equal(check(noLog, 'log-new-errors').ok, 'na')
  assert.equal(noLog.verdict, 'PASS_WITH_LIMITATIONS')
  cleanup(f.stateDir)
})

test('queue bytes changed fails and --allow-queue-recovery does not auto-pass', () => {
  const f = fixture()
  const changedQueue = { ...f.stateNow, queueSha256: sha('{"different":true}') }
  const strict = evaluate({ ...f.input, stateNow: changedQueue })
  assert.equal(check(strict, 'state-queue-unchanged').ok, false)
  assert.equal(strict.verdict, 'FAIL')

  const allowed = evaluate({ ...f.input, stateNow: changedQueue, allowQueueRecovery: true })
  assert.equal(allowed.verdict, 'FAIL')
  cleanup(f.stateDir)
})

test('recognised host-restart recovery requires manual review, never PASS', () => {
  const f = fixture()
  const recovered = JSON.parse(JSON.stringify(f.before.state.queue))
  recovered.commands[0].status = 'sending'
  recovered.channel = { locked: false, reason: null, since: null, commandId: null }
  recovered.audit = []

  const after = JSON.parse(JSON.stringify(recovered))
  after.commands[0].status = 'outcome_unknown'
  after.channel = { locked: true, reason: 'host-restart', since: '2026-12-08T17:20:31.665Z', commandId: null }
  after.audit = [{ type: 'host-restart-recovery' }]

  const transition = describeQueueRecovery(recovered, after)
  assert.ok(transition)

  const stateNow = { ...f.stateNow, queue: after, queueSha256: sha(JSON.stringify(after)) }
  const result = evaluate({ ...f.input, before: { ...f.before, state: { ...f.before.state, queue: recovered } }, stateNow })
  assert.equal(check(result, 'state-queue-recovery-candidate').ok, false)
  assert.equal(check(result, 'state-queue-recovery-candidate').manualReview, true)
  assert.equal(result.verdict, 'REVIEW_REQUIRED')
  cleanup(f.stateDir)
})

test('missing pre-deployment snapshot blocks evaluation', () => {
  const f = fixture()
  const result = evaluate({ before: null, status: f.status })
  assert.equal(result.verdict, 'BLOCKED')
  cleanup(f.stateDir)
})

test('state comparison reads both directions (no one-way iteration)', () => {
  const f = fixture()
  const onlyNow = f.stateNow.files.map(({ name, sha256: hash }) => ({ name, sha256: hash }))
  const removedAll = evaluate({ ...f.input, before: { ...f.before, state: { ...f.before.state, files: [...f.before.state.files, { name: 'ghost.ndjson', sha256: sha('g') }] } }, stateNow: f.stateNow })
  assert.equal(check(removedAll, 'state-files-set').ok, false)
  assert.match(check(removedAll, 'state-files-set').detail, /removed=ghost\.ndjson/)
  assert.ok(onlyNow.length >= 3)
  cleanup(f.stateDir)
})

// V5.2-G3.6.2: the Windows probe must describe the process that answered
// /v5/status, not the pre-restart PID found in the old snapshot.
test('old pid exited and new pid running: probe, status and listener agree', () => {
  const f = fixture()
  const result = evaluate(f.input)
  assert.equal(check(result, 'host-process-pid-match').ok, true)
  assert.equal(check(result, 'port-owner').ok, true)
  assert.equal(result.verdict, 'PASS')
  cleanup(f.stateDir)
})

test('explicit --pid different from status.pid fails', () => {
  const f = fixture()
  const result = evaluate({ ...f.input, expect: { ...f.input.expect, explicitPid: 1111 } })
  assert.equal(check(result, 'explicit-pid-match').ok, false)
  assert.equal(result.verdict, 'FAIL')
  cleanup(f.stateDir)
})

test('probe process pid different from port owner fails', () => {
  const f = fixture()
  const result = evaluate({ ...f.input, hostFacts: { ...f.hostFacts, listeners: [{ port: 50266, pid: 3333 }] } })
  assert.equal(check(result, 'port-owner').ok, false)
  cleanup(f.stateDir)
})

test('host facts missing or unreadable process fails, never passes', () => {
  const f = fixture()
  const noFacts = evaluate({ ...f.input, hostFacts: null })
  assert.equal(check(noFacts, 'host-facts-present').ok, false)
  assert.equal(noFacts.verdict, 'FAIL')

  const unreadable = evaluate({ ...f.input, hostFacts: { ...f.hostFacts, process: null } })
  assert.equal(check(unreadable, 'host-facts-present').ok, false)
  assert.equal(check(unreadable, 'host-process-pid-match').ok, false)
  cleanup(f.stateDir)
})

test('every check carries its evidence class', () => {
  const f = fixture()
  const result = evaluate(f.input)
  assert.equal(check(result, 'status-http').evidence, 'http')
  assert.equal(check(result, 'status-shape').evidence, 'http')
  assert.equal(check(result, 'routes-source').evidence, 'source')
  assert.equal(check(result, 'junction-type').evidence, 'windows-probe')
  assert.equal(check(result, 'state-files-set').evidence, 'file')
  cleanup(f.stateDir)
})

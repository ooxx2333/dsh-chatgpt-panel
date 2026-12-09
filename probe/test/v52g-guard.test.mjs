// V5.2-G1: tests for the execution guard and the single-shot refusal script.
// V5.2-G1.1 adds per-line NDJSON validation and post-POST fault injection.
//
// Every precondition-failure case asserts `postAttempts === 0` against an
// in-process mock, so "zero POST when blocked" is proven, not assumed.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, readFileSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runGuardTest } from '../tools/v52g-refusal-test.mjs'
import { checkNewCommands, checkPreconditions, expectedRefusal, BASELINE } from '../tools/v52g-guard.js'

const REASON = 'v5.2g-refusal-probe'
const seed = {
  'v51-queue.json': JSON.stringify({ commands: [{ id: 'v5-seed', status: 'outcome_unknown', conversationId: '', text: '' }], channel: { locked: true, reason: 'host-restart', since: '2026-12-08T17:20:31.665Z', commandId: null } }, null, 2),
  'v5-commands.ndjson': '',
  'v5-results.ndjson': '{"at":"seed","kind":"result"}\n',
  'v5-events.ndjson': '{"at":"seed","kind":"event"}\n',
  'v5-verdicts.ndjson': '{"at":"seed","kind":"verdict"}\n',
  'events.ndjson': '{"at":"seed"}\n',
  'result.json': '{}\n',
}

const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex')
const cleanEntry = (overrides = {}) => ({
  at: new Date().toISOString(),
  event: 'channel-release-refused',
  authorized: false,
  code: 'RELEASE_DISABLED',
  commandIdPresent: false,
  commandIdFormat: 'absent',
  hasClientId: false,
  hasEpoch: false,
  ...overrides,
})

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'v52g1-'))
  const out = mkdtempSync(join(tmpdir(), 'v52g1-out-'))
  for (const [name, body] of Object.entries(seed)) writeFileSync(join(dir, name), body)
  const files = Object.fromEntries(Object.keys(seed).map((f) => [f, { bytes: 0, lines: 0, sha256: sha(join(dir, f)) }]))
  const baseline = {
    pid: 1416,
    version: '0.6.7',
    build: '0.6.7',
    queueSha: files['v51-queue.json'].sha256,
    commandsSha: files['v5-commands.ndjson'].sha256,
    resultsSha: files['v5-results.ndjson'].sha256,
    eventsSha: files['v5-events.ndjson'].sha256,
    verdictsSha: files['v5-verdicts.ndjson'].sha256,
    commandsLines: 0,
    outcomeUnknown: 1,
    channel: { locked: true, reason: 'host-restart' },
  }
  return { dir, out, baseline, files }
}

function startMock({ dir, mode = 'ok' }) {
  const counts = { status: 0, state: 0, postAttempts: 0 }
  const audit = { total: 0, written: 0, suppressed: 0 }
  let postHappened = false
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://local')
    const json = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
    if (url.pathname.endsWith('/v5/status')) {
      counts.status += 1
      if (mode === 'status-500') return json(500, { ok: false })
      if (mode === 'post-status-timeout' && postHappened) return
      return json(200, {
        ok: true, name: 'chatgpt-bridge-probe', version: '0.6.7', build: '0.6.7', hostLoaded: true,
        pid: mode === 'pid-mismatch' ? 999 : 1416,
        at: new Date().toISOString(),
        audit: {
          windowMs: 60000,
          maxPerWindow: 30,
          total: mode === 'audit-nonzero' ? Math.max(1, audit.total) : audit.total,
          written: audit.written,
          suppressed: audit.suppressed,
        },
        commands: { total: 1, byStatus: { outcome_unknown: 1 }, activeId: null },
        channel: { locked: true, reason: 'host-restart', since: '2026-12-08T17:20:31.665Z', commandId: null },
        results: { stored: 0, seenReplies: 0 },
      })
    }
    if (url.pathname.endsWith('/v5/state')) {
      counts.state += 1
      if (mode === 'post-state-fail' && postHappened) return json(500, { ok: false })
      return json(200, {
        ok: true,
        queue: {
          commands: [{ id: 'v5-seed', status: 'outcome_unknown', conversationId: '', text: '' }],
          channel: { locked: true, reason: mode === 'channel-changed' ? 'operator' : 'host-restart', since: '2026-12-08T17:20:31.665Z', commandId: null },
        },
        release: { enabled: false, code: 'RELEASE_DISABLED', operator: null },
        claimed: 0,
        audit: { total: mode === 'audit-nonzero' ? 1 : 0, written: 0, suppressed: 0 },
      })
    }
    if (url.pathname.endsWith('/v5/release-channel') && req.method === 'POST') {
      counts.postAttempts += 1
      postHappened = true
      if (mode === 'timeout') return
      audit.total += 1
      audit.written += 1
      const entry = cleanEntry()
      if (mode === 'multi-line') {
        appendFileSync(join(dir, 'v5-commands.ndjson'), JSON.stringify(entry) + '\n')
        appendFileSync(join(dir, 'v5-commands.ndjson'), JSON.stringify(cleanEntry({ reason: REASON })) + '\n')
      } else if (mode === 'field-pollution') {
        appendFileSync(join(dir, 'v5-commands.ndjson'), JSON.stringify({ ...entry, reason: REASON, authorization: 'Bearer x' }) + '\n')
      } else {
        appendFileSync(join(dir, 'v5-commands.ndjson'), JSON.stringify(entry) + '\n')
      }
      if (mode === 'commands-unreadable') unlinkSync(join(dir, 'v5-commands.ndjson'))
      return json(403, { ok: false, code: 'RELEASE_DISABLED', reason: REASON })
    }
    json(404, { ok: false })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const base = `http://127.0.0.1:${server.address().port}/plugins/dsh-chatgpt-bridge-probe`
      resolve({ base, counts, audit, close: () => { server.closeAllConnections?.(); server.close() } })
    })
  })
}

async function runCase(mode, { mutate = null, execute = true, timeoutMs = 500, outDir = null, log = () => {} } = {}) {
  const f = fixture()
  if (mutate) mutate(f)
  const mock = await startMock({ dir: f.dir, mode })
  try {
    const result = await runGuardTest({
      base: mock.base,
      stateDir: f.dir,
      stateExplicit: true,
      outDir: outDir ?? f.out,
      execute,
      timeoutMs,
      baseline: f.baseline,
      log,
    })
    return { result, counts: mock.counts, dir: f.dir, out: f.out }
  } finally {
    mock.close()
  }
}

// ---------------------------------------------------------------- preconditions

test('preconditions all pass -> single POST, PASS', async () => {
  const { result, counts } = await runCase('ok')
  assert.equal(result.verdict, 'PASS', JSON.stringify(result.failed ?? result.blocked ?? result.postCheckErrors))
  assert.equal(counts.postAttempts, 1)
  assert.equal(result.newCommands.addedCount, 1)
})

test('PID mismatch -> BLOCKED, zero POST', async () => {
  const { result, counts } = await runCase('pid-mismatch')
  assert.equal(result.verdict, 'BLOCKED')
  assert.equal(counts.postAttempts, 0)
  assert.equal(result.postAttempted, false)
  assert.ok(result.blocked.some((x) => x.id === 'pid'))
})

test('version mismatch -> BLOCKED, zero POST', async () => {
  const mock = await startMock({ dir: fixture().dir, mode: 'ok' })
  const f = fixture()
  try {
    const result = await runGuardTest({ base: mock.base, stateDir: f.dir, stateExplicit: true, outDir: f.out, execute: true, timeoutMs: 500, baseline: { ...f.baseline, version: '0.6.8' } })
    assert.equal(result.verdict, 'BLOCKED')
    assert.equal(mock.counts.postAttempts, 0)
    assert.ok(result.blocked.some((x) => x.id === 'version'))
  } finally { mock.close() }
})

test('audit already non-zero -> BLOCKED, zero POST', async () => {
  const { result, counts } = await runCase('audit-nonzero')
  assert.equal(result.verdict, 'BLOCKED')
  assert.equal(counts.postAttempts, 0)
  assert.ok(result.blocked.some((x) => x.id === 'audit-total-zero'))
})

test('queue SHA mismatch -> BLOCKED, zero POST', async () => {
  const { result, counts } = await runCase('ok', {
    mutate: (f) => writeFileSync(join(f.dir, 'v51-queue.json'), JSON.stringify({ commands: [], channel: {} })),
  })
  assert.equal(result.verdict, 'BLOCKED')
  assert.equal(counts.postAttempts, 0)
  assert.ok(result.blocked.some((x) => x.id === 'queue-sha'))
})

test('channel lock changed -> BLOCKED, zero POST', async () => {
  const { result, counts } = await runCase('channel-changed')
  assert.equal(result.verdict, 'BLOCKED')
  assert.equal(counts.postAttempts, 0)
  assert.ok(result.blocked.some((x) => x.id === 'channel-reason'))
})

test('pre-GET failure (status 500) -> BLOCKED, zero POST', async () => {
  const { result, counts } = await runCase('status-500')
  assert.equal(result.verdict, 'BLOCKED')
  assert.equal(counts.postAttempts, 0)
  assert.ok(result.blocked.some((x) => x.id === 'status-http-200'))
})

test('--execute without explicit --state -> BLOCKED, zero POST', async () => {
  const f = fixture()
  const mock = await startMock({ dir: f.dir, mode: 'ok' })
  try {
    const result = await runGuardTest({ base: mock.base, stateDir: f.dir, stateExplicit: false, outDir: f.out, execute: true, timeoutMs: 500, baseline: f.baseline })
    assert.equal(result.verdict, 'BLOCKED')
    assert.equal(mock.counts.postAttempts, 0)
    assert.ok(result.blocked.some((x) => x.id === 'state-required'))
  } finally { mock.close() }
})

test('missing state files -> BLOCKED, zero POST', async () => {
  const { result, counts } = await runCase('ok', { mutate: (f) => unlinkSync(join(f.dir, 'v5-results.ndjson')) })
  assert.equal(result.verdict, 'BLOCKED')
  assert.equal(counts.postAttempts, 0)
  assert.ok(result.blocked.some((x) => x.id === 'state-files-missing'))
})

// ---------------------------------------------------------------- per-line logs

test('first line valid, second has malicious reason -> every-line check fails', () => {
  const out = checkNewCommands({
    beforeCount: 0,
    afterLines: [JSON.stringify(cleanEntry()), JSON.stringify(cleanEntry({ reason: REASON }))],
    reason: REASON,
  })
  assert.equal(out.ok, false)
  assert.equal(out.lines.length, 2)
  assert.equal(out.lines[0].ok, true)
  assert.equal(out.lines[1].ok, false)
  assert.ok(out.failures.some((x) => x.id === 'commands-no-test-reason'))
})

test('first line valid, second has extra authorization field', () => {
  const out = checkNewCommands({
    beforeCount: 0,
    afterLines: [JSON.stringify(cleanEntry()), JSON.stringify({ ...cleanEntry(), authorization: 'Bearer x' })],
  })
  assert.equal(out.ok, false)
  assert.ok(out.failures.some((x) => x.id === 'commands-key-whitelist'))
  assert.ok(out.failures.some((x) => x.id === 'commands-no-auth-header'))
})

test('first line valid, second authorized=true', () => {
  const out = checkNewCommands({
    beforeCount: 0,
    afterLines: [JSON.stringify(cleanEntry()), JSON.stringify(cleanEntry({ authorized: true }))],
  })
  assert.equal(out.ok, false)
  assert.ok(out.failures.some((x) => x.id === 'commands-authorized-false'))
})

test('two valid lines -> count fails but both lines are validated', () => {
  const out = checkNewCommands({
    beforeCount: 0,
    afterLines: [JSON.stringify(cleanEntry()), JSON.stringify(cleanEntry())],
  })
  assert.equal(out.ok, false)
  assert.ok(out.failures.some((x) => x.id === 'commands-added-exactly-one'))
  assert.equal(out.lines.filter((l) => l.ok).length, 2)
  assert.equal(out.lines.length, 2)
})

test('unparseable NDJSON line is reported, other lines still parsed', () => {
  const out = checkNewCommands({
    beforeCount: 0,
    afterLines: [JSON.stringify(cleanEntry()), '{"at":"broken",'],
  })
  assert.equal(out.ok, false)
  assert.ok(out.failures.some((x) => x.id === 'commands-json-valid'))
  assert.equal(out.lines[0].ok, true)
  assert.ok(out.lines[1].parseError)
})

test('checkNewCommands rejects zero new lines', () => {
  const out = checkNewCommands({ beforeCount: 1, afterLines: ['{"at":"x"}'], reason: REASON })
  assert.equal(out.ok, false)
  assert.ok(out.failures.some((x) => x.id === 'commands-added-exactly-one'))
})

// ---------------------------------------------------------------- field values

const one = (entry) => checkNewCommands({ beforeCount: 0, afterLines: [JSON.stringify(entry)] })

test('code injected with arbitrary string -> FAIL', () => {
  const out = one(cleanEntry({ code: 'HACKED' }))
  assert.equal(out.ok, false)
  assert.ok(out.failures.some((x) => x.id === 'commands-code-whitelist'))
})

test('commandIdFormat not a production value -> FAIL', () => {
  const out = one(cleanEntry({ commandIdFormat: 'weird' }))
  assert.equal(out.ok, false)
  assert.ok(out.failures.some((x) => x.id === 'commands-command-id-format'))
})

test('commandIdPresent=true -> FAIL', () => {
  const out = one(cleanEntry({ commandIdPresent: true, commandIdFormat: 'valid', commandIdHash: '0123456789ab' }))
  assert.equal(out.ok, false)
  assert.ok(out.failures.some((x) => x.id === 'commands-command-id-present-false'))
})

test('hasClientId=true -> FAIL', () => {
  const out = one(cleanEntry({ hasClientId: true }))
  assert.equal(out.ok, false)
  assert.ok(out.failures.some((x) => x.id === 'commands-identity-flags-false'))
})

test('hasEpoch=true -> FAIL', () => {
  const out = one(cleanEntry({ hasEpoch: true }))
  assert.equal(out.ok, false)
  assert.ok(out.failures.some((x) => x.id === 'commands-identity-flags-false'))
})

test('any hash field present without identity -> FAIL', () => {
  const out = one(cleanEntry({ clientIdHash: '0123456789ab' }))
  assert.equal(out.ok, false)
  assert.ok(out.failures.some((x) => x.id === 'commands-no-identity-hashes'))
})

test('malformed hash format -> FAIL', () => {
  const out = one(cleanEntry({ commandIdPresent: true, commandIdFormat: 'valid', commandIdHash: 'NOT-A-HASH' }))
  assert.equal(out.ok, false)
  assert.ok(out.failures.some((x) => x.id === 'commands-hash-format'))
})

test('at is not a valid ISO timestamp -> FAIL', () => {
  for (const at of ['2026-12-09', '2026-13-01T00:00:00.000Z', 'not-a-date']) {
    const out = one(cleanEntry({ at }))
    assert.equal(out.ok, false, at)
    assert.ok(out.failures.some((x) => x.id === 'commands-at-iso8601'), at)
  }
})

test('first line valid, second has malicious value -> FAIL on that line', () => {
  const out = checkNewCommands({
    beforeCount: 0,
    afterLines: [JSON.stringify(cleanEntry()), JSON.stringify(cleanEntry({ code: 'RELEASE_DISABLED; DROP' }))],
  })
  assert.equal(out.ok, false)
  assert.equal(out.lines[0].ok, true)
  assert.equal(out.lines[1].ok, false)
  assert.ok(out.failures.some((x) => x.id === 'commands-code-whitelist'))
})

test('all field names legal but values illegal -> every-line FAIL', () => {
  const out = one(cleanEntry({ code: 'lowercase', commandIdFormat: 'x', hasClientId: true, hasEpoch: 'yes' }))
  assert.equal(out.ok, false)
  assert.equal(out.lines[0].ok, false)
  for (const id of ['commands-code-whitelist', 'commands-command-id-format', 'commands-identity-flags-false', 'commands-field-types', 'commands-every-line-ok']) {
    assert.ok(out.failures.some((x) => x.id === id), id)
  }
})

// ---------------------------------------------------------------- post-POST faults

test('post adds two command lines -> FAIL, still one POST', async () => {
  const { result, counts } = await runCase('multi-line')
  assert.equal(result.verdict, 'FAIL')
  assert.equal(counts.postAttempts, 1)
  assert.ok(result.failed.includes('commands-added-exactly-one'))
})

test('command entry polluted with reason/authorization -> FAIL', async () => {
  const { result, counts } = await runCase('field-pollution')
  assert.equal(result.verdict, 'FAIL')
  assert.equal(counts.postAttempts, 1)
  for (const id of ['commands-key-whitelist', 'commands-no-test-reason', 'commands-no-auth-header']) {
    assert.ok(result.failed.includes(id), id)
  }
})

test('post returns fine but later status GET times out -> INCOMPLETE, one POST', async () => {
  const { result, counts } = await runCase('post-status-timeout', { timeoutMs: 300 })
  assert.equal(result.verdict, 'INCOMPLETE')
  assert.equal(counts.postAttempts, 1)
  assert.equal(result.postChecksRan, true)
  assert.ok(result.postCheckErrors.some((e) => e.step === 'post-status'))
})

test('post returns fine but later state GET fails -> INCOMPLETE, one POST', async () => {
  const { result, counts } = await runCase('post-state-fail')
  assert.equal(result.verdict, 'INCOMPLETE')
  assert.equal(counts.postAttempts, 1)
  assert.ok(result.postCheckErrors.some((e) => e.step === 'post-state'))
})

test('commands file unreadable after post -> INCOMPLETE, one POST', async () => {
  const { result, counts } = await runCase('commands-unreadable')
  assert.equal(result.verdict, 'INCOMPLETE')
  assert.equal(counts.postAttempts, 1)
  assert.ok(result.postCheckErrors.some((e) => e.step === 'post-snapshot' || e.step === 'commands-read'))
})

test('POST timeout -> no retry, post checks still run once', async () => {
  const { result, counts } = await runCase('timeout', { timeoutMs: 300 })
  assert.ok(['FAIL', 'INCOMPLETE'].includes(result.verdict))
  assert.equal(counts.postAttempts, 1)
  assert.ok(result.actual.transportError)
  assert.equal(result.postChecksRan, true)
  await new Promise((r) => setTimeout(r, 600))
  assert.equal(counts.postAttempts, 1, 'must not retry after timeout')
})

test('output dir unwritable -> console still reports postAttempted and verdict', async () => {
  const f = fixture()
  const blocker = join(f.out, 'blocker')
  writeFileSync(blocker, 'x')
  const logs = []
  const mock = await startMock({ dir: f.dir, mode: 'ok' })
  try {
    const result = await runGuardTest({
      base: mock.base, stateDir: f.dir, stateExplicit: true, outDir: blocker, execute: true, timeoutMs: 500, baseline: f.baseline, log: (line) => logs.push(line),
    })
    assert.equal(result.postAttempted, true)
    assert.ok(result.writeError)
    assert.ok(logs.some((l) => l.startsWith('WRITE-FAILED')))
    assert.ok(logs.some((l) => l.includes('postAttempted=true') && l.includes('result not written')))
  } finally { mock.close() }
})

test('dry-run never posts and prints the state dir in use', async () => {
  const logs = []
  const { result, counts } = await runCase('ok', { execute: false, log: (l) => logs.push(l) })
  assert.equal(result.verdict, 'DRY-RUN')
  assert.equal(counts.postAttempts, 0)
  assert.ok(logs.some((l) => l.includes('state dir:')))
})

// ---------------------------------------------------------------- pure helpers

test('expectedRefusal maps disabled/enabled to 403/401', () => {
  assert.deepEqual(expectedRefusal({ enabled: false }), { httpStatus: 403, code: 'RELEASE_DISABLED' })
  assert.deepEqual(expectedRefusal({ enabled: true }), { httpStatus: 401, code: 'UNAUTHORIZED' })
})

test('shipped BASELINE matches V5.2-G preparation report', () => {
  assert.equal(BASELINE.pid, 1416)
  assert.equal(BASELINE.version, '0.6.7')
  assert.equal(BASELINE.queueSha, '5d7dd41f9a04e8fb6db828902fbf9b0e4a15179877d06865591bebbf1aeab581')
  assert.equal(BASELINE.commandsLines, 46)
  assert.deepEqual(BASELINE.channel, { locked: true, reason: 'host-restart' })
})

test('checkPreconditions reports every failing id', () => {
  const out = checkPreconditions({
    status: { http: 200, body: { hostLoaded: false, version: '0.0.0', build: '0.0.0', pid: 1, audit: { total: 2, written: 1, suppressed: 0 } } },
    state: { http: 200, body: { release: { enabled: true }, queue: { commands: [], channel: { locked: false, reason: 'x' } } } },
    files: {},
    baseline: BASELINE,
  })
  assert.equal(out.ok, false)
  const ids = out.failures.map((x) => x.id)
  for (const id of ['host-loaded', 'version', 'build', 'pid', 'release-disabled', 'audit-total-zero', 'audit-written-zero', 'queue-sha', 'outcome-unknown-1', 'channel-locked', 'channel-reason']) {
    assert.ok(ids.includes(id), `missing ${id}`)
  }
})

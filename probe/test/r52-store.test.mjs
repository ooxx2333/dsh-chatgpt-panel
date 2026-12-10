// V5.2-G3.6.6 T7.1-R5.2: durable registry + result lookup (store-level tests).
//
// These tests exercise `probe/r5-store.js` directly: temp dirs, real files, one
// injected fault (a writeFile that throws) for the "registry unavailable" path.
// No Host, no queue, no WebView, no $DSH_HOME.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createR5Store, readJsonLines, REGISTRY_FILE, COMMANDS_FILE, RESULTS_FILE } from '../r5-store.js'

function dir() {
  return mkdtempSync(join(tmpdir(), 'r52-store-'))
}

function auditLine(requestId, commandId, extra = {}) {
  return JSON.stringify({
    at: '2026-12-11T00:00:00.000Z',
    event: 'r5-enqueued',
    requestId,
    command: { id: commandId, conversationId: '6b1827dd-fd8c-83e8-9b12-4216998ec631', createdAt: '2026-12-11T00:00:00.000Z', ...extra },
  }) + '\n'
}

function resultLine(commandId, extra = {}) {
  return JSON.stringify({
    receivedAt: '2026-12-11T00:01:00.000Z',
    commandId,
    status: 'completed',
    turnKey: 'turn-1',
    assistantMessageId: 'asst-1',
    correlation: { turnKey: 'turn-1', assistantMessageId: 'asst-1' },
    basis: 'turn-key',
    ...extra,
  }) + '\n'
}

test('R52-S1 record() persists the mapping; a new store on the same dir reads it', () => {
  const home = dir()
  try {
    const first = createR5Store({ dir: home })
    const saved = first.record('r5-store-0001', { commandId: 'v5-a', conversationId: 'c-1', textSha256: 'h', createdAt: 'T0' })
    assert.equal(saved.ok, true)
    assert.equal(first.get('r5-store-0001').commandId, 'v5-a')

    const second = createR5Store({ dir: home })
    assert.equal(second.get('r5-store-0001').commandId, 'v5-a')
    assert.equal(second.stats().recovered, 0)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('R52-S2 registry write failure: record() is refused, memory is not updated, no partial file', () => {
  const home = dir()
  try {
    const store = createR5Store({ dir: home, io: { writeFile: () => { throw new Error('EACCES: registry') } } })
    const saved = store.record('r5-store-0002', { commandId: 'v5-b', conversationId: 'c-1', textSha256: 'h', createdAt: 'T0' })
    assert.equal(saved.ok, false)
    assert.match(saved.error, /EACCES/)
    assert.equal(store.get('r5-store-0002'), null)
    assert.equal(existsSync(join(home, REGISTRY_FILE)), false)
    assert.equal(existsSync(join(home, REGISTRY_FILE + '.tmp')), false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('R52-S3 missing registry: the mapping is rebuilt from r5-enqueued audit lines', () => {
  const home = dir()
  try {
    writeFileSync(join(home, COMMANDS_FILE), auditLine('r5-store-0003', 'v5-c') + auditLine('r5-store-0004', 'v5-d'))
    const store = createR5Store({ dir: home })
    assert.equal(store.get('r5-store-0003').commandId, 'v5-c')
    assert.equal(store.get('r5-store-0003').recoveredFrom, COMMANDS_FILE)
    assert.equal(store.get('r5-store-0004').commandId, 'v5-d')
    assert.equal(store.stats().recovered, 2)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('R52-S4 corrupt registry JSON is not fatal: audit recovery still works', () => {
  const home = dir()
  try {
    writeFileSync(join(home, REGISTRY_FILE), '{"requests": {"r5-store-0005": {"commandId": "v5-e"}') // truncated
    writeFileSync(join(home, COMMANDS_FILE), auditLine('r5-store-0006', 'v5-f'))
    const store = createR5Store({ dir: home })
    assert.equal(store.get('r5-store-0005'), null)
    assert.equal(store.get('r5-store-0006').commandId, 'v5-f')
    assert.equal(store.stats().registryError, 'invalid-json')
    assert.equal(store.stats().recovered, 1)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('R52-S5 a registry that lost one entry is repaired from the audit, existing entries win', () => {
  const home = dir()
  try {
    writeFileSync(join(home, REGISTRY_FILE), JSON.stringify({ requests: { 'r5-store-0007': { commandId: 'v5-g' } } }))
    writeFileSync(join(home, COMMANDS_FILE), auditLine('r5-store-0007', 'v5-other') + auditLine('r5-store-0008', 'v5-h'))
    const store = createR5Store({ dir: home })
    assert.equal(store.get('r5-store-0007').commandId, 'v5-g') // registry stays authoritative
    assert.equal(store.get('r5-store-0008').commandId, 'v5-h')
    assert.equal(store.stats().recovered, 1)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('R52-S6 resultFor() matches the exact commandId only, never a neighbour', () => {
  const home = dir()
  try {
    writeFileSync(join(home, RESULTS_FILE), resultLine('v5-x', { turnKey: 'turn-x' }) + resultLine('v5-y', { turnKey: 'turn-y' }))
    const store = createR5Store({ dir: home })
    assert.equal(store.resultSummary('v5-x').summary.turnKey, 'turn-x')
    assert.equal(store.resultSummary('v5-y').summary.turnKey, 'turn-y')
    assert.equal(store.resultSummary('v5-missing').available, false)
    assert.equal(store.resultSummary('v5-missing').summary, null)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('R52-S7 a repeated terminal report: the last well-formed line wins', () => {
  const home = dir()
  try {
    writeFileSync(join(home, RESULTS_FILE), resultLine('v5-z', { turnKey: 'turn-old' }) + resultLine('v5-z', { turnKey: 'turn-new' }))
    const store = createR5Store({ dir: home })
    assert.equal(store.resultSummary('v5-z').summary.turnKey, 'turn-new')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('R52-S8 malformed lines are skipped without hiding a valid neighbour', () => {
  const home = dir()
  try {
    writeFileSync(join(home, RESULTS_FILE), '{"commandId": "v5-q", "turnKey"\n' + resultLine('v5-q', { turnKey: 'turn-ok' }) + 'not json\n')
    const store = createR5Store({ dir: home })
    assert.equal(store.resultSummary('v5-q').summary.turnKey, 'turn-ok')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('R52-S9 a stray .tmp from an interrupted write is ignored; the registry stays authoritative', () => {
  const home = dir()
  try {
    writeFileSync(join(home, REGISTRY_FILE), JSON.stringify({ requests: { 'r5-store-0009': { commandId: 'v5-r' } } }))
    writeFileSync(join(home, REGISTRY_FILE + '.tmp'), '{"requests": {"r5-store-0009": {"commandId": "v5-broken"')
    const store = createR5Store({ dir: home })
    assert.equal(store.get('r5-store-0009').commandId, 'v5-r')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('R52-S10 after recovery the same requestId replays to the same command (no second queue entry)', () => {
  const home = dir()
  try {
    writeFileSync(join(home, COMMANDS_FILE), auditLine('r5-store-0010', 'v5-s') + auditLine('r5-store-0010', 'v5-s'))
    const store = createR5Store({ dir: home })
    assert.equal(store.get('r5-store-0010').commandId, 'v5-s')
    assert.equal(Object.keys(store.entries()).length, 1)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('R52-S11 registry persists only after a successful save, and readJsonLines ignores garbage', () => {
  const home = dir()
  try {
    const store = createR5Store({ dir: home })
    store.record('r5-store-0011', { commandId: 'v5-t', conversationId: 'c-1', textSha256: 'h', createdAt: 'T0' })
    const text = readFileSync(join(home, REGISTRY_FILE), 'utf8')
    assert.equal(JSON.parse(text).requests['r5-store-0011'].commandId, 'v5-t')
    assert.deepEqual(readJsonLines('{"a":1}\n\nbroken\n{"b":2}\n'), [{ a: 1 }, { b: 2 }])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

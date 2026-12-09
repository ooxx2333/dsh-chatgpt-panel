// V5.2-G3.5: /v5/status body compatibility.
//
// The requirement is additive-only: `version` and `build` keep their current
// meaning, the queue counters are shaped exactly as before, and `identity` is
// the only new key. These tests assert the old surface and that the builder
// does not mutate the queue snapshot it is handed.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PROBE_NAME, buildStatusBody } from '../v5-status.js'

const IDENTITY = Object.freeze({
  valid: true,
  reason: 'ok',
  sourceCommit: 'fe9088109e14d76d0c2f5b57f906418ea010dbd0',
  generatedAt: '2026-12-09T12:50:00.000Z',
  files: Object.freeze({}),
  mismatch: Object.freeze([]),
})

function snapshot() {
  return {
    commands: [
      { id: 'v5-a', status: 'outcome_unknown', conversationId: '' },
      { id: 'v5-b', status: 'claimed', conversationId: 'abc' },
      { id: 'v5-c', status: 'done', conversationId: 'abc' },
    ],
    channel: { locked: true, reason: 'host-restart', since: '2026-12-08T17:20:31.665Z', commandId: null },
  }
}

test('keeps the legacy keys and their meaning', () => {
  const body = buildStatusBody({
    version: '0.6.7',
    pid: 13808,
    at: '2026-12-09T12:51:00.000Z',
    claimed: 0,
    audit: { total: 0 },
    queueState: snapshot(),
    identity: IDENTITY,
    results: { stored: 0, seenReplies: 0 },
  })
  assert.equal(body.ok, true)
  assert.equal(body.name, PROBE_NAME)
  assert.equal(body.version, '0.6.7')
  assert.equal(body.build, '0.6.7', 'build must mirror version, not a second source of truth')
  assert.equal(body.hostLoaded, true)
  assert.equal(body.pid, 13808)
  assert.equal(body.at, '2026-12-09T12:51:00.000Z')
  assert.equal(body.claimed, 0)
  assert.deepEqual(body.audit, { total: 0 })
  assert.deepEqual(body.channel, snapshot().channel)
  assert.deepEqual(body.results, { stored: 0, seenReplies: 0 })
  assert.equal(body.identity, IDENTITY, 'identity is passed through unchanged (it is already frozen)')
})

test('queue counters are computed exactly as before', () => {
  const body = buildStatusBody({ version: '0.6.7', queueState: snapshot(), identity: IDENTITY })
  assert.deepEqual(body.commands, {
    total: 3,
    byStatus: { outcome_unknown: 1, claimed: 1, done: 1 },
    activeId: 'v5-b',
  })
})

test('activeId only considers pending/claimed/sending', () => {
  const body = buildStatusBody({
    version: '0.6.7',
    identity: IDENTITY,
    queueState: { commands: [{ id: 'v5-a', status: 'sending' }, { id: 'v5-b', status: 'failed' }] },
  })
  assert.equal(body.commands.activeId, 'v5-a')
  const none = buildStatusBody({ version: '0.6.7', identity: IDENTITY, queueState: { commands: [{ id: 'v5-z', status: 'done' }] } })
  assert.equal(none.commands.activeId, null)
})

test('does not mutate the queue snapshot', () => {
  const state = snapshot()
  const before = JSON.parse(JSON.stringify(state))
  buildStatusBody({ version: '0.6.7', queueState: state, identity: IDENTITY })
  assert.deepEqual(state, before)
})

test('identity may be null (manifest missing) without breaking the old surface', () => {
  const body = buildStatusBody({ version: '0.6.7', queueState: snapshot(), identity: null })
  assert.equal(body.identity, null)
  assert.equal(body.version, '0.6.7')
  assert.equal(body.commands.total, 3)
})

test('empty or missing queue state does not throw', () => {
  const empty = buildStatusBody({ version: '0.6.7', identity: IDENTITY })
  assert.deepEqual(empty.commands, { total: 0, byStatus: {}, activeId: null })
  assert.equal(empty.channel, null)
  const junk = buildStatusBody({ version: '0.6.7', identity: IDENTITY, queueState: { commands: 'nope' } })
  assert.deepEqual(junk.commands, { total: 0, byStatus: {}, activeId: null })
})

test('body is JSON-serialisable (what the status route sends)', () => {
  const body = buildStatusBody({ version: '0.6.7', queueState: snapshot(), identity: IDENTITY })
  const parsed = JSON.parse(JSON.stringify(body))
  assert.equal(parsed.identity.sourceCommit, IDENTITY.sourceCommit)
  assert.equal(parsed.build, '0.6.7')
})

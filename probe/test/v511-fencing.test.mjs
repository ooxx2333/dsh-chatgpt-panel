// V5.1.1 failure-path baseline: Host execution fencing and channel isolation.
//
// Written before the implementation on purpose. Every test encodes a rule from
// the V5.1.1 authorization; none of them may be weakened later without a
// written reason in docs/probe/V5.1.1-RESULT.md.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createQueue } from '../queue.js'

const WANTED = '6b182e40-3f88-83ec-bd17-ebba2ff9f25b'
const cmd = (id) => ({ id, conversationId: WANTED, text: 'V5.1.1 fencing test' })

function claimedQueue() {
  let now = 1000
  const queue = createQueue({ now: () => now, leaseMs: 30_000 })
  queue.submit(cmd('c1'))
  const claim = queue.claim({ clientId: 'client-A', epoch: 7 })
  assert.equal(claim.ok, true)
  return { queue, setNow: (value) => { now = value } }
}

// ---------- A. executor identity ----------

test('finish: wrong clientId -> STALE_EXECUTOR', () => {
  const { queue } = claimedQueue()
  const out = queue.finish({ commandId: 'c1', clientId: 'client-B', epoch: 7, status: 'completed' })
  assert.equal(out.ok, false)
  assert.equal(out.code, 'STALE_EXECUTOR')
  assert.equal(queue.state().commands[0].status, 'claimed')
})

test('finish: same clientId but wrong epoch -> EPOCH_MISMATCH', () => {
  const { queue } = claimedQueue()
  const out = queue.finish({ commandId: 'c1', clientId: 'client-A', epoch: 8, status: 'completed' })
  assert.equal(out.ok, false)
  assert.equal(out.code, 'EPOCH_MISMATCH')
  assert.equal(queue.state().commands[0].status, 'claimed')
})

test('finish: never-claimed command -> NOT_CLAIMED', () => {
  const queue = createQueue({ now: () => 1000, leaseMs: 30_000 })
  queue.submit(cmd('c1'))
  const out = queue.finish({ commandId: 'c1', clientId: 'client-A', epoch: 1, status: 'completed' })
  assert.equal(out.ok, false)
  assert.equal(out.code, 'NOT_CLAIMED')
  assert.equal(queue.state().commands[0].status, 'pending')
})

test('finish: identical terminal replay is idempotent', () => {
  const { queue } = claimedQueue()
  assert.equal(queue.finish({ commandId: 'c1', clientId: 'client-A', epoch: 7, status: 'completed', payload: { text: 'hi' } }).ok, true)
  const again = queue.finish({ commandId: 'c1', clientId: 'client-A', epoch: 7, status: 'completed', payload: { text: 'hi' } })
  assert.equal(again.ok, true)
  assert.equal(again.duplicate, true)
  assert.equal(queue.state().commands.length, 1)
})

test('finish: conflicting late result cannot replace a terminal state', () => {
  const { queue } = claimedQueue()
  queue.finish({ commandId: 'c1', clientId: 'client-A', epoch: 7, status: 'completed', payload: { text: 'hi' } })
  const late = queue.finish({ commandId: 'c1', clientId: 'client-A', epoch: 7, status: 'failed', payload: { text: 'other' } })
  assert.equal(late.ok, false)
  assert.equal(late.code, 'ALREADY_TERMINAL')
  assert.equal(queue.state().commands[0].status, 'completed')
})

// ---------- B. lease expiry vs execution isolation ----------

test('lease: expired sending lease -> outcome_unknown and channel locked', () => {
  const { queue, setNow } = claimedQueue()
  queue.start({ commandId: 'c1', clientId: 'client-A', epoch: 7 })
  setNow(999_999)
  queue.sweep()
  const state = queue.state()
  assert.equal(state.commands[0].status, 'outcome_unknown')
  assert.equal(state.channel.locked, true)
  assert.equal(state.channel.reason, 'lease-expired')
})

test('lease: new client cannot send while the channel is locked', () => {
  const { queue, setNow } = claimedQueue()
  queue.start({ commandId: 'c1', clientId: 'client-A', epoch: 7 })
  setNow(999_999)
  queue.sweep()
  queue.submit(cmd('c2'))
  const claim = queue.claim({ clientId: 'client-B', epoch: 1 })
  assert.equal(claim.ok, false)
  assert.equal(claim.code, 'CHANNEL_LOCKED')
})

test('lease: old executor late finish cannot unlock or change state', () => {
  const { queue, setNow } = claimedQueue()
  queue.start({ commandId: 'c1', clientId: 'client-A', epoch: 7 })
  setNow(999_999)
  queue.sweep()
  const late = queue.finish({ commandId: 'c1', clientId: 'client-A', epoch: 7, status: 'completed' })
  assert.equal(late.ok, false)
  assert.equal(queue.state().channel.locked, true)
  assert.equal(queue.state().commands[0].status, 'outcome_unknown')
})

test('lease: release requires an audit reason and unlocks exactly once', () => {
  const { queue, setNow } = claimedQueue()
  queue.start({ commandId: 'c1', clientId: 'client-A', epoch: 7 })
  setNow(999_999)
  queue.sweep()
  assert.equal(queue.releaseChannel({}).ok, false)
  assert.equal(queue.releaseChannel({}).code, 'RELEASE_REASON_REQUIRED')
  const released = queue.releaseChannel({ reason: 'operator confirmed no pending send' })
  assert.equal(released.ok, true)
  assert.equal(queue.state().channel.locked, false)
  assert.ok(queue.state().audit.some((entry) => entry.type === 'channel-released'))
  assert.equal(queue.releaseChannel({ reason: 'again' }).ok, false)
})

test('lease: renew by the valid executor extends the lease', () => {
  let now = 1000
  const queue = createQueue({ now: () => now, leaseMs: 30_000 })
  queue.submit(cmd('c1'))
  queue.claim({ clientId: 'client-A', epoch: 7 })
  now = 20_000
  const renewed = queue.renew({ commandId: 'c1', clientId: 'client-A', epoch: 7 })
  assert.equal(renewed.ok, true)
  now = 45_000
  assert.equal(queue.finish({ commandId: 'c1', clientId: 'client-A', epoch: 7, status: 'completed' }).ok, true)
})

test('lease: renew with wrong identity or after expiry is rejected', () => {
  let now = 1000
  const queue = createQueue({ now: () => now, leaseMs: 30_000 })
  queue.submit(cmd('c1'))
  queue.claim({ clientId: 'client-A', epoch: 7 })
  assert.equal(queue.renew({ commandId: 'c1', clientId: 'client-B', epoch: 7 }).code, 'STALE_EXECUTOR')
  assert.equal(queue.renew({ commandId: 'c1', clientId: 'client-A', epoch: 8 }).code, 'EPOCH_MISMATCH')
  now = 60_000
  assert.equal(queue.renew({ commandId: 'c1', clientId: 'client-A', epoch: 7 }).code, 'LEASE_EXPIRED')
})

test('lease: destroyed webview reported as unknown locks the channel', () => {
  const { queue } = claimedQueue()
  queue.start({ commandId: 'c1', clientId: 'client-A', epoch: 7 })
  const out = queue.markSendUnknown({ commandId: 'c1', clientId: 'client-A', epoch: 7, reason: 'webview-destroyed' })
  assert.equal(out.ok, true)
  assert.equal(queue.state().commands[0].status, 'outcome_unknown')
  assert.equal(queue.state().channel.locked, true)
})

// ---------- failed vs unknown ----------

test('finish: definite send failure is failed without locking', () => {
  const { queue } = claimedQueue()
  queue.start({ commandId: 'c1', clientId: 'client-A', epoch: 7 })
  const out = queue.finish({ commandId: 'c1', clientId: 'client-A', epoch: 7, status: 'failed', failureMode: 'definite' })
  assert.equal(out.ok, true)
  assert.equal(queue.state().commands[0].status, 'failed')
  assert.equal(queue.state().channel.locked, false)
})

test('finish: unproven send failure becomes outcome_unknown and locks', () => {
  const { queue } = claimedQueue()
  queue.start({ commandId: 'c1', clientId: 'client-A', epoch: 7 })
  const out = queue.finish({ commandId: 'c1', clientId: 'client-A', epoch: 7, status: 'failed' })
  assert.equal(out.ok, true)
  assert.equal(queue.state().commands[0].status, 'outcome_unknown')
  assert.equal(queue.state().channel.locked, true)
})

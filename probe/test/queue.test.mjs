// V5.1 host queue lifecycle tests (written before probe/queue.js exists).
//
// The queue is the only place that can hand a command to a client, so it must
// be the single authority on "who is running what, and is it still valid".
// V5.1.1: every completion/renewal must name the executor (clientId + epoch).
import { test } from 'node:test'
import assert from 'node:assert/strict'

const { createQueue } = await import('../queue.js')

const cmd = (id = 'c1') => ({ id, conversationId: '6b182e40-3f88-83ec-bd17-ebba2ff9f25b', text: 'hi' })
const executor = { clientId: 'client-a', epoch: 1 }

// ---------- 10. claimed command must not allow a concurrent one ----------

test('queue: second submit while first is claimed -> BUSY, no concurrency', () => {
  const queue = createQueue({ now: () => 1000, leaseMs: 60_000 })
  assert.equal(queue.submit(cmd('c1')).ok, true)
  const claim = queue.claim(executor)
  assert.equal(claim.ok, true)
  assert.equal(claim.command.id, 'c1')

  const second = queue.submit(cmd('c2'))
  assert.equal(second.ok, false)
  assert.equal(second.code, 'BUSY')
  assert.equal(queue.state().commands.length, 1)
})

test('queue: claim twice -> second claim is refused', () => {
  const queue = createQueue({ now: () => 1000, leaseMs: 60_000 })
  queue.submit(cmd('c1'))
  assert.equal(queue.claim(executor).ok, true)
  const again = queue.claim({ clientId: 'client-b', epoch: 2 })
  assert.equal(again.ok, false)
  assert.equal(again.code, 'BUSY')
})

// ---------- terminal states are immutable ----------

test('queue: late report after completed is ignored', () => {
  const queue = createQueue({ now: () => 1000, leaseMs: 60_000 })
  queue.submit(cmd('c1'))
  queue.claim(executor)
  queue.start({ commandId: 'c1', ...executor })
  assert.equal(queue.finish({ commandId: 'c1', ...executor, status: 'completed', payload: { text: 'ok' } }).ok, true)

  const late = queue.finish({ commandId: 'c1', ...executor, status: 'failed', payload: { error: 'late' } })
  assert.equal(late.ok, false)
  assert.equal(late.code, 'ALREADY_TERMINAL')
  assert.equal(queue.state().commands[0].status, 'completed')
})

test('queue: unknown command id report is rejected, never creates state', () => {
  const queue = createQueue({ now: () => 1000, leaseMs: 60_000 })
  queue.submit(cmd('c1'))
  queue.claim(executor)
  const result = queue.finish({ commandId: 'nope', ...executor, status: 'completed' })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'UNKNOWN_COMMAND')
})

// ---------- lease expiry converges to an explicit unknown ----------

test('queue: expired claim becomes outcome_unknown and is terminal', () => {
  let now = 1000
  const queue = createQueue({ now: () => now, leaseMs: 5_000 })
  queue.submit(cmd('c1'))
  queue.claim(executor)
  now = 7000
  const expired = queue.sweep()
  assert.equal(expired.expired.length, 1)
  assert.equal(expired.expired[0], 'c1')
  assert.equal(queue.state().commands[0].status, 'outcome_unknown')
  // V5.1.1: the send lane is locked, not freed.
  assert.equal(queue.state().channel.locked, true)

  // A client that finally reports after expiry must not overwrite the terminal.
  const late = queue.finish({ commandId: 'c1', ...executor, status: 'completed', payload: { text: 'late' } })
  assert.equal(late.ok, false)
  assert.equal(late.code, 'ALREADY_TERMINAL')
})

// ---------- send timeout is unknown, not failed, and not retried ----------

test('queue: send timeout marks SEND_OUTCOME_UNKNOWN and never retries', () => {
  const queue = createQueue({ now: () => 1000, leaseMs: 60_000 })
  queue.submit(cmd('c1'))
  queue.claim(executor)
  queue.start({ commandId: 'c1', ...executor })
  const result = queue.markSendUnknown({ commandId: 'c1', ...executor })
  assert.equal(result.ok, true)
  assert.equal(queue.state().commands[0].status, 'outcome_unknown')
  assert.equal(queue.state().commands[0].resend, false)
  assert.equal(queue.state().channel.locked, true)
  // A retry must be a brand new command submitted by the caller, not automatic.
  assert.equal(queue.state().commands.length, 1)
})

// ---------- epoch of the claim is recorded ----------

test('queue: claim records client id and epoch for the next reaper', () => {
  const queue = createQueue({ now: () => 1000, leaseMs: 60_000 })
  queue.submit(cmd('c1'))
  const claim = queue.claim({ clientId: 'client-a', epoch: 7 })
  // V5.1.2 normalises the epoch to a string so `7` and `'7'` cannot both exist
  // as different executors.
  assert.deepEqual(claim.command.claimedBy, { clientId: 'client-a', epoch: '7' })
})

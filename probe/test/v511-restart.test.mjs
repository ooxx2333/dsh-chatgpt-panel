// V5.1.1 Host restart recovery: unfinished commands must not come back as
// pending, must not be resent, and the send channel stays locked unless the
// persisted state proves it is safe to open (it never does by itself).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createQueue } from '../queue.js'

const WANTED = '6b182e40-3f88-83ec-bd17-ebba2ff9f25b'
const cmd = (id, text = 'V5.1.1 restart test') => ({ id, conversationId: WANTED, text })

function freshStore() {
  return join(mkdtempSync(join(tmpdir(), 'dsh-probe-')), 'queue.json')
}

test('restart: a command claimed before restart recovers to outcome_unknown', () => {
  const storePath = freshStore()
  const first = createQueue({ now: () => 1000, leaseMs: 30_000, storePath })
  first.submit(cmd('c1'))
  first.claim({ clientId: 'client-A', epoch: 9 })
  first.start({ commandId: 'c1', clientId: 'client-A', epoch: 9 })
  first.save()

  const second = createQueue({ now: () => 2000, leaseMs: 30_000, storePath })
  const state = second.state()
  assert.equal(state.commands[0].status, 'outcome_unknown')
  assert.equal(state.commands[0].id, 'c1')
  assert.equal(state.commands[0].claimedBy.clientId, 'client-A')
  assert.equal(state.commands[0].claimedBy.epoch, '9')
  assert.equal(state.channel.locked, true)
  assert.equal(state.channel.reason, 'host-restart')
  assert.ok(state.commands[0].history.some((entry) => entry.type === 'host-restart-recovery'))
  // Nothing is re-served, nothing is resent.
  assert.equal(second.claim({ clientId: 'client-B', epoch: 1 }).code, 'CHANNEL_LOCKED')
  assert.equal(state.commands[0].resend, false)
})

test('restart: a pending command is not silently revived as pending', () => {
  const storePath = freshStore()
  const first = createQueue({ now: () => 1000, leaseMs: 30_000, storePath })
  first.submit(cmd('c1'))
  first.save()

  const second = createQueue({ now: () => 2000, leaseMs: 30_000, storePath })
  assert.equal(second.state().commands[0].status, 'outcome_unknown')
  assert.equal(second.claim({ clientId: 'client-A', epoch: 1 }).ok, false)
})

test('restart: store file is plain JSON with the evidence kept', () => {
  const storePath = freshStore()
  const first = createQueue({ now: () => 1000, leaseMs: 30_000, storePath })
  first.submit(cmd('c1'))
  first.claim({ clientId: 'client-A', epoch: 9 })
  first.finish({ commandId: 'c1', clientId: 'client-A', epoch: 9, status: 'completed', payload: { text: 'ok' } })
  const raw = JSON.parse(readFileSync(storePath, 'utf8'))
  assert.equal(raw.version, 1)
  assert.equal(raw.commands[0].status, 'completed')
  assert.equal(raw.commands[0].payload.text, 'ok')
})

test('restart: a completed command stays completed and does not lock the channel', () => {
  const storePath = freshStore()
  const first = createQueue({ now: () => 1000, leaseMs: 30_000, storePath })
  first.submit(cmd('c1'))
  first.claim({ clientId: 'client-A', epoch: 9 })
  first.finish({ commandId: 'c1', clientId: 'client-A', epoch: 9, status: 'completed', payload: { text: 'ok' } })

  const second = createQueue({ now: () => 2000, leaseMs: 30_000, storePath })
  assert.equal(second.state().commands[0].status, 'completed')
  assert.equal(second.state().channel.locked, false)
})


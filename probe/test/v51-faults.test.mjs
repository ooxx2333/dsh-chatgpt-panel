// V5.1 simulated-fault tests.
//
// These do not touch a real ChatGPT session: they drive the queue and the pure
// decision helpers through the failure orders that matter (timeout with a late
// success, instance switch, lease expiry, duplicate reports) and check that the
// state machine can only end in one of the explicit terminal states.
// V5.1.1: every action names the claiming executor (commandId + clientId + epoch).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const clientSource = readFileSync(join(here, '..', 'client.js'), 'utf8')
const { createQueue } = await import('../queue.js')

function loadCore() {
  let captured = null
  const sandbox = {
    window: { __ModuleLoader__: { load(config) { captured = config } } },
    document: { querySelectorAll: () => [], querySelector: () => null, createElement: () => ({}) },
    location: { href: 'http://127.0.0.1:0/' },
    fetch: async () => ({ status: 200 }),
    setTimeout,
    clearTimeout,
    console,
    URL,
  }
  sandbox.globalThis = sandbox
  vm.runInNewContext(clientSource, sandbox, { filename: 'probe/client.js' })
  return captured.factory().__core
}
const core = loadCore()

const cmd = (id) => ({ id, conversationId: '6b182e40-3f88-83ec-bd17-ebba2ff9f25b', text: 'hi' })
const EXEC = { clientId: 'client-a', epoch: 1 }

test('fault: submit timeout -> outcome_unknown, late success is discarded', () => {
  const queue = createQueue({ now: () => 1000, leaseMs: 60_000 })
  queue.submit(cmd('c1'))
  queue.claim(EXEC)
  queue.start({ commandId: 'c1', ...EXEC })
  // The client's guest call timed out and it reported the unknown outcome.
  assert.equal(queue.markSendUnknown({ commandId: 'c1', ...EXEC, reason: 'send-timeout' }).ok, true)
  // The underlying executeJavaScript finally succeeded and tries to complete.
  const late = queue.finish({ commandId: 'c1', ...EXEC, status: 'completed', payload: { text: 'late' } })
  assert.equal(late.ok, false)
  assert.equal(late.code, 'ALREADY_TERMINAL')
  assert.equal(queue.state().commands[0].status, 'outcome_unknown')
  assert.equal(queue.state().commands[0].resend, false)
  assert.equal(queue.state().channel.locked, true)
})

test('fault: late failure after timeout cannot downgrade to failed', () => {
  const queue = createQueue({ now: () => 1000, leaseMs: 60_000 })
  queue.submit(cmd('c1'))
  queue.claim(EXEC)
  queue.markSendUnknown({ commandId: 'c1', ...EXEC })
  const late = queue.finish({ commandId: 'c1', ...EXEC, status: 'failed', failureMode: 'definite' })
  assert.equal(late.ok, false)
  assert.equal(queue.state().commands[0].status, 'outcome_unknown')
})

test('fault: instance switch while a command is claimed -> new client gets BUSY', () => {
  const queue = createQueue({ now: () => 1000, leaseMs: 60_000 })
  queue.submit(cmd('c1'))
  queue.claim({ clientId: 'client-old', epoch: 1 })
  // Page reloaded: a new client instance polls with a higher epoch.
  const second = queue.claim({ clientId: 'client-new', epoch: 2 })
  assert.equal(second.ok, false)
  assert.equal(second.code, 'BUSY')
  // And the old instance's continuation is fenced off by the epoch check.
  assert.equal(core.epochAllows({ startedEpoch: 1, currentEpoch: 2 }), false)
})

test('fault: two pollers cannot both receive the same command', () => {
  const queue = createQueue({ now: () => 1000, leaseMs: 60_000 })
  queue.submit(cmd('c1'))
  const a = queue.claim({ clientId: 'client-a', epoch: 1 })
  const b = queue.claim({ clientId: 'client-b', epoch: 1 })
  assert.equal(a.ok, true)
  assert.equal(b.ok, false)
})

test('fault: lease expiry converges to outcome_unknown, never back to pending', () => {
  let now = 1000
  const queue = createQueue({ now: () => now, leaseMs: 5_000 })
  queue.submit(cmd('c1'))
  queue.claim(EXEC)
  now = 60_000
  const expired = queue.sweep()
  assert.equal(expired.expired.length, 1)
  assert.equal(queue.state().commands[0].status, 'outcome_unknown')
  assert.equal(queue.state().channel.locked, true)
  // The old command is never re-run, and the lane stays locked for new work.
  assert.equal(queue.submit(cmd('c2')).ok, true)
  assert.equal(queue.claim({ clientId: 'client-b', epoch: 1 }).code, 'CHANNEL_LOCKED')
  const late = queue.finish({ commandId: 'c1', ...EXEC, status: 'completed' })
  assert.equal(late.ok, false)
})

test('fault: identity change between baseline and insert blocks the send', () => {
  const WANTED = '6b182e40-3f88-83ec-bd17-ebba2ff9f25b'
  const OTHER = '6b1813aa-fd8c-83e8-9b12-4216998ec631'
  const gate = core.preInsertGate({
    wanted: WANTED,
    baseline: { domConversationId: WANTED, pageUrl: `https://chatgpt.com/c/${WANTED}`, webviewUrl: `https://chatgpt.com/c/${WANTED}` },
    current: { domConversationId: OTHER, pageUrl: `https://chatgpt.com/c/${OTHER}`, webviewUrl: `https://chatgpt.com/c/${WANTED}` },
  })
  assert.equal(gate.ok, false)
  assert.equal(gate.status, 'CONVERSATION_MISMATCH')
})

test('fault: user message with no same-turn reply never becomes completed', () => {
  const pick = core.pickReplyForRequest({
    assistants: [{ id: 'a1', turnIndex: 9, turnKey: 't9', index: 4, final: true }],
    baselineIds: [],
    userTurnKey: 't2',
  })
  assert.equal(pick.status, 'none')
})

test('fault: client source contains no automatic resend path', () => {
  // Explicitly checked, not merely "not seen": a retry after an unknown send
  // would double-post, so the bundle must not grow one silently.
  assert.equal(/resend\s*:\s*true/.test(clientSource), false)
  assert.equal(/SEND_OUTCOME_UNKNOWN[^\n]*retry/i.test(clientSource), false)
})


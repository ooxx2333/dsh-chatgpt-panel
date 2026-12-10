import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createChannel } from '../channel.js'
import { createWebViewAdapter } from '../adapters/webview-adapter.js'
import { FakeGuest } from '../adapters/fake-guest.js'
import { FakePage } from '../adapters/fake-page.js'

const A = 'req-0500-aaaa'
const B = 'req-0501-bbbb'

function setup(options = {}) {
  const page = new FakePage(options.page)
  const adapter = createWebViewAdapter({ guest: new FakeGuest(page), ...options.adapter })
  const channel = createChannel({ stateDir: mkdtempSync(join(tmpdir(), 'r32-')), transport: adapter.transport })
  return { page, adapter, channel }
}

test('DSH send: the matching user turn is confirmed and the untagged reply is attributed', async () => {
  const { page, adapter, channel } = setup()
  const sent = await channel.send({ requestId: A, conversationId: 'conv-fake', text: 'ping one' })
  assert.equal(sent.status, 'sent')
  const entry = adapter.journal.get(A)
  assert.equal(entry.userTurn.status, 'confirmed')
  assert.equal(entry.userTurn.turnIndex, 0)
  assert.match(entry.userTurn.userMessageId, /^user-/)
  page.reply({ text: 'DSH_LINK_OK' })
  const waited = await channel.awaitReply({ requestId: A, timeoutMs: 300, pollMs: 20 })
  assert.equal(waited.ok, true)
  assert.equal(waited.reply.text, 'DSH_LINK_OK')
})

test('a manual user message in the same conversation is never mistaken for the DSH request', async () => {
  const { page, adapter, channel } = setup()
  await channel.send({ requestId: A, conversationId: 'conv-fake', text: 'ping one' })
  page.manualSend('i typed this myself')
  page.reply({ text: 'ANSWER_TO_HUMAN' })
  const replies = await adapter.listReplies({ conversationId: 'conv-fake' })
  assert.deepEqual(replies, [])
  assert.equal(adapter.diagnostics.lastError, 'MULTIPLE_USER_TURNS')
  assert.equal(adapter.journal.get(A).status, 'sent')
})

test('a user turn racing the DSH turn keeps the send UNKNOWN (no reply claim)', async () => {
  const { page, adapter, channel } = setup()
  const originalSubmit = page.submit.bind(page)
  page.submit = () => {
    const result = originalSubmit()
    page.manualSend('typed at the same time')
    return result
  }
  const sent = await channel.send({ requestId: A, conversationId: 'conv-fake', text: 'ping one' })
  assert.equal(sent.status, 'unknown')
  assert.equal(sent.send.code, 'MULTIPLE_USER_TURNS')
  assert.equal(adapter.journal.get(A).status, 'ambiguous')
  page.reply({ text: 'LATE' })
  assert.deepEqual(await adapter.listReplies({ conversationId: 'conv-fake' }), [])
})

test('missing user-turn evidence never allows the untagged reply to be claimed', async () => {
  const { page, adapter, channel } = setup()
  page.dropUserMessage = true
  const sent = await channel.send({ requestId: A, conversationId: 'conv-fake', text: 'ping one' })
  assert.equal(sent.status, 'unknown')
  assert.equal(sent.send.code, 'USER_MESSAGE_NOT_VISIBLE')
  assert.equal(adapter.journal.get(A).status, 'ambiguous')
  page.reply({ text: 'SHOULD_NOT_BE_CLAIMED' })
  assert.deepEqual(await adapter.listReplies({ conversationId: 'conv-fake' }), [])
})

test('a user turn whose text does not match stays UNCONFIRMED and blocks the claim', async () => {
  const { page, adapter, channel } = setup({ adapter: { userTurnTimeoutMs: 200, pollMs: 20 } })
  // The page records a different user text than the one the adapter inserted:
  // the adapter cannot prove the turn belongs to this request.
  page.insert = ({ text }) => ({ ok: true, composerText: String(text) })
  page.submit = () => {
    page.seq += 1
    page.users.push({ id: `user-${page.seq}`, text: 'something else entirely', index: page.users.length, turnIndex: page.users.length })
    return { ok: true, userVisible: true }
  }
  const sent = await channel.send({ requestId: A, conversationId: 'conv-fake', text: 'ping one' })
  assert.equal(sent.status, 'unknown')
  assert.equal(sent.send.code, 'USER_TURN_NOT_CONFIRMED')
  assert.equal(adapter.journal.get(A).userTurn.status, 'ambiguous')
  page.reply({ text: 'NOT_OURS' })
  assert.deepEqual(await adapter.listReplies({ conversationId: 'conv-fake' }), [])
})

test('page reload after the send keeps the old request lost and unclaimable', async () => {
  const { page, adapter, channel } = setup()
  await channel.send({ requestId: A, conversationId: 'conv-fake', text: 'ping one' })
  page.reload()
  page.reply({ text: 'AFTER_RELOAD' })
  assert.deepEqual(await adapter.listReplies({ conversationId: 'conv-fake' }), [])
  assert.equal(adapter.journal.get(A).status, 'lost')
  const next = await channel.send({ requestId: B, conversationId: 'conv-fake', text: 'ping two' })
  assert.equal(next.send.code, 'CONVERSATION_BUSY')
})

test('guest invalidation during user-turn confirmation yields GUEST_INVALIDATED, not a claim', async () => {
  const { page, adapter, channel } = setup({ adapter: { userTurnTimeoutMs: 5000, pollMs: 20 } })
  const originalSubmit = page.submit.bind(page)
  page.submit = () => {
    const result = originalSubmit()
    page.invalidateHandle()
    return result
  }
  const sent = await channel.send({ requestId: A, conversationId: 'conv-fake', text: 'ping one' })
  assert.equal(sent.status, 'unknown')
  assert.equal(sent.send.code, 'GUEST_INVALIDATED')
  assert.equal(adapter.journal.get(A).status, 'guest-unavailable')
})

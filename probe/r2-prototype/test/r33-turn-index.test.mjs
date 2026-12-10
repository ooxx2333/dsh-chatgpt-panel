import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createChannel } from '../channel.js'
import { createWebViewAdapter } from '../adapters/webview-adapter.js'
import { FakeGuest } from '../adapters/fake-guest.js'
import { FakePage } from '../adapters/fake-page.js'

const A = 'req-0600-aaaa'

function setup(options = {}) {
  const page = new FakePage(options.page)
  const adapter = createWebViewAdapter({ guest: new FakeGuest(page), ...options.adapter })
  const channel = createChannel({ stateDir: mkdtempSync(join(tmpdir(), 'r33-')), transport: adapter.transport })
  return { page, adapter, channel }
}

test('assistant reply with the confirmed user turnIndex is attributed', async () => {
  const { page, adapter } = setup()
  const sent = await adapter.transport.send({ requestId: A, conversationId: 'conv-fake', text: 'ping one' })
  assert.equal(sent.kind, 'accepted')
  const entry = adapter.journal.get(A)
  assert.equal(entry.userTurn.turnIndex, 0)
  page.reply({ text: 'DSH_LINK_OK', turnIndex: 0 })
  const replies = await adapter.listReplies({ conversationId: 'conv-fake' })
  assert.equal(replies.length, 1)
  assert.equal(replies[0].text, 'DSH_LINK_OK')
})

test('assistant reply belonging to another turnIndex is refused', async () => {
  const { page, adapter } = setup()
  await adapter.transport.send({ requestId: A, conversationId: 'conv-fake', text: 'ping one' })
  page.reply({ text: 'FROM_ANOTHER_TURN', turnIndex: 7 })
  assert.deepEqual(await adapter.listReplies({ conversationId: 'conv-fake' }), [])
  assert.equal(adapter.diagnostics.lastError, 'TURN_INDEX_MISMATCH')
  assert.equal(adapter.journal.get(A).status, 'sent')
})

test('assistant reply without a turnIndex is refused (NO_TURN_KEY)', async () => {
  const { page, adapter } = setup()
  await adapter.transport.send({ requestId: A, conversationId: 'conv-fake', text: 'ping one' })
  page.reply({ text: 'NO_TURN_KEY_REPLY', turnIndex: null })
  assert.deepEqual(await adapter.listReplies({ conversationId: 'conv-fake' }), [])
  assert.equal(adapter.diagnostics.lastError, 'NO_TURN_KEY')
})

test('two assistant replies in the same turn are ambiguous and refused', async () => {
  const { page, adapter } = setup()
  await adapter.transport.send({ requestId: A, conversationId: 'conv-fake', text: 'ping one' })
  page.reply({ text: 'FIRST_OF_TWO', turnIndex: 0 })
  page.reply({ text: 'SECOND_OF_TWO', turnIndex: 0 })
  assert.deepEqual(await adapter.listReplies({ conversationId: 'conv-fake' }), [])
  assert.equal(adapter.diagnostics.lastError, 'AMBIGUOUS_REPLIES')
})

test('manual message with identical text: turnIndex keeps it apart when the page exposes one', async () => {
  const { page, adapter } = setup()
  await adapter.transport.send({ requestId: A, conversationId: 'conv-fake', text: 'ping one' })
  // The human types exactly the same text in the same conversation.
  page.manualSend('ping one')
  page.reply({ text: 'ANSWER_TO_THE_HUMAN' })
  assert.equal(page.assistants[0].turnIndex, 1, 'the reply belongs to the manual turn')
  assert.deepEqual(await adapter.listReplies({ conversationId: 'conv-fake' }), [])
  assert.equal(adapter.diagnostics.lastError, 'MULTIPLE_USER_TURNS')

  // A tagged reply from the manual turn is refused by the turn check itself.
  page.reply({ requestId: A, text: 'TAGGED_BUT_MANUAL_TURN', turnIndex: 1 })
  assert.deepEqual(await adapter.listReplies({ conversationId: 'conv-fake' }), [])
  assert.equal(adapter.diagnostics.lastError, 'TURN_INDEX_MISMATCH')
  assert.equal(adapter.journal.get(A).status, 'sent')
})

test('assistant reply without turnIndex exposure: UNKNOWN, never a text-based guess', async () => {
  const { page, adapter } = setup()
  await adapter.transport.send({ requestId: A, conversationId: 'conv-fake', text: 'ping one' })
  page.reply({ text: 'CANNOT_TELL_WHICH_TURN', turnIndex: null })
  assert.deepEqual(await adapter.listReplies({ conversationId: 'conv-fake' }), [])
  assert.equal(adapter.diagnostics.lastError, 'NO_TURN_KEY')
  assert.equal(adapter.journal.get(A).status, 'sent')
})

test('tagged reply must still match the confirmed turnIndex', async () => {
  const { page, adapter } = setup()
  await adapter.transport.send({ requestId: A, conversationId: 'conv-fake', text: 'ping one' })
  page.reply({ requestId: A, text: 'TAGGED_BUT_WRONG_TURN', turnIndex: 3 })
  assert.deepEqual(await adapter.listReplies({ conversationId: 'conv-fake' }), [])
  assert.equal(adapter.diagnostics.lastError, 'TURN_INDEX_MISMATCH')
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createChannel } from '../channel.js'
import { createWebViewAdapter, GuestUnavailableError } from '../adapters/webview-adapter.js'
import { FakeGuest } from '../adapters/fake-guest.js'
import { FakePage } from '../adapters/fake-page.js'

function setup(options = {}) {
  const page = new FakePage(options)
  const adapter = createWebViewAdapter({ guest: new FakeGuest(page) })
  const channel = createChannel({ stateDir: mkdtempSync(join(tmpdir(), 'r31-')), transport: adapter.transport })
  return { page, adapter, channel }
}

const A = 'req-0400-aaaa'
const B = 'req-0401-bbbb'
const C = 'req-0402-cccc'

test('second send in the same conversation is refused while the first is pending', async () => {
  const { page, channel } = setup()
  const first = await channel.send({ requestId: A, conversationId: 'conv-fake', text: 'one' })
  assert.equal(first.status, 'sent')
  const second = await channel.send({ requestId: B, conversationId: 'conv-fake', text: 'two' })
  assert.equal(second.status, 'failed')
  assert.equal(second.send.code, 'CONVERSATION_BUSY')
  assert.equal(page.insertCalls, 1, 'the second request never touched the composer')

  page.reply({ requestId: A, text: 'DSH_LINK_OK' })
  const waited = await channel.awaitReply({ requestId: A, timeoutMs: 300, pollMs: 20 })
  assert.equal(waited.ok, true)
})

test('a refused second request does not overwrite the first one journal entry', async () => {
  const { page, adapter, channel } = setup()
  await channel.send({ requestId: A, conversationId: 'conv-fake', text: 'one' })
  await channel.send({ requestId: B, conversationId: 'conv-fake', text: 'two' })
  assert.equal(adapter.journal.has(B), false)
  assert.equal(adapter.journal.get(A).status, 'sent')
  page.reply({ requestId: A, text: 'FIRST' })
  const waited = await channel.awaitReply({ requestId: A, timeoutMs: 300, pollMs: 20 })
  assert.equal(waited.reply.text, 'FIRST')
})

test('an assistant message id can only ever be claimed by one requestId', async () => {
  const { page, adapter, channel } = setup()
  await channel.send({ requestId: A, conversationId: 'conv-fake', text: 'one' })
  page.reply({ requestId: A, text: 'FIRST', id: 'assistant-shared' })
  const first = await channel.awaitReply({ requestId: A, timeoutMs: 300, pollMs: 20 })
  assert.equal(first.ok, true)

  const second = await channel.send({ requestId: B, conversationId: 'conv-fake', text: 'two' })
  assert.equal(second.status, 'sent')
  page.reply({ requestId: B, text: 'SECOND', id: 'assistant-shared' })
  const waited = await channel.awaitReply({ requestId: B, timeoutMs: 200, pollMs: 20 })
  assert.equal(waited.ok, false)
  assert.equal(adapter.diagnostics.lastError, 'AMBIGUOUS_REPLY_ALREADY_CLAIMED')
})

test('two conversations are isolated: one pending does not block the other', async () => {
  const { page, channel } = setup()
  await channel.send({ requestId: A, conversationId: 'conv-fake', text: 'one' })
  page.conversationId = 'conv-b'
  page.url = 'https://chatgpt.com/c/conv-b'
  const other = await channel.send({ requestId: C, conversationId: 'conv-b', text: 'two' })
  assert.equal(other.status, 'sent')
  page.reply({ requestId: C, text: 'CONV_B_OK' })
  const waited = await channel.awaitReply({ requestId: C, timeoutMs: 300, pollMs: 20 })
  assert.equal(waited.reply.text, 'CONV_B_OK')

  page.conversationId = 'conv-fake'
  page.url = 'https://chatgpt.com/c/conv-fake'
  const blocked = await channel.send({ requestId: B, conversationId: 'conv-fake', text: 'three' })
  assert.equal(blocked.send.code, 'CONVERSATION_BUSY')
})

test('UNKNOWN keeps the conversation pending; it does not silently disappear', async () => {
  const { page, adapter, channel } = setup()
  page.throwOnSubmit = new Error('socket reset while submitting')
  const unknown = await channel.send({ requestId: A, conversationId: 'conv-fake', text: 'one' })
  assert.equal(unknown.status, 'unknown')
  assert.equal(adapter.journal.get(A).status, 'ambiguous')
  const next = await channel.send({ requestId: B, conversationId: 'conv-fake', text: 'two' })
  assert.equal(next.send.code, 'CONVERSATION_BUSY')
  assert.equal(page.insertCalls, 1)
})

test('guest unavailable is signalled explicitly, never as an empty reply array', async () => {
  const { page, adapter, channel } = setup()
  await channel.send({ requestId: A, conversationId: 'conv-fake', text: 'one' })
  page.invalidateHandle()
  await assert.rejects(
    () => channel.awaitReply({ requestId: A, timeoutMs: 200, pollMs: 20 }),
    (error) => error instanceof GuestUnavailableError && error.code === 'GUEST_UNAVAILABLE',
  )
  assert.equal(adapter.journal.get(A).status, 'guest-unavailable')
  const next = await channel.send({ requestId: B, conversationId: 'conv-fake', text: 'two' })
  assert.equal(next.send.code, 'GUEST_INVALIDATED')
})

test('after a reload the old request never claims a reply from a new round', async () => {
  const { page, adapter, channel } = setup()
  await channel.send({ requestId: A, conversationId: 'conv-fake', text: 'one' })
  page.reload()
  page.reply({ requestId: A, text: 'LATE_REPLY' })
  const replies = await adapter.listReplies({ conversationId: 'conv-fake' })
  assert.deepEqual(replies, [])
  assert.equal(adapter.journal.get(A).status, 'lost')
  assert.equal(adapter.diagnostics.lastError, 'PAGE_RELOADED_ASSOCIATION_LOST')
  const next = await channel.send({ requestId: B, conversationId: 'conv-fake', text: 'two' })
  assert.equal(next.send.code, 'CONVERSATION_BUSY')
})

test('a tagged reply for another requestId is never attributed', async () => {
  const { page, adapter, channel } = setup()
  await channel.send({ requestId: A, conversationId: 'conv-fake', text: 'one' })
  page.reply({ requestId: B, text: 'NOT_YOURS' })
  assert.deepEqual(await adapter.listReplies({ conversationId: 'conv-fake' }), [])
  assert.equal(adapter.diagnostics.lastError, 'REPLY_REQUEST_ID_MISMATCH')
})

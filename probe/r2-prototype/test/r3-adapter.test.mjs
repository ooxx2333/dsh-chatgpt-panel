import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createChannel } from '../channel.js'
import { createWebViewAdapter } from '../adapters/webview-adapter.js'
import { FakeGuest } from '../adapters/fake-guest.js'
import { FakePage } from '../adapters/fake-page.js'

function setup(options = {}) {
  const page = new FakePage(options)
  const guest = new FakeGuest(page)
  const adapter = createWebViewAdapter({ guest })
  const channel = createChannel({ stateDir: mkdtempSync(join(tmpdir(), 'r3-')), transport: adapter.transport })
  return { page, guest, adapter, channel }
}

const REQ = 'req-0300-aaaa'

test('normal send: insert, submit, user turn appears, final reply is correlated', async () => {
  const { page, channel } = setup()
  const sent = await channel.send({ requestId: REQ, conversationId: 'conv-fake', text: 'ping' })
  assert.equal(sent.status, 'sent')
  page.reply({ requestId: REQ, text: 'DSH_LINK_OK' })
  const waited = await channel.awaitReply({ requestId: REQ, timeoutMs: 400, pollMs: 20 })
  assert.equal(waited.ok, true)
  assert.equal(waited.reply.text, 'DSH_LINK_OK')
})

test('insert succeeds but submit fails: definite failure, not UNKNOWN', async () => {
  const { page, channel } = setup()
  page.failSubmit = true
  const sent = await channel.send({ requestId: REQ, conversationId: 'conv-fake', text: 'ping' })
  assert.equal(sent.status, 'failed')
  assert.equal(sent.send.code, 'SUBMIT_FAILED')
})

test('submit clicked but no user turn appears: timeout, never "sent"', async () => {
  const { page, channel } = setup()
  page.dropUserMessage = true
  const sent = await channel.send({ requestId: REQ, conversationId: 'conv-fake', text: 'ping' })
  assert.equal(sent.status, 'unknown')
  assert.equal(sent.reason, 'TRANSPORT_TIMEOUT')
})

test('user turn appears but assistant never answers: NO_REPLY, status stays sent', async () => {
  const { channel } = setup()
  const sent = await channel.send({ requestId: REQ, conversationId: 'conv-fake', text: 'ping' })
  assert.equal(sent.status, 'sent')
  const waited = await channel.awaitReply({ requestId: REQ, timeoutMs: 200, pollMs: 20 })
  assert.equal(waited.ok, false)
  assert.equal(waited.code, 'NO_REPLY')
  assert.equal(channel.status(REQ).status, 'sent')
})

test('non-final assistant text is not a reply; finalisation completes it', async () => {
  const { page, channel } = setup()
  await channel.send({ requestId: REQ, conversationId: 'conv-fake', text: 'ping' })
  const generating = page.generating({ requestId: REQ, text: 'DSH_' })
  const early = await channel.awaitReply({ requestId: REQ, timeoutMs: 120, pollMs: 20 })
  assert.equal(early.ok, false)
  page.finalize({ id: generating.id, text: 'DSH_LINK_OK' })
  const late = await channel.awaitReply({ requestId: REQ, timeoutMs: 300, pollMs: 20 })
  assert.equal(late.ok, true)
  assert.equal(late.reply.text, 'DSH_LINK_OK')
})

test('renderer reload between send and reply: association lost, no guessed reply', async () => {
  const { page, adapter, channel } = setup()
  await channel.send({ requestId: REQ, conversationId: 'conv-fake', text: 'ping' })
  page.reload()
  page.reply({ requestId: REQ, text: 'DSH_LINK_OK' })
  const waited = await channel.awaitReply({ requestId: REQ, timeoutMs: 200, pollMs: 20 })
  assert.equal(waited.ok, false)
  assert.equal(waited.code, 'NO_REPLY')
  assert.equal(adapter.journal.get(REQ).status, 'lost')
  assert.equal(adapter.diagnostics.lastError, 'PAGE_RELOADED_ASSOCIATION_LOST')
})

test('guest handle destroyed during submit: UNKNOWN, never a permanent sending', async () => {
  const { page, channel } = setup()
  page.throwOnSubmit = Object.assign(new Error('handle gone'), { code: 'GUEST_INVALIDATED' })
  const sent = await channel.send({ requestId: REQ, conversationId: 'conv-fake', text: 'ping' })
  assert.equal(sent.status, 'unknown')
  assert.equal(sent.reason, 'TRANSPORT_EXCEPTION')
})

test('guest handle destroyed before send: rejected, nothing was attempted', async () => {
  const { page, channel } = setup()
  page.invalidateHandle()
  const sent = await channel.send({ requestId: REQ, conversationId: 'conv-fake', text: 'ping' })
  assert.equal(sent.status, 'failed')
  assert.equal(sent.send.code, 'GUEST_INVALIDATED')
  assert.equal(page.insertCalls, 0)
})

test('page refresh after submit loses association even if a late reply appears', async () => {
  const { page, adapter, channel } = setup()
  await channel.send({ requestId: REQ, conversationId: 'conv-fake', text: 'ping' })
  page.reload()
  page.reload()
  page.reply({ requestId: REQ, text: 'DSH_LINK_OK' })
  const waited = await channel.awaitReply({ requestId: REQ, timeoutMs: 150, pollMs: 20 })
  assert.equal(waited.ok, false)
  assert.equal(adapter.diagnostics.lastError, 'PAGE_RELOADED_ASSOCIATION_LOST')
})

test('duplicate delivery of the same reply id is accepted once', async () => {
  const { page, channel } = setup()
  await channel.send({ requestId: REQ, conversationId: 'conv-fake', text: 'ping' })
  page.reply({ requestId: REQ, text: 'DSH_LINK_OK', id: 'assistant-dup' })
  page.reply({ requestId: REQ, text: 'DSH_LINK_OK', id: 'assistant-dup' })
  const waited = await channel.awaitReply({ requestId: REQ, timeoutMs: 300, pollMs: 20 })
  assert.equal(waited.ok, true)
  assert.equal(channel.status(REQ).status, 'replied')
  assert.equal(channel.replyStats().accepted, 1)
  const second = await channel.awaitReply({ requestId: REQ, timeoutMs: 100, pollMs: 20 })
  assert.equal(second.ok, true, 'a replied command keeps returning its reply')
  assert.equal(channel.replyStats().accepted, 1, 'the duplicate id was not recorded twice')
})

test('reply tagged with a different requestId is a mismatch, not this request', async () => {
  const { page, adapter, channel } = setup()
  await channel.send({ requestId: REQ, conversationId: 'conv-fake', text: 'ping' })
  page.reply({ requestId: 'req-9999-zzzz', text: 'WRONG_TARGET' })
  const waited = await channel.awaitReply({ requestId: REQ, timeoutMs: 200, pollMs: 20 })
  assert.equal(waited.ok, false)
  assert.equal(adapter.diagnostics.lastError, 'REPLY_REQUEST_ID_MISMATCH')
})

test('wrong conversationId is rejected before touching the composer', async () => {
  const { page, channel } = setup()
  const sent = await channel.send({ requestId: REQ, conversationId: 'conv-other', text: 'ping' })
  assert.equal(sent.status, 'failed')
  assert.equal(sent.send.code, 'WRONG_CONVERSATION')
  assert.equal(page.insertCalls, 0)
})

test('login page and cloudflare page are rejected with distinct codes', async () => {
  const login = setup({ mode: 'login' })
  const loginSent = await login.channel.send({ requestId: REQ, conversationId: 'conv-fake', text: 'ping' })
  assert.equal(loginSent.send.code, 'LOGIN_REQUIRED')

  const cf = setup({ mode: 'cloudflare' })
  const cfSent = await cf.channel.send({ requestId: REQ, conversationId: 'conv-fake', text: 'ping' })
  assert.equal(cfSent.send.code, 'CLOUDFLARE_CHALLENGE')
})

test('UNKNOWN result is never auto-resent and the transport is called once', async () => {
  const { page, channel } = setup()
  page.throwOnSubmit = new Error('socket reset while submitting')
  const sent = await channel.send({ requestId: REQ, conversationId: 'conv-fake', text: 'ping' })
  assert.equal(sent.status, 'unknown')
  const again = await channel.send({ requestId: REQ, conversationId: 'conv-fake', text: 'ping' })
  assert.equal(again.code, 'UNKNOWN_NO_RESEND')
  assert.equal(page.submitCalls, 1)
})

test('listReplies only serves the requested conversation and returns contract-shaped items', async () => {
  const { page, adapter } = setup()
  await adapter.transport.send({ requestId: REQ, conversationId: 'conv-fake', text: 'ping' })
  page.reply({ requestId: REQ, text: 'DSH_LINK_OK' })
  assert.deepEqual(await adapter.listReplies({ conversationId: 'conv-other' }), [])
  const replies = await adapter.listReplies({ conversationId: 'conv-fake' })
  assert.equal(replies.length, 1)
  assert.equal(replies[0].requestId, REQ)
  assert.equal(replies[0].conversationId, 'conv-fake')
  assert.equal(typeof replies[0].text, 'string')
})

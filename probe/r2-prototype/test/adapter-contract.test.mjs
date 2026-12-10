import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createChannel } from '../channel.js'
import { assertReplyShape, assertSendResult, AdapterContractError } from '../adapters/contract.js'
import { MockWebView } from '../mock-webview.js'

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'r2ad-'))
}

test('compliant adapter (Mock) drives a full roundtrip', async () => {
  const channel = createChannel({ stateDir: tempDir(), transport: new MockWebView({ conversationId: 'conv-1', replyPlan: 'auto' }) })
  const sent = await channel.send({ requestId: 'req-0100-aaaa', conversationId: 'conv-1', text: 'ping' })
  assert.equal(sent.status, 'sent')
  const waited = await channel.awaitReply({ requestId: 'req-0100-aaaa', timeoutMs: 1000, advance: 100 })
  assert.equal(waited.ok, true)
  assert.equal(waited.reply.text, 'DSH_LINK_OK')
})

test('adapter that throws is an exception, not a rejection and not "sent"', async () => {
  const channel = createChannel({ stateDir: tempDir(), transport: { async send() { throw new Error('boom') }, listReplies: () => [] } })
  const sent = await channel.send({ requestId: 'req-0101-aaaa', conversationId: 'conv-1', text: 'ping' })
  assert.equal(sent.status, 'unknown')
  assert.equal(sent.reason, 'TRANSPORT_EXCEPTION')
})

test('adapter returning an invalid kind is unknown, never accepted', async () => {
  const channel = createChannel({ stateDir: tempDir(), transport: { async send() { return { kind: 'maybe' } }, listReplies: () => [] } })
  const sent = await channel.send({ requestId: 'req-0102-aaaa', conversationId: 'conv-1', text: 'ping' })
  assert.equal(sent.status, 'unknown')
  assert.equal(sent.reason, 'TRANSPORT_UNKNOWN')
})

test('adapter losing requestId can never complete a request', async () => {
  const transport = {
    async send() { return { kind: 'accepted' } },
    async listReplies() { return [{ id: 'reply-x', conversationId: 'conv-1', text: 'DSH_LINK_OK', at: 0 }] },
  }
  const channel = createChannel({ stateDir: tempDir(), transport })
  await channel.send({ requestId: 'req-0103-aaaa', conversationId: 'conv-1', text: 'ping' })
  const waited = await channel.awaitReply({ requestId: 'req-0103-aaaa', timeoutMs: 300, advance: 100 })
  assert.equal(waited.ok, false)
  assert.equal(waited.code, 'NO_REPLY')
  assert.equal(channel.status('req-0103-aaaa').status, 'sent')
})

test('contract validators reject the broken shapes the channel cannot see', () => {
  assert.throws(() => assertSendResult({ kind: 'maybe' }), (error) => error instanceof AdapterContractError)
  assert.throws(
    () => assertReplyShape({ id: 'r', conversationId: 'c', text: 'x' }),
    (error) => error.code === 'ADAPTER_REPLY_INVALID',
  )
})

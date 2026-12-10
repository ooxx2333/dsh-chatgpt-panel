import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ChannelError,
  classifyTransportResult,
  createChannel,
  CHANNEL_STATE_VERSION,
} from '../channel.js'
import { assertReplyShape, assertSendResult, assertTransport, AdapterContractError } from '../adapters/contract.js'
import { MockWebView } from '../mock-webview.js'

function tempDir(prefix = 'r2h-') {
  return mkdtempSync(join(tmpdir(), prefix))
}

function stateDoc(commands = {}, replies = {}) {
  return { version: CHANNEL_STATE_VERSION, commands, replies, attempts: {} }
}

function command(overrides = {}) {
  return {
    requestId: 'req-0020-aaaa',
    conversationId: 'conv-1',
    text: 'ping',
    textHash: 'a'.repeat(64),
    status: 'sent',
    reason: null,
    attempt: 1,
    attemptOf: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    send: { kind: 'accepted', code: null, at: '2026-01-01T00:00:00.000Z' },
    reply: null,
    ...overrides,
  }
}

function writeState(dir, doc) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'channel-state.json'), JSON.stringify(doc, null, 2))
}

test('classify: returned accepted/rejected/timeout, thrown exception, unknown', () => {
  assert.equal(classifyTransportResult({ kind: 'returned', value: { kind: 'accepted' } }).kind, 'accepted')
  assert.equal(classifyTransportResult({ kind: 'returned', value: { kind: 'rejected', code: 'X' } }).kind, 'rejected')
  assert.equal(classifyTransportResult({ kind: 'returned', value: { kind: 'timeout' } }).kind, 'timeout')
  assert.equal(classifyTransportResult({ kind: 'threw', error: new Error('boom') }).kind, 'exception')
  assert.equal(classifyTransportResult({ kind: 'returned', value: { kind: 'weird' } }).kind, 'unknown')
  assert.equal(classifyTransportResult(null).kind, 'unknown')
})

test('transport throws: status becomes unknown, never stuck sending', async () => {
  const root = tempDir()
  const transport = new MockWebView({ failSend: 'throw' })
  const channel = createChannel({ stateDir: root, transport })
  const sent = await channel.send({ requestId: 'req-0021-aaaa', conversationId: 'conv-1', text: 'ping' })
  assert.equal(sent.status, 'unknown')
  assert.equal(sent.reason, 'TRANSPORT_EXCEPTION')
  assert.equal(channel.status('req-0021-aaaa').status, 'unknown')
  assert.equal(transport.sent.length, 1, 'the transport was attempted once')
  const again = await channel.send({ requestId: 'req-0021-aaaa', conversationId: 'conv-1', text: 'ping' })
  assert.equal(again.code, 'UNKNOWN_NO_RESEND')
  assert.equal(transport.sent.length, 1)
})

test('transport rejects: status failed, resend needs a new requestId', async () => {
  const root = tempDir()
  const transport = new MockWebView({ failSend: 'rejected' })
  const channel = createChannel({ stateDir: root, transport })
  const sent = await channel.send({ requestId: 'req-0022-aaaa', conversationId: 'conv-1', text: 'ping' })
  assert.equal(sent.status, 'failed')
  assert.equal(sent.reason, 'TRANSPORT_REJECTED')
  const duplicate = await channel.send({ requestId: 'req-0022-aaaa', conversationId: 'conv-1', text: 'ping' })
  assert.equal(duplicate.code, 'DUPLICATE_FAILED')
  const next = await channel.send({ requestId: 'req-0023-bbbb', conversationId: 'conv-1', text: 'ping', attemptOf: 'req-0022-aaaa' })
  assert.equal(next.accepted, true)
  assert.equal(next.attempt, 2)
})

test('persist failure before send: no external effect, no sending left behind', async () => {
  const root = tempDir()
  const transport = new MockWebView()
  const failing = () => {
    throw new Error('disk full')
  }
  const channel = createChannel({ stateDir: root, transport, persist: failing })
  await assert.rejects(
    () => channel.send({ requestId: 'req-0024-aaaa', conversationId: 'conv-1', text: 'ping' }),
    (error) => error instanceof ChannelError && error.code === 'STATE_PERSIST_FAILED',
  )
  assert.equal(transport.sent.length, 0)
  assert.equal(channel.list().length, 0)
})

test('persist failure after accept: downgraded to unknown and recovered on restart', async () => {
  const root = tempDir()
  let calls = 0
  const stateFile = join(root, 'channel-state.json')
  const flaky = (doc) => {
    calls += 1
    if (calls >= 2) throw new Error('disk full after send')
    writeFileSync(stateFile, JSON.stringify(doc))
  }
  const channel = createChannel({ stateDir: root, transport: new MockWebView({ replyPlan: 'none' }), persist: flaky })
  const sent = await channel.send({ requestId: 'req-0025-aaaa', conversationId: 'conv-1', text: 'ping' })
  assert.equal(sent.status, 'unknown')
  assert.equal(sent.reason, 'PERSIST_AFTER_ACCEPT')

  const onDisk = JSON.parse(readFileSync(stateFile, 'utf8'))
  assert.equal(onDisk.commands['req-0025-aaaa'].status, 'sending', 'disk still shows the ambiguous sending')

  const restarted = createChannel({ stateDir: root, transport: new MockWebView({ replyPlan: 'none' }) })
  const recovered = restarted.status('req-0025-aaaa')
  assert.equal(recovered.status, 'unknown')
  assert.equal(recovered.reason, 'RECOVERED_SENDING_ON_RESTART')
})

test('audit failure never changes the send outcome', async () => {
  const root = tempDir()
  mkdirSync(join(root, 'channel-audit.ndjson'), { recursive: true })
  const channel = createChannel({ stateDir: root, transport: new MockWebView({ replyPlan: 'none' }) })
  const sent = await channel.send({ requestId: 'req-0026-aaaa', conversationId: 'conv-1', text: 'ping' })
  assert.equal(sent.status, 'sent')
  assert.ok(channel.stats.auditFailures >= 1)
})

test('recovery: persisted sending becomes unknown without any resend', async () => {
  const root = tempDir()
  writeState(root, stateDoc({ 'req-0027-aaaa': command({ requestId: 'req-0027-aaaa', status: 'sending', send: null }) }))
  const transport = new MockWebView()
  const channel = createChannel({ stateDir: root, transport })
  const status = channel.status('req-0027-aaaa')
  assert.equal(status.status, 'unknown')
  assert.equal(status.reason, 'RECOVERED_SENDING_ON_RESTART')
  assert.deepEqual(channel.recovery.recovered, ['req-0027-aaaa'])
  assert.equal(transport.sent.length, 0)
  const resend = await channel.send({ requestId: 'req-0027-aaaa', conversationId: 'conv-1', text: 'ping' })
  assert.equal(resend.code, 'UNKNOWN_NO_RESEND')
})

test('recovery: reply obtained but replied not persisted is re-read, not lost', async () => {
  const root = tempDir()
  writeState(root, stateDoc({ 'req-0028-aaaa': command({ requestId: 'req-0028-aaaa', status: 'sent' }) }))
  const transport = new MockWebView({ replyPlan: 'none' })
  transport.replies.push({ id: 'reply-0028', requestId: 'req-0028-aaaa', conversationId: 'conv-1', text: 'DSH_LINK_OK', at: 0 })
  const channel = createChannel({ stateDir: root, transport })
  const waited = await channel.awaitReply({ requestId: 'req-0028-aaaa', timeoutMs: 1000, advance: 100 })
  assert.equal(waited.ok, true)
  assert.equal(channel.status('req-0028-aaaa').status, 'replied')
})

test('corrupt JSON refuses to start instead of becoming an empty queue', () => {
  const root = tempDir()
  writeFileSync(join(root, 'channel-state.json'), '{not json')
  assert.throws(
    () => createChannel({ stateDir: root, transport: new MockWebView() }),
    (error) => error instanceof ChannelError && error.code === 'STATE_CORRUPT',
  )
})

test('incomplete state (no commands object) refuses to start', () => {
  const root = tempDir()
  writeFileSync(join(root, 'channel-state.json'), JSON.stringify({ version: CHANNEL_STATE_VERSION, replies: {} }))
  assert.throws(
    () => createChannel({ stateDir: root, transport: new MockWebView() }),
    (error) => error.code === 'STATE_CORRUPT',
  )
})

test('replied without reply record is refused as inconsistent', () => {
  const root = tempDir()
  writeState(root, stateDoc({ 'req-0029-aaaa': command({ requestId: 'req-0029-aaaa', status: 'replied', reply: null }) }))
  assert.throws(
    () => createChannel({ stateDir: root, transport: new MockWebView() }),
    (error) => error.code === 'STATE_INCONSISTENT',
  )
})

test('unknown status is never rewritten to anything else by recovery', () => {
  const root = tempDir()
  writeState(root, stateDoc({ 'req-0030-aaaa': command({ requestId: 'req-0030-aaaa', status: 'unknown', reason: 'TRANSPORT_EXCEPTION' }) }))
  const channel = createChannel({ stateDir: root, transport: new MockWebView() })
  const status = channel.status('req-0030-aaaa')
  assert.equal(status.status, 'unknown')
  assert.equal(status.reason, 'TRANSPORT_EXCEPTION')
})

test('adapter contract: transports and results are validated', () => {
  assert.equal(assertTransport(new MockWebView()), true)
  assert.throws(() => assertTransport({ send() {} }), (error) => error instanceof AdapterContractError && error.code === 'ADAPTER_CONTRACT_INVALID')
  assert.throws(() => assertTransport(null), (error) => error.code === 'ADAPTER_CONTRACT_INVALID')
  assert.equal(assertSendResult({ kind: 'accepted' }), true)
  assert.throws(() => assertSendResult({ kind: 'rejected' }), (error) => error.code === 'ADAPTER_RESULT_INVALID')
  assert.throws(() => assertSendResult({ kind: 'nope' }), (error) => error.code === 'ADAPTER_RESULT_INVALID')
  assert.equal(assertReplyShape({ id: 'r1', requestId: 'req-1-aaaa', conversationId: 'c1', text: 'ok' }), true)
  assert.throws(() => assertReplyShape({ id: 'r1', conversationId: 'c1', text: 'ok' }), (error) => error.code === 'ADAPTER_REPLY_INVALID')
})

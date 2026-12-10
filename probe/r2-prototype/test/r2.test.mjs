import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildIdentity, verifyIdentity, IdentityError } from '../identity.js'
import { createGeneration, assertIsolated, StateIsolationError } from '../state.js'
import { createChannel, ChannelError } from '../channel.js'
import { createRuntime, readPrototypeFiles } from '../runtime.js'
import { MockWebView } from '../mock-webview.js'

const HERE = import.meta.dirname ? join(import.meta.dirname, '..') : process.cwd()
const COMMIT = 'a'.repeat(40)
const OTHER_COMMIT = 'b'.repeat(40)

function tempDir(prefix = 'r2-test-') {
  return mkdtempSync(join(tmpdir(), prefix))
}

function baseFiles() {
  return readPrototypeFiles(HERE)
}

function manifestOf(files, commit = COMMIT) {
  return buildIdentity({ sourceCommit: commit, files })
}

function cleanup(...dirs) {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
}

function legacyDirWithQueue() {
  const dir = tempDir('r2-legacy-')
  writeFileSync(join(dir, 'v51-queue.json'), JSON.stringify({ commands: [{ id: 'v5-255dbffb-c9a9-4b6e-b5a3-1d643c7097c4' }] }))
  writeFileSync(join(dir, 'v5-channel-lock.json'), JSON.stringify({ channel: { locked: true } }))
  return dir
}

test('identity: deterministic digest for the same files', () => {
  const files = baseFiles()
  const a = manifestOf(files)
  const b = manifestOf(files)
  assert.equal(a.digest, b.digest)
  assert.deepEqual(a.files, b.files)
  assert.equal(verifyIdentity({ manifest: a, sourceCommit: COMMIT, files }).ok, true)
})

test('identity: a changed file is rejected', () => {
  const files = baseFiles()
  const manifest = manifestOf(files)
  const tampered = { ...files, 'channel.js': Buffer.from('// changed') }
  assert.throws(
    () => verifyIdentity({ manifest, sourceCommit: COMMIT, files: tampered }),
    (error) => error instanceof IdentityError && error.code === 'IDENTITY_MISMATCH',
  )
})

test('identity: a different running commit is rejected', () => {
  const files = baseFiles()
  const manifest = manifestOf(files)
  assert.throws(
    () => verifyIdentity({ manifest, sourceCommit: OTHER_COMMIT, files }),
    (error) => error instanceof IdentityError && error.code === 'IDENTITY_MISMATCH',
  )
})

test('identity: an extra unlisted file is rejected unless allowed', () => {
  const files = baseFiles()
  const manifest = manifestOf(files)
  const extra = { ...files, 'extra.js': Buffer.from('// extra') }
  assert.throws(() => verifyIdentity({ manifest, sourceCommit: COMMIT, files: extra }), /unlisted file/)
  assert.equal(verifyIdentity({ manifest, sourceCommit: COMMIT, files: extra, allowExtraFiles: true }).ok, true)
})

test('state: legacy root is refused', () => {
  const legacy = join(tempDir('r2-root-'), 'chatgpt-bridge-probe')
  mkdirSync(legacy, { recursive: true })
  assert.throws(
    () => createGeneration({ root: legacy, generationId: 'gen-x' }),
    (error) => error instanceof StateIsolationError && error.code === 'STATE_ROOT_LEGACY',
  )
})

test('state: legacy file inside a generation root is refused', () => {
  const root = tempDir('r2-root-')
  writeFileSync(join(root, 'v51-queue.json'), '{}')
  assert.throws(
    () => createGeneration({ root, generationId: 'gen-x' }),
    (error) => error instanceof StateIsolationError && error.code === 'STATE_LEGACY_FILE_PRESENT',
  )
})

test('state: overlapping generation and legacy paths are refused', () => {
  const parent = tempDir('r2-overlap-')
  const root = join(parent, 'gen')
  createGeneration({ root, generationId: 'gen-x' })
  assert.throws(
    () => assertIsolated({ root, legacyPaths: [parent] }),
    (error) => error instanceof StateIsolationError && error.code === 'STATE_PATH_OVERLAP',
  )
})

test('isolation: legacy queue is never read or modified', async () => {
  const legacy = legacyDirWithQueue()
  const before = readFileSync(join(legacy, 'v51-queue.json'), 'utf8')
  const root = join(tempDir('r2-gen-'), 'gen')
  const files = baseFiles()
  const transport = new MockWebView({ replyPlan: 'none' })
  const runtime = createRuntime({
    generationRoot: root,
    legacyPaths: [legacy],
    manifest: manifestOf(files),
    files,
    transport,
    fresh: true,
  })
  assert.equal(runtime.channel.list().length, 0, 'new generation must start empty')
  const record = JSON.parse(readFileSync(join(root, 'generation.json'), 'utf8'))
  assert.equal(record.legacyInherited, false)
  assert.equal(record.parent, null)
  assert.equal(readFileSync(join(legacy, 'v51-queue.json'), 'utf8'), before)
  cleanup(legacy)
})

test('channel: normal roundtrip correlates the reply to the requestId', async () => {
  const root = join(tempDir('r2-ch-'), 'gen')
  createGeneration({ root, generationId: 'gen-ch' })
  const transport = new MockWebView({ replyDelayMs: 0 })
  const channel = createChannel({ stateDir: root, transport })
  const sent = await channel.send({ requestId: 'req-0001-aaaa', conversationId: 'conv-1', text: 'ping' })
  assert.equal(sent.accepted, true)
  assert.equal(sent.status, 'sent')
  const waited = await channel.awaitReply({ requestId: 'req-0001-aaaa', timeoutMs: 1000, advance: 100 })
  assert.equal(waited.ok, true)
  assert.equal(waited.reply.text, 'DSH_LINK_OK')
  assert.equal(channel.status('req-0001-aaaa').status, 'replied')
})

test('channel: duplicate request is not executed twice', async () => {
  const root = join(tempDir('r2-ch-'), 'gen')
  createGeneration({ root, generationId: 'gen-ch' })
  const transport = new MockWebView({ replyPlan: 'none' })
  const channel = createChannel({ stateDir: root, transport })
  await channel.send({ requestId: 'req-0002-aaaa', conversationId: 'conv-1', text: 'ping' })
  const second = await channel.send({ requestId: 'req-0002-aaaa', conversationId: 'conv-1', text: 'ping' })
  assert.equal(second.accepted, false)
  assert.equal(second.code, 'DUPLICATE_IN_FLIGHT')
  assert.equal(transport.sent.length, 1)
})

test('channel: a replied request refuses duplicates', async () => {
  const root = join(tempDir('r2-ch-'), 'gen')
  createGeneration({ root, generationId: 'gen-ch' })
  const transport = new MockWebView({ replyDelayMs: 0 })
  const channel = createChannel({ stateDir: root, transport })
  await channel.send({ requestId: 'req-0003-aaaa', conversationId: 'conv-1', text: 'ping' })
  await channel.awaitReply({ requestId: 'req-0003-aaaa', timeoutMs: 1000, advance: 100 })
  const again = await channel.send({ requestId: 'req-0003-aaaa', conversationId: 'conv-1', text: 'ping' })
  assert.equal(again.code, 'DUPLICATE_REPLIED')
  assert.equal(transport.sent.length, 1)
})

test('channel: send timeout becomes unknown and is not resent', async () => {
  const root = join(tempDir('r2-ch-'), 'gen')
  createGeneration({ root, generationId: 'gen-ch' })
  const transport = new MockWebView({ failSend: 'timeout' })
  const channel = createChannel({ stateDir: root, transport })
  const sent = await channel.send({ requestId: 'req-0004-aaaa', conversationId: 'conv-1', text: 'ping' })
  assert.equal(sent.status, 'unknown')
  assert.equal(channel.status('req-0004-aaaa').status, 'unknown')
  const retry = await channel.send({ requestId: 'req-0004-aaaa', conversationId: 'conv-1', text: 'ping' })
  assert.equal(retry.code, 'UNKNOWN_NO_RESEND')
  assert.equal(transport.sent.length, 1)
  const wait = await channel.awaitReply({ requestId: 'req-0004-aaaa', timeoutMs: 500 })
  assert.equal(wait.code, 'OUTCOME_UNKNOWN')
})

test('channel: a new attempt needs a new requestId linked to the unknown one', async () => {
  const root = join(tempDir('r2-ch-'), 'gen')
  createGeneration({ root, generationId: 'gen-ch' })
  const transport = new MockWebView({ failSend: 'error' })
  const channel = createChannel({ stateDir: root, transport })
  await channel.send({ requestId: 'req-0005-aaaa', conversationId: 'conv-1', text: 'ping' })
  const attempt = await channel.send({ requestId: 'req-0006-bbbb', conversationId: 'conv-1', text: 'ping', attemptOf: 'req-0005-aaaa' })
  assert.equal(attempt.accepted, true)
  assert.equal(attempt.attempt, 2)
  const wrongLink = await channel.send({ requestId: 'req-0007-cccc', conversationId: 'conv-1', text: 'ping', attemptOf: 'req-0005-aaaa' })
  assert.equal(wrongLink.code, 'ATTEMPT_ALREADY_LINKED')
})

test('channel: a reply with a different requestId never completes this request', async () => {
  const root = join(tempDir('r2-ch-'), 'gen')
  createGeneration({ root, generationId: 'gen-ch' })
  const transport = new MockWebView({ replyPlan: 'wrong', replyDelayMs: 0 })
  const channel = createChannel({ stateDir: root, transport })
  await channel.send({ requestId: 'req-0008-aaaa', conversationId: 'conv-1', text: 'ping' })
  const waited = await channel.awaitReply({ requestId: 'req-0008-aaaa', timeoutMs: 1500, advance: 500 })
  assert.equal(waited.ok, false)
  assert.equal(waited.code, 'NO_REPLY')
  assert.equal(channel.status('req-0008-aaaa').status, 'sent')
  assert.ok(channel.replyStats().rejected >= 1)
})

test('channel: a mismatched reply followed by the right one is accepted', async () => {
  const root = join(tempDir('r2-ch-'), 'gen')
  createGeneration({ root, generationId: 'gen-ch' })
  const transport = new MockWebView({ replyPlan: 'wrong-then-right', replyDelayMs: 0 })
  const channel = createChannel({ stateDir: root, transport })
  await channel.send({ requestId: 'req-0009-aaaa', conversationId: 'conv-1', text: 'ping' })
  const waited = await channel.awaitReply({ requestId: 'req-0009-aaaa', timeoutMs: 2000, advance: 500 })
  assert.equal(waited.ok, true)
  assert.equal(channel.status('req-0009-aaaa').status, 'replied')
})

test('channel: duplicate reply delivery is deduplicated', async () => {
  const root = join(tempDir('r2-ch-'), 'gen')
  createGeneration({ root, generationId: 'gen-ch' })
  const transport = new MockWebView({ replyDelayMs: 0, duplicates: true })
  const channel = createChannel({ stateDir: root, transport })
  await channel.send({ requestId: 'req-0010-aaaa', conversationId: 'conv-1', text: 'ping' })
  await channel.awaitReply({ requestId: 'req-0010-aaaa', timeoutMs: 1000, advance: 100 })
  assert.equal(channel.replyStats().accepted, 1)
})

test('channel: no reply keeps status sent and reports NO_REPLY', async () => {
  const root = join(tempDir('r2-ch-'), 'gen')
  createGeneration({ root, generationId: 'gen-ch' })
  const transport = new MockWebView({ replyPlan: 'none' })
  const channel = createChannel({ stateDir: root, transport })
  await channel.send({ requestId: 'req-0011-aaaa', conversationId: 'conv-1', text: 'ping' })
  const waited = await channel.awaitReply({ requestId: 'req-0011-aaaa', timeoutMs: 1000, advance: 500 })
  assert.equal(waited.code, 'NO_REPLY')
  assert.equal(channel.status('req-0011-aaaa').status, 'sent')
})

test('channel: status survives a reload of the same generation', async () => {
  const root = join(tempDir('r2-ch-'), 'gen')
  createGeneration({ root, generationId: 'gen-ch' })
  const transport = new MockWebView({ replyDelayMs: 0 })
  const first = createChannel({ stateDir: root, transport })
  await first.send({ requestId: 'req-0012-aaaa', conversationId: 'conv-1', text: 'ping' })
  await first.awaitReply({ requestId: 'req-0012-aaaa', timeoutMs: 1000, advance: 100 })
  const second = createChannel({ stateDir: root, transport: new MockWebView() })
  assert.equal(second.status('req-0012-aaaa').status, 'replied')
})

test('channel: invalid request ids are rejected', async () => {
  const root = join(tempDir('r2-ch-'), 'gen')
  createGeneration({ root, generationId: 'gen-ch' })
  const channel = createChannel({ stateDir: root, transport: new MockWebView() })
  await assert.rejects(() => channel.send({ requestId: 'short', conversationId: 'c', text: 'x' }), (e) => e instanceof ChannelError && e.code === 'REQUEST_ID_INVALID')
  await assert.rejects(() => channel.send({ requestId: 'req-0013-aaaa', conversationId: '', text: 'x' }), (e) => e.code === 'CONVERSATION_REQUIRED')
})

test('runtime: identity mismatch refuses to start', () => {
  const files = baseFiles()
  const manifest = manifestOf(files)
  const root = join(tempDir('r2-rt-'), 'gen')
  assert.throws(
    () =>
      createRuntime({
        generationRoot: root,
        manifest,
        files: { ...files, 'state.js': Buffer.from('// tampered') },
        transport: new MockWebView(),
        fresh: true,
      }),
    (error) => error instanceof IdentityError && error.code === 'IDENTITY_MISMATCH',
  )
})

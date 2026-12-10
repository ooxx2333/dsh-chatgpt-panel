// Minimal isolated demo: identity check -> isolated generation -> mock send ->
// correlated reply. No Host, browser, network or legacy state is involved.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildIdentity } from './identity.js'
import { createRuntime, readPrototypeFiles } from './runtime.js'
import { MockWebView } from './mock-webview.js'

const here = import.meta.dirname ?? process.cwd()
const files = readPrototypeFiles(here)
// A demo commit id: the demo is about mechanics, not about a real git history.
const manifest = buildIdentity({ sourceCommit: '0'.repeat(40), files })

const root = mkdtempSync(join(tmpdir(), 'r2-demo-'))
try {
  const transport = new MockWebView({ replyDelayMs: 300 })
  const runtime = createRuntime({
    generationRoot: join(root, 'gen'),
    legacyPaths: [],
    manifest,
    files,
    transport,
    fresh: true,
    generationId: 'gen-demo',
  })
  console.log(JSON.stringify({ step: 'identity', digest: runtime.identity.digest, generation: runtime.generation.generationId }))

  const requestId = 'req-demo-0001'
  const sent = await runtime.channel.send({ requestId, conversationId: 'conv-demo', text: '【DSH 双向通信试运行】请只回复：DSH_LINK_OK' })
  console.log(JSON.stringify({ step: 'send', ...sent }))

  const waited = await runtime.channel.awaitReply({ requestId, timeoutMs: 5000, advance: 500 })
  console.log(JSON.stringify({ step: 'awaitReply', ...waited }))
  console.log(JSON.stringify({ step: 'status', ...runtime.channel.status(requestId) }))

  const duplicate = await runtime.channel.send({ requestId, conversationId: 'conv-demo', text: '【DSH 双向通信试运行】请只回复：DSH_LINK_OK' })
  console.log(JSON.stringify({ step: 'duplicate-send', ...duplicate }))
  console.log(JSON.stringify({ step: 'transport-sent-count', count: transport.sent.length }))
} finally {
  rmSync(root, { recursive: true, force: true })
}

// R3.2 demo: the V5 user-turn gate decides whether an untagged reply may be
// attributed. Fake page only; no real WebView, no HTTP.
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createChannel } from '../channel.js'
import { createWebViewAdapter } from '../adapters/webview-adapter.js'
import { FakeGuest } from '../adapters/fake-guest.js'
import { FakePage } from '../adapters/fake-page.js'

const log = (step, value) => console.log(JSON.stringify({ step, ...value }))

// 1) Normal: our own user turn is proven, the untagged reply is attributed.
{
  const page = new FakePage()
  const adapter = createWebViewAdapter({ guest: new FakeGuest(page) })
  const channel = createChannel({ stateDir: mkdtempSync(join(tmpdir(), 'r32a-')), transport: adapter.transport })
  const sent = await channel.send({ requestId: 'req-demo-ok', conversationId: 'conv-fake', text: 'DSH_LINK_OK?' })
  log('send', { status: sent.status, userTurn: adapter.journal.get('req-demo-ok').userTurn })
  page.reply({ text: 'DSH_LINK_OK' })
  const waited = await channel.awaitReply({ requestId: 'req-demo-ok', timeoutMs: 300, pollMs: 20 })
  log('awaitReply', { ok: waited.ok, text: waited.reply?.text })
}

// 2) Manual send races the request: no turn proof, so the reply is refused.
{
  const page = new FakePage()
  const adapter = createWebViewAdapter({ guest: new FakeGuest(page) })
  const channel = createChannel({ stateDir: mkdtempSync(join(tmpdir(), 'r32b-')), transport: adapter.transport })
  await channel.send({ requestId: 'req-demo-manual', conversationId: 'conv-fake', text: 'DSH_LINK_OK?' })
  page.manualSend('i typed this myself')
  page.reply({ text: 'ANSWER_TO_HUMAN' })
  const replies = await adapter.listReplies({ conversationId: 'conv-fake' })
  log('manual-race', { replies: replies.length, lastError: adapter.diagnostics.lastError })
}

// 3) Missing user-turn evidence: UNKNOWN, never a guessed claim.
{
  const page = new FakePage()
  page.dropUserMessage = true
  const adapter = createWebViewAdapter({ guest: new FakeGuest(page) })
  const channel = createChannel({ stateDir: mkdtempSync(join(tmpdir(), 'r32c-')), transport: adapter.transport })
  const sent = await channel.send({ requestId: 'req-demo-missing', conversationId: 'conv-fake', text: 'DSH_LINK_OK?' })
  page.reply({ text: 'SHOULD_NOT_BE_CLAIMED' })
  const replies = await adapter.listReplies({ conversationId: 'conv-fake' })
  log('missing-turn', { status: sent.status, code: sent.send.code, replies: replies.length })
}

// R3.3 demo: only a reply whose turnIndex equals the confirmed user turn is
// attributed. Fake page only; no real WebView, no HTTP.
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createChannel } from '../channel.js'
import { createWebViewAdapter } from '../adapters/webview-adapter.js'
import { FakeGuest } from '../adapters/fake-guest.js'
import { FakePage } from '../adapters/fake-page.js'

const log = (step, value) => console.log(JSON.stringify({ step, ...value }))

function pair() {
  const page = new FakePage()
  const adapter = createWebViewAdapter({ guest: new FakeGuest(page) })
  const channel = createChannel({ stateDir: mkdtempSync(join(tmpdir(), 'r33-')), transport: adapter.transport })
  return { page, adapter, channel }
}

// 1) same turn -> claimed
{
  const { page, adapter } = pair()
  await adapter.transport.send({ requestId: 'req-ok', conversationId: 'conv-fake', text: 'DSH_LINK_OK?' })
  page.reply({ text: 'DSH_LINK_OK', turnIndex: 0 })
  const replies = await adapter.listReplies({ conversationId: 'conv-fake' })
  log('same-turn', { claimed: replies.length, text: replies[0]?.text })
}

// 2) other turn -> refused
{
  const { page, adapter } = pair()
  await adapter.transport.send({ requestId: 'req-other', conversationId: 'conv-fake', text: 'DSH_LINK_OK?' })
  page.reply({ text: 'FROM_ANOTHER_TURN', turnIndex: 9 })
  const replies = await adapter.listReplies({ conversationId: 'conv-fake' })
  log('other-turn', { claimed: replies.length, lastError: adapter.diagnostics.lastError })
}

// 3) no turn key -> refused
{
  const { page, adapter } = pair()
  await adapter.transport.send({ requestId: 'req-nokey', conversationId: 'conv-fake', text: 'DSH_LINK_OK?' })
  page.reply({ text: 'NO_KEY', turnIndex: null })
  const replies = await adapter.listReplies({ conversationId: 'conv-fake' })
  log('no-turn-key', { claimed: replies.length, lastError: adapter.diagnostics.lastError })
}

// 4) manual message with identical text -> refused (turnIndex separates them)
{
  const { page, adapter } = pair()
  await adapter.transport.send({ requestId: 'req-same-text', conversationId: 'conv-fake', text: 'DSH_LINK_OK?' })
  page.manualSend('DSH_LINK_OK?')
  page.reply({ text: 'ANSWER_TO_HUMAN' })
  const replies = await adapter.listReplies({ conversationId: 'conv-fake' })
  log('same-text-manual', { claimed: replies.length, replyTurnIndex: page.assistants[0].turnIndex, lastError: adapter.diagnostics.lastError })
}

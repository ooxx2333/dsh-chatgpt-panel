import { createChannel } from '../channel.js'
import { createWebViewAdapter } from '../adapters/webview-adapter.js'
import { FakeGuest } from '../adapters/fake-guest.js'
import { FakePage } from '../adapters/fake-page.js'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const page = new FakePage({ conversationId: 'conv-demo' })
const adapter = createWebViewAdapter({ guest: new FakeGuest(page) })
const channel = createChannel({ stateDir: mkdtempSync(join(tmpdir(), 'r3-demo-')), transport: adapter.transport })

const print = (label, value) => console.log(JSON.stringify({ step: label, ...value }))

const sent = await channel.send({ requestId: 'req-demo-r3', conversationId: 'conv-demo', text: 'ping' })
print('send', sent)

page.reply({ requestId: 'req-demo-r3', text: 'DSH_LINK_OK' })
print('awaitReply', await channel.awaitReply({ requestId: 'req-demo-r3', timeoutMs: 400, pollMs: 20 }))
print('duplicate-send', await channel.send({ requestId: 'req-demo-r3', conversationId: 'conv-demo', text: 'ping' }))

const second = await channel.send({ requestId: 'req-demo-r3-b', conversationId: 'conv-demo', text: 'ping again' })
print('second-send', second)
page.reload()
page.reply({ requestId: 'req-demo-r3-b', text: 'DSH_LINK_OK' })
print('after-reload', await channel.awaitReply({ requestId: 'req-demo-r3-b', timeoutMs: 200, pollMs: 20 }))
print('diagnostics', adapter.diagnostics)

// R5 demo: isolated chain run against the fake guest. Not a real WebView test.
import { createFakeGuest } from './fake-guest.js'
import { createDshBridge } from './bridge.js'
import { WebviewSession } from './webview-session.js'

const out = []

function clocked() {
  const state = { t: 0 }
  return { now: () => state.t, sleep: async (ms) => { state.t += ms } }
}

// 1) happy path
{
  const clock = clocked()
  const guest = createFakeGuest()
  const session = new WebviewSession({ guest, now: clock.now, sleep: clock.sleep, pollMs: 700 })
  const bridge = createDshBridge({ session, conversationId: 'conv-demo' })
  const result = await bridge.sendTask('DSH_LINK_OK?', { requestId: 'demo-1' })
  out.push({ case: 'happy-path', result, claimed: [...session.claimed.entries()] })
}

// 2) missing turn key => UNKNOWN, no resend
{
  const clock = clocked()
  const guest = createFakeGuest({ snapshotTransform: (snapshot) => ({ ...snapshot, users: snapshot.users.map((user) => ({ ...user, turnKey: null })) }) })
  const session = new WebviewSession({ guest, now: clock.now, sleep: clock.sleep, pollMs: 700 })
  const bridge = createDshBridge({ session, conversationId: 'conv-demo' })
  const result = await bridge.sendTask('hello', { requestId: 'demo-2' })
  out.push({ case: 'no-turn-key', result, inserts: guest.state.inserts })
}

// 3) identical manual text => AMBIGUOUS_USER_TURN
{
  const clock = clocked()
  const guest = createFakeGuest({
    onSubmit: ({ guest: g, text }) => {
      g.appendTurn({ turnKey: 'tk-manual', text, assistant: { id: 'asst-manual', final: true } })
      g.appendTurn({ turnKey: 'tk-ours', text, assistant: { id: 'asst-ours', final: true } })
    },
  })
  const session = new WebviewSession({ guest, now: clock.now, sleep: clock.sleep, pollMs: 700 })
  const bridge = createDshBridge({ session, conversationId: 'conv-demo' })
  const result = await bridge.sendTask('ambiguous', { requestId: 'demo-3' })
  out.push({ case: 'ambiguous-user-turn', result, claimed: session.claimed.size })
}

console.log(JSON.stringify(out, null, 2))

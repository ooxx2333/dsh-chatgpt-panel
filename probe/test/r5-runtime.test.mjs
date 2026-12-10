import assert from 'node:assert/strict'
import { test } from 'node:test'
import { WebviewSession } from '../r5-runtime/webview-session.js'
import { createFakeGuest } from '../r5-runtime/fake-guest.js'
import { normalizeText, repliesForTurn, turnKeyOf } from '../r5-runtime/turn-key.js'

function clocked() {
  const state = { t: 0 }
  return {
    now: () => state.t,
    sleep: async (ms) => { state.t += ms },
    advance: (ms) => { state.t += ms },
  }
}

function sessionOf(guest, extra = {}) {
  const clock = clocked()
  return { clock, session: new WebviewSession({ guest, now: clock.now, sleep: clock.sleep, pollMs: 700, userTimeoutMs: 25_000, replyTimeoutMs: 180_000, ...extra }) }
}

test('turnKeyOf reads the attribute value, not an index', () => {
  const turn = { getAttribute: (name) => (name === 'data-turn-key' ? 'tk-42' : null) }
  const node = { closest: () => turn }
  assert.equal(turnKeyOf(node), 'tk-42')
  assert.equal(turnKeyOf({ closest: () => null }), null)
  assert.equal(turnKeyOf({ closest: () => ({ getAttribute: () => '' }) }), null)
  assert.equal(turnKeyOf(null), null)
  assert.equal(turnKeyOf({}), null)
})

test('normalizeText folds whitespace and zero-width characters only for matching', () => {
  assert.equal(normalizeText('  DSH\u200b_LINK \n OK '), 'DSH_LINK OK')
})

test('repliesForTurn only returns the same turn key', () => {
  const snapshot = { assistants: [{ id: 'a', turnKey: 'k1' }, { id: 'b', turnKey: 'k2' }, { id: 'c', turnKey: null }] }
  assert.deepEqual(repliesForTurn(snapshot, 'k1').map((item) => item.id), ['a'])
  assert.deepEqual(repliesForTurn(snapshot, null), [])
})

test('happy path: one send, reply correlated by turnKey', async () => {
  const guest = createFakeGuest()
  const { session } = sessionOf(guest)
  const result = await session.send({ conversationId: 'c1', text: 'hello', requestId: 'r1' })
  assert.equal(result.status, 'ok')
  assert.equal(result.userTurnKey, 'tk-0')
  assert.equal(result.assistantMessageId, 'asst-0')
  assert.equal(guest.state.inserts, 1)
  assert.equal(guest.state.submits, 1)
  assert.equal(session.claimed.get('asst-0'), 'r1')
})

test('manual message in another turn does not steal the reply', async () => {
  const guest = createFakeGuest({
    onSubmit: ({ guest: g, text }) => {
      // A human sends something else in a different turn while we wait.
      g.appendTurn({ turnKey: 'tk-manual', text: 'unrelated human message', assistant: { id: 'asst-manual', final: true } })
      g.appendTurn({ turnKey: 'tk-ours', text, assistant: { id: 'asst-ours', final: true } })
    },
  })
  const { session } = sessionOf(guest)
  const result = await session.send({ conversationId: 'c1', text: 'same text', requestId: 'r1' })
  assert.equal(result.status, 'ok')
  assert.equal(result.assistantMessageId, 'asst-ours')
  assert.equal(session.claimed.has('asst-manual'), false)
})

test('identical text in two fresh turns is AMBIGUOUS_USER_TURN, never guessed', async () => {
  const guest = createFakeGuest({
    onSubmit: ({ guest: g, text }) => {
      g.appendTurn({ turnKey: 'tk-manual', text, assistant: { id: 'asst-manual', final: true } })
      g.appendTurn({ turnKey: 'tk-ours', text, assistant: { id: 'asst-ours', final: true } })
    },
  })
  const { session } = sessionOf(guest)
  const result = await session.send({ conversationId: 'c1', text: 'same text', requestId: 'r1' })
  assert.equal(result.status, 'unknown')
  assert.equal(result.reason, 'AMBIGUOUS_USER_TURN')
  assert.equal(session.claimed.size, 0)
})

test('missing turnKey is UNKNOWN and never resends', async () => {
  const guest = createFakeGuest({ snapshotTransform: (snapshot) => ({ ...snapshot, users: snapshot.users.map((user) => ({ ...user, turnKey: null })) }) })
  const { session } = sessionOf(guest)
  const result = await session.send({ conversationId: 'c1', text: 'hello', requestId: 'r1' })
  assert.equal(result.status, 'unknown')
  assert.equal(result.reason, 'NO_TURN_KEY')
  assert.equal(guest.state.inserts, 1)
  assert.equal(session.pendingOf('c1'), null)
})

test('duplicate requestId returns the cached result without a second insert', async () => {
  const guest = createFakeGuest()
  const { session } = sessionOf(guest)
  const first = await session.send({ conversationId: 'c1', text: 'hello', requestId: 'r1' })
  const again = await session.send({ conversationId: 'c1', text: 'hello', requestId: 'r1' })
  assert.equal(first.status, 'ok')
  assert.equal(again.status, 'duplicate')
  assert.equal(again.assistantMessageId, first.assistantMessageId)
  assert.equal(guest.state.inserts, 1)
})

test('a second request while one is pending is refused as busy', async () => {
  const guest = createFakeGuest({ onSubmit: () => { /* never replies */ } })
  const { session } = sessionOf(guest)
  const first = session.send({ conversationId: 'c1', text: 'hello', requestId: 'r1' })
  await Promise.resolve()
  const second = await session.send({ conversationId: 'c1', text: 'again', requestId: 'r2' })
  assert.equal(second.status, 'busy')
  assert.equal(second.reason, 'CONVERSATION_BUSY')
  const firstResult = await first
  assert.equal(firstResult.status, 'unknown')
  assert.equal(firstResult.reason, 'USER_TURN_TIMEOUT')
})

test('two final replies in one turn are ambiguous, not guessed', async () => {
  const guest = createFakeGuest({
    onSubmit: ({ guest: g, text }) => {
      g.appendTurn({ turnKey: 'tk-0', text, assistant: null })
      g.state.turns[0].assistant = { id: 'a1', final: true, streaming: false, textLength: 1 }
      g.state.turns.push({ turnKey: 'tk-0', user: null, assistant: { id: 'a2', final: true, streaming: false, textLength: 1 } })
    },
  })
  const { session } = sessionOf(guest)
  const result = await session.send({ conversationId: 'c1', text: 'hello', requestId: 'r1' })
  assert.equal(result.status, 'unknown')
  assert.equal(result.reason, 'AMBIGUOUS_REPLIES')
  assert.equal(session.claimed.size, 0)
})

test('reply timeout is UNKNOWN; explicit resolution required before a new request', async () => {
  const guest = createFakeGuest({ onSubmit: ({ guest: g, text }) => { g.appendTurn({ turnKey: 'tk-0', text, assistant: null }) } })
  const { session } = sessionOf(guest)
  const result = await session.send({ conversationId: 'c1', text: 'hello', requestId: 'r1' })
  assert.equal(result.status, 'unknown')
  assert.equal(result.reason, 'REPLY_TIMEOUT')
  const refused = session.resolveUnknown({ conversationId: 'c1', resolution: 'looks-fine', operator: 'tester' })
  assert.equal(refused.ok, false)
  const cleared = session.resolveUnknown({ conversationId: 'c1', resolution: 'confirmed-not-delivered', operator: 'tester' })
  assert.equal(cleared.ok, true)
  const next = await session.send({ conversationId: 'c1', text: 'hello', requestId: 'r2' })
  assert.equal(next.status, 'unknown')
  assert.equal(guest.state.inserts, 2)
})

test('a claimed reply id is never claimed again by another request', async () => {
  const guest = createFakeGuest()
  const { session } = sessionOf(guest)
  await session.send({ conversationId: 'c1', text: 'one', requestId: 'r1' })
  const second = await session.send({ conversationId: 'c1', text: 'two', requestId: 'r2' })
  assert.equal(second.status, 'ok')
  assert.notEqual(second.assistantMessageId, 'asst-0')
  assert.equal(session.claimed.size, 2)
})

test('conversations are isolated: pending in one does not block another session', async () => {
  const a = createFakeGuest()
  const b = createFakeGuest()
  const sa = sessionOf(a).session
  const sb = sessionOf(b).session
  const [ra, rb] = await Promise.all([
    sa.send({ conversationId: 'c1', text: 'a', requestId: 'ra' }),
    sb.send({ conversationId: 'c2', text: 'b', requestId: 'rb' }),
  ])
  assert.equal(ra.status, 'ok')
  assert.equal(rb.status, 'ok')
})

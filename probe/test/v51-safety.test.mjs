// V5.1 failure-path tests (written before the fix, expected to fail on fc1b658).
//
// Each test names the safety property it protects. These assertions encode the
// behaviour we require; the implementation lands in the following commits.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const clientSource = readFileSync(join(here, '..', 'client.js'), 'utf8')

function loadCore() {
  let captured = null
  const sandbox = {
    window: { __ModuleLoader__: { load(config) { captured = config } } },
    document: { querySelectorAll: () => [], querySelector: () => null, createElement: () => ({}) },
    location: { href: 'http://127.0.0.1:0/' },
    fetch: async () => ({ status: 200 }),
    setTimeout,
    clearTimeout,
    console,
    URL,
  }
  sandbox.globalThis = sandbox
  vm.runInNewContext(clientSource, sandbox, { filename: 'probe/client.js' })
  assert.ok(captured, 'client bundle must register itself with __ModuleLoader__')
  return captured.factory().__core
}

const core = loadCore()

const WANTED = '6b182e40-3f88-83ec-bd17-ebba2ff9f25b'
const OTHER = '6b1813aa-fd8c-83e8-9b12-4216998ec631'
const url = (id) => `https://chatgpt.com/c/${id}`

// ---------- 1. identity: DOM id missing must block ----------

test('identity: null DOM conversation id blocks the send', () => {
  const result = core.identityCheck({
    wanted: WANTED,
    domConversationId: null,
    pageUrl: url(WANTED),
    webviewUrl: url(WANTED),
  })
  assert.equal(result.ok, false)
  assert.equal(result.status, 'CONVERSATION_MISMATCH')
  assert.equal(result.reason, 'missing-dom')
})

test('identity: matching DOM id passes when both URLs agree', () => {
  const result = core.identityCheck({
    wanted: WANTED,
    domConversationId: WANTED,
    pageUrl: url(WANTED),
    webviewUrl: url(WANTED),
  })
  assert.equal(result.ok, true)
})

// ---------- 2. identity: URL / DOM disagreement must block ----------

test('identity: DOM id different from target blocks', () => {
  const result = core.identityCheck({
    wanted: WANTED,
    domConversationId: OTHER,
    pageUrl: url(WANTED),
    webviewUrl: url(WANTED),
  })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'dom-mismatch')
})

test('identity: page URL different from webview URL blocks', () => {
  const result = core.identityCheck({
    wanted: WANTED,
    domConversationId: WANTED,
    pageUrl: url(OTHER),
    webviewUrl: url(WANTED),
  })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'page-url')
})

test('identity: webview URL not pointing at the target blocks', () => {
  const result = core.identityCheck({
    wanted: WANTED,
    domConversationId: WANTED,
    pageUrl: url(WANTED),
    webviewUrl: url(OTHER),
  })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'webview-url')
})

// ---------- 3. identity changed after baseline must block before insert ----------

test('preInsertGate: baseline ok but page navigated away -> blocked', () => {
  const baseline = { domConversationId: WANTED, pageUrl: url(WANTED), webviewUrl: url(WANTED) }
  const current = { domConversationId: WANTED, pageUrl: url(OTHER), webviewUrl: url(WANTED) }
  const gate = core.preInsertGate({ wanted: WANTED, baseline, current })
  assert.equal(gate.ok, false)
  assert.equal(gate.status, 'CONVERSATION_MISMATCH')
  assert.equal(gate.reason, 'page-changed')
})

test('preInsertGate: unchanged identity -> ok', () => {
  const baseline = { domConversationId: WANTED, pageUrl: url(WANTED), webviewUrl: url(WANTED) }
  const gate = core.preInsertGate({ wanted: WANTED, baseline, current: { ...baseline } })
  assert.equal(gate.ok, true)
})

// ---------- 4. user draft must never be overwritten ----------

test('draftGuard: non-empty composer -> COMPOSER_NOT_EMPTY', () => {
  const guard = core.draftGuard({ composerText: '我还没发出去的草稿', composerTextLength: 12 })
  assert.equal(guard.ok, false)
  assert.equal(guard.status, 'COMPOSER_NOT_EMPTY')
  assert.equal(guard.length, 12)
})

test('draftGuard: empty composer -> ok', () => {
  const guard = core.draftGuard({ composerText: '', composerTextLength: 0 })
  assert.equal(guard.ok, true)
})

// ---------- 5 + 7. user message attribution must be exact and unambiguous ----------

test('matchUserMessage: two messages sharing a prefix -> none, never fuzzy match', () => {
  const result = core.matchUserMessage({
    text: '【DSH V5 发送测试】请只回复：收到',
    candidates: [
      { index: 2, turnIndex: 2, text: '【DSH V5 发送测试】请只回复：收到 谢谢' },
      { index: 3, turnIndex: 3, text: '【DSH V5 发送测试】请只回复：收到吧' },
    ],
  })
  assert.equal(result.status, 'none')
})

test('matchUserMessage: one exact plus one prefix-relative -> exact wins', () => {
  const result = core.matchUserMessage({
    text: '【DSH V5 发送测试】请只回复：收到',
    candidates: [
      { index: 2, turnIndex: 2, text: '【DSH V5 发送测试】请只回复：收到' },
      { index: 3, turnIndex: 3, text: '【DSH V5 发送测试】请只回复：收到 谢谢' },
    ],
  })
  assert.equal(result.status, 'ok')
  assert.equal(result.message.index, 2)
})

test('matchUserMessage: two identical messages -> ambiguous, never first-wins', () => {
  const result = core.matchUserMessage({
    text: '同一条消息',
    candidates: [
      { index: 4, turnIndex: 4, text: '同一条消息' },
      { index: 5, turnIndex: 5, text: '同一条消息' },
    ],
  })
  assert.equal(result.status, 'ambiguous')
  assert.equal(result.count, 2)
})

test('matchUserMessage: single exact match -> ok', () => {
  const result = core.matchUserMessage({
    text: '请只回复：收到',
    candidates: [{ index: 2, turnIndex: 2, text: ' 请只回复：收到 ' }],
  })
  assert.equal(result.status, 'ok')
  assert.equal(result.message.index, 2)
})

// ---------- 6. assistant attribution: same turn only, no cross-turn fallback ----------

test('pickReplyForRequest: turn key present but no same-turn reply -> none', () => {
  const result = core.pickReplyForRequest({
    assistants: [
      { id: 'a-old', turnIndex: 1, turnKey: 't1', index: 0, final: true },
      { id: 'a-other-turn', turnIndex: 3, turnKey: 't3', index: 1, final: true },
    ],
    baselineIds: ['a-old'],
    userTurnKey: 't2',
    userIndex: 1,
  })
  assert.equal(result.status, 'none')
})

test('pickReplyForRequest: missing turn key -> no-turn-key, never document order', () => {
  const result = core.pickReplyForRequest({
    assistants: [{ id: 'a-new', turnIndex: null, index: 5, final: true }],
    baselineIds: [],
    userTurnKey: null,
    userIndex: 1,
  })
  assert.equal(result.status, 'no-turn-key')
})

test('pickReplyForRequest: exactly one same-turn reply -> ok', () => {
  const result = core.pickReplyForRequest({
    assistants: [{ id: 'a-new', turnIndex: 2, turnKey: 't2', index: 3, final: true }],
    baselineIds: [],
    userTurnKey: 't2',
    userIndex: 1,
  })
  assert.equal(result.status, 'ok')
  assert.equal(result.node.id, 'a-new')
})

// ---------- 8. epoch isolation ----------

test('epochAllows: old epoch after reload does not match', () => {
  assert.equal(core.epochAllows({ startedEpoch: 3, currentEpoch: 3 }), true)
  assert.equal(core.epochAllows({ startedEpoch: 3, currentEpoch: 4 }), false)
})

// ---------- 9. timeout is not cancellation and must not be resent ----------

test('sendTimeoutOutcome: send-timeout is SEND_OUTCOME_UNKNOWN and not resent', () => {
  const outcome = core.sendTimeoutOutcome()
  assert.equal(outcome.status, 'SEND_OUTCOME_UNKNOWN')
  assert.equal(outcome.resend, false)
})

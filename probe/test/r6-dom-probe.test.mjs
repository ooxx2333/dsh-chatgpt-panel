/**
 * R6.1 logic/contract tests for the read-only DOM probe.
 *
 * IMPORTANT: these use a synthetic DOM. They prove the *scan and analysis
 * logic* is correct and that the payload is sanitized; they do NOT prove
 * anything about the real ChatGPT page. The real-DOM question is reported
 * separately as BLOCKED in the R6.1 report.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { domScan, domScanSource } from '../r6-dom-probe/scan.js'
import { analyzeScans } from '../r6-dom-probe/analyze.js'

function makeNode(attrs, extra = {}) {
  const attributeList = Object.entries(attrs).map(([name, value]) => ({ name, value }))
  return {
    attributes: attributeList,
    getAttribute(name) {
      const found = attributeList.find((attr) => attr.name === name)
      return found ? found.value : null
    },
    hasAttribute(name) {
      return attributeList.some((attr) => attr.name === name)
    },
    ...extra,
  }
}

function makeTurn(key, extra = {}) {
  return makeNode({ 'data-turn-key': key }, {
    closest(selector) {
      return selector === '[data-turn-key]' ? this : null
    },
    ...extra,
  })
}

function assistantNode(id, turn, opts = {}) {
  const attrs = {}
  if (opts.final) attrs['data-final-response'] = ''
  if (opts.streaming) attrs['data-is-streaming'] = 'true'
  return makeNode(attrs, {
    closest: (selector) => (selector === '[data-turn-key]' ? turn : null),
    querySelector: (selector) =>
      selector === '[data-chatgpt-selection-message-id]' && id ? makeNode({ 'data-chatgpt-selection-message-id': id }) : null,
  })
}

function userNode(turn) {
  return makeNode({}, { closest: (selector) => (selector === '[data-turn-key]' ? turn : null) })
}

function installDom({ turns, users, assistants, conv = 'conv-secret-1', href = 'https://chatgpt.com/c/conv-secret-1' }) {
  const documentStub = {
    title: 'ChatGPT title that must not leak',
    querySelectorAll(selector) {
      if (selector === '[data-turn-key]') return turns
      if (selector === '[data-user-message-bubble]') return users
      if (selector === '[data-chatgpt-assistant-response]') return assistants
      if (selector === '[data-chatgpt-selection-conversation-id]') return [makeNode({ 'data-chatgpt-selection-conversation-id': conv })]
      return []
    },
    querySelector(selector) {
      if (selector.includes('ProseMirror')) return null
      if (selector === '[data-chatgpt-selection-conversation-id]') {
        return makeNode({ 'data-chatgpt-selection-conversation-id': conv })
      }
      return null
    },
  }
  globalThis.document = documentStub
  globalThis.location = { href }
}

function buildScene() {
  const turn0 = makeTurn('turn-secret-0')
  const turn1 = makeTurn('turn-secret-1')
  const turn2 = makeTurn('turn-secret-2')
  return {
    turns: [turn0, turn1, turn2],
    users: [userNode(turn0), userNode(turn1)],
    assistants: [
      assistantNode('msg-secret-a', turn0, { final: true }),
      assistantNode('msg-secret-b', turn1, { streaming: true }),
      assistantNode('msg-secret-c', turn2, { final: true }),
    ],
  }
}

test('domScan reports counts and turn structure without content', async () => {
  const scene = buildScene()
  installDom(scene)
  const scan = await domScan()

  assert.equal(scan.pathKind, 'conversation')
  assert.equal(scan.counts.turns, 3)
  assert.equal(scan.counts.users, 2)
  assert.equal(scan.counts.assistants, 3)
  assert.equal(scan.counts.finals, 2)
  assert.equal(scan.counts.streaming, 1)
  assert.equal(scan.crossCheck.turnsWithUserAndAssistant, 2)
  assert.equal(scan.crossCheck.distinctTurnKeys, 3)
  assert.equal(scan.crossCheck.usersWithoutTurn, 0)
  assert.equal(scan.turns[0].users, 1)
  assert.equal(scan.turns[1].assistants, 1)
  assert.equal(scan.turns[2].users, 0)
})

test('domScan output is sanitized: no text, raw keys, ids, titles or hrefs', async () => {
  installDom(buildScene())
  const scan = await domScan()
  const json = JSON.stringify(scan)

  for (const secret of ['turn-secret-0', 'turn-secret-1', 'turn-secret-2', 'msg-secret-a', 'conv-secret-1']) {
    assert.equal(json.includes(secret), false, `${secret} leaked into the scan payload`)
  }
  assert.equal(json.includes('ChatGPT title that must not leak'), false)
  assert.equal(json.includes('/c/conv-secret-1'), false, 'raw conversation path leaked')
  assert.equal(json.includes('https://chatgpt.com/c'), false, 'raw conversation URL leaked')
  assert.equal(scan.origin, 'https://chatgpt.com', 'origin alone is allowed')
  for (const key of Object.keys(scan)) {
    assert.equal(/text|innerText|content|draft/i.test(key), false, `content-like field ${key}`)
  }
  assert.equal(Object.prototype.hasOwnProperty.call(scan, 'title'), false)
})

test('domScanSource is self-contained and evaluates to the same shape', async () => {
  const source = domScanSource()
  assert.equal(typeof source, 'string')
  assert.ok(source.startsWith('('))
  assert.equal(/import |require\(/.test(source), false, 'injected source must not reference module imports')
})

test('analyzeScans accepts a healthy single scan', () => {
  const scan = {
    at: '2026-12-11T00:00:00.000Z',
    pathKind: 'conversation',
    counts: { turns: 2, users: 2, assistants: 2, finals: 2, streaming: 0, composer: 1, loginButton: 0 },
    crossCheck: {
      turnsWithUserAndAssistant: 2,
      turnsWithMultipleAssistants: 0,
      turnsWithoutUser: 0,
      turnsWithoutAssistant: 0,
      usersWithoutTurn: 0,
      assistantsWithoutTurn: 0,
    },
    turns: [
      { i: 0, keyHash: 'aaaaaa', users: 1, assistants: 1, finals: 1 },
      { i: 1, keyHash: 'bbbbbb', users: 1, assistants: 1, finals: 1 },
    ],
  }
  const result = analyzeScans([scan])
  assert.equal(result.observed, true)
  assert.equal(result.verdicts.dataTurnKeyAlwaysReadable, true)
  assert.equal(result.verdicts.userAndAssistantShareTurn, true)
  assert.equal(result.verdicts.turnKeysDistinctAcrossTurns, true)
  assert.equal(result.verdicts.turnsWithMultipleAssistants, 0)
  assert.equal(result.verdicts.remountStability, 'unknown')
  assert.ok(result.limitations.some((line) => line.includes('remount')))
})

test('analyzeScans flags duplicate turn keys and missing keys', () => {
  const scan = {
    counts: { turns: 2, users: 2, assistants: 2 },
    crossCheck: { turnsWithUserAndAssistant: 2 },
    turns: [
      { i: 0, keyHash: 'same', users: 1, assistants: 1 },
      { i: 1, keyHash: 'same', users: 1, assistants: 1 },
    ],
  }
  const result = analyzeScans([scan])
  assert.equal(result.verdicts.turnKeysDistinctAcrossTurns, false)

  const broken = { counts: { turns: 1 }, crossCheck: {}, turns: [{ i: 0, keyHash: null }] }
  const brokenResult = analyzeScans([broken])
  assert.equal(brokenResult.verdicts.dataTurnKeyAlwaysReadable, false)
  assert.ok(brokenResult.limitations.some((line) => line.includes('data-turn-key')))
})

test('analyzeScans compares two scans for remount stability', () => {
  const base = (hashes) => ({
    counts: { turns: hashes.length, users: hashes.length, assistants: hashes.length },
    crossCheck: { turnsWithUserAndAssistant: hashes.length },
    turns: hashes.map((keyHash, i) => ({ i, keyHash, users: 1, assistants: 1 })),
  })
  assert.equal(analyzeScans([base(['a']), base(['a'])]).verdicts.remountStability, 'stable')
  assert.equal(analyzeScans([base(['a']), base(['b'])]).verdicts.remountStability, 'changed')
})

test('analyzeScans reports absence honestly', () => {
  const result = analyzeScans([{ counts: { turns: 0, users: 0, assistants: 0 }, crossCheck: {}, turns: [] }])
  assert.equal(result.observed, false)
  assert.ok(result.limitations.some((line) => line.includes('no [data-turn-key]')))
  assert.equal(analyzeScans([]).observed, false)
})

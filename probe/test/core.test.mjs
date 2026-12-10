// Contracts for the pure decision helpers used by probe/client.js.
//
// The client bundle is a plain browser script, so it cannot be imported by an
// ESM test. Instead we run it in a vm with a stub `window.__ModuleLoader__`,
// capture the factory, and call it — the helpers under `__core` are the same
// functions the live probe uses.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const clientSource = readFileSync(join(here, '..', 'client.js'), 'utf8')

function loadModule() {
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
  return captured.factory()
}

function loadCore() {
  const mod = loadModule()
  assert.ok(mod.__core, 'client bundle must expose __core for tests')
  return mod.__core
}

const core = loadCore()

const tab = (url, extra = {}) => ({ url, readyState: 'complete', connected: true, ...extra })

// ---------- tab resolver ----------

test('resolver: no tabs -> none', () => {
  // Cross-realm objects from vm cannot be deep-compared with deepEqual.
  const result = core.resolveTarget([])
  assert.equal(result.status, 'none')
  assert.equal(result.candidates.length, 0)
})

test('resolver: only non-ChatGPT tabs -> none', () => {
  const result = core.resolveTarget([tab('https://example.com/'), tab('https://github.com/')])
  assert.equal(result.status, 'none')
})

test('resolver: one ChatGPT tab -> ok', () => {
  const result = core.resolveTarget([tab('https://chatgpt.com/c/abc')])
  assert.equal(result.status, 'ok')
  assert.equal(result.target.url, 'https://chatgpt.com/c/abc')
})

test('resolver: two ordinary ChatGPT tabs -> AMBIGUOUS_TAB, never first-wins', () => {
  const result = core.resolveTarget([
    tab('https://chatgpt.com/c/aaa'),
    tab('https://chatgpt.com/c/bbb'),
  ])
  assert.equal(result.status, 'ambiguous')
  assert.deepEqual([...result.candidates].sort(), [
    'https://chatgpt.com/c/aaa',
    'https://chatgpt.com/c/bbb',
  ])
})

test('resolver: ordinary conversation + custom GPT -> ambiguous', () => {
  const result = core.resolveTarget([
    tab('https://chatgpt.com/c/aaa'),
    tab('https://chatgpt.com/g/g-p-1234567890abcdef/c/bbb'),
  ])
  assert.equal(result.status, 'ambiguous')
  assert.equal(result.candidates.length, 2)
})

test('resolver: matchUrl disambiguates, ignoring query/hash', () => {
  const result = core.resolveTarget(
    [tab('https://chatgpt.com/c/aaa?model=auto'), tab('https://chatgpt.com/c/bbb')],
    { matchUrl: 'https://chatgpt.com/c/bbb#latest' },
  )
  assert.equal(result.status, 'ok')
  assert.equal(result.target.url, 'https://chatgpt.com/c/bbb')
})

test('resolver: matchUrl that matches nothing -> none, candidates listed', () => {
  const result = core.resolveTarget([tab('https://chatgpt.com/c/aaa')], {
    matchUrl: 'https://chatgpt.com/c/zzz',
  })
  assert.equal(result.status, 'none')
  assert.equal(result.candidates.length, 1)
  assert.equal(result.candidates[0], 'https://chatgpt.com/c/aaa')
})

test('resolver: page still loading -> not-ready when readyState required', () => {
  const result = core.resolveTarget([tab('https://chatgpt.com/c/aaa', { readyState: 'loading' })], {
    requireReady: true,
  })
  assert.equal(result.status, 'not-ready')
  assert.equal(result.readyState, 'loading')
})

test('resolver: destroyed target -> disconnected', () => {
  const result = core.resolveTarget([tab('https://chatgpt.com/c/aaa', { connected: false })])
  assert.equal(result.status, 'disconnected')
})

// ---------- page state classifier ----------

test('classify: composer and no login button -> logged in', () => {
  const verdict = core.classifyPage({
    composerCount: 1, loginButtonCount: 0, stopButtonCount: 0, assistantStreamingCount: 0, cfSignal: null,
  })
  assert.equal(verdict.loggedIn, true)
  assert.equal(verdict.cf, null)
  assert.equal(verdict.generating, false)
})

test('classify: login button wins over composer', () => {
  const verdict = core.classifyPage({
    composerCount: 1, loginButtonCount: 2, stopButtonCount: 0, assistantStreamingCount: 0, cfSignal: null,
  })
  assert.equal(verdict.loggedIn, false)
})

test('classify: Cloudflare challenge is reported as evidence', () => {
  const verdict = core.classifyPage({
    composerCount: 0, loginButtonCount: 0, stopButtonCount: 0, assistantStreamingCount: 0,
    cfSignal: 'text:请验证您是真人',
  })
  assert.equal(verdict.cf, 'text:请验证您是真人')
  assert.equal(verdict.loggedIn, null)
  assert.equal(verdict.generating, null)
  assert.ok(verdict.evidence.some((line) => line.includes('请验证您是真人')))
})

test('classify: stop button -> generating', () => {
  const verdict = core.classifyPage({
    composerCount: 1, loginButtonCount: 0, stopButtonCount: 1, assistantStreamingCount: 0, cfSignal: null,
  })
  assert.equal(verdict.generating, true)
})

test('classify: streaming marker -> generating', () => {
  const verdict = core.classifyPage({
    composerCount: 1, loginButtonCount: 0, stopButtonCount: 0, assistantStreamingCount: 1, cfSignal: null,
  })
  assert.equal(verdict.generating, true)
})

// ---------- completed-reply picker ----------

test('pick: no assistant messages -> not ok', () => {
  const pick = core.pickCompletedAssistant([{ role: 'user', textLength: 5 }], false)
  assert.equal(pick.ok, false)
  assert.equal(pick.reason, 'no-assistant-message')
})

test('pick: last assistant still streaming -> not ok', () => {
  const pick = core.pickCompletedAssistant(
    [{ role: 'assistant', textLength: 10, streaming: true }],
    false,
  )
  assert.equal(pick.reason, 'last-assistant-still-streaming')
})

test('pick: page reports generating -> uncertain, not ok', () => {
  const pick = core.pickCompletedAssistant([{ role: 'assistant', textLength: 10, streaming: false }], true)
  assert.equal(pick.reason, 'page-reports-generating')
})

test('pick: empty last assistant -> not ok', () => {
  const pick = core.pickCompletedAssistant([{ role: 'assistant', textLength: 0, streaming: false }], false)
  assert.equal(pick.reason, 'last-assistant-empty')
})

test('pick: last assistant without data-final-response -> not ok', () => {
  const pick = core.pickCompletedAssistant(
    [{ role: 'assistant', textLength: 10, streaming: false, final: false }],
    false,
  )
  assert.equal(pick.reason, 'last-assistant-not-final')
})

test('pick: user message is never returned as the reply', () => {
  const pick = core.pickCompletedAssistant(
    [{ role: 'user', textLength: 99 }, { role: 'assistant', textLength: 42, streaming: false }],
    false,
  )
  assert.equal(pick.ok, true)
  assert.equal(pick.message.textLength, 42)
})

// ---------- markdown serializer (synthetic DOM) ----------

function el(tag, { children = [], text = '', className = '' } = {}) {
  const node = {
    tagName: tag,
    children,
    className,
    textContent: text + children.map((child) => child.textContent).join(''),
    querySelector(selector) {
      return descendants(node).find((candidate) => matches(candidate, selector)) ?? null
    },
    querySelectorAll(selector) {
      return descendants(node).filter((candidate) => matches(candidate, selector))
    },
  }
  return node
}

function descendants(node) {
  const out = []
  for (const child of node.children) {
    out.push(child, ...descendants(child))
  }
  return out
}

function matches(node, selector) {
  const parts = selector.split(',').map((part) => part.trim())
  return parts.some((part) => {
    if (part.startsWith('[class*=')) return (node.className || '').includes('language-')
    return (node.tagName || '').toUpperCase() === part.toUpperCase()
  })
}

test('markdown: headings, paragraphs, fenced code with language, table', () => {
  const code = el('CODE', { text: 'const a = 1\nconst b = 2', className: 'language-js' })
  const pre = el('PRE', { children: [code] })
  const header = el('TR', { children: [el('TH', { text: 'Name' }), el('TH', { text: 'Value' })] })
  const row = el('TR', { children: [el('TD', { text: 'a' }), el('TD', { text: '1' })] })
  const table = el('TABLE', { children: [header, row] })
  const root = el('DIV', {
    className: 'markdown prose',
    children: [el('H2', { text: 'Result' }), el('P', { text: 'Hello world.' }), pre, table],
  })

  const markdown = core.markdownOf(
    { children: [root] },
    [{ lang: 'js', text: 'const a = 1\nconst b = 2' }],
  )

  assert.match(markdown, /^## Result/m)
  assert.match(markdown, /Hello world\./)
  assert.match(markdown, /```js\nconst a = 1\nconst b = 2\n```/)
  assert.match(markdown, /\| Name \| Value \|/)
  assert.match(markdown, /\| --- \| --- \|/)
  assert.match(markdown, /\| a \| 1 \|/)
})

test('markdown: list items become bullets', () => {
  const root = el('DIV', {
    children: [el('UL', { children: [el('LI', { text: 'one' }), el('LI', { text: 'two' })] })],
  })
  const markdown = core.markdownOf({ children: [root] })
  assert.match(markdown, /^- one$/m)
  assert.match(markdown, /^- two$/m)
})

test('markdown: inline emphasis, inline code and links are kept', () => {
  const paragraph = el('P', {
    children: [
      el('STRONG', { text: 'bold' }),
      el('SPAN', { text: ' plain ' }),
      el('CODE', { text: 'x = 1' }),
      el('A', { text: 'link' }),
    ],
  })
  const markdown = core.markdownOf({ children: [paragraph] })
  assert.match(markdown, /\*\*bold\*\*/)
  assert.match(markdown, /`x = 1`/)
  assert.match(markdown, /\[link\]\(\)/)
})

test('plainFromMarkdown: markup is stripped before containment check', () => {
  const plain = core.plainFromMarkdown([
    '## 标题',
    '',
    '**加粗** 与 `代码` 与 [链接](https://example.com)',
    '',
    '- 列表项',
    '',
    '| 项目 | 结果 |',
    '| --- | --- |',
    '| A | 通过 |',
    '',
    '```js',
    'const a = 1',
    '```',
  ].join('\n'))
  assert.ok(plain.includes('标题'))
  assert.ok(plain.includes('加粗 与 代码 与 链接'))
  assert.ok(plain.includes('列表项'))
  assert.ok(plain.includes('A') && plain.includes('通过'))
  assert.ok(!plain.includes('---'))
  assert.ok(!plain.includes('```'))
})

test('normalizeForCompare: markup and whitespace are dropped, content kept', () => {
  const left = core.normalizeForCompare('**Hi** `x` | a |\n\n```js\nlet y = 1\n```')
  const right = core.normalizeForCompare('Hi x a')
  assert.equal(left, right)
})

test('every executeJavaScript template literal in client.js parses as a script', () => {
  const pattern = /executeJavaScript\(`([\s\S]*?)`\)/g
  let match
  let count = 0
  while ((match = pattern.exec(clientSource)) !== null) {
    count += 1
    const evaluated = new Function(`return \`${match[1]}\``)()
    new vm.Script(`(function () {\n${evaluated}\n})`)
  }
  assert.ok(count >= 3, `expected at least 3 injected scripts, found ${count}`)
})

// ---------- V5: conversation id from URL ----------

test('conversationIdFromUrl: plain chat, custom GPT chat, decoder pages', () => {
  const id = '69c3d93e-8e4a-4c5f-9a2b-123456789abc'
  assert.equal(core.conversationIdFromUrl(`https://chatgpt.com/c/${id}`), id)
  assert.equal(core.conversationIdFromUrl(`https://chatgpt.com/c/${id}?model=auto`), id)
  assert.equal(core.conversationIdFromUrl(`https://chatgpt.com/g/g-p-abc123/c/${id}`), id)
  assert.equal(core.conversationIdFromUrl('https://chatgpt.com/g/g-p-abc123'), null)
  assert.equal(core.conversationIdFromUrl('https://chatgpt.com/'), null)
  assert.equal(core.conversationIdFromUrl(`https://example.com/c/${id}`), null)
  assert.equal(core.conversationIdFromUrl('not a url'), null)
  assert.equal(core.conversationIdFromUrl(`https://chatgpt.com/c/${id}/`), null, 'trailing slash is not the live shape')
})

// ---------- V5: reply attribution ----------

const reply = (id, turnIndex, index, extra = {}) => ({
  id,
  turnIndex,
  index,
  final: false,
  streaming: false,
  textLength: 10,
  ...extra,
})

test('pickReplyForRequest: only a fresh reply in the same turn is attributed', () => {
  const baselineIds = ['old-1', 'old-2']
  const assistants = [
    reply('old-1', 0, 0, { final: true, turnKey: 't0' }),
    reply('old-2', 1, 1, { final: true, turnKey: 't1' }),
    reply('new-1', 2, 2, { turnKey: 't2' }),
  ]
  const picked = core.pickReplyForRequest({ assistants, baselineIds, userTurnKey: 't2' })
  assert.equal(picked.status, 'ok')
  assert.equal(picked.node.id, 'new-1')
  assert.equal(picked.basis, 'turn-key')
})

test('pickReplyForRequest: history is never reused, even if it is the only reply', () => {
  const baselineIds = ['old-1']
  const assistants = [reply('old-1', 1, 0, { final: true, turnKey: 't1' })]
  const picked = core.pickReplyForRequest({ assistants, baselineIds, userTurnKey: 't1' })
  assert.equal(picked.status, 'none')
})

test('pickReplyForRequest: a reply that sits before the new user message is ignored', () => {
  const baselineIds = []
  const assistants = [reply('early', 1, 0, { turnKey: 't1' }), reply('late', 2, 1, { turnKey: 't2' })]
  const picked = core.pickReplyForRequest({ assistants, baselineIds, userTurnKey: 't2' })
  assert.equal(picked.status, 'ok')
  assert.equal(picked.node.id, 'late')
})

test('pickReplyForRequest: two fresh candidates -> ambiguous, never first-wins', () => {
  const picked = core.pickReplyForRequest({
    assistants: [reply('a', 2, 0, { turnKey: 't2' }), reply('b', 2, 1, { turnKey: 't2' })],
    baselineIds: [],
    userTurnKey: 't2',
  })
  assert.equal(picked.status, 'ambiguous')
  assert.deepEqual(picked.ids, ['a', 'b'])
})

test('pickReplyForRequest: nodes without ids cannot be attributed', () => {
  const picked = core.pickReplyForRequest({
    assistants: [{ id: null, turnKey: 't2', index: 0, textLength: 5 }],
    baselineIds: [],
    userTurnKey: 't2',
  })
  assert.equal(picked.status, 'none')
})

test('pickReplyForRequest: without a turn key -> no-turn-key, no index fallback', () => {
  // V5.2-G3.6.6 T7.1-R5.1: document order and array index are not identity.
  // The old `turnIndex` fallback is deleted, so an unkeyed request stops.
  const assistants = [reply('before', null, 0), reply('after', null, 3)]
  const picked = core.pickReplyForRequest({ assistants, baselineIds: [], userTurnKey: null })
  assert.equal(picked.status, 'no-turn-key')
  const indexed = core.pickReplyForRequest({ assistants, baselineIds: [], userTurnIndex: 2 })
  assert.equal(indexed.status, 'no-turn-key')
})

// ---------- V5: completion verdicts ----------

test('completionOf: page-final answer is completed', () => {
  const verdict = core.completionOf({ node: reply('x', 1, 0, { final: true }), previousLength: 10, stablePolls: 0, stopPresent: false })
  assert.equal(verdict.status, 'completed')
  assert.equal(verdict.basis, 'data-final-response')
})

test('completionOf: stop button or streaming marker keeps it generating', () => {
  assert.equal(core.completionOf({ node: reply('x', 1, 0), previousLength: 10, stablePolls: 9, stopPresent: true }).status, 'generating')
  assert.equal(core.completionOf({ node: reply('x', 1, 0, { streaming: true }), previousLength: 10, stablePolls: 9, stopPresent: false }).status, 'generating')
})

test('completionOf: quiet text without a final marker is only stabilized-uncertain', () => {
  const quiet = reply('x', 1, 0, { textLength: 42 })
  const verdict = core.completionOf({ node: quiet, previousLength: 42, stablePolls: 3, stopPresent: false })
  assert.equal(verdict.status, 'stabilized-uncertain')

  const growing = reply('x', 1, 0, { textLength: 42 })
  const stillGrowing = core.completionOf({ node: growing, previousLength: 30, stablePolls: 0, stopPresent: false })
  assert.equal(stillGrowing.status, 'generating')

  const notLongEnough = core.completionOf({ node: quiet, previousLength: 42, stablePolls: 2, stopPresent: false })
  assert.equal(notLongEnough.status, 'generating')
})

test('completionOf: no node means no reply yet', () => {
  assert.equal(core.completionOf({ node: null }).status, 'no-reply')
})

// ---------- V5: duplicate reads ----------

test('dedupeOf: new / same request / duplicate of another request', () => {
  const seen = new Map()
  assert.equal(core.dedupeOf(seen, 'req-1', 'msg-1').status, 'new')
  seen.set('msg-1', 'req-1')
  assert.equal(core.dedupeOf(seen, 'req-1', 'msg-1').status, 'same-request')
  const duplicate = core.dedupeOf(seen, 'req-2', 'msg-1')
  assert.equal(duplicate.status, 'duplicate-of-other-request')
  assert.equal(duplicate.previous, 'req-1')
  assert.equal(core.dedupeOf(seen, 'req-2', null).status, 'no-id')
})

// ---------- V5: injected guest functions stay self-contained ----------

test('guest functions used by V5 stringify into parseable scripts', () => {
  const mod = (() => {
    let captured = null
    const sandbox = {
      window: { __ModuleLoader__: { load(config) { captured = config } } },
      document: { querySelectorAll: () => [], querySelector: () => null, createElement: () => ({}) },
      location: { href: 'http://127.0.0.1:0/' },
      fetch: async () => ({ status: 200 }),
      setTimeout,
      setInterval,
      console,
      URL,
    }
    sandbox.globalThis = sandbox
    vm.runInNewContext(clientSource, sandbox, { filename: 'probe/client.js' })
    return captured.factory()
  })()

  for (const name of ['guestPing', 'guestSnapshot', 'guestPageState', 'guestSend', 'guestSubmit', 'guestExtractById']) {
    const fn = mod.__v5[name]
    assert.equal(typeof fn, 'function', name + ' must be exported on __v5')
    const code = '(' + fn.toString() + ')(' + JSON.stringify({ text: 'a\nb', id: 'x' }) + ')'
    new vm.Script(code)
  }
})

test('client BUILD matches package.json version (Host only serves a matching ?build=)', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const recorded = clientSource.match(/const BUILD = '([^']+)'/)
  assert.ok(recorded, 'BUILD constant must exist in client.js')
  assert.equal(recorded[1], pkg.version)
})

// ---------- guest lane: bounded calls ----------

test('guest lane: a wedged webview rejects with a bounded, non-sensitive timeout', async () => {
  const mod = loadModule()
  const element = {
    getURL: () => 'https://chatgpt.com/c/6f7-secret-conversation-path?token=abc',
    executeJavaScript: () => new Promise(() => {}),
  }
  const started = Date.now()
  await assert.rejects(
    () => mod.__v5.callInGuest(element, function guestPing() {}, null, 40),
    (error) => {
      assert.match(error.message, /GUEST_CALL_TIMEOUT/)
      assert.match(error.message, /host=chatgpt\.com/)
      assert.match(error.message, /stage=guestPing/)
      assert.match(error.message, /timeoutMs=40/)
      assert.equal(error.type, 'GUEST_CALL_TIMEOUT')
      assert.ok(!error.message.includes('secret-conversation-path'), 'timeout must not leak the conversation URL')
      assert.ok(!error.message.includes('token=abc'), 'timeout must not leak query parameters')
      return true
    },
  )
  assert.ok(Date.now() - started < 2000, 'the call must settle at the bounded timeout')
})

test('guest lane: a responsive webview resolves normally', async () => {
  const mod = loadModule()
  const element = {
    getURL: () => 'https://chatgpt.com/c/abc',
    executeJavaScript: async (code) => (code.includes('guestPing') ? 2 : 0),
  }
  assert.equal(await mod.__v5.callInGuest(element, function guestPing() {}), 2)
})


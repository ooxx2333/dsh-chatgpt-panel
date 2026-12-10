// Client half of the read-only bridge probe.
//
// Stages (each reports to the local Host route; nothing is changed in the page —
// no typing, no clicking, no sending, no navigation):
//   V1  find the sidebar <webview>
//   V2  executeJavaScript('1+1')
//   V3  read page state (URL / title / conversation id / ready / login /
//       Cloudflare / generating) with an explicit evidence list per verdict
//   V4  extract the last *completed* assistant message as Markdown
//   R   tab resolver matrix over every open webview (recognition only, no switch)
//
// The pure decision helpers are exported on `__core` so the Node tests can run
// the same code without a browser (see test/core.test.mjs).
//
// ChatGpt DOM notes (2026 desktop build): there is no `#prompt-textarea` and no
// `[data-message-author-role]`. The transcript is:
//   [data-turn-key]                         one per turn
//     h4[data-conversation-role="user"]     role header (sr-only)
//     [data-user-message-bubble]            user bubble
//     [data-chatgpt-assistant-response]     assistant answer container
//         [data-final-response]             present when that answer is final
//         [data-response-body="<messageId>"]
//           [data-chatgpt-selection-message-id="<messageId>"]
//           [data-markdown-text-style="assistant-message"]   rendered markdown
//             [data-markdown-table] / [data-code-block] / h1..h6 / ul / ol
window.__ModuleLoader__.load({
  id: '@local/dsh-chatgpt-bridge-probe',
  factory() {
    const ROUTE = '/plugins/dsh-chatgpt-bridge-probe/report'
    const SEL = 'webview[data-sidebar-browser-frame]'
    const WAIT_MS = 90_000
    const CHATGPT_HOST = 'chatgpt.com'
    let started = false
    // Re-installing the bundle creates a *second* instance of this module in the
    // same renderer; the old one keeps polling and would race for commands. Every
    // instance claims the global token and older instances stop their lane.
    const TOKEN = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
    function isActive() {
      try {
        return window.__chatgptBridgeActive === TOKEN
      } catch {
        return true
      }
    }

    // ---------- pure helpers (no DOM, no fetch) ----------

    function hostOf(url) {
      try {
        return new URL(url).hostname.toLowerCase()
      } catch {
        return ''
      }
    }

    function pathKey(url) {
      try {
        const parsed = new URL(url)
        return parsed.origin + parsed.pathname
      } catch {
        return url
      }
    }

    function resolveTarget(tabs, options = {}) {
      const requireReady = options.requireReady === true
      const candidates = tabs.filter((tab) => hostOf(tab.url) === CHATGPT_HOST)
      if (candidates.length === 0) return { status: 'none', candidates: [] }

      if (options.matchUrl) {
        const wanted = pathKey(options.matchUrl)
        const exact = candidates.filter((tab) => pathKey(tab.url) === wanted)
        if (exact.length === 0) {
          return { status: 'none', candidates: candidates.map((tab) => tab.url) }
        }
        if (exact.length > 1) {
          return { status: 'ambiguous', candidates: exact.map((tab) => tab.url) }
        }
        return finish(exact[0])
      }

      if (candidates.length > 1) {
        return { status: 'ambiguous', candidates: candidates.map((tab) => tab.url) }
      }
      return finish(candidates[0])

      function finish(tab) {
        if (tab.connected === false) return { status: 'disconnected', candidates: [tab.url] }
        if (requireReady && tab.readyState && tab.readyState !== 'complete') {
          return { status: 'not-ready', candidates: [tab.url], readyState: tab.readyState }
        }
        return { status: 'ok', target: tab }
      }
    }

    function classifyPage(signals) {
      const evidence = []
      let loggedIn = null
      if (signals.composerCount > 0 && signals.loginButtonCount === 0) {
        loggedIn = true
        evidence.push('composer-present(' + signals.composerCount + ') && login-button-absent')
      } else if (signals.loginButtonCount > 0) {
        loggedIn = false
        evidence.push('login-button-present(' + signals.loginButtonCount + ')')
      } else {
        loggedIn = null
        evidence.push('neither-composer-nor-login-button')
      }

      const cf = signals.cfSignal !== null && signals.cfSignal !== undefined
      if (cf) evidence.push('cf-signal:' + signals.cfSignal)

      let generating = null
      if (signals.stopButtonCount > 0) {
        generating = true
        evidence.push('stop-button-present(' + signals.stopButtonCount + ')')
      } else if (signals.assistantStreamingCount > 0) {
        generating = true
        evidence.push('assistant-marked-streaming(' + signals.assistantStreamingCount + ')')
      } else if (
        signals.assistantCount > 0 &&
        signals.finalResponseCount < signals.assistantCount
      ) {
        // An assistant container without [data-final-response] is an in-flight
        // or intermediate answer.
        generating = null
        evidence.push(
          'unfinished-assistant(' + (signals.assistantCount - signals.finalResponseCount) + ')',
        )
      } else if (signals.composerCount > 0) {
        generating = false
        evidence.push('no-stop-button && no-streaming-marker && all-assistant-final')
      } else {
        generating = null
        evidence.push('cannot-tell(no-composer)')
      }

      return {
        loggedIn,
        cf: cf ? signals.cfSignal : null,
        generating,
        evidence,
      }
    }

    function pickCompletedAssistant(messages, generating) {
      const assistants = messages.filter((message) => message.role === 'assistant')
      if (assistants.length === 0) return { ok: false, reason: 'no-assistant-message' }
      const last = assistants[assistants.length - 1]
      if (last.streaming === true) return { ok: false, reason: 'last-assistant-still-streaming' }
      if (last.final === false) return { ok: false, reason: 'last-assistant-not-final' }
      if (generating === true) return { ok: false, reason: 'page-reports-generating' }
      if (last.textLength === 0) return { ok: false, reason: 'last-assistant-empty' }
      return { ok: true, message: last }
    }

    // Inline serialization: keeps emphasis, inline code and links.
    function inlineOf(node) {
      const childNodes = node.childNodes ? Array.from(node.childNodes) : Array.from(node.children ?? [])
      if (childNodes.length === 0) return node.textContent ?? ''
      let out = ''
      for (const child of childNodes) {
        if (!child || child.nodeType === 3) {
          out += child?.textContent ?? ''
          continue
        }
        if (child.nodeType && child.nodeType !== 1) {
          out += child.textContent ?? ''
          continue
        }
        const tag = (child.tagName ?? '').toUpperCase()
        if (tag === 'STRONG' || tag === 'B') out += '**' + inlineOf(child).trim() + '**'
        else if (tag === 'EM' || tag === 'I') out += '*' + inlineOf(child).trim() + '*'
        else if (tag === 'CODE') out += '`' + (child.textContent ?? '').trim() + '`'
        else if (tag === 'A') out += '[' + inlineOf(child).trim() + '](' + (child.getAttribute?.('href') ?? '') + ')'
        else if (tag === 'BR') out += '\n'
        else out += inlineOf(child)
      }
      return out
    }

    // Markdown serializer over a DOM subtree. Deliberately small: headings,
    // paragraphs, lists, code fences (with language), tables, quotes, rules.
    // `codeBlocks` carries the code text captured inside the page, because a
    // detached fragment's innerText is empty and ChatGPT renders code as one
    // <span> per line (textContent would merge the lines).
    function markdownOf(node, codeBlocks) {
      if (!node) return ''
      const out = []
      const lines = []
      let codeIndex = 0

      function codeLanguage(pre) {
        const holder =
          pre.querySelector('[data-language]') ??
          pre.querySelector('code') ??
          pre.querySelector('[class*="language-"]') ??
          pre
        const declared = holder.getAttribute?.('data-language')
        if (declared) return declared
        const cls = holder.className ?? ''
        const match = /language-([\w+#.-]+)/.exec(cls)
        return match ? match[1] : ''
      }

      function ensureBlank() {
        if (lines.length > 0 && lines[lines.length - 1] !== '') lines.push('')
      }

      function walk(element) {
        const tag = (element.tagName ?? '').toUpperCase()
        if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'BUTTON' || tag === 'SVG') return
        const isCodeBlock = element.getAttribute?.('data-code-block') !== null && element.getAttribute?.('data-code-block') !== undefined
        if (isCodeBlock || tag === 'PRE') {
          ensureBlank()
          const block = codeBlocks && codeBlocks[codeIndex++]
          const lang = block && block.lang ? block.lang : codeLanguage(element)
          const raw = block ? block.text : (element.querySelector('code') ?? element).textContent ?? ''
          const body = raw.replace(/\n+$/, '')
          lines.push('```' + lang)
          for (const line of body.split('\n')) lines.push(line)
          lines.push('```')
          lines.push('')
          return
        }
        if (tag === 'TABLE') {
          ensureBlank()
          const rows = Array.from(element.querySelectorAll('tr'))
          rows.forEach((row, index) => {
            const cells = Array.from(row.querySelectorAll('th,td')).map((cell) =>
              inlineOf(cell).replace(/\s+/g, ' ').trim(),
            )
            lines.push('| ' + cells.join(' | ') + ' |')
            if (index === 0) lines.push('| ' + cells.map(() => '---').join(' | ') + ' |')
          })
          if (rows.length > 0) lines.push('')
          return
        }
        if (/^H[1-6]$/.test(tag)) {
          ensureBlank()
          lines.push('#'.repeat(Number(tag[1])) + ' ' + inlineOf(element).replace(/\s+/g, ' ').trim())
          lines.push('')
          return
        }
        if (tag === 'LI') {
          const nested = element.querySelector('ul, ol')
          const own = nested ? Array.from(element.childNodes) : []
          const text = own.length > 0
            ? own.filter((child) => child !== nested).map((child) => inlineOf(child)).join('')
            : inlineOf(element)
          lines.push('- ' + text.replace(/\s+/g, ' ').trim())
          if (nested) for (const child of Array.from(nested.children ?? [])) walk(child)
          return
        }
        if (tag === 'BLOCKQUOTE') {
          lines.push('> ' + inlineOf(element).replace(/\s+/g, ' ').trim())
          lines.push('')
          return
        }
        if (tag === 'HR') {
          lines.push('---')
          lines.push('')
          return
        }
        if (tag === 'P') {
          const inline = inlineOf(element).replace(/\s+/g, ' ').trim()
          if (inline) lines.push(inline)
          lines.push('')
          return
        }
        if (tag === 'DIV') {
          // Wrapper divs must be descended into, or the whole message collapses
          // into one paragraph.
          const hasBlocks = element.querySelector('p, pre, table, ul, ol, h1, h2, h3, h4, h5, h6, blockquote, hr')
          if (hasBlocks) {
            for (const child of Array.from(element.children ?? [])) walk(child)
          } else {
            const inline = inlineOf(element).replace(/\s+/g, ' ').trim()
            if (inline) lines.push(inline)
            lines.push('')
          }
          return
        }
        for (const child of Array.from(element.children ?? [])) walk(child)
      }

      for (const child of Array.from(node.children ?? [])) walk(child)

      for (const line of lines) {
        if (line === '' && (out.length === 0 || out[out.length - 1] === '')) continue
        out.push(line)
      }
      return out.join('\n').trim()
    }

    function normalizeForCompare(text) {
      return (text ?? '')
        .replace(/```[\s\S]*?```/g, ' ')
        .replace(/\|/g, ' ')
        .replace(/[#>*`_\-[\]]/g, ' ')
        .replace(/\s+/g, '')
    }

    function plainFromMarkdown(markdown) {
      const lines = []
      for (const raw of String(markdown ?? '').split('\n')) {
        let line = raw.trim()
        if (line.startsWith('```')) continue
        if (/^\|?\s*:?-{3,}/.test(line)) continue
        line = line
          .replace(/^#{1,6}\s+/, '')
          .replace(/^[-*+]\s+/, '')
          .replace(/^\d+\.\s+/, '')
          .replace(/^>\s?/, '')
          .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
          .replace(/\*\*|__|`/g, '')
          .replace(/\|/g, ' ')
        if (line) lines.push(line)
      }
      return lines.join('\n')
    }

    // ---------- V5 pure helpers ----------

    // Conversation id straight from the URL. Both plain chats (/c/<uuid>) and
    // custom-GPT chats (/g/<gpt>/c/<uuid>) carry one; a GPT landing page
    // (/g/<gpt>) carries none.
    function conversationIdFromUrl(url) {
      let parsed
      try {
        parsed = new URL(url)
      } catch {
        return null
      }
      if (parsed.hostname.toLowerCase() !== CHATGPT_HOST) return null
      const plain = /^\/c\/([0-9a-zA-Z-]{8,})$/.exec(parsed.pathname)
      if (plain) return plain[1]
      const custom = /^\/g\/[^/]+\/c\/([0-9a-zA-Z-]{8,})$/.exec(parsed.pathname)
      if (custom) return custom[1]
      return null
    }

    // Associate one request with exactly one assistant reply.
    //
    // Input nodes carry: id (data-chatgpt-selection-message-id), final,
    // streaming, index (document order among assistant containers), and
    // turnIndex (index of the enclosing [data-turn-key]). A reply belongs to the
    // request only when it is (a) absent from the baseline (history must never
    // be reused) and (b) in the same turn as the user message this request just
    // sent. If nothing qualifies we say so; if more than one qualifies we refuse
    // instead of guessing.
    // Identity is a three-way agreement: the tab we picked, the page's own URL,
    // and the page's DOM marker. Missing evidence is *not* agreement.
    function identityCheck({ wanted, domConversationId, pageUrl, webviewUrl }) {
      if (!/^[0-9a-zA-Z-]{8,64}$/.test(String(wanted ?? ''))) return { ok: false, status: 'INVALID_TARGET' }
      if (conversationIdFromUrl(webviewUrl) !== wanted) {
        return { ok: false, status: 'CONVERSATION_MISMATCH', reason: 'webview-url' }
      }
      if (!domConversationId) return { ok: false, status: 'CONVERSATION_MISMATCH', reason: 'missing-dom' }
      if (domConversationId !== wanted) {
        return { ok: false, status: 'CONVERSATION_MISMATCH', reason: 'dom-mismatch' }
      }
      if (conversationIdFromUrl(pageUrl) !== wanted) {
        return { ok: false, status: 'CONVERSATION_MISMATCH', reason: 'page-url' }
      }
      return { ok: true }
    }

    function pageKey(value) {
      try {
        const parsed = new URL(String(value))
        return parsed.origin + parsed.pathname + parsed.search
      } catch {
        return String(value ?? '')
      }
    }

    // Checked immediately before the first keystroke: the page may have
    // navigated while we were waiting, so the baseline snapshot alone is stale.
    function preInsertGate({ wanted, baseline, current }) {
      if (!baseline || !current) {
        return { ok: false, status: 'CONVERSATION_MISMATCH', reason: 'missing-baseline' }
      }
      if (pageKey(baseline.pageUrl) !== pageKey(current.pageUrl)) {
        return { ok: false, status: 'CONVERSATION_MISMATCH', reason: 'page-changed' }
      }
      return identityCheck({
        wanted,
        domConversationId: current.domConversationId,
        pageUrl: current.pageUrl,
        webviewUrl: current.webviewUrl,
      })
    }

    // We never take the composer away from the user: a non-empty draft blocks
    // the send outright instead of being backed up and restored.
    function draftGuard({ composerText, composerTextLength }) {
      const length = Number(composerTextLength) || String(composerText ?? '').length
      if (length > 0) return { ok: false, status: 'COMPOSER_NOT_EMPTY', length }
      return { ok: true }
    }

    // Attribution is exact: the whole normalised text must match one candidate.
    // Prefix matching and first-wins are both forbidden.
    function matchUserMessage({ text, candidates }) {
      const needle = normalizeForCompare(text)
      const exact = (candidates ?? []).filter((node) => normalizeForCompare(node && node.text) === needle)
      if (exact.length === 0) return { status: 'none' }
      if (exact.length > 1) {
        return { status: 'ambiguous', count: exact.length, indexes: exact.map((node) => node.index) }
      }
      return { status: 'ok', message: exact[0] }
    }

    // Same-turn only. There is deliberately no document-order fallback: if the
    // page cannot tell us which turn a reply belongs to, we do not claim it.
    // R5: when the page exposes a turn key, prefer the attribute VALUE; the
    // turn index stays as a compatibility fallback only.
    function pickReplyForRequest({ assistants, baselineIds, claimedIds, userTurnIndex, userTurnKey }) {
      const known = new Set(baselineIds ?? [])
      const claimed = new Set(claimedIds ?? [])
      const fresh = (assistants ?? []).filter((node) => node && node.id && !known.has(node.id) && !claimed.has(node.id))
      if (typeof userTurnKey === 'string' && userTurnKey.length > 0) {
        const byKey = fresh.filter((node) => node.turnKey === userTurnKey)
        if (byKey.length === 0) return { status: 'none' }
        if (byKey.length > 1) return { status: 'ambiguous', ids: byKey.map((node) => node.id) }
        return { status: 'ok', node: byKey[0], basis: 'turn-key' }
      }
      if (userTurnIndex === null || userTurnIndex === undefined) return { status: 'no-turn-key' }
      const sameTurn = fresh.filter((node) => node.turnIndex === userTurnIndex)
      if (sameTurn.length === 0) return { status: 'none' }
      if (sameTurn.length > 1) return { status: 'ambiguous', ids: sameTurn.map((node) => node.id) }
      return { status: 'ok', node: sameTurn[0], basis: 'turn-index' }
    }

    function epochAllows({ startedEpoch, currentEpoch }) {
      return startedEpoch !== null && startedEpoch !== undefined && startedEpoch === currentEpoch
    }

    function sendTimeoutOutcome() {
      return { status: 'SEND_OUTCOME_UNKNOWN', resend: false }
    }

    // Completion is only `completed` when the page itself marks the answer
    // final. Text going quiet is *not* proof: it yields `stabilized-uncertain`
    // and the caller must not treat it as completed.
    function completionOf({ node, previousLength, stablePolls, stopPresent }) {
      if (!node) return { status: 'no-reply' }
      if (node.final === true) return { status: 'completed', basis: 'data-final-response' }
      if (stopPresent === true) return { status: 'generating', basis: 'stop-button-present' }
      if (node.streaming === true) return { status: 'generating', basis: 'data-is-streaming' }
      if (node.textLength > 0 && node.textLength === previousLength && stablePolls >= 3) {
        return { status: 'stabilized-uncertain', basis: 'text-stable-' + stablePolls + '-polls' }
      }
      return { status: 'generating', basis: 'no-final-marker' }
    }

    function dedupeOf(seen, requestId, assistantMessageId) {
      if (!assistantMessageId) return { status: 'no-id' }
      const previous = seen && typeof seen.get === 'function' ? seen.get(assistantMessageId) : undefined
      if (previous === undefined) return { status: 'new' }
      if (previous === requestId) return { status: 'same-request' }
      return { status: 'duplicate-of-other-request', previous }
    }

    // Line-level check that nothing the page shows is missing from the Markdown.
    function compareOf(markdown, innerText) {
      const compact = (value) => String(value ?? '').replace(/\s+/g, '')
      const markdownCompact = compact(plainFromMarkdown(markdown))
      const visibleLines = String(innerText ?? '')
        .split('\n')
        .map((line) => line.trim().replace(/^\d+[.)]\s*/, '').replace(/^[•·]\s*/, ''))
        .filter((line) => line.length >= 2)
      const missing = visibleLines.filter((line) => !markdownCompact.includes(compact(line)))
      return {
        visibleLines: visibleLines.length,
        missingLines: missing.length,
        missingSample: missing.slice(0, 5),
      }
    }

    const core = {
      hostOf,
      pathKey,
      resolveTarget,
      classifyPage,
      pickCompletedAssistant,
      inlineOf,
      markdownOf,
      normalizeForCompare,
      plainFromMarkdown,
      compareOf,
      conversationIdFromUrl,
      identityCheck,
      preInsertGate,
      draftGuard,
      matchUserMessage,
      epochAllows,
      sendTimeoutOutcome,
      pickReplyForRequest,
      completionOf,
      dedupeOf,
      clearsIdentity,
      finishAccepted,
    }

    // ---------- browser side ----------

    function send(payload) {
      const body = JSON.stringify({ at: new Date().toISOString(), href: location.href, ...payload })
      return fetch(ROUTE, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      })
        .then((res) => res.status)
        .catch((error) => 'post-failed: ' + String(error?.message ?? error))
    }

    function describe(element) {
      const info = { tag: element.tagName, attrs: {}, connected: element.isConnected !== false }
      for (const attr of element.attributes) {
        info.attrs[attr.name] = attr.value.length > 300 ? attr.value.slice(0, 300) + '...' : attr.value
      }
      try {
        info.url = typeof element.getURL === 'function' ? element.getURL() : ''
      } catch (error) {
        info.urlError = String(error?.message ?? error)
      }
      return info
    }

    async function probeState(element) {
      return element.executeJavaScript(`(() => {
        const q = (sel) => document.querySelectorAll(sel).length;
        const title = document.title || '';
        const bodyText = ((document.body && document.body.innerText) || '').slice(0, 6000);
        const cfTexts = ['\\u8bf7\\u9a8c\\u8bc1\\u60a8\\u662f\\u771f\\u4eba', 'Just a moment', 'Verifying you are human', 'Checking your browser'];
        const cfHit = cfTexts.find((t) => bodyText.includes(t) || title.includes(t)) || null;
        const sel = Array.from(document.querySelectorAll('[data-chatgpt-selection-conversation-id]'));
        const convId = sel.length > 0 ? sel[0].getAttribute('data-chatgpt-selection-conversation-id') : null;
        return {
          readyState: document.readyState,
          title,
          url: location.href,
          composerCount: q('div.ProseMirror[contenteditable="true"], div[contenteditable="true"][role="textbox"], #prompt-textarea, textarea[data-id], textarea'),
          loginButtonCount: Array.from(document.querySelectorAll('button, a')).filter((el) => /^(log in|log in or sign up|sign up|\\u767b\\u5f55|\\u767b\\u5f55\\/\\u6ce8\\u518c)$/i.test(((el.innerText || '').trim()))).length,
          stopButtonCount: q('[data-testid="stop-button"], button[aria-label*="Stop"], button[aria-label*="\\u505c\\u6b62"]'),
          assistantCount: q('[data-chatgpt-assistant-response]'),
          finalResponseCount: q('[data-final-response]'),
          assistantStreamingCount: q('[data-chatgpt-assistant-response][data-is-streaming="true"]'),
          cfSignal: cfHit ? ('text:' + cfHit) : null,
          conversationId: convId,
          conversationLink: (location.pathname || ''),
        };
      })()`)
    }

    async function probeMessages(element) {
      return element.executeJavaScript(`(() => {
        const assistants = Array.from(document.querySelectorAll('[data-chatgpt-assistant-response]')).map((node) => {
          const idNode = node.querySelector('[data-chatgpt-selection-message-id]');
          const body = node.querySelector('[data-markdown-text-style="assistant-message"]') || node;
          return {
            role: 'assistant',
            id: idNode ? idNode.getAttribute('data-chatgpt-selection-message-id') : null,
            textLength: (body.innerText || '').length,
            final: node.hasAttribute('data-final-response'),
            streaming: node.getAttribute('data-is-streaming') === 'true',
          };
        });
        const users = Array.from(document.querySelectorAll('[data-user-message-bubble]')).map((node) => ({
          role: 'user',
          id: null,
          textLength: (node.innerText || '').length,
          final: true,
          streaming: false,
        }));
        return { messages: [...users, ...assistants], assistantCount: assistants.length, userCount: users.length };
      })()`)
    }

    async function run() {
      if (started) return
      started = true

      const before = document.querySelectorAll('webview').length
      await send({ phase: 'client-loaded', webviewCount: before, readyState: document.readyState })

      const began = Date.now()
      let element = document.querySelector(SEL)
      while (!element && Date.now() - began < WAIT_MS) {
        await new Promise((resolve) => setTimeout(resolve, 500))
        element = document.querySelector(SEL)
      }
      if (!element) {
        await send({ phase: 'V1', ok: false, reason: 'no-webview-after-wait', webviewCount: before })
        return
      }

      const all = Array.from(document.querySelectorAll('webview'))
      const tabs = all.map((node) => {
        const info = describe(node)
        return { name: info.attrs.name || '', url: info.url || info.attrs.src || '', connected: info.connected, readyState: null }
      })

      await send({ phase: 'V1', ok: true, waitedMs: Date.now() - began, webviewCount: all.length, target: describe(element), webviews: tabs })

      let v2
      try {
        const value = await element.executeJavaScript('1+1')
        v2 = { ok: value === 2, value, type: typeof value }
      } catch (error) {
        v2 = { ok: false, error: String(error?.stack ?? error) }
      }
      await send({ phase: 'V2', ...v2 })

      // ---------- R: resolver matrix over the live tabs (no switching) ----------
      const resolver = {
        matrix: [
          { name: 'single', input: tabs.slice(0, 1) },
          { name: 'two', input: tabs },
          { name: 'none', input: [] },
          { name: 'non-chatgpt-only', input: [{ url: 'https://example.com/', readyState: 'complete', connected: true }] },
          { name: 'not-ready', input: [{ url: 'https://chatgpt.com/c/x', readyState: 'loading', connected: true }] },
          { name: 'destroyed', input: [{ url: 'https://chatgpt.com/c/x', readyState: 'complete', connected: false }] },
        ].map(({ name, input }) => ({ name, result: core.resolveTarget(input, { requireReady: true }) })),
        live: tabs.length > 0 ? core.resolveTarget(tabs, { requireReady: true }) : { status: 'none' },
      }
      await send({ phase: 'R', ...resolver })

      // ---------- evidence collection ----------
      // The resolver stays strict (two ChatGPT tabs -> AMBIGUOUS_TAB, no
      // first-wins). Evidence is collected from every candidate tab, each read
      // is labelled with its own URL, and nothing is switched or clicked.
      const resolved = core.resolveTarget(tabs, { requireReady: true })
      const evidence = []
      if (resolved.status === 'ok') {
        const index = tabs.findIndex((tab) => tab.url === resolved.target.url)
        evidence.push({ element: all[index], tab: tabs[index] })
      } else if (resolved.status === 'ambiguous') {
        for (const url of resolved.candidates ?? []) {
          const index = tabs.findIndex((tab) => tab.url === url)
          if (index >= 0 && all[index]) evidence.push({ element: all[index], tab: tabs[index] })
        }
      }
      await send({
        phase: 'select',
        resolverStatus: resolved.status,
        evidenceTargets: evidence.map(({ tab }) => tab.url),
        note: evidence.length > 1
          ? 'AMBIGUOUS_TAB is the API verdict; evidence below is per-tab and read-only'
          : 'single evidence target',
      })

      for (const { element: targetElement, tab } of evidence.slice(0, 2)) {
        const url = tab.url
        let state
        try {
          state = await probeState(targetElement)
        } catch (error) {
          await send({ phase: 'V3', ok: false, targetUrl: url, reason: 'executeJavaScript-failed', error: String(error?.stack ?? error) })
          continue
        }
        const verdict = core.classifyPage(state)
        await send({
          phase: 'V3',
          ok: true,
          targetUrl: url,
          page: {
            url: state.url,
            title: state.title,
            path: state.conversationLink,
            readyState: state.readyState,
            conversationId: state.conversationId,
            composerCount: state.composerCount,
            assistantCount: state.assistantCount,
            finalResponseCount: state.finalResponseCount,
            stopButtonCount: state.stopButtonCount,
            assistantStreamingCount: state.assistantStreamingCount,
            cfSignal: state.cfSignal,
          },
          verdict,
        })

        // ---------- V4: last completed assistant message ----------
        let payload
        try {
          payload = await probeMessages(targetElement)
        } catch (error) {
          await send({ phase: 'V4', ok: false, targetUrl: url, reason: 'read-failed', error: String(error?.stack ?? error) })
          continue
        }

        const pick = core.pickCompletedAssistant(payload.messages, verdict.generating)
        if (!pick.ok) {
          await send({
            phase: 'V4', ok: false, targetUrl: url, reason: pick.reason,
            assistantCount: payload.assistantCount,
          })
          continue
        }

        let extracted
        try {
          extracted = await targetElement.executeJavaScript(`(() => {
            try {
            const responses = Array.from(document.querySelectorAll('[data-chatgpt-assistant-response]'));
            const node = responses[responses.length - 1];
            if (!node) return null;
            const body = node.querySelector('[data-markdown-text-style="assistant-message"]') || node;
            const idNode = node.querySelector('[data-chatgpt-selection-message-id]');
            const codeNodes = body.querySelectorAll('[data-code-block]').length > 0
              ? Array.from(body.querySelectorAll('[data-code-block]'))
              : Array.from(body.querySelectorAll('pre'));
            const codeBlocks = codeNodes.map((pre) => {
              const langNode = pre.querySelector('[data-language]');
              const codeEl = pre.querySelector('pre code') || pre.querySelector('pre') || pre.querySelector('code');
              const declared = (langNode && langNode.getAttribute('data-language'))
                || pre.getAttribute('data-language')
                || (codeEl && /language-([\w+#-]+)/.exec(codeEl.className || '')?.[1])
                || '';
              const text = ((codeEl || pre).innerText || '');
              const headerLine = ((pre.innerText || '').split('\\n')[0] || '').trim();
              const firstCodeLine = (text.split('\\n')[0] || '').trim();
              const labelLike = /^[A-Za-z][A-Za-z0-9+#.\s-]{0,19}$/.test(headerLine) && headerLine !== firstCodeLine;
              return {
                lang: declared || (labelLike ? headerLine.toLowerCase() : ''),
                text,
              };
            });
            return {
              id: idNode ? idNode.getAttribute('data-chatgpt-selection-message-id') : null,
              final: node.hasAttribute('data-final-response'),
              innerText: body.innerText || '',
              html: body.innerHTML || '',
              codeBlocks,
            };
            } catch (error) {
              return { __error: String((error && (error.stack || error.message)) || error) };
            }
          })()`)
        } catch (error) {
          await send({ phase: 'V4', ok: false, targetUrl: url, reason: 'extract-failed', error: String(error?.stack ?? error) })
          continue
        }
        if (!extracted) {
          await send({ phase: 'V4', ok: false, targetUrl: url, reason: 'no-assistant-node' })
          continue
        }
        if (extracted.__error) {
          await send({ phase: 'V4', ok: false, targetUrl: url, reason: 'extract-error', error: extracted.__error })
          continue
        }

        const markdown = core.markdownOf(parseHtml(extracted.html), extracted.codeBlocks)
        await send({
          phase: 'V4',
          ok: markdown.length > 0,
          targetUrl: url,
          messageId: extracted.id,
          final: extracted.final,
          readAt: new Date().toISOString(),
          textLength: extracted.innerText.length,
          markdownLength: markdown.length,
          codeBlockCount: extracted.codeBlocks.length,
          compare: core.compareOf(markdown, extracted.innerText),
          markdown: markdown.slice(0, 20000),
          innerTextHead: extracted.innerText.slice(0, 1200),
        })
      }
    }

    // ---------- V5: controlled send + reply attribution ----------
    //
    // Everything below only runs when the Host route hands over a command that
    // names one conversationId. No command -> no page mutation.

    const V5_NEXT = '/plugins/dsh-chatgpt-bridge-probe/v5/next'
    // Must equal package.json version: the Host only hands commands to a client
    // whose ?build= matches, which keeps a stale re-installed instance from
    // consuming the queue. test/core.test.mjs asserts the two stay in sync.
    // Must equal package.json version: the Host only serves commands to a
    // client whose build matches the Host module it loaded (ESM cache keeps the
    // first-loaded Host in memory until the app restarts).
    // Every build tag is explicit: the host refuses V5 commands from a stale
    // client module (old instances keep polling after a reinstall).
    const BUILD = '0.6.7'
    const V5_RESULT = '/plugins/dsh-chatgpt-bridge-probe/v5/result'
    const V5_START = '/plugins/dsh-chatgpt-bridge-probe/v5/start'
    const V5_RENEW = '/plugins/dsh-chatgpt-bridge-probe/v5/renew'
    const V5_POLL_MS = 1500
    const v5Seen = new Map()
    let v5Busy = false
    let v5Timer = null

    // ---------- executor identity (V5.1.2, P1-1) ----------
    //
    // The client owns two opaque values:
    //   clientId  one per loaded module instance (a reload is a new executor);
    //   epoch     one per claim attempt; a later attempt never reuses it.
    // The Host binds (commandId, clientId, epoch) at claim time and every later
    // call must present exactly that triple. Once a claim is adopted the identity
    // is frozen: the run never rewrites it, so a stale continuation cannot report
    // against a newer command.
    const CLIENT_ID = `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
    // A hung Host must not wedge the client forever; 15 s is far above the
    // local-route latency and only bounds the identity calls. Tests override it
    // through window.__webcodeIdentityTimeoutMs so the timeout path is real.
    const IDENTITY_TIMEOUT_MS = Number(globalThis.__webcodeIdentityTimeoutMs) || 15_000
    let execSeq = 0
    let identity = null

    function nextEpoch() {
      execSeq += 1
      return `${CLIENT_ID}-e${execSeq}`
    }

    function adoptIdentity(command, epoch) {
      const claimed = command && command.claimedBy
      if (!claimed || claimed.clientId !== CLIENT_ID) return null
      if (String(claimed.epoch) !== String(epoch)) return null
      identity = Object.freeze({ commandId: String(command.id), clientId: CLIENT_ID, epoch: String(claimed.epoch) })
      return identity
    }

    function currentIdentity() {
      return identity
    }

    function clearIdentity(commandId) {
      // Only the identity that was actually retired is dropped; a late response
      // for an old command must not clear the claim a newer run adopted.
      if (identity && identity.commandId === String(commandId)) identity = null
    }

    function clearsIdentity(forIdentity, commandId) {
      if (!forIdentity) return false
      if (commandId === undefined || commandId === null) return false
      return forIdentity.commandId === String(commandId)
    }

    // V5.1.3: a result is "accepted" only when the Host explicitly says the
    // queue took the terminal state. HTTP 200 alone, or the outer `ok:true`,
    // is not enough: the Host answers a refused finish with 409 and
    // `accepted:false`, and an old Host's 200/ok:true carries `queue.ok:false`.
    function finishAccepted(out) {
      if (!out || out.status !== 200) return false
      const body = out.body
      if (!body || body.ok !== true || body.accepted !== true) return false
      return Boolean(body.queue && body.queue.ok === true)
    }

    async function identityPost(path, payload) {
      const controller = typeof AbortController === 'function' ? new AbortController() : null
      const timer = controller ? setTimeout(() => controller.abort(), IDENTITY_TIMEOUT_MS) : null
      try {
        const response = await fetch(path, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
          ...(controller ? { signal: controller.signal } : {}),
        })
        let body = null
        try {
          body = await response.json()
        } catch {
          body = null
        }
        return { status: response.status, body }
      } catch (error) {
        const aborted = controller && controller.signal.aborted
        return {
          status: 0,
          body: { ok: false, code: aborted ? 'TIMEOUT' : 'TRANSPORT_ERROR', accepted: false, queue: null, detail: String(error?.message ?? error) },
        }
      } finally {
        if (timer) clearTimeout(timer)
      }
    }

    async function claimNext() {
      const epoch = nextEpoch()
      try {
        const response = await fetch(
          V5_NEXT + '?build=' + BUILD + '&clientId=' + encodeURIComponent(CLIENT_ID) + '&epoch=' + encodeURIComponent(epoch),
          { headers: { 'cache-control': 'no-store' } },
        )
        const data = await response.json()
        if (data && data.buildMismatch) return { buildMismatch: data.buildMismatch }
        if (!data || !data.command) return { command: null, code: data?.code ?? null }
        const adopted = adoptIdentity(data.command, epoch)
        if (!adopted) return { command: null, code: 'IDENTITY_MISMATCH' }
        return { command: data.command, identity: adopted }
      } catch (error) {
        return { command: null, code: 'TRANSPORT_ERROR', detail: String(error?.message ?? error) }
      }
    }

    async function postStart() {
      if (!identity) return { status: 0, body: { ok: false, code: 'NO_IDENTITY' } }
      return identityPost(V5_START, { commandId: identity.commandId, clientId: identity.clientId, epoch: identity.epoch })
    }

    async function postRenew() {
      if (!identity) return { status: 0, body: { ok: false, code: 'NO_IDENTITY' } }
      return identityPost(V5_RENEW, { commandId: identity.commandId, clientId: identity.clientId, epoch: identity.epoch })
    }

    async function postFinish(payload) {
      if (!identity) return { status: 0, body: { ok: false, code: 'NO_IDENTITY' } }
      const mine = identity
      // V5.1.4: the executor identity comes last so a caller-supplied payload can
      // never overwrite commandId/clientId/epoch and post a result under someone
      // else's claim (the Host trusts the body's identity fields).
      const out = await identityPost(V5_RESULT, {
        ...payload,
        commandId: mine.commandId,
        requestId: mine.commandId,
        clientId: mine.clientId,
        epoch: mine.epoch,
      })
      // A terminal payload retires the claim only when the queue confirmed it;
      // a duplicate of the same terminal state also counts. Refusals, transport
      // errors and malformed responses keep the identity so nothing is silently
      // dropped and the next attempt is still attributable to this executor.
      const terminal = payload && (payload.status === 'completed' || payload.status === 'failed' || payload.status === 'timeout' || payload.status === 'outcome_unknown')
      if (terminal && finishAccepted(out) && clearsIdentity(mine, mine.commandId)) clearIdentity(mine.commandId)
      return { status: out.status, body: out.body, accepted: terminal ? finishAccepted(out) : false }
    }

    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

    // `fn` is stringified and executed inside the guest; it must be
    // self-contained (no closures over this bundle). A guest whose webContents
    // is detached or wedged never settles executeJavaScript, so every call is
    // bounded here: a timeout becomes a normal rejection the caller reports.
    // The rejection names the guest host, the call stage (fn.name) and the
    // elapsed time, and never carries cookies, tokens or the full conversation
    // URL.
    const GUEST_TIMEOUT_MS = 8000
    function callInGuest(element, fn, args, timeoutMs = GUEST_TIMEOUT_MS) {
      const code = '(' + fn.toString() + ')(' + JSON.stringify(args ?? null) + ')'
      const stage = fn.name || 'anonymous'
      const startedAt = Date.now()
      let host = 'unknown'
      try {
        const url = typeof element.getURL === 'function' ? element.getURL() : ''
        host = url ? new URL(url).hostname : 'unknown'
      } catch {
        host = 'unknown'
      }
      let timer = null
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
          const elapsedMs = Date.now() - startedAt
          const error = new Error(
            'GUEST_CALL_TIMEOUT host=' + host + ' stage=' + stage + ' elapsedMs=' + elapsedMs + ' timeoutMs=' + timeoutMs,
          )
          error.type = 'GUEST_CALL_TIMEOUT'
          error.host = host
          error.stage = stage
          error.elapsedMs = elapsedMs
          error.timeoutMs = timeoutMs
          reject(error)
        }, timeoutMs)
      })
      return Promise.race([element.executeJavaScript(code), timeout]).finally(() => clearTimeout(timer))
    }

    function guestPing() {
      return 1 + 1
    }

    function guestSnapshot() {
      const textOf = (node) => (node && (node.innerText || node.textContent || '')) || ''
      const turnNodes = Array.from(document.querySelectorAll('[data-turn-key]'))
      const turnIndexOf = (node) => {
        const turn = node.closest && node.closest('[data-turn-key]')
        return turn ? turnNodes.indexOf(turn) : null
      }
      // R5: the stable identity candidate is the attribute VALUE, not the index.
      const turnKeyOf = (node) => {
        const turn = node.closest && node.closest('[data-turn-key]')
        const value = turn ? turn.getAttribute('data-turn-key') : null
        return typeof value === 'string' && value.length > 0 ? value : null
      }
      const users = Array.from(document.querySelectorAll('[data-user-message-bubble]')).map((node, index) => ({
        index,
        turnIndex: turnIndexOf(node),
        turnKey: turnKeyOf(node),
        text: textOf(node).slice(0, 500),
        textLength: textOf(node).length,
        attrs: Array.from(node.attributes || []).map((attr) => [attr.name, String(attr.value || '').slice(0, 120)]),
      }))
      const assistants = Array.from(document.querySelectorAll('[data-chatgpt-assistant-response]')).map((node, index) => {
        const idNode = node.querySelector('[data-chatgpt-selection-message-id]')
        const body = node.querySelector('[data-markdown-text-style="assistant-message"]') || node
        return {
          index,
          turnIndex: turnIndexOf(node),
          turnKey: turnKeyOf(node),
          id: idNode ? idNode.getAttribute('data-chatgpt-selection-message-id') : null,
          final: node.hasAttribute('data-final-response'),
          streaming: node.getAttribute('data-is-streaming') === 'true',
          textLength: textOf(body).length,
          textTail: textOf(body).slice(-240),
        }
      })
      const composer = document.querySelector('div.ProseMirror[contenteditable="true"], div[contenteditable="true"][role="textbox"], #prompt-textarea, textarea[data-id], textarea')
      const conv = document.querySelector('[data-chatgpt-selection-conversation-id]')
      return {
        url: location.href,
        title: document.title,
        visibility: document.visibilityState,
        readyState: document.readyState,
        conversationId: conv ? conv.getAttribute('data-chatgpt-selection-conversation-id') : null,
        composerPresent: Boolean(composer),
        composerText: composer ? textOf(composer).slice(0, 4000) : '',
        composerTextLength: composer ? (textOf(composer).length || (composer.value || '').length) : 0,
        sendButtonCount: document.querySelectorAll('[data-testid="send-button"]').length,
        stopPresent: document.querySelectorAll('[data-testid="stop-button"], button[aria-label*="Stop"], button[aria-label*="停止"]').length > 0,
        userCount: users.length,
        assistantCount: assistants.length,
        users,
        assistants,
      }
    }

    // V5.2: a strictly read-only page state. It never touches the composer, the
    // draft, the messages or the network; it only reports which of the state
    // signals the page exposes right now.
    function guestPageState() {
      const idNode = document.querySelector('[data-chatgpt-selection-conversation-id]')
      const composer = document.querySelector('div.ProseMirror[contenteditable="true"], div[contenteditable="true"][role="textbox"], #prompt-textarea, textarea[data-id], textarea')
      const assistants = Array.from(document.querySelectorAll('[data-chatgpt-assistant-response]'))
      const title = document.title || ''
      return {
        url: location.href,
        title: title.slice(0, 200),
        readyState: document.readyState,
        visibility: document.visibilityState,
        conversationId: idNode ? idNode.getAttribute('data-chatgpt-selection-conversation-id') : null,
        composerPresent: Boolean(composer),
        stopPresent: document.querySelectorAll('[data-testid="stop-button"], button[aria-label*="Stop"], button[aria-label*="停止"]').length > 0,
        loginButtonPresent: Boolean(document.querySelector('[data-testid="login-button"], a[href*="/auth/login"]')),
        challengeTitle: /just a moment|verify you are human|请稍候|请验证/i.test(title),
        turnCount: document.querySelectorAll('[data-turn-key]').length,
        assistantCount: assistants.length,
        finalCount: assistants.filter((node) => node.hasAttribute('data-final-response')).length,
        streamingCount: assistants.filter((node) => node.getAttribute('data-is-streaming') === 'true').length,
      }
    }

    function guestSend(args) {
      try {
        const text = String(args.text || '')
        const composer = document.querySelector('div.ProseMirror[contenteditable="true"], div[contenteditable="true"][role="textbox"], #prompt-textarea, textarea[data-id], textarea')
        if (!composer) return { ok: false, reason: 'composer-missing' }
        const existing = composer.innerText || composer.value || ''
        // The composer belongs to the user. A draft here means "do not touch".
        if (existing.trim().length > 0) {
          return { ok: false, reason: 'composer-not-empty', composerTextLength: existing.length }
        }
        composer.focus()
        if (composer.tagName === 'TEXTAREA' || composer.tagName === 'INPUT') {
          const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(composer), 'value')
          if (descriptor && descriptor.set) descriptor.set.call(composer, text)
          else composer.value = text
          composer.dispatchEvent(new Event('input', { bubbles: true }))
        } else {
          const insertRange = document.createRange()
          insertRange.selectNodeContents(composer)
          const selection = window.getSelection()
          selection.removeAllRanges()
          selection.addRange(insertRange)
          document.execCommand('insertText', false, text)
        }
        const composerText = (composer.innerText || composer.value || '')
        return {
          ok: true,
          composerText,
          composerTextLength: composerText.length,
          sendButtonCount: document.querySelectorAll('[data-testid="send-button"]').length,
        }
      } catch (error) {
        return { ok: false, reason: 'exception', error: String((error && (error.stack || error.message)) || error) }
      }
    }

    // The composer's send button is rendered by React a tick after the text
    // lands, so insertion and submission are two separate guest calls.
    function guestSubmit() {
      try {
        const composer = document.querySelector('div.ProseMirror[contenteditable="true"], div[contenteditable="true"][role="textbox"], #prompt-textarea, textarea[data-id], textarea')
        const button = document.querySelector('[data-testid="send-button"]')
        if (button && button.disabled !== true) {
          button.click()
          return { clicked: true, method: 'button' }
        }
        if (composer) {
          composer.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }))
          return { clicked: true, method: 'enter', buttonPresent: Boolean(button) }
        }
        return { clicked: false, method: 'none', buttonPresent: Boolean(button) }
      } catch (error) {
        return { clicked: false, method: 'exception', error: String((error && (error.stack || error.message)) || error) }
      }
    }

    function guestExtractById(args) {
      try {
        const id = String(args.id || '')
        const idNode = Array.from(document.querySelectorAll('[data-chatgpt-selection-message-id]'))
          .find((node) => node.getAttribute('data-chatgpt-selection-message-id') === id)
        if (!idNode) return { error: 'message-id-not-found' }
        const node = idNode.closest('[data-chatgpt-assistant-response]')
        if (!node) return { error: 'assistant-container-not-found' }
        const body = node.querySelector('[data-markdown-text-style="assistant-message"]') || node
        const turn = node.closest('[data-turn-key]')
        const userNode = turn ? turn.querySelector('[data-user-message-bubble]') : null
        const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
        let userMessageId = null
        if (userNode) {
          for (const attr of Array.from(userNode.attributes || [])) {
            const value = String(attr.value || '').trim()
            if (uuid.test(value)) {
              userMessageId = value
              break
            }
          }
        }
        const codeNodes = body.querySelectorAll('[data-code-block]').length > 0
          ? Array.from(body.querySelectorAll('[data-code-block]'))
          : Array.from(body.querySelectorAll('pre'))
        const codeBlocks = codeNodes.map((pre) => {
          const langNode = pre.querySelector('[data-language]')
          const codeEl = pre.querySelector('pre code') || pre.querySelector('pre') || pre.querySelector('code')
          const declared = (langNode && langNode.getAttribute('data-language')) ||
            pre.getAttribute('data-language') ||
            (codeEl && /language-([\w+#-]+)/.exec(codeEl.className || '')?.[1]) ||
            ''
          const text = ((codeEl || pre).innerText || '')
          const headerLine = ((pre.innerText || '').split('\n')[0] || '').trim()
          const firstCodeLine = (text.split('\n')[0] || '').trim()
          const labelLike = /^[A-Za-z][A-Za-z0-9+#.\s-]{0,19}$/.test(headerLine) && headerLine !== firstCodeLine
          return { lang: declared || (labelLike ? headerLine.toLowerCase() : ''), text }
        })
        return {
          id,
          turnKey: turn ? turn.getAttribute('data-turn-key') : null,
          userMessageId,
          final: node.hasAttribute('data-final-response'),
          streaming: node.getAttribute('data-is-streaming') === 'true',
          url: location.href,
          innerText: body.innerText || '',
          html: body.innerHTML || '',
          codeBlocks,
        }
      } catch (error) {
        return { error: String((error && (error.stack || error.message)) || error) }
      }
    }

    async function collectTabs() {
      const nodes = Array.from(document.querySelectorAll('webview'))
      const tabs = []
      for (const element of nodes) {
        let url = ''
        try {
          url = typeof element.getURL === 'function' ? (element.getURL() || '') : (element.src || '')
        } catch {
          url = ''
        }
        const rect = typeof element.getBoundingClientRect === 'function' ? element.getBoundingClientRect() : null
        const hidden = !rect || rect.width === 0 || rect.height === 0
        tabs.push({
          element,
          url,
          host: hostOf(url),
          conversationId: conversationIdFromUrl(url),
          hidden,
          connected: element.isConnected !== false,
        })
      }
      return tabs
    }

    async function v5Report(command, payload) {
      return send({ phase: 'V5', build: BUILD, commandId: command.id, conversationId: command.conversationId, ...payload })
    }

    async function v5PostResult(command, payload) {
      // V5.1.2: the outbound report carries the frozen claim identity, never a
      // value re-read from the page or from a re-claimed command.
      // V5.1.3: postFinish owns the identity decision (acceptance only); this
      // wrapper must not re-clear on a looser condition.
      const out = await postFinish(payload)
      return out ? out.status : 0
    }

    async function runSnapshot(command) {
      const tabs = await collectTabs()
      const rows = []
      for (const tab of tabs) {
        let ping = null
        let error = null
        let host = null
        try {
          ping = await callInGuest(tab.element, guestPing)
        } catch (caught) {
          error = String(caught?.message ?? caught)
        }
        if (ping === 2) {
          try {
            const snapshot = await callInGuest(tab.element, guestSnapshot)
            host = {
              url: snapshot.url,
              conversationId: snapshot.conversationId,
              composerPresent: snapshot.composerPresent,
              stopPresent: snapshot.stopPresent,
              userCount: snapshot.userCount,
              assistantCount: snapshot.assistantCount,
              lastUsers: snapshot.users.slice(-2),
              lastAssistants: snapshot.assistants.slice(-2),
            }
          } catch (caught) {
            host = { error: String(caught?.message ?? caught) }
          }
        }
        rows.push({
          url: tab.url,
          conversationId: tab.conversationId,
          hidden: tab.hidden,
          connected: tab.connected,
          ping,
          error,
          host,
        })
      }
      await v5Report(command, {
        step: 'snapshot',
        doneAt: new Date().toISOString(),
        tabs: rows,
        hiddenPingOk: rows.filter((row) => row.hidden && row.ping === 2).length,
      })
    }

    async function runPageState(command) {
      const tabs = await collectTabs()
      const rows = []
      for (const tab of tabs) {
        let state = null
        let error = null
        try {
          state = await callInGuest(tab.element, guestPageState)
        } catch (caught) {
          error = String(caught?.message ?? caught)
        }
        rows.push({ url: tab.url, conversationId: tab.conversationId, hidden: tab.hidden, connected: tab.connected, state, error })
      }
      await v5Report(command, { step: 'page-state', doneAt: new Date().toISOString(), tabs: rows })
    }

    // R5: a reply id is claimed once, across commands. Re-reading the same
    // finished reply must never be reported as a new answer.
    const claimedReplies = new Set()

    async function runV5(command) {
      const t0 = Date.now()
      // A reload drops this module and creates a new instance with a higher
      // epoch. Any continuation that resumes after an await must re-check it,
      // otherwise an orphaned run could still report against a new request.
      const myEpoch = window.__chatgptBridgeEpoch
      const stale = () => !epochAllows({ startedEpoch: myEpoch, currentEpoch: window.__chatgptBridgeEpoch })
      const report = (payload) => v5Report(command, payload)
      try {
        // V5.1.2: the run cannot proceed unless the Host still recognises this
        // exact (commandId, clientId, epoch). Rejected before touching the page,
        // so a stale claimant never types into a conversation.
        const started = await postStart()
        if (!started.body?.ok && started.body?.code !== 'ALREADY_TERMINAL') {
          await report({ step: 'error', error: 'EXECUTOR_REJECTED', code: started.body?.code ?? null })
          return
        }
        if (stale()) return
        if (command.kind === 'page-state') {
          await runPageState(command)
          await v5PostResult(command, { status: 'completed', payload: { step: 'page-state' } })
          return
        }
        if (command.kind === 'snapshot') {
          // Every claim must converge to a terminal state: a snapshot that only
          // reported would stay claimed and lock the channel when its lease
          // expired.
          await runSnapshot(command)
          await v5PostResult(command, { status: 'completed', payload: { step: 'snapshot' } })
          return
        }
        await report({ step: 'start', textHead: String(command.text).slice(0, 60), timeoutMs: command.timeoutMs })

        const tabs = await collectTabs()
        const wanted = String(command.conversationId || '')
        const candidates = tabs.filter((tab) => tab.conversationId === wanted)
        if (candidates.length === 0) {
          await report({ step: 'error', error: 'TARGET_NOT_FOUND', wanted, knownTabs: tabs.map((tab) => ({ url: tab.url, conversationId: tab.conversationId })) })
          return
        }
        if (candidates.length > 1) {
          await report({ step: 'error', error: 'AMBIGUOUS_TAB', urls: candidates.map((tab) => tab.url) })
          return
        }
        const target = candidates[0]
        await report({ step: 'target', url: target.url, hidden: target.hidden })

        const baseline = await callInGuest(target.element, guestSnapshot)
        if (stale()) return
        const baselineIds = baseline.assistants.map((node) => node.id).filter(Boolean)
        await report({
          step: 'baseline',
          url: baseline.url,
          conversationId: baseline.conversationId,
          composerPresent: baseline.composerPresent,
          composerTextLength: baseline.composerTextLength,
          stopPresent: baseline.stopPresent,
          userCount: baseline.userCount,
          assistantCount: baseline.assistantCount,
          assistantIds: baselineIds,
          baselineAssistants: baseline.assistants.slice(-3),
        })
        const idCheck = identityCheck({
          wanted,
          domConversationId: baseline.conversationId,
          pageUrl: baseline.url,
          webviewUrl: target.url,
        })
        if (!idCheck.ok) {
          await report({
            step: 'error',
            error: idCheck.status,
            reason: idCheck.reason ?? null,
            stage: 'baseline',
            wanted,
            pageUrl: baseline.url,
            webviewUrl: target.url,
            domConversationId: baseline.conversationId,
          })
          return
        }
        const draft = draftGuard({ composerText: baseline.composerText, composerTextLength: baseline.composerTextLength })
        if (!draft.ok) {
          await report({ step: 'error', error: draft.status, stage: 'baseline', length: draft.length })
          return
        }

        // Re-confirm right before typing: the page may have navigated or
        // re-rendered while we were talking to it.
        const current = await callInGuest(target.element, guestSnapshot)
        if (stale()) return
        const gate = preInsertGate({
          wanted,
          baseline: { domConversationId: baseline.conversationId, pageUrl: baseline.url, webviewUrl: target.url },
          current: { domConversationId: current.conversationId, pageUrl: current.url, webviewUrl: target.url },
        })
        if (!gate.ok) {
          // Nothing was inserted: a definite failure, the lane stays usable.
          await v5PostResult(command, { status: 'failed', failureMode: 'definite', stage: 'pre-insert', error: gate.status, reason: gate.reason ?? null })
          await report({
            step: 'error',
            error: gate.status,
            reason: gate.reason ?? null,
            stage: 'pre-insert',
            pageUrl: current.url,
            domConversationId: current.conversationId,
          })
          return
        }
        if (current.composerTextLength > 0) {
          await v5PostResult(command, { status: 'failed', failureMode: 'definite', stage: 'pre-insert', error: 'COMPOSER_NOT_EMPTY' })
          await report({ step: 'error', error: 'COMPOSER_NOT_EMPTY', stage: 'pre-insert', length: current.composerTextLength })
          return
        }

        // V5.1.2: before mutating the page, prove the lease is still ours.
        const renewed = await postRenew()
        if (!renewed.body?.ok) {
          await v5PostResult(command, { status: 'failed', failureMode: 'definite', stage: 'pre-insert', error: 'EXECUTOR_REJECTED', code: renewed.body?.code ?? null })
          await report({ step: 'error', error: 'EXECUTOR_REJECTED', stage: 'pre-insert', code: renewed.body?.code ?? null })
          return
        }

        const sentAt = new Date().toISOString()
        let insertResult
        try {
          insertResult = await callInGuest(target.element, guestSend, { text: command.text })
        } catch (error) {
          const timedOut = error?.type === 'GUEST_CALL_TIMEOUT'
          // The insert call never reported back. Inserting without sending is
          // harmless, but a wedged guest may still be typing: unknown.
          const outcome = sendTimeoutOutcome()
          await v5PostResult(command, { status: outcome.status, stage: 'insert', resend: outcome.resend, detail: String(error?.message ?? error) })
          await report({ step: 'error', error: timedOut ? 'INSERT_TIMEOUT' : 'INSERT_FAILED', stage: 'insert', detail: String(error?.message ?? error) })
          return
        }
        if (stale()) return
        await report({ step: 'inserted', insertedAt: sentAt, insertResult })
        if (!insertResult || insertResult.ok !== true) {
          await v5PostResult(command, { status: 'failed', failureMode: 'definite', stage: 'insert', error: 'SEND_FAILED', reason: insertResult?.reason ?? null })
          await report({ step: 'error', error: 'SEND_FAILED', stage: 'insert', insertResult })
          return
        }
        if (normalizeForCompare(insertResult.composerText) !== normalizeForCompare(command.text)) {
          await report({
            step: 'error',
            error: 'SEND_FAILED',
            stage: 'insert-mismatch',
            composerTextLength: insertResult.composerTextLength,
            expectedLength: command.text.length,
          })
          return
        }
        await sleep(700)
        let submitResult
        try {
          submitResult = await callInGuest(target.element, guestSubmit)
        } catch (error) {
          // The message may or may not have left: never retry, report unknown.
          const outcome = sendTimeoutOutcome()
          const detail = String(error?.message ?? error)
          await v5PostResult(command, { status: outcome.status, stage: 'submit', detail, resend: outcome.resend })
          await report({ step: 'error', error: outcome.status, stage: 'submit', detail, resend: outcome.resend })
          return
        }
        if (stale()) return
        await report({ step: 'submitted', submittedAt: new Date().toISOString(), submitResult })
        if (!submitResult || submitResult.clicked !== true) {
          // The submit action itself did not happen: nothing was sent.
          await v5PostResult(command, { status: 'failed', failureMode: 'definite', stage: 'submit', error: 'SEND_FAILED' })
          await report({ step: 'error', error: 'SEND_FAILED', stage: 'submit', submitResult })
          return
        }
        await sleep(900)
        const afterSubmit = await callInGuest(target.element, guestSnapshot)
        if (afterSubmit.users.length <= baseline.userCount && afterSubmit.composerTextLength > 0) {
          // Submit ran but the page shows no new turn: the message may still
          // have been accepted behind a slow render. Treat as unknown.
          const outcome = sendTimeoutOutcome()
          await v5PostResult(command, { status: outcome.status, stage: 'not-accepted', resend: outcome.resend })
          await report({
            step: 'error',
            error: 'SEND_FAILED',
            stage: 'not-accepted',
            composerTextLength: afterSubmit.composerTextLength,
            composerTextHead: (afterSubmit.composerTextLength ? 'non-empty' : ''),
            userCount: afterSubmit.users.length,
            submitResult,
          })
          return
        }

        let userIndex = null
        let userTurnIndex = null
        let userTurnKey = null
        let candidateId = null
        let previousLength = -1
        let stablePolls = 0
        let sawGenerating = false
        let lastRenew = Date.now()
        const polls = []
        const deadline = Date.now() + (command.timeoutMs || 180_000)
        let outcome = null

        while (Date.now() < deadline) {
          await sleep(700)
          let snapshot
          try {
            snapshot = await callInGuest(target.element, guestSnapshot)
          } catch (error) {
            const detail = String(error?.message ?? error)
            if (error?.type === 'GUEST_CALL_TIMEOUT') {
              // Submit already happened; a lost poll cannot prove the message
              // did not go out, so this is an unknown outcome, never a retry.
              const unknown = sendTimeoutOutcome()
              await v5PostResult(command, { status: unknown.status, stage: 'poll', detail, resend: unknown.resend })
              await report({ step: 'error', error: unknown.status, stage: 'poll', detail, resend: unknown.resend })
              return
            }
            await report({ step: 'error', error: 'POLL_FAILED', detail })
            return
          }
          if (stale()) return
          const elapsed = Date.now() - t0

          // Long generations outlive one lease: renew before it lapses so the
          // Host keeps recognising this executor instead of sweeping it.
          if (Date.now() - lastRenew > 45_000) {
            lastRenew = Date.now()
            const again = await postRenew()
            if (!again.body?.ok) {
              await report({ step: 'error', error: 'EXECUTOR_REJECTED', stage: 'renew', code: again.body?.code ?? null })
              return
            }
          }

          if (userIndex === null && snapshot.users.length > baseline.userCount) {
            const fresh = snapshot.users.slice(baseline.userCount)
            const match = matchUserMessage({ text: command.text, candidates: fresh })
            if (match.status === 'ambiguous') {
              outcome = { status: 'error', error: 'AMBIGUOUS_USER_TURN', count: match.count, indexes: match.indexes }
              break
            }
            if (match.status === 'ok') {
              userIndex = match.message.index
              userTurnIndex = match.message.turnIndex
              userTurnKey = match.message.turnKey ?? null
              await report({
                step: 'user-message',
                elapsed,
                userIndex,
                userTurnIndex,
                textLength: match.message.textLength,
                attrs: match.message.attrs,
              })
            }
          }
          if (userIndex === null) {
            if (elapsed > 25_000) {
              outcome = { status: 'error', error: 'USER_MESSAGE_NOT_FOUND', composerTextLength: snapshot.composerTextLength }
              break
            }
            polls.push({ at: elapsed, waiting: 'user-message', composerTextLength: snapshot.composerTextLength })
            continue
          }

          const pick = pickReplyForRequest({
            assistants: snapshot.assistants,
            baselineIds,
            claimedIds: claimedReplies,
            userTurnIndex,
            userTurnKey,
          })
          if (pick.status === 'no-turn-key') {
            outcome = { status: 'error', error: 'NO_TURN_KEY', reason: 'page did not expose a turn key for this reply' }
            break
          }
          if (pick.status === 'ambiguous') {
            outcome = { status: 'error', error: 'AMBIGUOUS_REPLY', ids: pick.ids }
            break
          }
          if (pick.status === 'ok') {
            candidateId = pick.node.id
            const verdict = completionOf({ node: pick.node, previousLength, stablePolls, stopPresent: snapshot.stopPresent })
            if (verdict.status === 'generating') sawGenerating = true
            if (pick.node.textLength !== previousLength) stablePolls = 0
            else stablePolls += 1
            previousLength = pick.node.textLength
            polls.push({
              at: elapsed,
              candidateId,
              textLength: pick.node.textLength,
              final: pick.node.final,
              streaming: pick.node.streaming,
              stopPresent: snapshot.stopPresent,
              verdict: verdict.status,
              basis: verdict.basis,
            })
            if (verdict.status === 'completed') {
              if (candidateId) claimedReplies.add(candidateId)
              outcome = {
                status: 'completed',
                basis: verdict.basis,
                correlation: pick.basis ?? 'none',
                turnKey: userTurnKey,
                assistantMessageId: candidateId,
                verdict,
              }
              break
            }
            if (verdict.status === 'stabilized-uncertain' && elapsed > 30_000) {
              outcome = { status: 'completion-uncertain', basis: verdict.basis, verdict }
              break
            }
          } else {
            stablePolls = 0
            polls.push({ at: elapsed, userIndex, waiting: 'assistant-reply', assistantCount: snapshot.assistantCount })
          }
        }

        if (!outcome) outcome = { status: 'timeout' }
        if (outcome.status !== 'completed') {
          // Converge the host queue too; a late/duplicate report is refused there.
          await v5PostResult(command, {
            status: outcome.status === 'timeout' ? 'timeout' : 'failed',
            error: outcome.error ?? outcome.status,
            userTurnIndex,
            candidateId,
            at: new Date().toISOString(),
          })
          await report({
            step: outcome.status === 'timeout' ? 'timeout' : 'error',
            error: outcome.error ?? outcome.status,
            basis: outcome.basis ?? null,
            userIndex,
            userTurnIndex,
            candidateId,
            sawGenerating,
            polls: polls.slice(-10),
            doneAt: new Date().toISOString(),
          })
          return
        }

        const extraction = await callInGuest(target.element, guestExtractById, { id: candidateId })
        if (stale()) return
        if (!extraction || extraction.error) {
          // The message was sent; only reading the answer failed. The lane is free.
      await v5PostResult(command, { status: 'failed', failureMode: 'definite', error: 'EXTRACT_FAILED' })
          await report({ step: 'error', error: 'EXTRACT_FAILED', detail: extraction?.error ?? 'empty' })
          return
        }
        const markdown = core.markdownOf(parseHtml(extraction.html), extraction.codeBlocks)
        const duplicate = dedupeOf(v5Seen, command.id, extraction.id)
        if (duplicate.status === 'new') v5Seen.set(extraction.id, command.id)

        const payload = {
          step: 'done',
          status: 'completed',
          ok: true,
          requestId: command.id,
          conversationId: command.conversationId,
          url: extraction.url || target.url,
          userMessageId: extraction.userMessageId,
          assistantMessageId: extraction.id,
          turnKey: extraction.turnKey,
          completionBasis: outcome.basis,
          sawGenerating,
          textLength: extraction.innerText.length,
          markdownLength: markdown.length,
          codeBlockCount: extraction.codeBlocks.length,
          markdown: markdown.slice(0, 20000),
          textHead: extraction.innerText.slice(0, 300),
          readAt: new Date().toISOString(),
          durationMs: Date.now() - t0,
          duplicate: duplicate.status,
          polls: polls.slice(-10),
        }
        await v5PostResult(command, payload)
        await report(payload)
      } catch (error) {
        await report({ step: 'error', error: 'EXCEPTION', detail: String(error?.stack ?? error) })
      }
    }

    // V5.2 read-only page state: one report per client load. It does not claim,
    // start, finish or release anything on the host queue, and it never touches
    // the composer, the draft or the messages -- it only reads the signals the
    // page already exposes.
    async function probePageState() {
      try {
        const tabs = await collectTabs()
        const rows = []
        for (const tab of tabs) {
          let state = null
          let error = null
          try {
            state = await callInGuest(tab.element, guestPageState)
          } catch (caught) {
            error = String(caught?.message ?? caught)
          }
          rows.push({ url: tab.url, conversationId: tab.conversationId, hidden: tab.hidden, connected: tab.connected, state, error })
        }
        const sample = tabs.find((tab) => tab.conversationId)?.url
        const resolver = [sample, 'https://chatgpt.com/', 'https://chatgpt.com/c/00000000-0000-0000-0000-000000000000']
          .filter(Boolean)
          .map((url) => {
            const target = core.resolveTarget(tabs, { matchUrl: url })
            return { url, status: target.status, candidates: target.candidates, matched: target.target ? target.target.url : null }
          })
        await send({ phase: 'V52', step: 'page-state', ok: true, at: new Date().toISOString(), build: BUILD, tabs: rows, resolver, tabCount: rows.length })
      } catch (error) {
        await send({ phase: 'V52', step: 'page-state', ok: false, error: String(error?.message ?? error) })
      }
    }

    async function v5Tick() {
      if (v5Busy || !isActive()) return
      v5Busy = true
      try {
        const claimedNext = await claimNext()
        if (claimedNext.command) await runV5(claimedNext.command)
      } finally {
        v5Busy = false
      }
    }

    function startV5() {
      if (v5Timer) return
      v5Timer = setInterval(() => {
        if (!isActive()) {
          clearInterval(v5Timer)
          v5Timer = null
          return
        }
        v5Tick().catch(() => {})
      }, V5_POLL_MS)
    }

    function parseHtml(html) {
      const template = document.createElement('template')
      template.innerHTML = html
      return template.content
    }

    function apply() {
      try {
        // Every load (including a hot reload) bumps the epoch. A run started by
        // an older epoch sees the mismatch and stops instead of finishing into
        // whatever command the new instance is handling.
        const previous = Number(window.__chatgptBridgeEpoch) || 0
        window.__chatgptBridgeEpoch = previous + 1
        window.__chatgptBridgeActive = TOKEN
      } catch {
        // A denied global only means the lane cannot be rotated; keep going.
      }
      setTimeout(() => {
        run().catch((error) => {
          send({ phase: 'error', error: String(error?.stack ?? error) })
        })
      }, 2000)
      setTimeout(() => {
        startV5()
      }, 3000)
      setTimeout(() => {
        probePageState().catch(() => {})
      }, 6000)
    }

    return {
      inject: [],
      apply,
      __probe: run,
      __core: core,
      __v5: {
        runV5,
        v5Tick,
        startV5,
        callInGuest,
        guestPing,
        guestSnapshot,
        guestPageState,
        guestSend,
        guestSubmit,
        guestExtractById,
        collectTabs,
        claimNext,
        postStart,
        postRenew,
        postFinish,
        currentIdentity,
        nextEpoch,
        CLIENT_ID,
      },
    }
  },
})

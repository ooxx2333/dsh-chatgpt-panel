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

      function walk(element) {
        const tag = (element.tagName ?? '').toUpperCase()
        if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'BUTTON' || tag === 'SVG') return
        const isCodeBlock = element.getAttribute?.('data-code-block') !== null && element.getAttribute?.('data-code-block') !== undefined
        if (isCodeBlock || tag === 'PRE') {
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
        const compact = (value) => String(value ?? '').replace(/\s+/g, '')
        const markdownCompact = compact(core.plainFromMarkdown(markdown))
        const visibleLines = extracted.innerText
          .split('\n')
          .map((line) => line.trim().replace(/^\d+[.)]\s*/, '').replace(/^[•·]\s*/, ''))
          .filter((line) => line.length >= 8)
        const missing = visibleLines.filter((line) => !markdownCompact.includes(compact(line)))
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
          compare: {
            visibleLines: visibleLines.length,
            missingLines: missing.length,
            missingSample: missing.slice(0, 5),
          },
          markdown: markdown.slice(0, 20000),
          innerTextHead: extracted.innerText.slice(0, 1200),
        })
      }
    }

    function parseHtml(html) {
      const template = document.createElement('template')
      template.innerHTML = html
      return template.content
    }

    function apply() {
      setTimeout(() => {
        run().catch((error) => {
          send({ phase: 'error', error: String(error?.stack ?? error) })
        })
      }, 2000)
    }

    return { inject: [], apply, __probe: run, __core: core }
  },
})

// R5 real-element adapter: maps the three-call guest contract onto a WebView
// element's executeJavaScript. It is deliberately inert for writes: `submit`
// refuses unless the caller passes `allowSubmit: true`, and this repository has
// never exercised it against a real page (see R5 report, "未验证").
//
// In the running DSH panel the same three calls already exist as the V5 client's
// guestSnapshot / guestSend / guestSubmit; this adapter is the direct-mode
// fallback for the R5 chain and shares the identical snapshot shape.

const SNAPSHOT_SOURCE = `(() => {
  const textOf = (node) => (node && (node.innerText || node.textContent || '')) || ''
  const turnKeyOf = (node) => {
    const turn = node && node.closest ? node.closest('[data-turn-key]') : null
    return turn ? turn.getAttribute('data-turn-key') : null
  }
  const users = Array.from(document.querySelectorAll('[data-user-message-bubble]')).map((node, index) => ({
    index,
    turnKey: turnKeyOf(node),
    text: textOf(node).slice(0, 500),
    textLength: textOf(node).length,
  }))
  const assistants = Array.from(document.querySelectorAll('[data-chatgpt-assistant-response]')).map((node, index) => {
    const idNode = node.querySelector('[data-chatgpt-selection-message-id]')
    return {
      index,
      turnKey: turnKeyOf(node),
      id: idNode ? idNode.getAttribute('data-chatgpt-selection-message-id') : null,
      final: node.hasAttribute('data-final-response'),
      streaming: node.getAttribute('data-is-streaming') === 'true',
      textLength: textOf(node).length,
    }
  })
  const conv = document.querySelector('[data-chatgpt-selection-conversation-id]')
  return {
    url: location.href,
    readyState: document.readyState,
    conversationId: conv ? conv.getAttribute('data-chatgpt-selection-conversation-id') : null,
    userCount: users.length,
    assistantCount: assistants.length,
    users,
    assistants,
  }
})()`

export function createElementGuestAdapter(element, { allowSubmit = false, timeoutMs = 20000 } = {}) {
  if (!element || typeof element.executeJavaScript !== 'function') {
    throw new Error('createElementGuestAdapter: element with executeJavaScript is required')
  }
  const run = (code) => {
    let timer
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('EXECUTE_TIMEOUT')), timeoutMs)
    })
    return Promise.race([element.executeJavaScript(code), timeout]).finally(() => clearTimeout(timer))
  }
  return {
    async snapshot() {
      return run(SNAPSHOT_SOURCE)
    },
    async insert(text) {
      if (typeof text !== 'string' || text.length === 0) throw new Error('BAD_TEXT')
      const payload = JSON.stringify(text)
      await run(`(() => {
        const box = document.querySelector('div.ProseMirror[contenteditable="true"], div[contenteditable="true"][role="textbox"], #prompt-textarea, textarea[data-id]')
        if (!box) return false
        box.focus()
        if (box.tagName === 'TEXTAREA') { box.value = ${payload}; box.dispatchEvent(new Event('input', { bubbles: true })); return true }
        document.execCommand('insertText', false, ${payload})
        return true
      })()`)
    },
    async submit() {
      if (!allowSubmit) throw new Error('SUBMIT_DISABLED')
      await run(`(() => {
        const button = document.querySelector('[data-testid="send-button"]')
        if (!button) return false
        button.click()
        return true
      })()`)
    },
  }
}

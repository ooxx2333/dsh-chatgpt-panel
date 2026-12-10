// V5.2-G3.6.6 T7.1-R6.1: read-only DOM scan for the real ChatGPT WebView.
//
// This module is designed to be injected into the page with
// `executeJavaScript` by the probe client. It must never click, scroll, focus,
// type or otherwise touch the page: it only walks the DOM that is already
// rendered.
//
// What it returns is deliberately stripped of content:
//   * no message text, no drafts, no titles, no raw URLs beyond origin + a
//     coarse path kind;
//   * `data-turn-key`, message ids and conversation ids are returned as short
//     SHA-256 hashes, enough to test *relationships* (same turn? distinct turns?
//     stable after remount?) without leaking the values;
//   * attributes are reported by NAME only.
//
// The scan is a single synchronous-in-spirit async function so the caller can
// stringify it: `domScanSource()` is what goes over the wire.

export function domScanSource() {
  return `(${domScan.toString()})()`
}

// The function below is stringified and evaluated inside the page, so it must
// not reference anything outside its own body.
export async function domScan() {
  async function shortHash(value) {
    const text = value === null || value === undefined ? '' : String(value)
    if (!text) return null
    try {
      const bytes = new TextEncoder().encode(text)
      const digest = await crypto.subtle.digest('SHA-256', bytes)
      return Array.from(new Uint8Array(digest))
        .slice(0, 6)
        .map((byte) => byte.toString(16).padStart(2, '0'))
        .join('')
    } catch {
      return null
    }
  }

  function attrNames(node) {
    return Array.from(node && node.attributes ? node.attributes : [])
      .map((attr) => attr.name)
      .sort()
  }

  function pathKindOf(url) {
    try {
      const path = new URL(url).pathname
      if (path === '/' || path === '') return 'root'
      if (/^\/c\/[^/]+$/.test(path)) return 'conversation'
      if (/^\/g\/[^/]+\/c\/[^/]+$/.test(path)) return 'custom-gpt-conversation'
      if (path.startsWith('/g/')) return 'custom-gpt'
      return 'other'
    } catch {
      return 'unparsable'
    }
  }

  const turnNodes = Array.from(document.querySelectorAll('[data-turn-key]'))
  const users = Array.from(document.querySelectorAll('[data-user-message-bubble]'))
  const assistants = Array.from(document.querySelectorAll('[data-chatgpt-assistant-response]'))

  const turnIndexOf = (node) => {
    const turn = node && node.closest ? node.closest('[data-turn-key]') : null
    return turn ? turnNodes.indexOf(turn) : -1
  }

  const userEntries = users.map((node, index) => ({
    i: index,
    turn: turnIndexOf(node),
    attrNames: attrNames(node),
  }))

  const assistantEntries = []
  for (let index = 0; index < assistants.length; index += 1) {
    const node = assistants[index]
    const idNode = node.querySelector('[data-chatgpt-selection-message-id]')
    assistantEntries.push({
      i: index,
      turn: turnIndexOf(node),
      idHash: await shortHash(idNode ? idNode.getAttribute('data-chatgpt-selection-message-id') : null),
      final: node.hasAttribute('data-final-response'),
      streaming: node.getAttribute('data-is-streaming') === 'true',
      attrNames: attrNames(node),
    })
  }

  const turnEntries = []
  for (let index = 0; index < turnNodes.length; index += 1) {
    const node = turnNodes[index]
    const ownUsers = userEntries.filter((entry) => entry.turn === index).length
    const ownAssistants = assistantEntries.filter((entry) => entry.turn === index)
    turnEntries.push({
      i: index,
      keyHash: await shortHash(node.getAttribute('data-turn-key')),
      attrNames: attrNames(node),
      users: ownUsers,
      assistants: ownAssistants.length,
      finals: ownAssistants.filter((entry) => entry.final).length,
      assistantIdHashes: ownAssistants.map((entry) => entry.idHash).filter(Boolean),
    })
  }

  const composer = document.querySelector(
    'div.ProseMirror[contenteditable="true"], div[contenteditable="true"][role="textbox"], #prompt-textarea, textarea[data-id], textarea',
  )
  const convNode = document.querySelector('[data-chatgpt-selection-conversation-id]')

  return {
    at: new Date().toISOString(),
    origin: (() => {
      try {
        return new URL(location.href).origin
      } catch {
        return null
      }
    })(),
    pathKind: pathKindOf(location.href),
    pathLength: (() => {
      try {
        return new URL(location.href).pathname.length
      } catch {
        return null
      }
    })(),
    titleLength: document.title ? document.title.length : 0,
    readyState: document.readyState,
    visibility: document.visibilityState,
    conversationIdHash: await shortHash(
      convNode ? convNode.getAttribute('data-chatgpt-selection-conversation-id') : null,
    ),
    counts: {
      turns: turnNodes.length,
      users: userEntries.length,
      assistants: assistantEntries.length,
      finals: assistantEntries.filter((entry) => entry.final).length,
      streaming: assistantEntries.filter((entry) => entry.streaming).length,
      composer: composer ? 1 : 0,
      sendButton: document.querySelectorAll('[data-testid="send-button"]').length,
      stopButton: document.querySelectorAll(
        '[data-testid="stop-button"], button[aria-label*="Stop"], button[aria-label*="停止"]',
      ).length,
      loginButton: document.querySelectorAll(
        '[data-testid="login-button"], a[href*="/auth/login"]',
      ).length,
    },
    turns: turnEntries,
    users: userEntries,
    assistants: assistantEntries,
    crossCheck: {
      turnsWithUserAndAssistant: turnEntries.filter((turn) => turn.users > 0 && turn.assistants > 0).length,
      turnsWithMultipleAssistants: turnEntries.filter((turn) => turn.assistants > 1).length,
      turnsWithoutUser: turnEntries.filter((turn) => turn.users === 0).length,
      turnsWithoutAssistant: turnEntries.filter((turn) => turn.assistants === 0).length,
      usersWithoutTurn: userEntries.filter((entry) => entry.turn < 0).length,
      assistantsWithoutTurn: assistantEntries.filter((entry) => entry.turn < 0).length,
      distinctTurnKeys: new Set(turnEntries.map((turn) => turn.keyHash).filter(Boolean)).size,
      nullTurnKeys: turnEntries.filter((turn) => !turn.keyHash).length,
    },
  }
}

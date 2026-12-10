// R5: turn identity helpers. The turn key is the attribute VALUE of the nearest
// `[data-turn-key]` ancestor, not the index of that ancestor in a NodeList.
// Indices shift when the page virtualizes; the attribute value is the only
// identity candidate the page itself exposes.

export const TURN_KEY_ATTR = 'data-turn-key'

export function turnKeyOf(node) {
  if (!node || typeof node.closest !== 'function') return null
  const turn = node.closest(`[${TURN_KEY_ATTR}]`)
  if (!turn || typeof turn.getAttribute !== 'function') return null
  const value = turn.getAttribute(TURN_KEY_ATTR)
  return typeof value === 'string' && value.length > 0 ? value : null
}

// Normalization for user-message matching only (never used as an identity).
export function normalizeText(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

// Pure correlation: pick the assistant replies that belong to one user turn key.
export function repliesForTurn(snapshot, turnKey) {
  if (!turnKey) return []
  const assistants = Array.isArray(snapshot?.assistants) ? snapshot.assistants : []
  return assistants.filter((assistant) => assistant && assistant.turnKey === turnKey)
}

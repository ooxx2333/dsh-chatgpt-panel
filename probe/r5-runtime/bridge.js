// R5 minimal DSH-facing chain: one conversation in, one task out, one reply
// back. It is a thin adapter over WebviewSession; it does not send anything by
// itself and it never retries.

import { WebviewSession } from './webview-session.js'

let counter = 0
export function nextRequestId(prefix = 'r5') {
  counter += 1
  return `${prefix}-${Date.now().toString(36)}-${counter}-${Math.random().toString(36).slice(2, 8)}`
}

export function createDshBridge({ guest, conversationId, session } = {}) {
  if (!session && !guest) throw new Error('createDshBridge: guest or session is required')
  const active = session ?? new WebviewSession({ guest })
  if (typeof conversationId !== 'string' || conversationId.length === 0) {
    throw new Error('createDshBridge: conversationId is required')
  }
  return {
    conversationId,
    async sendTask(text, { requestId } = {}) {
      return active.send({ conversationId, text, requestId: requestId ?? nextRequestId() })
    },
    resolveUnknown({ resolution, operator }) {
      return active.resolveUnknown({ conversationId, resolution, operator })
    },
    stats() {
      return active.stats()
    },
  }
}

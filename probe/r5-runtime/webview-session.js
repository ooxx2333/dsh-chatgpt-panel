// R5 minimal bidirectional chain over the V5 guest contract.
//
// Guest contract (the same three calls the V5 client already performs):
//   guest.snapshot() -> { userCount, assistantCount, users[], assistants[] }
//   guest.insert(text) -> resolves when the composer holds the text
//   guest.submit() -> resolves when the message was submitted
//
// Correlation rules:
//   - user turn is identified by its `turnKey` (attribute value), never by index;
//   - the reply must carry the SAME turnKey as that user turn;
//   - a reply id is claimed exactly once, globally;
//   - one pending request per conversation; UNKNOWN never auto-resends.

import { normalizeText, repliesForTurn, turnKeyOf } from './turn-key.js'

const PENDING = new Set(['sending', 'awaiting-user', 'awaiting-reply'])

export class WebviewSession {
  constructor({ guest, now = () => Date.now(), sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), userTimeoutMs = 25000, replyTimeoutMs = 180000, pollMs = 1200 } = {}) {
    if (!guest) throw new Error('WebviewSession: guest is required')
    this.guest = guest
    this.now = now
    this.sleep = sleep
    this.userTimeoutMs = userTimeoutMs
    this.replyTimeoutMs = replyTimeoutMs
    this.pollMs = pollMs
    this.conversations = new Map() // conversationId -> { requestId, status, ... }
    this.results = new Map() // requestId -> result
    this.claimed = new Map() // assistantId -> requestId
  }

  stats() {
    return { conversations: this.conversations.size, results: this.results.size, claimed: this.claimed.size }
  }

  pendingOf(conversationId) {
    const entry = this.conversations.get(conversationId)
    return entry && PENDING.has(entry.status) ? entry : null
  }

  // Explicit human resolution of an UNKNOWN. It never sends; it only clears the
  // conversation so a NEW request id may be attempted. Default is fail-closed.
  resolveUnknown({ conversationId, resolution, operator }) {
    const entry = this.conversations.get(conversationId)
    if (!entry) return { ok: true, cleared: false }
    if (entry.status !== 'unknown') {
      return { ok: false, reason: 'NOT_UNKNOWN', status: entry.status }
    }
    if (resolution !== 'confirmed-not-delivered' && resolution !== 'confirmed-delivered') {
      return { ok: false, reason: 'EXPLICIT_RESOLUTION_REQUIRED' }
    }
    entry.status = 'resolved'
    entry.resolution = resolution
    entry.resolvedBy = String(operator ?? 'unspecified').slice(0, 64)
    entry.resolvedAt = new Date(this.now()).toISOString()
    return { ok: true, cleared: true, resolution, requestId: entry.requestId }
  }

  async send({ conversationId, text, requestId }) {
    if (typeof conversationId !== 'string' || conversationId.length === 0) {
      return { status: 'rejected', reason: 'BAD_CONVERSATION_ID' }
    }
    if (typeof text !== 'string' || text.length === 0 || text.length > 4000) {
      return { status: 'rejected', reason: 'BAD_TEXT' }
    }
    if (typeof requestId !== 'string' || requestId.length === 0) {
      return { status: 'rejected', reason: 'BAD_REQUEST_ID' }
    }
    if (this.results.has(requestId)) {
      return { ...this.results.get(requestId), status: 'duplicate' }
    }
    const pending = this.pendingOf(conversationId)
    if (pending) {
      return { status: 'busy', reason: 'CONVERSATION_BUSY', pendingRequestId: pending.requestId }
    }

    const entry = { requestId, conversationId, status: 'sending', startedAt: new Date(this.now()).toISOString() }
    this.conversations.set(conversationId, entry)
    const finish = (result) => {
      const final = { requestId, conversationId, ...result }
      this.results.set(requestId, final)
      entry.status = result.status === 'ok' ? 'done' : 'unknown'
      entry.result = final
      return final
    }

    try {
      const baseline = await this.guest.snapshot()
      if (!baseline || typeof baseline.userCount !== 'number') throw new Error('BAD_SNAPSHOT')
      const baseUsers = baseline.userCount
      const baseIds = new Set((baseline.assistants || []).map((item) => item?.id).filter(Boolean))

      await this.guest.insert(text)
      await this.guest.submit()
      entry.status = 'awaiting-user'

      const userDeadline = this.now() + this.userTimeoutMs
      let userTurn = null
      while (this.now() < userDeadline) {
        await this.sleep(this.pollMs)
        const snapshot = await this.guest.snapshot()
        const fresh = (snapshot?.users || []).filter((user) => typeof user?.index === 'number' && user.index >= baseUsers)
        if (fresh.length === 0) continue
        const matched = fresh.filter((user) => normalizeText(user.text) === normalizeText(text))
        if (matched.length > 1) {
          return finish({ status: 'unknown', reason: 'AMBIGUOUS_USER_TURN', candidates: matched.length })
        }
        if (matched.length === 0) continue
        const candidate = matched[0]
        const turnKey = candidate.turnKey ?? turnKeyOf(candidate)
        if (!turnKey) {
          return finish({ status: 'unknown', reason: 'NO_TURN_KEY' })
        }
        userTurn = { turnKey, index: candidate.index }
        break
      }
      if (!userTurn) return finish({ status: 'unknown', reason: 'USER_TURN_TIMEOUT' })

      entry.status = 'awaiting-reply'
      entry.userTurnKey = userTurn.turnKey

      const replyDeadline = this.now() + this.replyTimeoutMs
      while (this.now() < replyDeadline) {
        await this.sleep(this.pollMs)
        const snapshot = await this.guest.snapshot()
        const candidates = repliesForTurn(snapshot, userTurn.turnKey).filter((assistant) => {
          if (!assistant) return false
          if (assistant.id && baseIds.has(assistant.id)) return false
          if (assistant.id && this.claimed.has(assistant.id)) return false
          return true
        })
        const finals = candidates.filter((assistant) => assistant.final === true && assistant.streaming !== true)
        if (finals.length > 1) {
          return finish({ status: 'unknown', reason: 'AMBIGUOUS_REPLIES', candidates: finals.length })
        }
        if (finals.length === 1) {
          const reply = finals[0]
          if (!reply.id) return finish({ status: 'unknown', reason: 'NO_MESSAGE_ID' })
          this.claimed.set(reply.id, requestId)
          return finish({
            status: 'ok',
            userTurnKey: userTurn.turnKey,
            assistantMessageId: reply.id,
            textLength: typeof reply.textLength === 'number' ? reply.textLength : null,
            completedAt: new Date(this.now()).toISOString(),
          })
        }
      }
      return finish({ status: 'unknown', reason: 'REPLY_TIMEOUT' })
    } catch (error) {
      return finish({ status: 'unknown', reason: 'GUEST_ERROR', detail: String(error?.message ?? error).slice(0, 200) })
    }
  }
}

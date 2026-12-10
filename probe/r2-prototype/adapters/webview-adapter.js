// R3.1 WebView adapter: single-pending per conversation, unique reply ownership,
// and explicit Guest-unavailable signalling. Still FakeGuest/FakePage only.
import { assertReplyShape, assertTransport } from './contract.js'
import { GuestError } from './fake-guest.js'

export const ADAPTER_CODES = Object.freeze({
  LOGIN_REQUIRED: 'LOGIN_REQUIRED',
  CLOUDFLARE_CHALLENGE: 'CLOUDFLARE_CHALLENGE',
  PAGE_NOT_READY: 'PAGE_NOT_READY',
  WRONG_CONVERSATION: 'WRONG_CONVERSATION',
  CONVERSATION_BUSY: 'CONVERSATION_BUSY',
  INSERT_FAILED: 'INSERT_FAILED',
  SUBMIT_FAILED: 'SUBMIT_FAILED',
  USER_MESSAGE_NOT_VISIBLE: 'USER_MESSAGE_NOT_VISIBLE',
  GUEST_INVALIDATED: 'GUEST_INVALIDATED',
  GUEST_INVALIDATED_DURING_SUBMIT: 'GUEST_INVALIDATED_DURING_SUBMIT',
  USER_TURN_NOT_CONFIRMED: 'USER_TURN_NOT_CONFIRMED',
  MULTIPLE_USER_TURNS: 'MULTIPLE_USER_TURNS',
})

// Pending states. Every one of them blocks a second request for the same
// conversation, including the states that only exist because the outcome is
// unproven. There is deliberately no "release" API in this prototype.
const PENDING = new Set(['inserting', 'awaiting-user-turn', 'sent', 'ambiguous', 'lost', 'guest-unavailable'])

// Same attribution rule as V5 client.js matchUserMessage(): exact normalised
// equality after NFKC; zero-width characters are ignored; no prefix matching.
function normalizeUserText(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function matchUserTurn({ text, candidates }) {
  const needle = normalizeUserText(text)
  const exact = candidates.filter((node) => normalizeUserText(node && node.text) === needle)
  if (exact.length === 0) return { status: 'none' }
  if (exact.length > 1) return { status: 'ambiguous', count: exact.length }
  return { status: 'ok', message: exact[0] }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export class GuestUnavailableError extends Error {
  constructor(message = 'the guest handle is unavailable; the page state cannot be read') {
    super(message)
    this.name = 'GuestUnavailableError'
    this.code = 'GUEST_UNAVAILABLE'
  }
}

export class WebViewAdapter {
  constructor({ guest, maxJournal = 200, userTurnTimeoutMs = 1500, pollMs = 25 } = {}) {
    if (!guest || typeof guest.call !== 'function') throw new TypeError('WebViewAdapter needs a guest with call()')
    this.guest = guest
    this.maxJournal = maxJournal
    this.userTurnTimeoutMs = userTurnTimeoutMs
    this.pollMs = pollMs
    this.journal = new Map()
    this.conversations = new Map() // conversationId -> requestId occupying it
    this.claims = new Map() // assistant message id -> requestId that owns it
    this.diagnostics = { lastError: null, events: [] }
  }

  get transport() {
    return {
      send: (request) => this.send(request),
      listReplies: (conversationId) => this.listReplies({ conversationId }),
    }
  }

  note(code, detail = {}) {
    this.diagnostics.lastError = code
    this.diagnostics.events.push({ code, at: Date.now(), ...detail })
    if (this.diagnostics.events.length > 80) this.diagnostics.events.shift()
  }

  occupant(conversationId) {
    return this.conversations.get(conversationId) ?? null
  }

  release(conversationId, requestId) {
    if (this.conversations.get(conversationId) === requestId) this.conversations.delete(conversationId)
  }

  async snapshot() {
    try {
      return await this.guest.call('snapshot')
    } catch (error) {
      if (error instanceof GuestError && error.code === 'GUEST_INVALIDATED') {
        this.note('GUEST_UNAVAILABLE')
        for (const entry of this.journal.values()) {
          if (PENDING.has(entry.status) && entry.status !== 'lost') entry.status = 'guest-unavailable'
        }
        return null
      }
      throw error
    }
  }

  async send({ requestId, conversationId, text }) {
    const page = await this.snapshot()
    if (!page) return { kind: 'rejected', code: ADAPTER_CODES.GUEST_INVALIDATED }
    if (!page.loggedIn) return { kind: 'rejected', code: ADAPTER_CODES.LOGIN_REQUIRED }
    if (page.cloudflare) return { kind: 'rejected', code: ADAPTER_CODES.CLOUDFLARE_CHALLENGE }
    if (page.conversationId !== conversationId) return { kind: 'rejected', code: ADAPTER_CODES.WRONG_CONVERSATION }
    if (!page.ready) return { kind: 'rejected', code: ADAPTER_CODES.PAGE_NOT_READY }

    const holding = this.occupant(conversationId)
    if (holding && holding !== requestId) {
      this.note('CONVERSATION_BUSY', { conversationId, holding, requestId })
      return { kind: 'rejected', code: ADAPTER_CODES.CONVERSATION_BUSY }
    }

    const entry = {
      requestId,
      conversationId,
      text,
      epoch: page.epoch,
      userCount: page.users.length,
      assistantBaseline: page.assistants.length,
      status: 'inserting',
      emitted: new Set(),
    }
    this.journal.set(requestId, entry)
    this.conversations.set(conversationId, requestId)

    let inserted
    try {
      inserted = await this.guest.call('insert', { text })
    } catch (error) {
      this.journal.delete(requestId)
      this.release(conversationId, requestId)
      if (error instanceof GuestError && error.code === 'GUEST_INVALIDATED') {
        return { kind: 'rejected', code: ADAPTER_CODES.GUEST_INVALIDATED }
      }
      throw error
    }
    if (!inserted.ok) {
      this.journal.delete(requestId)
      this.release(conversationId, requestId)
      return { kind: 'rejected', code: inserted.code ?? ADAPTER_CODES.INSERT_FAILED }
    }

    let submitted
    try {
      submitted = await this.guest.call('submit')
    } catch (error) {
      // The submit may or may not have reached the page. Keep the conversation
      // occupied: an unproven send must not be retried behind its back.
      entry.status = 'ambiguous'
      if (error instanceof GuestError && error.code === 'GUEST_INVALIDATED') {
        return { kind: 'unknown', code: ADAPTER_CODES.GUEST_INVALIDATED_DURING_SUBMIT }
      }
      throw error
    }
    if (!submitted.ok) {
      this.journal.delete(requestId)
      this.release(conversationId, requestId)
      return { kind: 'rejected', code: submitted.code ?? ADAPTER_CODES.SUBMIT_FAILED }
    }
    if (submitted.userVisible === false) {
      entry.status = 'ambiguous'
      return { kind: 'timeout', code: ADAPTER_CODES.USER_MESSAGE_NOT_VISIBLE }
    }

    entry.status = 'awaiting-user-turn'
    const turn = await this.confirmUserTurn(entry)
    entry.userTurn = turn
    if (turn.status === 'confirmed') {
      entry.status = 'sent'
      return { kind: 'accepted' }
    }
    if (turn.status === 'guest-unavailable') {
      entry.status = 'guest-unavailable'
      return { kind: 'unknown', code: ADAPTER_CODES.GUEST_INVALIDATED }
    }
    if (turn.status === 'lost') {
      entry.status = 'lost'
      this.note('PAGE_RELOADED_ASSOCIATION_LOST', { requestId, conversationId })
      return { kind: 'unknown', code: 'PAGE_RELOADED_ASSOCIATION_LOST' }
    }
    entry.status = 'ambiguous'
    this.note(turn.code, { requestId, conversationId })
    return { kind: 'unknown', code: turn.code }
  }

  // Reuses V5 client.js's user-turn gate (runV5: users.length > baseline.userCount,
  // then matchUserMessage exact match). Without that proof we never let an
  // untagged assistant message be attributed to this request.
  async confirmUserTurn(entry) {
    const deadline = Date.now() + this.userTurnTimeoutMs
    let lastDelta = 0
    while (Date.now() < deadline) {
      let page
      try {
        page = await this.guest.call('snapshot')
      } catch (error) {
        if (error instanceof GuestError && error.code === 'GUEST_INVALIDATED') return { status: 'guest-unavailable' }
        throw error
      }
      if (page.epoch !== entry.epoch) return { status: 'lost' }
      const delta = page.users.length - entry.userCount
      if (delta > 0) {
        const candidates = page.users.slice(entry.userCount)
        const verdict = matchUserTurn({ text: entry.text, candidates })
        if (verdict.status === 'ambiguous') return { status: 'ambiguous', code: 'MULTIPLE_USER_TURNS', count: delta }
        if (verdict.status === 'ok') {
          if (delta > 1) return { status: 'ambiguous', code: 'MULTIPLE_USER_TURNS', count: delta }
          return { status: 'confirmed', userMessageId: verdict.message.id, turnIndex: verdict.message.turnIndex, count: delta }
        }
        lastDelta = delta
      }
      await sleep(this.pollMs)
    }
    return { status: 'ambiguous', code: 'USER_TURN_NOT_CONFIRMED', lastDelta }
  }

  async listReplies({ conversationId }) {
    const page = await this.snapshot()
    if (!page) {
      // Never fake "no new replies" when the guest is gone: the caller must be
      // able to tell GUEST_UNAVAILABLE apart from an empty reply set.
      throw new GuestUnavailableError()
    }
    if (page.conversationId !== conversationId) return []

    const replies = []
    for (const entry of this.journal.values()) {
      if (entry.status !== 'sent' && entry.status !== 'ambiguous') continue
      if (entry.conversationId !== conversationId) continue
      if (entry.epoch !== page.epoch) {
        entry.status = 'lost'
        this.note('PAGE_RELOADED_ASSOCIATION_LOST', { requestId: entry.requestId })
        continue
      }
      // V5 gate reuse: no reply is attributable until this request's own user
      // turn is proven. No turn proof -> keep UNKNOWN/AMBIGUOUS, never guess.
      if (!entry.userTurn || entry.userTurn.status !== 'confirmed') {
        if (!entry.turnNote) {
          entry.turnNote = true
          this.note(entry.userTurn?.code ?? 'USER_TURN_NOT_CONFIRMED', { requestId: entry.requestId })
        }
        continue
      }
      const fresh = page.assistants.slice(entry.assistantBaseline)
      if (fresh.length === 0) continue

      const tagged = fresh.filter((item) => item.requestId)
      if (tagged.length > 0 && tagged.every((item) => item.requestId !== entry.requestId)) {
        this.note('REPLY_REQUEST_ID_MISMATCH', { requestId: entry.requestId })
        continue
      }
      const untaggedAllowed = page.users.length === entry.userCount + 1
      if (!untaggedAllowed && !entry.untaggedNote && fresh.some((item) => !item.requestId)) {
        entry.untaggedNote = true
        this.note('MULTIPLE_USER_TURNS', { requestId: entry.requestId, count: page.users.length - entry.userCount })
      }
      const mine = fresh.filter((item) => {
        if (item.requestId) return item.requestId === entry.requestId
        // Untagged replies can only be attributed when this request is the
        // only occupant of the conversation, the epoch is intact, exactly one
        // new user turn exists, and no other request could own it.
        return (
          this.occupant(conversationId) === entry.requestId &&
          untaggedAllowed
        )
      })
      const byId = new Map()
      for (const item of mine) byId.set(item.id, item)
      const finals = [...byId.values()].filter((item) => item.final)
      if (finals.length === 0) continue

      // V5 client.js:417-425 rule: a reply is attributable only when its
      // turnIndex equals the confirmed user turn. Missing/foreign turn keys
      // and same-turn multiples are refused, never guessed by order.
      if (finals.some((item) => item.turnIndex === null || item.turnIndex === undefined)) {
        if (!entry.turnKeyNote) {
          entry.turnKeyNote = true
          this.note('NO_TURN_KEY', { requestId: entry.requestId })
        }
        continue
      }
      const sameTurn = finals.filter((item) => item.turnIndex === entry.userTurn.turnIndex)
      if (sameTurn.length === 0) {
        if (!entry.turnIndexNote) {
          entry.turnIndexNote = true
          this.note('TURN_INDEX_MISMATCH', { requestId: entry.requestId })
        }
        continue
      }
      if (sameTurn.length > 1) {
        this.note('AMBIGUOUS_REPLIES', { requestId: entry.requestId, count: sameTurn.length })
        continue
      }
      const reply = sameTurn[0]
      const owner = this.claims.get(reply.id)
      if (owner && owner !== entry.requestId) {
        this.note('AMBIGUOUS_REPLY_ALREADY_CLAIMED', { requestId: entry.requestId, replyId: reply.id, owner })
        continue
      }
      if (entry.emitted.has(reply.id)) continue
      entry.emitted.add(reply.id)
      this.claims.set(reply.id, entry.requestId)
      entry.status = 'replied'
      this.release(conversationId, entry.requestId)
      const shaped = { id: reply.id, requestId: entry.requestId, conversationId, text: reply.text, at: Date.now() }
      assertReplyShape(shaped)
      replies.push(shaped)
    }
    return replies
  }
}

export function createWebViewAdapter({ guest }) {
  const adapter = new WebViewAdapter({ guest })
  assertTransport(adapter.transport)
  return adapter
}

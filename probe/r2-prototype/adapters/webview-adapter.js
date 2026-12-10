// R3 WebView adapter: reuses the V5 client's *shape* (insert -> submit -> read)
// but talks to a guest abstraction instead of a live <webview>. Everything here
// is exercised against FakeGuest/FakePage only; it is not evidence of real
// WebView behaviour.
import { assertReplyShape, assertTransport } from './contract.js'
import { GuestError } from './fake-guest.js'

export const ADAPTER_CODES = Object.freeze({
  LOGIN_REQUIRED: 'LOGIN_REQUIRED',
  CLOUDFLARE_CHALLENGE: 'CLOUDFLARE_CHALLENGE',
  PAGE_NOT_READY: 'PAGE_NOT_READY',
  WRONG_CONVERSATION: 'WRONG_CONVERSATION',
  INSERT_FAILED: 'INSERT_FAILED',
  SUBMIT_FAILED: 'SUBMIT_FAILED',
  USER_MESSAGE_NOT_VISIBLE: 'USER_MESSAGE_NOT_VISIBLE',
  GUEST_INVALIDATED: 'GUEST_INVALIDATED',
  GUEST_INVALIDATED_DURING_SUBMIT: 'GUEST_INVALIDATED_DURING_SUBMIT',
})

export class WebViewAdapter {
  constructor({ guest, maxJournal = 200 } = {}) {
    if (!guest || typeof guest.call !== 'function') throw new TypeError('WebViewAdapter needs a guest with call()')
    this.guest = guest
    this.maxJournal = maxJournal
    this.journal = new Map()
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
    if (this.diagnostics.events.length > 50) this.diagnostics.events.shift()
  }

  async snapshot() {
    try {
      return await this.guest.call('snapshot')
    } catch (error) {
      if (error instanceof GuestError && error.code === 'GUEST_INVALIDATED') {
        this.note('GUEST_INVALIDATED')
        for (const entry of this.journal.values()) {
          if (entry.status === 'sent') entry.status = 'handle-lost'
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

    const entry = {
      requestId,
      conversationId,
      text,
      epoch: page.epoch,
      userCount: page.users.length,
      assistantIds: page.assistants.map((item) => item.id),
      status: 'inserting',
      emitted: new Set(),
    }
    this.journal.set(requestId, entry)

    let inserted
    try {
      inserted = await this.guest.call('insert', { text })
    } catch (error) {
      this.journal.delete(requestId)
      if (error instanceof GuestError && error.code === 'GUEST_INVALIDATED') {
        return { kind: 'rejected', code: ADAPTER_CODES.GUEST_INVALIDATED }
      }
      throw error
    }
    if (!inserted.ok) {
      this.journal.delete(requestId)
      return { kind: 'rejected', code: inserted.code ?? ADAPTER_CODES.INSERT_FAILED }
    }

    let submitted
    try {
      submitted = await this.guest.call('submit')
    } catch (error) {
      if (error instanceof GuestError && error.code === 'GUEST_INVALIDATED') {
        // The submit may or may not have reached the page before the handle
        // died. That is exactly the "cannot prove" case.
        entry.status = 'submit-ambiguous'
        return { kind: 'unknown', code: ADAPTER_CODES.GUEST_INVALIDATED_DURING_SUBMIT }
      }
      // An unexpected transport failure during submit is also unprovable.
      throw error
    }
    if (!submitted.ok) {
      // The page refused the submit without creating a user turn.
      this.journal.delete(requestId)
      return { kind: 'rejected', code: submitted.code ?? ADAPTER_CODES.SUBMIT_FAILED }
    }
    if (submitted.userVisible === false) {
      return { kind: 'timeout', code: ADAPTER_CODES.USER_MESSAGE_NOT_VISIBLE }
    }

    const after = await this.snapshot()
    if (!after) return { kind: 'unknown', code: ADAPTER_CODES.GUEST_INVALIDATED }
    if (after.users.length <= entry.userCount) {
      return { kind: 'timeout', code: ADAPTER_CODES.USER_MESSAGE_NOT_VISIBLE }
    }
    entry.status = 'sent'
    return { kind: 'accepted' }
  }

  async listReplies({ conversationId }) {
    const page = await this.snapshot()
    if (!page) return []
    if (page.conversationId !== conversationId) return []

    const replies = []
    for (const entry of this.journal.values()) {
      if (entry.status !== 'sent') continue
      if (entry.epoch !== page.epoch) {
        entry.status = 'lost'
        this.note('PAGE_RELOADED_ASSOCIATION_LOST', { requestId: entry.requestId })
        continue
      }
      const fresh = page.assistants.filter((item) => !entry.assistantIds.includes(item.id))
      if (fresh.length === 0) continue
      const tagged = fresh.filter((item) => item.requestId)
      if (tagged.length > 0 && tagged.every((item) => item.requestId !== entry.requestId)) {
        this.note('REPLY_REQUEST_ID_MISMATCH', { requestId: entry.requestId })
        continue
      }
      const mine = fresh.filter((item) => !item.requestId || item.requestId === entry.requestId)
      const byId = new Map()
      for (const item of mine) byId.set(item.id, item)
      const finals = [...byId.values()].filter((item) => item.final)
      if (finals.length === 0) continue
      if (finals.length > 1) {
        this.note('AMBIGUOUS_REPLIES', { requestId: entry.requestId, count: finals.length })
        continue
      }
      const reply = finals[0]
      if (entry.emitted.has(reply.id)) continue
      entry.emitted.add(reply.id)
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

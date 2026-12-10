// Mock "webview" transport for isolated tests. It never touches a browser,
// a Host, or the network: it records sent messages and materialises assistant
// replies on a virtual clock so tests can be deterministic and instant.
export class MockWebView {
  constructor({
    conversationId = 'conv-mock-test',
    replyPlan = 'auto',
    replyDelayMs = 0,
    failSend = null,
    duplicates = false,
    replyText = 'DSH_LINK_OK',
  } = {}) {
    this.conversationId = conversationId
    this.replyPlan = replyPlan
    this.replyDelayMs = replyDelayMs
    this.failSend = failSend
    this.duplicates = duplicates
    this.replyText = replyText
    this.clock = 0
    this.sent = []
    this.replies = []
    this.scheduled = []
    this.seq = 0
  }

  now() {
    return this.clock
  }

  advance(ms) {
    this.clock += ms
    this.materialise()
  }

  async send({ requestId, conversationId, text }) {
    this.seq += 1
    this.sent.push({ requestId, conversationId, text, at: this.clock })
    if (this.failSend === 'throw') throw new Error('mock transport threw before acknowledging')
    if (this.failSend === 'rejected') return { kind: 'rejected', code: 'MOCK_REJECTED' }
    if (this.failSend) return { kind: this.failSend }
    this.planReplies(requestId, conversationId)
    return { kind: 'accepted' }
  }

  planReplies(requestId, conversationId) {
    const base = this.replyDelayMs
    const push = (targetRequestId, delay) => {
      this.scheduled.push({
        due: this.clock + delay,
        requestId: targetRequestId,
        conversationId,
        text: this.replyText,
      })
    }
    if (this.replyPlan === 'none') return
    if (this.replyPlan === 'auto') {
      push(requestId, base)
      if (this.duplicates) push(requestId, base + 10)
      return
    }
    if (this.replyPlan === 'wrong') {
      push('req-other-00000000', base)
      return
    }
    if (this.replyPlan === 'wrong-then-right') {
      push('req-other-00000000', base)
      push(requestId, base + 500)
      return
    }
    throw new Error(`unknown replyPlan: ${this.replyPlan}`)
  }

  materialise() {
    const due = this.scheduled.filter((item) => item.due <= this.clock)
    this.scheduled = this.scheduled.filter((item) => item.due > this.clock)
    for (const item of due) {
      this.replies.push({
        id: `reply-${String(++this.seq).padStart(4, '0')}`,
        requestId: item.requestId,
        conversationId: item.conversationId,
        text: item.text,
        at: this.clock,
      })
    }
  }

  async listReplies(conversationId) {
    this.materialise()
    return this.replies.filter((reply) => reply.conversationId === conversationId)
  }
}

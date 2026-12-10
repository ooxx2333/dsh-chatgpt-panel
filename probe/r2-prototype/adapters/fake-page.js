// Fake page model of the ChatGPT conversation surface used by the V5 client.
//
// It mirrors only the facts the adapter is allowed to observe:
// epoch (a new epoch means the page was reloaded and old DOM associations are
// gone), url, conversationId, login/cloudflare state, the composer, user turns
// and assistant turns with the `final` flag.
export class FakePage {
  constructor({ conversationId = 'conv-fake', mode = 'ok', url = 'https://chatgpt.com/c/conv-fake' } = {}) {
    this.conversationId = conversationId
    this.mode = mode
    this.url = url
    this.epoch = 1
    this.handleValid = true
    this.composer = ''
    this.users = []
    this.assistants = []
    this.seq = 0
    this.failSubmit = false
    this.dropUserMessage = false
    this.submitCalls = 0
    this.insertCalls = 0
    this.throwOnSubmit = null
  }

  snapshot() {
    return {
      epoch: this.epoch,
      url: this.url,
      conversationId: this.conversationId,
      loggedIn: this.mode !== 'login',
      cloudflare: this.mode === 'cloudflare',
      ready: this.mode === 'ok' || this.mode === 'busy',
      users: this.users.map((user) => ({ ...user })),
      assistants: this.assistants.map((assistant) => ({ ...assistant })),
      composer: this.composer,
    }
  }

  insert({ text }) {
    this.insertCalls += 1
    if (this.mode === 'login') return { ok: false, code: 'LOGIN_REQUIRED' }
    if (this.mode === 'cloudflare') return { ok: false, code: 'CLOUDFLARE_CHALLENGE' }
    this.composer = String(text ?? '')
    return { ok: true, composerText: this.composer }
  }

  submit() {
    this.submitCalls += 1
    if (this.throwOnSubmit) throw this.throwOnSubmit
    if (this.failSubmit) {
      this.composer = ''
      return { ok: false, code: 'SUBMIT_FAILED' }
    }
    if (this.dropUserMessage) {
      this.composer = ''
      return { ok: true, userVisible: false }
    }
    const text = this.composer
    this.composer = ''
    this.seq += 1
    this.users.push({ id: `user-${this.seq}`, text, index: this.users.length, turnIndex: this.users.length })
    return { ok: true, userVisible: true }
  }

  // A message typed by the human in the same conversation, outside the adapter.
  manualSend(text) {
    this.seq += 1
    const user = { id: `user-${this.seq}`, text: String(text ?? ''), index: this.users.length, turnIndex: this.users.length, manual: true }
    this.users.push(user)
    return user
  }

  reply({ requestId, text = 'DSH_LINK_OK', final = true, id = null, turnIndex = undefined } = {}) {
    this.seq += 1
    const turn = turnIndex === undefined ? (this.users.length ? this.users.length - 1 : null) : turnIndex
    this.assistants.push({ id: id ?? `assistant-${this.seq}`, text, final, requestId: requestId ?? null, turnIndex: turn })
    return this.assistants[this.assistants.length - 1]
  }

  generating({ requestId, text = '' } = {}) {
    return this.reply({ requestId, text, final: false })
  }

  finalize({ id, text }) {
    const assistant = this.assistants.find((item) => item.id === id)
    if (assistant) {
      assistant.text = text
      assistant.final = true
    }
    return assistant
  }

  reload() {
    // A reload keeps server-side conversation content but destroys the DOM
    // epoch, so any requestId <-> message association held by the adapter is
    // no longer trustworthy.
    this.epoch += 1
    this.handleValid = true
    this.composer = ''
  }

  invalidateHandle() {
    this.handleValid = false
  }

  setMode(mode) {
    this.mode = mode
  }
}

// Fake guest: the closest stand-in for the V5 `callInGuest` boundary.
//
// In the real bridge a guest call is a round-trip into a mounted <webview>
// (`probe/client.js` callInGuest). It can fail in ways the caller cannot see
// from the outside: the renderer can reload, the handle can be destroyed, the
// page can navigate away. This fake reproduces that shape without a browser.
export class GuestError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'GuestError'
    this.code = code
  }
}

export class FakeGuest {
  constructor(page) {
    if (!page || typeof page.snapshot !== 'function') throw new TypeError('FakeGuest needs a page')
    this.page = page
    this.calls = []
  }

  async call(method, args = {}) {
    this.calls.push({ method, at: Date.now() })
    if (!this.page.handleValid) {
      throw new GuestError('GUEST_INVALIDATED', 'fake guest handle was destroyed (renderer reload / webview detach)')
    }
    switch (method) {
      case 'snapshot':
        return this.page.snapshot()
      case 'insert':
        return this.page.insert(args)
      case 'submit':
        return this.page.submit()
      default:
        throw new GuestError('UNSUPPORTED_METHOD', `fake guest does not support ${method}`)
    }
  }
}

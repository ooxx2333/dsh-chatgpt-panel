// Client half of the read-only V1/V2 probe.
//
// Runs once per page load, inside the DSH renderer. It looks for the sidebar
// browser element the same way the host preload does
// (`webview[data-sidebar-browser-frame]`), asks it for a trivial expression,
// and reports the raw findings to the local Host route. It never types, clicks,
// navigates, or reads conversation content.
window.__ModuleLoader__.load({
  id: '@local/dsh-chatgpt-bridge-probe',
  factory() {
    const ROUTE = '/plugins/dsh-chatgpt-bridge-probe/report'
    const SEL = 'webview[data-sidebar-browser-frame]'
    const WAIT_MS = 90_000
    let started = false

    function send(payload) {
      const body = JSON.stringify({ at: new Date().toISOString(), href: location.href, ...payload })
      return fetch(ROUTE, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      })
        .then((res) => res.status)
        .catch((error) => 'post-failed: ' + String(error?.message ?? error))
    }

    function describe(element) {
      const info = { tag: element.tagName, attrs: {} }
      for (const attr of element.attributes) {
        info.attrs[attr.name] = attr.value.length > 300 ? attr.value.slice(0, 300) + '…' : attr.value
      }
      try {
        info.url = typeof element.getURL === 'function' ? element.getURL() : null
      } catch (error) {
        info.urlError = String(error?.message ?? error)
      }
      return info
    }

    async function run() {
      if (started) return
      started = true

      const before = document.querySelectorAll('webview').length
      await send({ phase: 'client-loaded', webviewCount: before, readyState: document.readyState })

      const began = Date.now()
      let element = document.querySelector(SEL)
      while (!element && Date.now() - began < WAIT_MS) {
        await new Promise((resolve) => setTimeout(resolve, 500))
        element = document.querySelector(SEL)
      }
      const waitedMs = Date.now() - began

      const all = Array.from(document.querySelectorAll('webview'))
      if (!element) {
        await send({
          phase: 'V1',
          ok: false,
          reason: 'no-webview-after-wait',
          waitedMs,
          webviewCount: all.length,
          webviews: all.map(describe),
        })
        return
      }

      await send({
        phase: 'V1',
        ok: true,
        waitedMs,
        webviewCount: all.length,
        target: describe(element),
        webviews: all.map(describe),
      })

      let v2
      try {
        const value = await element.executeJavaScript('1+1')
        v2 = { ok: value === 2, value, type: typeof value }
      } catch (error) {
        v2 = { ok: false, error: String(error?.stack ?? error) }
      }

      await send({ phase: 'V2', ...v2, target: describe(element) })
    }

    function apply() {
      // Read-only: no slots, no routes, no UI. Just one probe per page load.
      setTimeout(() => {
        run().catch((error) => {
          send({ phase: 'error', error: String(error?.stack ?? error) })
        })
      }, 2000)
    }

    return { inject: [], apply, __probe: run }
  },
})

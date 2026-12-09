// V5.2-G3.6.6 T6-C: minimal Host simulator for isolated tests.
//
//   node probe/tools/t6-boot.mjs <probeDir>
//
// Loads <probeDir>/index.js the way the Host does (ESM import, top-level await
// of the identity bracket), mounts the registered routes on a local HTTP server
// and prints one line:
//
//   T6_BOOT {"port":<n>,"pid":<pid>}
//
// The parent test talks to that port with the same paths the Host serves, so a
// "load from release directory" test exercises real route registration and the
// real fail-closed guard, not a re-implementation.
import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'

const probeDir = process.argv[2]
if (!probeDir) {
  console.error('usage: t6-boot.mjs <probeDir>')
  process.exit(1)
}

const routes = new Map()
const ctx = {
  config: {},
  effect(fn) {
    const dispose = fn()
    return typeof dispose === 'function' ? dispose : () => {}
  },
  inject(names, fn) {
    fn({
      webServer: {
        register({ path, handler }) {
          routes.set(path, handler)
          return () => routes.delete(path)
        },
      },
    })
  },
}

const { apply } = await import(pathToFileURL(join(probeDir, 'index.js')).href)
apply(ctx)

const server = createServer((req, res) => {
  const path = new URL(req.url, 'http://127.0.0.1').pathname
  const handler = routes.get(path)
  if (!handler) {
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: false, error: 'NO_ROUTE' }))
    return
  }
  Promise.resolve(handler(req, res)).catch((error) => {
    if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: false, error: String(error?.message ?? error) }))
  })
})

server.listen(0, '127.0.0.1', () => {
  const { port } = server.address()
  process.stdout.write(`T6_BOOT ${JSON.stringify({ port, pid: process.pid, probeDir })}\n`)
})

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => server.close(() => process.exit(0)))
}

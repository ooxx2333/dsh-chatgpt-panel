// Isolated mock of the probe's refusal path, for self-testing v52g_refusal_test.mjs.
// Binds 127.0.0.1:<random>, uses a temp state dir, never touches the real Host.
import { createServer } from 'node:http'
import { appendFileSync, createWriteStream } from 'node:fs'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

const STATE = process.argv[2]
const OUT = process.argv[3]
mkdirSync(STATE, { recursive: true })
mkdirSync(OUT, { recursive: true })

const audit = { windowMs: 60000, maxPerWindow: 30, total: 0, written: 0, suppressed: 0, windowStart: new Date().toISOString() }
let commands = 0
const releaseEnabled = false

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://local')
  const json = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
  if (url.pathname.endsWith('/v5/status')) {
    return json(200, { ok: true, name: 'chatgpt-bridge-probe', version: '0.6.7', build: '0.6.7', hostLoaded: true, pid: 999, at: new Date().toISOString(), claimed: 0, audit, commands: { total: 1, byStatus: { outcome_unknown: 1 }, activeId: null }, channel: { locked: true, reason: 'host-restart', since: '2026-12-08T17:20:31.665Z', commandId: null }, results: { stored: 0, seenReplies: 0 } })
  }
  if (url.pathname.endsWith('/v5/state')) {
    return json(200, { ok: true, queue: { commands: [{ id: 'x', status: 'outcome_unknown' }], channel: { locked: true, reason: 'host-restart', since: '2026-12-08T17:20:31.665Z', commandId: null } }, release: { enabled: releaseEnabled, code: 'RELEASE_DISABLED', operator: null }, claimed: 0, audit })
  }
  if (url.pathname.endsWith('/v5/release-channel') && req.method === 'POST') {
    const code = releaseEnabled ? 'UNAUTHORIZED' : 'RELEASE_DISABLED'
    audit.total += 1
    audit.written += 1
    appendFileSync(join(STATE, 'v5-commands.ndjson'), JSON.stringify({ at: new Date().toISOString(), event: 'channel-release-refused', authorized: false, code, commandIdPresent: false, commandIdFormat: 'absent', hasClientId: false, hasEpoch: false }) + '\n')
    return json(releaseEnabled ? 401 : 403, { ok: false, code, reason: 'v5.2g-refusal-probe' })
  }
  json(404, { ok: false })
})

server.listen(0, '127.0.0.1', () => {
  const { port } = server.address()
  console.log(JSON.stringify({ port, base: `http://127.0.0.1:${port}/plugins/dsh-chatgpt-bridge-probe`, state: STATE }))
  // Give the runner a moment, then exit so the job ends.
  setTimeout(() => process.exit(0), 15000)
})

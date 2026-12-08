// Host half of the read-only V1/V2 probe.
//
// It owns exactly one thing: a local route that receives the client half's
// findings and writes them to $DSH_HOME/chatgpt-bridge-probe/ so the evidence
// survives the page. No tools, no page access, no state outside that folder.
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const HOME = process.env.DSH_HOME ?? join(homedir(), '.dsh')
const DIR = join(HOME, 'chatgpt-bridge-probe')
const ROUTE = '/plugins/dsh-chatgpt-bridge-probe/report'

export const name = 'chatgpt-bridge-probe'

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = ''
    req.on('data', (chunk) => {
      body += chunk
      if (body.length > 1_000_000) req.destroy()
    })
    req.on('end', () => resolve(body))
    req.on('error', reject)
  })
}

export function apply(ctx) {
  ctx.inject(['webServer'], (webCtx) => {
    ctx.effect(() => {
      const dispose = webCtx.webServer.register({
        kind: 'exact',
        path: ROUTE,
        async handler(req, res) {
          try {
            const raw = await readBody(req)
            let payload
            try {
              payload = JSON.parse(raw || '{}')
            } catch {
              payload = { parseError: true, raw: raw.slice(0, 2000) }
            }
            mkdirSync(DIR, { recursive: true })
            const entry = { receivedAt: new Date().toISOString(), payload }
            writeFileSync(join(DIR, 'result.json'), JSON.stringify(entry, null, 2))
            appendFileSync(join(DIR, 'events.ndjson'), JSON.stringify(entry) + '\n')
            res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
            res.end('{"ok":true}')
          } catch (error) {
            res.writeHead(500, { 'content-type': 'application/json', 'cache-control': 'no-store' })
            res.end(JSON.stringify({ ok: false, error: String(error?.message ?? error) }))
          }
        },
      })
      return () => dispose()
    }, 'chatgpt-bridge-probe: report route')
  })
}

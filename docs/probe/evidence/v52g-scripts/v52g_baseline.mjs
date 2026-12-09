import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, statSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

const STATE = process.env.DSH_HOME ? join(process.env.DSH_HOME, 'chatgpt-bridge-probe') : 'C:\\Users\\123\\.dsh\\chatgpt-bridge-probe'
const OUT = process.argv[2] ?? 'C:\\Users\\123\\Documents\\deepseek-harness\\default-workspace\\v52g-evidence'
const BASE = process.argv[3] ?? 'http://127.0.0.1:60698/plugins/dsh-chatgpt-bridge-probe'

mkdirSync(OUT, { recursive: true })
const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex')
const lines = (p) => readFileSync(p, 'utf8').split('\n').filter((l) => l.length > 0).length

const getJson = async (path) => {
  const res = await fetch(BASE + path, { signal: AbortSignal.timeout(5000) })
  return { status: res.status, body: await res.json() }
}

const status = await getJson('/v5/status')
const state = await getJson('/v5/state')
const files = {}
for (const f of ['v51-queue.json', 'v5-commands.ndjson', 'v5-results.ndjson', 'v5-events.ndjson', 'v5-verdicts.ndjson', 'events.ndjson', 'result.json']) {
  const p = join(STATE, f)
  files[f] = { bytes: statSync(p).size, lines: lines(p), sha256: sha(p) }
}

const snapshot = {
  capturedAt: new Date().toISOString(),
  base: BASE,
  http: { statusCode: status.status, stateCode: state.status },
  status: status.body,
  state: state.body,
  files,
  queueOutcomeUnknown: state.body?.queue?.commands?.filter((c) => c.status === 'outcome_unknown').length ?? null,
  channel: state.body?.queue?.channel ?? null,
}
writeFileSync(join(OUT, 'v52g-baseline.json'), JSON.stringify(snapshot, null, 2))
console.log(JSON.stringify({
  statusCode: status.status,
  version: status.body?.version,
  build: status.body?.build,
  pid: status.body?.pid,
  audit: status.body?.audit,
  files: Object.fromEntries(Object.entries(files).map(([k, v]) => [k, { lines: v.lines, sha256: v.sha256.slice(0, 12) }])),
  channel: snapshot.channel,
}, null, 2))

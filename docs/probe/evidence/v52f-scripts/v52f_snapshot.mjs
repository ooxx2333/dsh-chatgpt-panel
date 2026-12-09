import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, statSync, writeFileSync, mkdirSync, cpSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'

const EV = 'C:\\Users\\123\\Documents\\deepseek-harness\\default-workspace\\v52f-evidence'
const BK = 'C:\\Users\\123\\Documents\\deepseek-harness\\default-workspace\\v52f-backup'
const STATE = 'C:\\Users\\123\\.dsh\\chatgpt-bridge-probe'
const LINK = 'C:\\Users\\123\\.dsh\\profiles\\desktop\\node_modules\\@local\\dsh-chatgpt-bridge-probe'
const REPO = 'C:\\Users\\123\\Documents\\deepseek-harness\\default-workspace\\plugins-src\\dsh-chatgpt-panel'

mkdirSync(EV, { recursive: true })
mkdirSync(BK, { recursive: true })

const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex')
const lineCount = (p) => readFileSync(p, 'utf8').split('\n').filter((l) => l.length > 0).length
const git = (args) => execFileSync('git', args, { cwd: REPO, encoding: 'utf8' }).trim()

const queueRaw = readFileSync(join(STATE, 'v51-queue.json'), 'utf8')
const queue = JSON.parse(queueRaw)
const actives = (queue.commands ?? []).filter((c) => ['pending', 'claimed', 'sending'].includes(c.status))
const outcomeUnknown = (queue.commands ?? []).filter((c) => c.status === 'outcome_unknown')

const snapshot = {
  at: new Date().toISOString(),
  dsh: { pid: Number(process.env.DSH_PID ?? 0), start: process.env.DSH_START ?? null },
  host: { pid: Number(process.env.HOST_PID ?? 0), start: process.env.HOST_START ?? null, version: process.env.HOST_VERSION ?? null },
  junction: { path: LINK, realpath: realpathSync(LINK) },
  worktreeProbeRealpath: realpathSync(join(REPO, 'probe')),
  git: { branch: git(['rev-parse', '--abbrev-ref', 'HEAD']), head: git(['rev-parse', 'HEAD']), status: git(['status', '--porcelain']) },
  plugin: JSON.parse(readFileSync(join(LINK, 'package.json'), 'utf8')),
  queue: {
    sha256: sha(join(STATE, 'v51-queue.json')),
    bytes: statSync(join(STATE, 'v51-queue.json')).size,
    lines: queueRaw.split('\n').length - 1,
    channel: queue.channel ?? null,
    commandTotal: (queue.commands ?? []).length,
    actives: actives.length,
    outcomeUnknown: outcomeUnknown.map((c) => ({ id: c.id, conversationId: c.conversationId, text: c.text, submittedAt: c.submittedAt, claimedBy: c.claimedBy ?? null })),
  },
  files: {},
  probeManifest: {},
}
for (const f of ['v5-commands.ndjson', 'v5-results.ndjson', 'v5-events.ndjson', 'v5-verdicts.ndjson', 'events.ndjson', 'result.json']) {
  const p = join(STATE, f)
  snapshot.files[f] = { bytes: statSync(p).size, lines: lineCount(p), sha256: sha(p) }
}
for (const f of readdirSync(join(REPO, 'probe'))) {
  const p = join(REPO, 'probe', f)
  if (!statSync(p).isFile()) continue
  snapshot.probeManifest[f] = { bytes: statSync(p).size, sha256: sha(p) }
}
writeFileSync(join(EV, 'v52f-presnapshot.json'), JSON.stringify(snapshot, null, 2))

cpSync(join(REPO, 'probe'), join(BK, 'probe'), { recursive: true })
for (const f of ['v51-queue.json', ...Object.keys(snapshot.files)]) {
  cpSync(join(STATE, f), join(BK, f))
}
const backup = {}
for (const f of readdirSync(BK)) {
  const p = join(BK, f)
  if (statSync(p).isDirectory()) continue
  backup[f] = { bytes: statSync(p).size, sha256: sha(p) }
}
writeFileSync(join(EV, 'v52f-backup-manifest.json'), JSON.stringify(backup, null, 2))
console.log(JSON.stringify({ ok: true, queueSha: snapshot.queue.sha256, actives: actives.length, outcomeUnknown: outcomeUnknown.length, backup }, null, 2))

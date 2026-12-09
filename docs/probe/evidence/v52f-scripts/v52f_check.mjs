import { readFileSync } from 'node:fs'

const readJson = (p) => JSON.parse(readFileSync(p, 'utf8').replace(/^\uFEFF/, ''))
import { join } from 'node:path'

const EV = process.argv[2] ?? 'C:\\Users\\123\\Documents\\deepseek-harness\\default-workspace\\v52f-evidence'
const pre = readJson(join(EV, 'v52f-presnapshot.json'))
const post = readJson(join(EV, 'v52f-postcheck.json'))
const status = readJson(join(EV, 'v52f-poststatus.json'))

const rows = []
const push = (name, ok, detail) => rows.push({ name, ok, detail })

push('backup-sha-before', true, `${Object.keys(pre.files).length} files recorded`)
push('host-restarted', post.newHostPid !== pre.host.pid, `${pre.host.pid} -> ${post.newHostPid}`)
push('port-present', typeof post.hostPort === 'number', String(post.hostPort))
push('status-ok', post.statusOk === true, '')
push('state-ok', post.stateOk === true, '')
push('audit-field', post.hasAuditField === true, '')
push('audit-keys', ['windowMs', 'maxPerWindow', 'total', 'written', 'suppressed', 'persisted'].every((k) => k in (status.audit ?? {})), Object.keys(status.audit ?? {}).join(','))
push('sha-v51-queue.json', Boolean(post.files['v51-queue.json']) && post.files['v51-queue.json'].sha256 === pre.queue.sha256 && post.files['v51-queue.json'].bytes === pre.queue.bytes, `${pre.queue.sha256.slice(0, 12)} ${post.files['v51-queue.json'] ? post.files['v51-queue.json'].sha256.slice(0, 12) : 'missing'}`)
for (const [f, meta] of Object.entries(pre.files)) {
  const now = post.files[f]
  push(`sha-${f}`, Boolean(now) && now.sha256 === meta.sha256 && now.bytes === meta.bytes && now.lines === meta.lines, `${meta.sha256.slice(0, 12)} ${now ? now.sha256.slice(0, 12) : 'missing'}`)
}
push('channel-locked', status.channel?.locked === true && status.channel?.reason === 'host-restart', JSON.stringify(status.channel ?? null))
push('no-active-commands', (status.commands?.activeId ?? null) === null, '')
push('outcome-unknown-count', status.commands?.byStatus?.outcome_unknown === 1, String(status.commands?.byStatus?.outcome_unknown))

const failed = rows.filter((r) => !r.ok)
console.log(rows.map((r) => `${r.ok ? 'PASS' : 'FAIL'} ${r.name} ${r.detail}`).join('\n'))
console.log(`\n${failed.length === 0 ? 'RESULT: PASS' : `RESULT: FAIL (${failed.length})`}`)
process.exit(failed.length === 0 ? 0 : 1)



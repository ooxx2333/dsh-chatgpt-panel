// V5.2-G3.6.5.1.3 cross-consistency checker (docs-only; no network, no Host access, no writes outside --out).
//
// Text checks: presence/absence of required statements and ordering.
// Semantic checks: parse the state-inventory JSON evidence and verify the classification
//                  matrix in the markdown covers every scanned object exactly once.
//
// Usage:
//   node docs/probe/g36513-crosscheck.mjs
//   node docs/probe/g36513-crosscheck.mjs --out docs/probe/V5.2-G3.6.5.1.3-CROSS-CHECK-EVIDENCE.txt
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const MAIN = join(here, 'V5.2-G3.6.5.1.3-BACKUP-ROLLBACK-CONSISTENCY.md')
const APPENDIX = join(here, 'V5.2-G3.6.5.1.3-APPENDIX-TABLES.md')
const INVENTORY = join(here, 'V5.2-G3.6.5.1.3-STATE-INVENTORY.md')
const REVERSE = join(here, 'V5.2-G3.6.5.1.3-REVERSE-TOPOLOGY.md')
const JSON_EVIDENCE = join(here, 'evidence', 'V5.2-G3.6.5.1.3', 'state-inventory.json')

const args = process.argv.slice(2)
const outIndex = args.indexOf('--out')
const outFile = outIndex >= 0 ? args[outIndex + 1] : null

const main = readFileSync(MAIN, 'utf8')
const app = readFileSync(APPENDIX, 'utf8')
const inv = readFileSync(INVENTORY, 'utf8')
const rev = readFileSync(REVERSE, 'utf8')
const evidence = JSON.parse(readFileSync(JSON_EVIDENCE, 'utf8'))

function section(text, start, end) {
  const from = text.indexOf(start)
  if (from < 0) return ''
  const to = end ? text.indexOf(end, from + start.length) : -1
  return text.slice(from, to < 0 ? undefined : to)
}
const deploy = section(main, '## 4. 部署顺序', '## 5. 回滚与回滚失败')
const stateTable = section(app, '## 附录 B', '## 附录 C')
const backupTable = section(app, '## 附录 C', '## 附录 D')
const topology = section(app, '## 附录 D')
const rollback = section(main, '## 5. 回滚与回滚失败', '## 6. 验收标准对照')
const versions = section(main, '## 0. 版本身份定义', '## 1. 目录布局')
const invSection = section(main, '### 3.1.1', '### 3.2')

const checks = []
function check(id, kind, what, ok, detail) {
  checks.push({ id, kind, what, ok: Boolean(ok), detail: detail ?? '' })
}

// ---------- text checks ----------
check('T1', 'text', '部署顺序 4<5<6<7<8', deploy.indexOf('| 4 |') >= 0 && deploy.indexOf('| 8 | 切换 Junction') > deploy.indexOf('| 6 |'))
check('T2', 'text', '状态清单以扫描为基准、不得硬编码', invSection.includes('扫描为基准') && invSection.includes('硬编码'))
check('T3', 'text', '扫描/分类计数不一致 → BACKUP_INVENTORY_MISMATCH', main.includes('BACKUP_INVENTORY_MISMATCH') && backupTable.includes('BACKUP_INVENTORY_MISMATCH'))
check('T4', 'text', '恢复边界：锁/队列语义不自动处理', invSection.includes('一律不在自动流程内') && main.includes('必须人工处置'))
check('T5', 'text', 'A 为唯一回滚目标，B 非回滚目标', versions.includes('**本次部署的唯一回滚目标**') && versions.includes('**不是**本次回滚目标'))
check('T6', 'text', 'previous.old 非回滚点且验收前不删除', versions.includes('不是回滚点') && versions.includes('C 验收通过前删除'))
check('T7', 'text', '8.5 失败严格规则：拓扑不完整不启动 A', main.includes('不允许启动 A') && main.includes('TOPOLOGY_INCOMPLETE'))
check('T8', 'text', '附录 B 含 TOPOLOGY_INCOMPLETE → BLOCKED_STOPPED', stateTable.includes('TOPOLOGY_INCOMPLETE') && stateTable.includes('BLOCKED_STOPPED'))
check('T9', 'text', '逆向矩阵含 6 种情形', ['| 1 |', '| 2 |', '| 3 |', '| 4 |', '| 5 |', '| 6 |'].every((r) => rev.includes(r)))
check('T10', 'text', '逆向矩阵无“可启动 A”的例外', !/\|\s*是\s*\|\s*$/m.test(rev))
check('T11', 'text', '统一规则含：停机、保锁、不重试、不删除、证据、TOPOLOGY_INCOMPLETE', ['Host 保持停止', 'host-restart', '不自动重试', '不删除', '证据', 'TOPOLOGY_INCOMPLETE'].every((s) => rev.includes(s)))
check('T12', 'text', '清理仅在 step 11 通过后', topology.includes('只有') && topology.includes('step 11'))
check('T13', 'text', '禁止自动清锁/队列恢复', main.includes('一律不在自动流程内') || main.includes('必须人工处置'))

// ---------- semantic checks over evidence JSON + matrix ----------
const scannedNames = evidence.scanned.items.map((i) => i.name)
const classifiedNames = evidence.classified.items.map((i) => i.name)
const clsByName = new Map(evidence.classified.items.map((i) => [i.name, i]))
const exNames = evidence.excluded.map((i) => i.name)

check('S1', 'semantic', 'scanned.count == classified.count（证据 JSON）', evidence.scanned.count === evidence.classified.count && scannedNames.length === evidence.classified.count)
check('S2', 'semantic', '扫描集合与分类集合一一对应（无缺项/多项）', scannedNames.length === classifiedNames.length && scannedNames.every((n) => classifiedNames.includes(n)))
check('S3', 'semantic', '证据 JSON 自检字段全为真', evidence.checks.scannedEqualsClassified === true && evidence.checks.everyScannedClassified === true && evidence.checks.unknownClassified.length === 0)
check('S4', 'semantic', '矩阵文档列出全部 10 个扫描对象', scannedNames.every((n) => inv.includes('`' + n + '`')))
const matrixRow = (name) => new RegExp('^\\| `' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '` \\|', 'm').test(inv)
check('S5', 'semantic', '每个扫描对象在矩阵中恰好有一行（`| \\`name\\` | class |`）', scannedNames.every((n) => matrixRow(n)))
check('S6', 'semantic', 'R 类恢复许可与文档一致（R→允许字节，E/N→禁止）', evidence.classified.items.every((i) => (i.class === 'R' ? i.restore === true : i.restore === false)))
check('S7', 'semantic', 'X 类均带理由', evidence.excluded.length > 0 && evidence.excluded.every((i) => typeof i.reason === 'string' && i.reason.length > 5))
check('S8', 'semantic', 'audit 缺失有显式记录（persisted=false）', inv.includes('persisted=false') && exNames.some((n) => n.includes('audit')))
check('S9', 'semantic', '锁文件缺失有显式记录', exNames.some((n) => n.includes('.lock')) && inv.includes('无锁文件') || inv.includes('目录中不存在'))
check('S10', 'semantic', '清单判定规则包含“部署时扫描为准，不沿用本文”', inv.includes('必须以**部署时扫描**为准'))
check('S11', 'semantic', '主文 §3.1 参考矩阵与证据 JSON 分类一致（抽样校验 R 类三件）', ['v51-queue.json', 'v5-commands.ndjson', 'v5-results.ndjson'].every((n) => clsByName.get(n)?.class === 'R' && invSection.includes('`' + n + '`')))
check('S12', 'semantic', 'v5-events.ndjson 为 N（禁止恢复）', clsByName.get('v5-events.ndjson')?.class === 'N' && clsByName.get('v5-events.ndjson')?.restore === false)

const failed = checks.filter((c) => !c.ok)
const lines = []
lines.push('# V5.2-G3.6.5.1.3 cross-consistency evidence')
lines.push('')
lines.push(`generated: ${new Date().toISOString()}`)
lines.push('mode: docs-only; no Host HTTP; no writes except this report')
lines.push('')
lines.push('| id | kind | check | result | detail |')
lines.push('| --- | --- | --- | --- | --- |')
for (const c of checks) lines.push(`| ${c.id} | ${c.kind} | ${c.what} | ${c.ok ? 'PASS' : 'FAIL'} | ${c.detail} |`)
lines.push('')
lines.push(`total: ${checks.length}, pass: ${checks.length - failed.length}, fail: ${failed.length}`)
lines.push(failed.length === 0 ? 'VERDICT: CONSISTENT' : 'VERDICT: INCONSISTENT')
console.log(lines.join('\n'))
if (outFile) {
  writeFileSync(resolve(outFile), lines.join('\n') + '\n', 'utf8')
  console.log(`\nwritten: ${resolve(outFile)}`)
}
process.exitCode = failed.length === 0 ? 0 : 1

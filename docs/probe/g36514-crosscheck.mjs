// V5.2-G3.6.5.1.4 cross-consistency checker (docs-only; no network, no Host access).
//
// Text checks: required statements/ordering for staging → releases promotion, 8.5 consequences,
//              ROLLING_BACK convergence.
// Semantic checks: parse the appendix B state table (uniqueness, ROLLING_BACK row count and
//                  destinations), the D.0 promotion table order, and the main §4 step 3 order.
//
// Usage: node docs/probe/g36514-crosscheck.mjs --out docs/probe/V5.2-G3.6.5.1.4-CROSS-CHECK-EVIDENCE.txt
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const MAIN = join(here, 'V5.2-G3.6.5.1.4-BACKUP-ROLLBACK-CONSISTENCY.md')
const APPENDIX = join(here, 'V5.2-G3.6.5.1.4-APPENDIX-TABLES.md')
const REVERSE = join(here, 'V5.2-G3.6.5.1.4-REVERSE-TOPOLOGY.md')

const args = process.argv.slice(2)
const outIndex = args.indexOf('--out')
const outFile = outIndex >= 0 ? args[outIndex + 1] : null

const main = readFileSync(MAIN, 'utf8')
const app = readFileSync(APPENDIX, 'utf8')
const rev = readFileSync(REVERSE, 'utf8')

const sec = (text, start, end) => {
  const from = text.indexOf(start)
  if (from < 0) return ''
  const to = end ? text.indexOf(end, from + start.length) : -1
  return text.slice(from, to < 0 ? undefined : to)
}
const deploy = sec(main, '## 4. 部署顺序', '## 5. 回滚与回滚失败')
const promotion = sec(main, '## 1.4 staging → releases 晋级', '## 2.')
const stateTable = sec(app, '## 附录 B', '## 附录 C')
const dTable = sec(app, '## 附录 D', '### D.2')

// parse markdown table rows: | a | b | c | d |
function rows(text) {
  return text
    .split('\n')
    .filter((l) => l.trim().startsWith('|') && !/^\|\s*-+/.test(l.trim()))
    .map((l) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim()))
}
const stateRows = rows(stateTable).filter((r) => r.length >= 4 && r[0] !== '状态')
const states = stateRows.map((r) => r[0])
const rolling = stateRows.filter((r) => r[0] === 'ROLLING_BACK')
const rollingDest = rolling.length === 1 ? rolling[0][2] : ''

const checks = []
const check = (id, kind, what, ok) => checks.push({ id, kind, what, ok: Boolean(ok) })

// text checks
check('T1', 'text', '3a staging 校验 → 3b 晋级 → 3c 晋级后重新校验 的顺序存在', /3a[\s\S]{0,200}3b[\s\S]{0,200}3c/.test(promotion))
check('T2', 'text', '3c 明确“对 release 实际目录重新执行完整校验”（不复用 3a）', promotion.includes('重新执行完整校验'))
check('T3', 'text', '3c 通过之前不得定义 C', promotion.includes('不得') && promotion.includes('定义 C'))
check('T4', 'text', 'C 必须位于 releases/<shortsha>-<digest12>', promotion.includes('releases/<shortsha>-<digest12>'))
check('T5', 'text', 'next 只能指向 releases，禁止 staging', main.includes('只能指向 `releases/`') && main.includes('禁止指向 `staging/`'))
check('T6', 'text', '晋级失败不得进入 Junction 切换', promotion.includes('不得进入 Junction 切换') || promotion.includes('不得进入 step 8'))
check('T7', 'text', '目标冲突：已存在且有效 → 幂等复用，不覆盖', promotion.includes('PROMOTION_REUSED') && promotion.includes('绝不覆盖'))
check('T8', 'text', '晋级后校验失败 → 隔离 .failed-<ts>，Host 运行 A', promotion.includes('.failed-<ts>') && promotion.includes('Host 运行 A'))
check('T9', 'text', '8.5 失败不自动隔离 next', rev.includes('不自动隔离 next') || rev.includes('不增加') && rev.includes('next → failed'))
check('T10', 'text', '8.5 后 next 残留 → TOPOLOGY_INCOMPLETE / BLOCKED_STOPPED', rev.includes('TOPOLOGY_INCOMPLETE') && rev.includes('BLOCKED_STOPPED'))
check('T11', 'text', '禁止启动 A / 不重试 / 不删除现场 / 保锁', ['不允许启动 A', '不自动重试', '不删除', 'host-restart'].every((s) => rev.includes(s)))
check('T12', 'text', 'CANDIDATE_NOT_IN_RELEASES 在正文与附录 C 出现', main.includes('CANDIDATE_NOT_IN_RELEASES') && app.includes('CANDIDATE_NOT_IN_RELEASES'))
check('T13', 'text', '主文 step 3 同时包含 3a/3b/3c', /3a[\s\S]{0,80}3b[\s\S]{0,80}3c/.test(deploy))

// semantic checks
check('S1', 'semantic', '状态表状态名唯一（无重复行）', new Set(states).size === states.length)
check('S2', 'semantic', 'ROLLING_BACK 恰好一行', rolling.length === 1)
check('S3', 'semantic', 'ROLLING_BACK 去向包含 ROLLED_BACK / BLOCKED_STOPPED / TOPOLOGY_INCOMPLETE', ['ROLLED_BACK', 'BLOCKED_STOPPED', 'TOPOLOGY_INCOMPLETE'].every((s) => rollingDest.includes(s)))
check('S4', 'semantic', '状态表包含 PROMOTED 且位于 STAGING_VERIFIED 之后', states.indexOf('PROMOTED') > states.indexOf('STAGING_VERIFIED') && states.indexOf('PROMOTED') >= 0)
check('S5', 'semantic', 'ABORT 行覆盖 3a/3b/3c', stateRows.some((r) => r[0] === 'ABORT' && /3a|3b|3c/.test(r[1])))
const dRows = rows(dTable).filter((r) => r.length >= 2 && /^3[abc]$/.test(r[0]))
check('S6', 'semantic', 'D.0 晋级表 3a→3b→3c 顺序', dRows.length === 3 && dRows.map((r) => r[0]).join(',') === '3a,3b,3c')
check('S7', 'semantic', 'D.1 的 D2 要求 next 指向 releases 且 verify ok', dTable.includes('位于 releases/') && dTable.includes('CANDIDATE_NOT_IN_RELEASES'))

const failed = checks.filter((c) => !c.ok)
const lines = [
  '# V5.2-G3.6.5.1.4 cross-consistency evidence',
  '',
  `generated: ${new Date().toISOString()}`,
  'mode: docs-only; no Host HTTP; no writes except this report',
  '',
  '| id | kind | check | result |',
  '| --- | --- | --- | --- |',
  ...checks.map((c) => `| ${c.id} | ${c.kind} | ${c.what} | ${c.ok ? 'PASS' : 'FAIL'} |`),
  '',
  `total: ${checks.length}, pass: ${checks.length - failed.length}, fail: ${failed.length}`,
  failed.length === 0 ? 'VERDICT: CONSISTENT' : 'VERDICT: INCONSISTENT',
]
const report = lines.join('\n')
console.log(report)
if (outFile) {
  writeFileSync(resolve(outFile), report + '\n', 'utf8')
  console.log(`\nwritten: ${resolve(outFile)}`)
}
process.exitCode = failed.length === 0 ? 0 : 1

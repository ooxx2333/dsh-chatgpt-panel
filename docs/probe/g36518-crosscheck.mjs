// V5.2-G3.6.5.1.8 cross-consistency checker (docs-only; no network, no Host access).
//
// Text checks: P-B idempotent reuse must verify realpath(current)/realpath(previous)/target before
//              PROMOTION_REUSED; overlap with rollback A/B → REUSE_TARGET_PROTECTED → ABORT;
//              3c failure isolation re-checks realpath (3c-F0); overlap/unverifiable → refuse isolation,
//              keep P, ABORT; A/B protection outranks .failed-<ts> isolation; fail-closed.
// Semantic checks: appendix A (A/B/SC/P/C rows + protection note), appendix B (PROMOTING conditions,
//                  failure destinations, invariants 10–12), appendix D.0 (3b-P0 / 3b-P-A / 3b-P-B /
//                  3c / 3c-F0 rows).
//
// Usage: node docs/probe/g36518-crosscheck.mjs --out docs/probe/V5.2-G3.6.5.1.8-CROSS-CHECK-EVIDENCE.txt
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const MAIN = join(here, 'V5.2-G3.6.5.1.8-BACKUP-ROLLBACK-CONSISTENCY.md')
const APPENDIX = join(here, 'V5.2-G3.6.5.1.8-APPENDIX-TABLES.md')
const REVERSE = join(here, 'V5.2-G3.6.5.1.8-REVERSE-TOPOLOGY.md')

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
const defs = sec(main, '## 0. 版本身份定义', '**唯一回滚点的时间线**')
const promotion = sec(main, '### 1.4.1 两条晋级路径', '### 1.4.2')
const protect = sec(main, '### 1.4.1.1 P-B 的 A/B 保护', '**复用路径的 SC 处置**')
const steps = sec(main, '### 1.4.2 子步', '### 1.4.3')
const deploy = sec(main, '## 4. 部署顺序', '## 5. 回滚与回滚失败')
const axA = sec(app, '## 附录 A', '时间线')
const stateTable = sec(app, '## 附录 B', '## 附录 C')
const dTable = sec(app, '## 附录 D', '### D.1')

function rows(text) {
  return text
    .split('\n')
    .filter((l) => l.trim().startsWith('|') && !/^\|\s*-+/.test(l.trim()))
    .map((l) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim()))
}

const checks = []
const check = (id, kind, what, ok) => checks.push({ id, kind, what, ok: Boolean(ok) })

// text
check('T1', 'text', '主文给出 P-A/P-B 与回滚版本 A/B 的命名区分', defs.includes('**P-A**') && defs.includes('**P-B**') && defs.includes('回滚版本 A') && defs.includes('同一段落不得混用'))
check('T2', 'text', 'P-B 复用前核对 current/previous/target realpath', protect.includes('realpath(current)') && protect.includes('realpath(previous)') && protect.includes('realpath(target)'))
check('T3', 'text', '目标与 A/B 重合 → REUSE_TARGET_PROTECTED → ABORT 且不移动/删除/改名/隔离', protect.includes('REUSE_TARGET_PROTECTED') && protect.includes('不移动、不删除、不改名、不隔离'))
check('T4', 'text', '仅不重合时允许进入 P 与 3c', protect.includes('均不重合时，才允许该目标进入 **P**'))
check('T5', 'text', '3c 失败隔离前再次核对 realpath（3c-F0）', steps.includes('3c-F0') && protect.includes('隔离为 `releases/<release-name>.failed-<ts>` **之前**'))
check('T6', 'text', '重合或无法确认 → 禁止隔离、保留 P、ABORT', protect.includes('ISOLATION_REFUSED_AB_PROTECTED') && protect.includes('ISOLATION_REFUSED_UNVERIFIED') && protect.includes('保留 P 原地'))
check('T7', 'text', 'A/B 保护优先于 .failed 隔离且禁止先隔离再恢复', protect.includes('优先于** `.failed-<ts>` 隔离规则') || protect.includes('优先于隔离与清理'))
check('T8', 'text', 'realpath 无法确认时 fail-closed', protect.includes('REUSE_IDENTITY_UNVERIFIABLE') && protect.includes('不得猜测'))
check('T9', 'text', '主文/附录 A/B/D 均含 A/B 保护规则', axA.includes('REUSE_TARGET_PROTECTED') && stateTable.includes('REUSE_TARGET_PROTECTED') && dTable.includes('3c-F0'))
check('T10', 'text', '正文/附录不再引用 5.1.7 逆向矩阵（仅“取代”说明可提及）', !(main.slice(main.indexOf('## 1. 目录布局')) + app + rev).includes('5.1.7-REVERSE-TOPOLOGY'))
check('T11', 'text', '§4 step 3 含 3b-P0 与 3c-F0', deploy.includes('3b-P0') && deploy.includes('3c-F0'))
check('T12', 'text', '晋级段落不再使用“路径 A / 路径 B”简写', !promotion.includes('路径 A') && !promotion.includes('路径 B'))

// semantic
const aRows = rows(axA).filter((r) => r.length >= 5 && r[0] !== '记号')
const aRow = (prefix) => aRows.find((r) => r[0].startsWith(prefix))
check('S1', 'semantic', '附录 A：A/B/SC/P/C 五行齐全', ['A', 'B', 'SC', 'P（', 'C（'].every((p) => Boolean(aRow(p))))
check('S2', 'semantic', '附录 A：P 行含复用与 realpath 保护', Boolean(aRow('P（')) && aRow('P（')[1].includes('P-B') && aRow('P（')[1].includes('realpath'))

const sRows = rows(stateTable).filter((r) => r.length >= 4 && r[0] !== '状态')
const getState = (name) => sRows.find((r) => r[0] === name)
check('S3', 'semantic', '附录 B：PROMOTING 进入条件含 3b-P0', (getState('PROMOTING')?.[1] ?? '').includes('3b-P0'))
check('S4', 'semantic', '附录 B：PROMOTING 失败去向含 3c-F0 或保护码', /3c-F0|REUSE_TARGET_PROTECTED/.test(getState('PROMOTING')?.[3] ?? ''))
check('S5', 'semantic', '附录 B：不变量 10–12 齐全', /^10\./m.test(stateTable) && /^11\./m.test(stateTable) && /^12\./m.test(stateTable))
check('S6', 'semantic', '状态表状态名唯一', new Set(sRows.map((r) => r[0])).size === sRows.length)
check('S7', 'semantic', 'ROLLING_BACK 仍恰好一行（回归）', sRows.filter((r) => r[0] === 'ROLLING_BACK').length === 1)

const dRows = rows(dTable).filter((r) => r.length >= 5 && r[0] !== '子步')
const dRow = (name) => dRows.find((r) => r[0] === name)
check('S8', 'semantic', 'D.0 含 3b-P0 / 3b-P-A / 3b-P-B / 3c / 3c-F0 五行', ['3b-P0', '3b-P-A', '3b-P-B', '3c', '3c-F0'].every((n) => Boolean(dRow(n))))
check('S9', 'semantic', 'D.0 3b-P0 操作含 realpath 且判据为不重合', (dRow('3b-P0')?.[2] ?? '').includes('realpath') && (dRow('3b-P0')?.[3] ?? '').includes('不重合'))
check('S10', 'semantic', 'D.0 3b-P0 失败含两保护码且不移动', /REUSE_IDENTITY_UNVERIFIABLE/.test(dRow('3b-P0')?.[4] ?? '') && /REUSE_TARGET_PROTECTED/.test(dRow('3b-P0')?.[4] ?? '') && /不移动/.test(dRow('3b-P0')?.[4] ?? ''))
check('S11', 'semantic', 'D.0 3c-F0 失败含 ISOLATION_REFUSED 且禁止隔离', /ISOLATION_REFUSED/.test(dRow('3c-F0')?.[4] ?? '') && /禁止隔离/.test(dRow('3c-F0')?.[4] ?? ''))
check('S12', 'semantic', '主文与附录 A 的 C 位置字符串一致', defs.includes('`releases/<shortsha>-<digest12>`') && Boolean(aRow('C（')) && aRow('C（')[2].includes('releases/<shortsha>-<digest12>'))

const failed = checks.filter((c) => !c.ok)
const lines = [
  '# V5.2-G3.6.5.1.8 cross-consistency evidence',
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

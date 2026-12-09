// V5.2-G3.6.5.1.5 cross-consistency checker (docs-only; no network, no Host access).
//
// Text checks: C identity boundary, two isolation-naming schemes, next-residual scenarios,
//              reference cleanup.
// Semantic checks: parse appendix A (A/B/C/SC rows), the §1.1 naming table, D.3 conflict table,
//                  and cross-file equality of the C location string.
//
// Usage: node docs/probe/g36515-crosscheck.mjs --out docs/probe/V5.2-G3.6.5.1.5-CROSS-CHECK-EVIDENCE.txt
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const MAIN = join(here, 'V5.2-G3.6.5.1.5-BACKUP-ROLLBACK-CONSISTENCY.md')
const APPENDIX = join(here, 'V5.2-G3.6.5.1.5-APPENDIX-TABLES.md')
const REVERSE = join(here, 'V5.2-G3.6.5.1.5-REVERSE-TOPOLOGY.md')

const args = process.argv.slice(2)
const outIndex = args.indexOf('--out')
const outFile = outIndex >= 0 ? args[outIndex + 1] : null

const main = readFileSync(MAIN, 'utf8')
const app = readFileSync(APPENDIX, 'utf8')
const rev = readFileSync(REVERSE, 'utf8')
const all = main + '\n' + app + '\n' + rev

const sec = (text, start, end) => {
  const from = text.indexOf(start)
  if (from < 0) return ''
  const to = end ? text.indexOf(end, from + start.length) : -1
  return text.slice(from, to < 0 ? undefined : to)
}
const defs = sec(main, '## 0. 版本身份定义', '**唯一回滚点的时间线**')
const layout = sec(main, '### 1.1 目录布局', '### 1.2')
const switchTable = sec(main, 'Host 停止后执行，step 8', '### 1.2.1')
const nextSec = sec(main, '### 1.2.1', '### 1.3')
const axA = sec(app, '## 附录 A', '时间线')
const dTable = sec(app, '## 附录 D', '### D.1')
const d3 = sec(app, '### D.3', '## ')

function rows(text) {
  return text
    .split('\n')
    .filter((l) => l.trim().startsWith('|') && !/^\|\s*-+/.test(l.trim()))
    .map((l) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim()))
}

const checks = []
const check = (id, kind, what, ok) => checks.push({ id, kind, what, ok: Boolean(ok) })

// text checks
check('T1', 'text', '主文给出 C 三条件（晋级 releases → 3c 重新校验 → realpath 在 releases）', defs.includes('晋级到 `releases/<shortsha>-<digest12>`') && defs.includes('3c') && defs.includes('realpath 位于 `releases/`'))
check('T2', 'text', '主文明确 staging 产物只是 staging candidate、不是 C', defs.includes('staging candidate') && defs.includes('不是 C'))
check('T3', 'text', '主文 §1.2.1 区分历史残留与 8.5 残留两种 next', nextSec.includes('历史残留') && nextSec.includes('本次 8.5 失败产生'))
check('T4', 'text', '主文明确 8.5 保留规则优先于清理规则', nextSec.includes('优先于任何清理规则') || nextSec.includes('保留规则优先'))
check('T5', 'text', '主文 §1.1 两套隔离命名规则互不混用', layout.includes('<release-name>.failed-<ts>') && layout.includes('不得混用'))
check('T6', 'text', '8.5 行引用 5.1.5 逆向矩阵（非 5.1.3）', switchTable.includes('V5.2-G3.6.5.1.5-REVERSE-TOPOLOGY.md'))
const body = main.slice(main.indexOf('## 1. 目录布局')) + '\n' + app + '\n' + rev
check('T7', 'text', '正文/附录不再引用 5.1.3/5.1.4 逆向矩阵（仅“取代”说明可提及）', !body.includes('5.1.3-REVERSE-TOPOLOGY') && !body.includes('5.1.4-REVERSE-TOPOLOGY'))
check('T8', 'text', '附录 A 声明 C 的部署前位置只能位于 releases', axA.includes('C 的部署前位置只能是 `releases/<shortsha>-<digest12>`'))
check('T9', 'text', '附录 D.3 保留 8.5 next 行且写明原样保留', d3.includes('原样保留') && d3.includes('8.5'))
check('T10', 'text', '逆向文档也声明保留优先于 D.3', rev.includes('优先于附录 D.3') || rev.includes('优先于 D.3'))

// semantic checks
const aRows = rows(axA).filter((r) => r.length >= 5 && r[0] !== '记号')
const cRow = aRows.find((r) => r[0].startsWith('C'))
const scRow = aRows.find((r) => r[0].startsWith('SC'))
check('S1', 'semantic', '附录 A 的 C 行部署前位置为 releases/...', Boolean(cRow) && cRow[2].includes('releases/<shortsha>-<digest12>'))
check('S2', 'semantic', '附录 A 存在 SC 行且位置为 staging/', Boolean(scRow) && scRow[2].includes('staging/'))
check('S3', 'semantic', '附录 A 中除 SC 外没有 staging 作为部署前位置', aRows.filter((r) => r[2].includes('staging')).every((r) => r[0].startsWith('SC')))

const nameRows = rows(layout).filter((r) => r.length >= 4 && r[0].includes('失败'))
const releaseIso = nameRows.find((r) => r[0].includes('3c'))
const deployIso = nameRows.find((r) => r[0].includes('运行验收'))
check('S4', 'semantic', '命名表 3c 行为 <release-name>.failed-<ts>', Boolean(releaseIso) && releaseIso[2].includes('<release-name>.failed-<ts>'))
check('S5', 'semantic', '命名表 部署后 C 行为 failed-<ts>', Boolean(deployIso) && deployIso[2].includes('failed-<ts>') && !deployIso[2].includes('<release-name>'))

const d3Rows = rows(d3).filter((r) => r.length >= 2 && r[0].includes('next'))
const histNext = d3Rows.find((r) => r[0].includes('部署开始前'))
const failNext = d3Rows.find((r) => r[0].includes('8.5'))
check('S6', 'semantic', 'D.3 历史残留 next 行要求确认来源/无法确认 BLOCKED_STOPPED', Boolean(histNext) && histNext[1].includes('BLOCKED_STOPPED'))
check('S7', 'semantic', 'D.3 8.5 next 行要求原样保留', Boolean(failNext) && failNext[1].includes('原样保留'))

const d3c = rows(dTable).find((r) => r[0] === '3c')
check('S8', 'semantic', 'D.0 3c 隔离命名与命名表一致', Boolean(d3c) && d3c[3].includes('<release-name>.failed-<ts>'))
check('S9', 'semantic', '主文与附录 A 的 C 位置字符串一致', defs.includes('`releases/<shortsha>-<digest12>`') && Boolean(cRow) && cRow[2].includes('releases/<shortsha>-<digest12>'))
check('S10', 'semantic', '状态表 ROLLING_BACK 仍恰好一行（回归）', rows(sec(app, '## 附录 B', '## 附录 C')).filter((r) => r[0] === 'ROLLING_BACK').length === 1)

const failed = checks.filter((c) => !c.ok)
const lines = [
  '# V5.2-G3.6.5.1.5 cross-consistency evidence',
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

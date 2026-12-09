// V5.2-G3.6.5.1.7 cross-consistency checker (docs-only; no network, no Host access).
//
// Text checks: two promotion paths (A rename / B idempotent reuse) and unified C definition;
//              build state BUILDING → STAGING_BUILT → STAGING_VERIFIED → PROMOTING → PROMOTED;
//              only PROMOTED enters step 4; reuse must still run 3c; SC not marked promoted.
// Semantic checks: parse appendix A (SC/P/C rows), appendix B (state transitions), appendix D.0
//                  (state column, 3b-A / 3b-B rows), and the main three-identity table.
//
// Usage: node docs/probe/g36517-crosscheck.mjs --out docs/probe/V5.2-G3.6.5.1.7-CROSS-CHECK-EVIDENCE.txt
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const MAIN = join(here, 'V5.2-G3.6.5.1.7-BACKUP-ROLLBACK-CONSISTENCY.md')
const APPENDIX = join(here, 'V5.2-G3.6.5.1.7-APPENDIX-TABLES.md')
const REVERSE = join(here, 'V5.2-G3.6.5.1.7-REVERSE-TOPOLOGY.md')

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
const machine = sec(main, '### 1.4.0 晋级状态机', '### 1.4.1')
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
check('T1', 'text', '主文给出 SC / 待验证 release / C 三身份表', ['SC**（staging candidate）', 'P**（待验证 release）', 'C**（正式候选）'].every((s) => defs.includes(s)))
check('T2', 'text', '路径 A 3b 完成后不再称 SC', promotion.includes('不再称为 **SC**') || defs.includes('不再称为 SC'))
check('T3', 'text', '路径 B 复用后 SC 留在 staging 且不得标记已晋级', promotion.includes('SC 仍在') && promotion.includes('被标记为“已晋级”'))
check('T4', 'text', '两条晋级路径独立成立（A rename / B PROMOTION_REUSED）', promotion.includes('PROMOTION_REUSED') && promotion.includes('A 正常晋级') && promotion.includes('B 幂等复用'))
check('T5', 'text', '复用路径不得跳过 3c', promotion.includes('必须对既有 release 重新完整校验'))
check('T6', 'text', '状态机顺序 BUILDING → STAGING_BUILT → STAGING_VERIFIED → PROMOTING → PROMOTED', /BUILDING\s*→\s*STAGING_BUILT\s*→\s*STAGING_VERIFIED\s*→\s*PROMOTING\s*→\s*PROMOTED/.test(machine))
check('T7', 'text', '只有 PROMOTED 允许进入 step 4', machine.includes('只有 `PROMOTED` 才允许进入 step 4'))
check('T8', 'text', 'C 的定义不再要求本次一定发生 rename', main.includes('不要求本次一定发生'))
check('T9', 'text', '§4 step 2 含构建失败 ABORT，step 3 含 3b 或幂等复用', deploy.includes('构建失败') && deploy.includes('ABORT') && deploy.includes('幂等复用'))
check('T10', 'text', '正文/附录不再引用 5.1.6 逆向矩阵（仅“取代”说明可提及）', !(main.slice(main.indexOf('## 1. 目录布局')) + app + rev).includes('5.1.6-REVERSE-TOPOLOGY'))

// semantic
const aRows = rows(axA).filter((r) => r.length >= 5 && r[0] !== '记号')
const scRow = aRows.find((r) => r[0].startsWith('SC'))
const pRow = aRows.find((r) => r[0].startsWith('P（'))
const cRow = aRows.find((r) => r[0].startsWith('C'))
check('S1', 'semantic', '附录 A：SC 在 staging', Boolean(scRow) && scRow[2].includes('staging/'))
check('S2', 'semantic', '附录 A：P（待验证 release）在 releases 且含复用确认', Boolean(pRow) && pRow[2].includes('releases/<shortsha>-<digest12>') && pRow[1].includes('复用'))
check('S3', 'semantic', '附录 A：C 在 releases', Boolean(cRow) && cRow[2].includes('releases/<shortsha>-<digest12>'))

const sRows = rows(stateTable).filter((r) => r.length >= 4 && r[0] !== '状态')
const getState = (name) => sRows.find((r) => r[0] === name)
check('S4', 'semantic', 'BUILDING → STAGING_BUILT', getState('BUILDING')?.[2]?.startsWith('STAGING_BUILT'))
check('S5', 'semantic', 'STAGING_BUILT → STAGING_VERIFIED', getState('STAGING_BUILT')?.[2]?.startsWith('STAGING_VERIFIED'))
check('S6', 'semantic', 'STAGING_VERIFIED → PROMOTING', getState('STAGING_VERIFIED')?.[2]?.startsWith('PROMOTING'))
check('S7', 'semantic', 'PROMOTING → PROMOTED', getState('PROMOTING')?.[2]?.startsWith('PROMOTED'))
check('S8', 'semantic', 'PROMOTED → STATIC_BACKED_UP', getState('PROMOTED')?.[2]?.startsWith('STATIC_BACKED_UP'))
check('S9', 'semantic', 'PROMOTING 行失败去向含隔离待验证 release 且 ABORT', (getState('PROMOTING')?.[3] ?? '').includes('ABORT') && (getState('PROMOTING')?.[3] ?? '').includes('待验证 release'))
check('S10', 'semantic', '状态表状态名唯一', new Set(sRows.map((r) => r[0])).size === sRows.length)

const dRows = rows(dTable).filter((r) => r.length >= 5 && r[0] !== '子步')
const d3bA = dRows.find((r) => r[0] === '3b-A')
const d3bB = dRows.find((r) => r[0] === '3b-B')
const d3c = dRows.find((r) => r[0] === '3c')
check('S11', 'semantic', 'D.0 3b-A 行状态含 PROMOTING 与 P', Boolean(d3bA) && d3bA[1].includes('PROMOTING') && /成功后为\s*\*\*P\*\*/.test(d3bA[1]))
check('S12', 'semantic', 'D.0 3b-B 行状态含 PROMOTING 且成功判据含不覆盖', Boolean(d3bB) && d3bB[1].includes('PROMOTING') && d3bB[3].includes('不覆盖'))
check('S13', 'semantic', 'D.0 3c 行状态含 PROMOTING → PROMOTED / C', Boolean(d3c) && d3c[1].includes('PROMOTING') && d3c[1].includes('PROMOTED') && d3c[1].includes('C'))
check('S14', 'semantic', 'D.0 3c 失败隔离待验证 release', Boolean(d3c) && d3c[4].includes('待验证 release'))
check('S15', 'semantic', '状态表 ROLLING_BACK 仍恰好一行（回归）', sRows.filter((r) => r[0] === 'ROLLING_BACK').length === 1)
check('S16', 'semantic', '主文与附录 A 的 C 位置字符串一致', defs.includes('`releases/<shortsha>-<digest12>`') && Boolean(cRow) && cRow[2].includes('releases/<shortsha>-<digest12>'))
check('S17', 'semantic', '附录 B 不变量声明复用路径 SC 保留', /复用后[^\n]*SC[^\n]*staging/.test(stateTable))

const failed = checks.filter((c) => !c.ok)
const lines = [
  '# V5.2-G3.6.5.1.7 cross-consistency evidence',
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

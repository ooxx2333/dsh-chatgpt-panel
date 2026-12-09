// V5.2-G3.6.5.1.6 cross-consistency checker (docs-only; no network, no Host access).
//
// Text checks: SC / pending-verify release / C boundaries; promotion state machine order and
//              failure destinations; only PROMOTED enters step 4.
// Semantic checks: parse appendix A (SC/P/C rows), appendix B (state transitions), appendix D.0
//                  (state column), and the main three-identity table.
//
// Usage: node docs/probe/g36516-crosscheck.mjs --out docs/probe/V5.2-G3.6.5.1.6-CROSS-CHECK-EVIDENCE.txt
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const MAIN = join(here, 'V5.2-G3.6.5.1.6-BACKUP-ROLLBACK-CONSISTENCY.md')
const APPENDIX = join(here, 'V5.2-G3.6.5.1.6-APPENDIX-TABLES.md')
const REVERSE = join(here, 'V5.2-G3.6.5.1.6-REVERSE-TOPOLOGY.md')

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
check('T2', 'text', '3b 完成后不再称 SC', defs.includes('不再称为 SC') || defs.includes('不再称为 **SC**'))
check('T3', 'text', '3c 失败隔离对象是待验证 release', defs.includes('3c 失败时，隔离对象是**待验证 release**') || main.includes('隔离的是 **P**') || main.includes('隔离的是**待验证 release**'))
check('T4', 'text', '3c 前不得定义 C 且待验证 release 不得说成仍在 staging', defs.includes('3c 通过之前**不得定义 C**') && defs.includes('不得被描述为“仍位于 staging”'))
check('T5', 'text', '状态机顺序 BUILDING → STAGING_VERIFIED → PROMOTING → PROMOTED', /BUILDING\s*→\s*STAGING_VERIFIED\s*→\s*PROMOTING\s*→\s*PROMOTED/.test(machine))
check('T6', 'text', '只有 PROMOTED 允许进入 step 4', machine.includes('只有 `PROMOTED` 才允许进入 step 4') || machine.includes('只有 `PROMOTED` 才允许进入 step 4（静态预备份）'))
check('T7', 'text', 'STAGING_VERIFIED 不得跳过 3b/3c', machine.includes('不得跳过') && machine.includes('PROMOTED'))
check('T8', 'text', 'PROMOTED 需同时满足 3b、3c', machine.includes('必须同时有 3b 成功与 3c 成功') || machine.includes('均通过'))
check('T9', 'text', '§4 step 2/3 使用 SC 与待验证 release 措辞', deploy.includes('SC') && deploy.includes('待验证 release'))
check('T10', 'text', '正文/附录不再引用 5.1.5 逆向矩阵（仅“取代”说明可提及）', !(main.slice(main.indexOf('## 1. 目录布局')) + app + rev).includes('5.1.5-REVERSE-TOPOLOGY'))

// semantic
const aRows = rows(axA).filter((r) => r.length >= 5 && r[0] !== '记号')
const scRow = aRows.find((r) => r[0].startsWith('SC'))
const pRow = aRows.find((r) => r[0].startsWith('P（'))
const cRow = aRows.find((r) => r[0].startsWith('C'))
check('S1', 'semantic', '附录 A：SC 在 staging', Boolean(scRow) && scRow[2].includes('staging/'))
check('S2', 'semantic', '附录 A：P（待验证 release）在 releases', Boolean(pRow) && pRow[2].includes('releases/<shortsha>-<digest12>'))
check('S3', 'semantic', '附录 A：C 在 releases', Boolean(cRow) && cRow[2].includes('releases/<shortsha>-<digest12>'))

const sRows = rows(stateTable).filter((r) => r.length >= 4 && r[0] !== '状态')
const getState = (name) => sRows.find((r) => r[0] === name)
check('S4', 'semantic', 'BUILDING → STAGING_VERIFIED', getState('BUILDING')?.[2]?.startsWith('STAGING_VERIFIED'))
check('S5', 'semantic', 'STAGING_VERIFIED → PROMOTING（3b）', getState('STAGING_VERIFIED')?.[2]?.startsWith('PROMOTING'))
check('S6', 'semantic', 'PROMOTING → PROMOTED（3c 通过）', getState('PROMOTING')?.[2]?.startsWith('PROMOTED'))
check('S7', 'semantic', 'PROMOTED → STATIC_BACKED_UP', getState('PROMOTED')?.[2]?.startsWith('STATIC_BACKED_UP'))
check('S8', 'semantic', 'PROMOTING 行失败去向含隔离待验证 release 且 ABORT', (getState('PROMOTING')?.[3] ?? '').includes('ABORT') && (getState('PROMOTING')?.[3] ?? '').includes('待验证 release'))
check('S9', 'semantic', 'STAGING_VERIFIED 行失败去向为 ABORT', (getState('STAGING_VERIFIED')?.[3] ?? '').startsWith('ABORT'))
check('S10', 'semantic', '状态表状态名唯一', new Set(sRows.map((r) => r[0])).size === sRows.length)

const dRows = rows(dTable).filter((r) => r.length >= 5 && r[0] !== '子步')
const d3b = dRows.find((r) => r[0] === '3b')
const d3c = dRows.find((r) => r[0] === '3c')
check('S11', 'semantic', 'D.0 3b 行状态含 PROMOTING 与待验证 release', Boolean(d3b) && d3b[1].includes('PROMOTING') && d3b[1].includes('待验证 release'))
check('S12', 'semantic', 'D.0 3c 行状态含 PROMOTING → PROMOTED / C', Boolean(d3c) && d3c[1].includes('PROMOTING') && d3c[1].includes('PROMOTED') && d3c[1].includes('C'))
check('S13', 'semantic', 'D.0 3c 失败隔离待验证 release', Boolean(d3c) && d3c[4].includes('待验证 release'))
check('S14', 'semantic', '状态表 ROLLING_BACK 仍恰好一行（回归）', sRows.filter((r) => r[0] === 'ROLLING_BACK').length === 1)
check('S15', 'semantic', '主文与附录 A 的 C 位置字符串一致', defs.includes('`releases/<shortsha>-<digest12>`') && Boolean(cRow) && cRow[2].includes('releases/<shortsha>-<digest12>'))

const failed = checks.filter((c) => !c.ok)
const lines = [
  '# V5.2-G3.6.5.1.6 cross-consistency evidence',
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

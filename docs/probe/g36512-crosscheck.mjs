// V5.2-G3.6.5.1.2 cross-consistency checker (docs-only; no network, no real env access).
//
// Usage:
//   node docs/probe/g36512-crosscheck.mjs
//   node docs/probe/g36512-crosscheck.mjs --out docs/probe/V5.2-G3.6.5.1.2-CROSS-CHECK-EVIDENCE.txt
//
// The script only reads the two documents next to it and writes a text report.
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const MAIN = join(here, 'V5.2-G3.6.5.1.2-BACKUP-ROLLBACK-CONSISTENCY.md')
const APPENDIX = join(here, 'V5.2-G3.6.5.1.2-APPENDIX-TABLES.md')

const args = process.argv.slice(2)
const outIndex = args.indexOf('--out')
const outFile = outIndex >= 0 ? args[outIndex + 1] : null

const main = readFileSync(MAIN, 'utf8')
const app = readFileSync(APPENDIX, 'utf8')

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

const checks = []
function check(id, what, ok, detail) {
  checks.push({ id, what, ok: Boolean(ok), detail: detail ?? '' })
}
function has(text, needle) {
  return text.includes(needle)
}
function order(text, needles) {
  let last = -1
  for (const n of needles) {
    const at = text.indexOf(n, last + 1)
    if (at < 0 || at <= last) return false
    last = at
  }
  return true
}

// 1. 部署顺序：静态备份 → 停 Host → 停写采集 → 全部校验 → 切换
check(
  'O1',
  '部署顺序 4<5<6<7<8（静态备份先于停机，停写采集在停机后，校验在切换前）',
  order(deploy, ['| 4 | 静态预备份', '| 5 | 停止 Host', '| 6 | 停写采集', '| 7 | 完成所有备份一致性校验', '| 8 | 切换 Junction']),
  '§4 表格行顺序',
)

// 2. 明确禁止热备份冒充回滚备份
check('O2', '明确禁止热备份冒充可回滚备份', has(main, '热备份') && has(main, '不允许') && has(deploy, '不得热备份充当可回滚备份'))

// 3. 备份全部在切换之前
check('O3', '所有备份（含停写采集）都在 step 8 切换之前完成', has(deploy, '所有备份（含停写采集）都在 step 8 切换之前完成'))

// 4. 停 Host 后失败必须定义处置
check(
  'O4',
  '停 Host 后备份失败时定义了“保持停止/安全恢复 A”',
  has(main, '保持停止') && has(main, '安全启动 A') && has(backupTable, 'BLOCKED_STOPPED'),
)

// 5. A/B/C 定义唯一
check('O5', 'A 定义为部署前 current 且为唯一回滚目标', has(versions, '部署前的 `current`') && has(versions, '**本次部署的唯一回滚目标**'))
check('O6', 'B 明确不是本次回滚目标', has(versions, '**不是**本次回滚目标') && has(versions, '历史归档'))
check('O7', '任一时点只有一个唯一回滚点（时间线表）', has(versions, '任何时刻只有一个') && has(versions, '| 唯一回滚点 |'))

// 6. previous.old 语义与生命周期
check('O8', 'previous.old 定义为历史归档、非回滚点', has(versions, '不是回滚点，不得被当作回滚目标'))
check('O9', 'previous.old 在 C 验收前不得删除', has(versions, 'C 验收通过前删除'))

// 7. 第 9 步校验失败恢复链路
check('O10', '第 9 步失败会隔离 current → failed-<ts>', has(topology, 'rename current → failed-<ts>'))
check('O11', '恢复流程先校验 A 再恢复 A → current', order(topology, ['verifyRelease(previous)', 'rename previous → current']))
check('O12', '恢复流程恢复 B → previous', has(topology, 'rename previous.old-<ts> → previous'))
check('O13', '恢复后核对 realpath 四方', has(topology, 'current==A、previous==B、C∈failed-<ts>、无 next'))
check('O14', '拓扑无法确认时 Host 停止、锁保留、不重试、不删除', has(main, 'Host 保持停止') && has(main, 'host-restart') && has(main, '不自动重试') && has(main, '不删除现场'))

// 8. 冲突与 EBUSY
check('O15', '命名冲突使用递增后缀且禁止覆盖', has(topology, '递增后缀') && has(topology, '禁止覆盖'))
check('O16', 'rename EBUSY 立即停止且不重试', has(topology, 'EBUSY') && has(topology, '不重试'))

// 9. 状态机与备份码一致
check('O17', '状态表包含 ABORT/BLOCKED_STOPPED/ROLLING_BACK/ROLLED_BACK', ['ABORT', 'BLOCKED_STOPPED', 'ROLLING_BACK', 'ROLLED_BACK'].every((s) => has(stateTable, s)))
check(
  'O18',
  '备份失败码 C1–C5 与主文 §3.2 一致',
  ['STATIC_SOURCE_CHANGED', 'STATE_SOURCE_CHANGED', 'BACKUP_SELF_MISMATCH', 'BACKUP_INCOMPLETE', 'STATE_HOT_BACKUP'].every((c) => has(backupTable, c) && has(main, c)),
)

// 10. 回滚目标固定为 A
check('O19', '回滚主文固定目标 A', has(rollback, '回滚目标固定为 **A**'))
check('O20', '回滚流程先隔离 C 再恢复 A，并恢复 B 名称', has(rollback, 'current(C) → failed-<ts>') && has(rollback, 'previous(A) → current') && has(rollback, 'previous.old'))

// 11. 禁止旧矛盾表述
const forbidden = [
  '第 4、5 步完成全部备份',
  '全部备份在停 Host 之前完成',
  'state 文件可在 Host 运行时热备份后回滚',
]
for (const f of forbidden) {
  check('O21.' + forbidden.indexOf(f), `文档不含旧矛盾表述：“${f}”`, !has(main, f) && !has(app, f))
}

// 12. 步骤编号一致：附录 B 的 step 与主文一致
check('O22', '附录 B 与主文使用相同的 step 编号（5 停止、6 采集、7 校验、8 切换、9 校验、10 启动、11 验收）', has(stateTable, 'step 5') && has(stateTable, 'step 6') && has(stateTable, 'step 7') && has(stateTable, 'step 8') && has(stateTable, 'step 9'))

const failed = checks.filter((c) => !c.ok)
const lines = []
lines.push('# V5.2-G3.6.5.1.2 cross-consistency evidence')
lines.push('')
lines.push(`generated: ${new Date().toISOString()}`)
lines.push(`main: ${MAIN}`)
lines.push(`appendix: ${APPENDIX}`)
lines.push('')
lines.push('| id | check | result | detail |')
lines.push('| --- | --- | --- | --- |')
for (const c of checks) lines.push(`| ${c.id} | ${c.what} | ${c.ok ? 'PASS' : 'FAIL'} | ${c.detail} |`)
lines.push('')
lines.push(`total: ${checks.length}, pass: ${checks.length - failed.length}, fail: ${failed.length}`)
lines.push(failed.length === 0 ? 'VERDICT: CONSISTENT' : 'VERDICT: INCONSISTENT')

const report = lines.join('\n')
console.log(report)
if (outFile) {
  writeFileSync(resolve(outFile), report + '\n', 'utf8')
  console.log(`\nwritten: ${resolve(outFile)}`)
}
process.exitCode = failed.length === 0 ? 0 : 1

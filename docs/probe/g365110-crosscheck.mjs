#!/usr/bin/env node
// V5.2-G3.6.5.1.10 static cross-check: TARGET_VERIFIED -> ROLLED_BACK completeness.
// Runs the 24 checks carried over from 5.1.9 against the .10 docs, plus 8 transition checks.
// No network, no real environment operations.
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const docs = {
  main: readFileSync(join(here, 'V5.2-G3.6.5.1.10-BACKUP-ROLLBACK-CONSISTENCY.md'), 'utf8'),
  app: readFileSync(join(here, 'V5.2-G3.6.5.1.10-APPENDIX-TABLES.md'), 'utf8'),
  rev: readFileSync(join(here, 'V5.2-G3.6.5.1.10-REVERSE-TOPOLOGY.md'), 'utf8'),
}

const has = (text, needle) => text.includes(needle)
const count = (text, needle) => text.split(needle).length - 1
const row = (name) => docs.app.split('\n').find((l) => l.startsWith(`| ${name} |`)) ?? ''

function section(text, start, end) {
  const i = text.indexOf(start)
  if (i < 0) return ''
  const j = end ? text.indexOf(end, i + start.length) : -1
  return text.slice(i, j < 0 ? undefined : j)
}

const main13 = section(docs.main, '### 1.3 ', '## 1.4 staging')
const main0 = section(docs.main, '## 0. 版本身份定义', '## 1. 目录布局与切换状态机')
const main5 = section(docs.main, '## 5. 回滚与回滚失败', '## 6. 验收标准对照')
const appB = section(docs.app, '## 附录 B', '## 附录 C')
const appD2 = section(docs.app, '### D.2 第 9 步校验失败', '### D.3 命名与冲突')

const checks = [
  // ---- carried over from 5.1.9 (24) ----
  ['T1', '主文 §1.3 出现 9.1-F0', () => has(main13, '9.1-F0')],
  ['T2', '§1.3 核对 A、B 的 realpath', () => has(main13, 'realpath(previous)') && has(main13, 'previous.old-<ts>')],
  ['T3', '§1.3 核对 current 为本次 C 与 release identity', () => has(main13, '本次 C') && has(main13, 'release identity')],
  ['T4', '§1.3 失败时禁止隔离并进入 BLOCKED_STOPPED', () => has(main13, '禁止隔离') && has(main13, 'BLOCKED_STOPPED')],
  ['T5', '§1.3 身份核对位于 rename current 之前', () => {
    const a = main13.indexOf('9.1-F0'); const b = main13.indexOf('rename current -> failed-<ts>')
    return a >= 0 && b > a
  }],
  ['T6', '§1.3 失败时不动 A/B 且 Host 停止', () => has(main13, '不移动') && has(main13, 'Host 保持停止')],
  ['T7', '§1.3 明确 9.1 失败不代表 current 是 C', () => has(main13, '不代表')],
  ['T8', '§1.3 fail-closed 与锁保留', () => has(main13, 'fail-closed') && has(main13, '锁保留')],
  ['T9', '§1.2 的 9.1 行引用 9.1-F0 且禁止隔离', () => {
    const r = docs.main.split('\n').find((l) => l.startsWith('| 9.1 |'))
    return Boolean(r) && has(r, '9.1-F0') && has(r, '禁止隔离')
  }],
  ['T10', '§0 闸门表含 9.1-F0 与 A/B 保护', () => has(main0, '9.1-F0') && has(main0, 'A/B 保护')],
  ['T11', '§5 回滚先做 9.1-F0 再隔离', () => {
    const a = main5.indexOf('9.1-F0'); const b = main5.indexOf('current(C) → failed-<ts>')
    return a >= 0 && b > a
  }],
  ['T12', '附录 A 含 9.1 隔离前身份保护且禁止隔离', () => has(docs.app, '9.1 隔离前身份保护') && has(docs.app, '禁止隔离')],
  ['T13', '附录 B 不变量含 9.1-F0 与 fail-closed', () => has(appB, '9.1-F0') && has(appB, 'fail-closed')],
  ['T14', '附录 D.2 含 R0 身份核对行且 R1 仅在 R0 通过后', () => has(appD2, 'R0') && has(appD2, '9.1-F0') && has(appD2, '仅在 R0 全部通过后')],
  ['T15', '逆向文档声明 9.1-F0 优先于隔离 current', () => has(docs.rev, '9.1-F0') && has(docs.rev, '禁止隔离')],
  ['T16', '三份文档均出现 9.1-F0', () => has(docs.main, '9.1-F0') && has(docs.app, '9.1-F0') && has(docs.rev, '9.1-F0')],
  ['T17', '9.1-F0 计数 ≥ 5（主文）', () => count(docs.main, '9.1-F0') >= 5],
  ['T18', '保护优先级声明（A/B 高于隔离）', () => has(main0, '优先于一切失败隔离') || has(main0, '保护优先于所有失败隔离')],
  ['T19', '禁止“先隔离再恢复”且仅作为禁令出现', () => {
    const text = docs.main + docs.app + docs.rev
    const idx = text.indexOf('先隔离再恢复')
    if (idx < 0) return false
    return text.slice(Math.max(0, idx - 30), idx + 20).includes('禁止')
  }],
  ['T20', '回归：3b-P0 与 3c-F0 仍在主文', () => has(docs.main, '3b-P0') && has(docs.main, '3c-F0')],
  ['T21', '回归：PROMOTION_REUSED / REUSE_TARGET_PROTECTED 仍在', () => has(docs.main, 'PROMOTION_REUSED') && has(docs.main, 'REUSE_TARGET_PROTECTED')],
  ['T22', '回归：状态机中 ROLLING_BACK 恰好一行', () => docs.app.split('\n').filter((l) => l.startsWith('| ROLLING_BACK |')).length === 1],
  ['T23', '§1.3 identity 依据含 sourceCommit / digest', () => has(main13, 'sourceCommit') && has(main13, 'digest')],
  ['T24', '§1.3 失败码（REFUSED / UNVERIFIED）存在', () => has(main13, 'FAILED_ISOLATION_IDENTITY_REFUSED') && has(main13, 'FAILED_ISOLATION_IDENTITY_UNVERIFIED')],

  // ---- new in 5.1.10 (8) ----
  ['T25', 'TARGET_VERIFIED 失败去向包含 ROLLED_BACK', () => has(row('TARGET_VERIFIED'), 'ROLLED_BACK')],
  ['T26', 'TARGET_VERIFIED 失败三条分支齐全（① 9.1-F0 未过 / ② 恢复失败 / ③ 完整恢复）', () => {
    const r = row('TARGET_VERIFIED')
    return has(r, '①') && has(r, '②') && has(r, '③')
  }],
  ['T27', 'ROLLED_BACK 进入条件完整（9.1-F0 + 隔离 + A/B 恢复 + 拓扑 + 验收）', () => {
    const r = row('ROLLED_BACK')
    return has(r, '9.1-F0') && has(r, '隔离成功') && has(r, 'A/B 恢复') && has(r, '拓扑') && has(r, '验收')
  }],
  ['T28', '9.1-F0 失败不得进入 ROLLED_BACK（主文原文）', () => has(main13, '**不得**进入 `ROLLED_BACK`')],
  ['T29', '主文 §1.3 说明成功终态 ROLLED_BACK', () => has(main13, 'ROLLED_BACK') && has(main13, '成功终态')],
  ['T30', '附录 D.2 R6 成功 → ROLLED_BACK', () => has(appD2, 'ROLLED_BACK')],
  ['T31', '三态定义唯一：TARGET_VERIFIED / ROLLING_BACK / ROLLED_BACK 各一行', () => ['TARGET_VERIFIED', 'ROLLING_BACK', 'ROLLED_BACK'].every((n) => docs.app.split('\n').filter((l) => l.startsWith(`| ${n} |`)).length === 1)],
  ['T32', '附录 B 不变量覆盖三态完备性（16–18）', () => has(appB, '16.') && has(appB, '17.') && has(appB, '18.') && has(appB, 'ROLLED_BACK')],
]

const lines = []
let pass = 0
for (const [id, desc, fn] of checks) {
  let ok = false
  let err = ''
  try { ok = Boolean(fn()) } catch (e) { err = String(e?.message ?? e) }
  if (ok) pass += 1
  lines.push(`${ok ? 'PASS' : 'FAIL'}  ${id}  ${desc}${err ? '  [' + err + ']' : ''}`)
}
const verdict = pass === checks.length ? 'CONSISTENT' : 'INCONSISTENT'
lines.push('', `RESULT: ${pass}/${checks.length} PASS`, `VERDICT: ${verdict}`)
const report = lines.join('\n')
console.log(report)

const outIdx = process.argv.indexOf('--out')
if (outIdx > 0 && process.argv[outIdx + 1]) {
  writeFileSync(process.argv[outIdx + 1], report + '\n', 'utf8')
}
process.exitCode = pass === checks.length ? 0 : 1

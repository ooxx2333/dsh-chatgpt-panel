#!/usr/bin/env node
// V5.2-G3.6.6 cross-check: verify the static claims made in
// V5.2-G3.6.6-DEPLOYMENT-READINESS-ASSESSMENT.md against the repository.
// Read-only: git read commands and file reads only. No network, no Host access.

import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'

const REPO = resolve(import.meta.dirname, '..', '..')
const DOC_DIR = join(REPO, 'docs', 'probe')
const REPORT = join(DOC_DIR, 'V5.2-G3.6.6-DEPLOYMENT-READINESS-ASSESSMENT.md')

const results = []
function check(id, ok, detail) {
  results.push({ id, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${id} ${detail ?? ''}`)
}
function git(...args) {
  return execFileSync('git', ['-C', REPO, ...args], { encoding: 'utf8' }).trim()
}
function read(name) {
  return readFileSync(join(DOC_DIR, name), 'utf8')
}

// A1: baseline commit is HEAD and worktree is clean.
const head = git('rev-parse', 'HEAD')
const baseline = 'cd9e42abb695282c23560ef868f37b03be2d4896'
check('A1-head', head === baseline, `HEAD=${head}`)
// The two cross-check artefacts are untracked by definition before the commit;
// ignore exactly those paths and require no tracked modification / other noise.
const statusLines = git('status', '--porcelain').split('\n').filter(Boolean)
const allowed = /^(\?\?|A ) docs\/probe\/(V5\.2-G3\.6\.6-|g366-readiness-crosscheck)/
const unexpected = statusLines.filter((line) => !allowed.test(line))
check('A1-clean', unexpected.length === 0, `unexpected=${JSON.stringify(unexpected)}`)

// A2: release file set is explicit and has 15 entries, tools/tests excluded.
const releaseFiles = JSON.parse(readFileSync(join(REPO, 'probe', 'release-files.json'), 'utf8'))
const files = releaseFiles.files
check('A2-count', files.length === 15, `files=${files.length}`)
check('A2-no-tools', !files.some((f) => /^(tools|test|test-spec)\//.test(f)), 'tools/test/test-spec absent')
check('A2-has-identity', files.includes('build-identity.js') && files.includes('build-identity.json'), 'identity files in release set')

// A3/A4: deterministic build surface exists.
const releaseSrc = readFileSync(join(REPO, 'probe', 'tools', 'g364-release.js'), 'utf8')
check('A3-commit-time', /commitTime\(repo, full\)/.test(releaseSrc) && !/Date\.now\(\)/.test(releaseSrc.slice(releaseSrc.indexOf('const manifest'))), 'manifest uses commit time, not wall clock')
check('A3-digest-sorted', /\.sort\(\(a, b\) => a\.path\.localeCompare\(b\.path\)\)/.test(releaseSrc), 'digest sorts entries by path')
check('A4-verify-release', /export function verifyRelease/.test(releaseSrc), 'verifyRelease exported')

// A5: identity bracket coverage list.
const identitySrc = readFileSync(join(REPO, 'probe', 'build-identity.js'), 'utf8')
const trackedMatch = identitySrc.match(/TRACKED_FILES\s*=\s*Object\.freeze\(\[([\s\S]*?)\]\)/)
const tracked = trackedMatch ? [...trackedMatch[1].matchAll(/'([^']+)'/g)].map((m) => m[1]) : []
const bracket = ['queue.js', 'v5-endpoints.js', 'v5-http.js', 'v5-audit.js', 'v5-release.js', 'v5-status.js']
const notCovered = ['index.js', 'client.js', 'package.json', 'build-identity.js', 'load-probe.js']
check('A5-tracked-12', tracked.length === 12, `tracked=${tracked.length}`)
check('A5-covers-bracket', bracket.every((f) => tracked.includes(f)), 'bracket files tracked')
check('A5-entry-unprovable', notCovered.every((f) => tracked.includes(f)), 'entry/client/package listed but only hash-bracketed after import')
check('A5-method', /METHOD:\s*'hash-bracket-dynamic-import'/.test(identitySrc), 'method documented')

// A6 (blocker): identity manifest is stale relative to HEAD.
const manifest = JSON.parse(readFileSync(join(REPO, 'probe', 'build-identity.json'), 'utf8'))
check('A6-stale', manifest.sourceCommit !== head, `identity.sourceCommit=${manifest.sourceCommit} HEAD=${head}`)
const probeCommits = git('log', '--oneline', `${manifest.sourceCommit}..${head}`, '--', 'probe').split('\n').filter(Boolean)
check('A6-gap-13', probeCommits.length === 13, `probe commits since identity=${probeCommits.length}`)

// A7: historical snapshot had identity=null and 4 BLOCK conditions.
const g363 = read('V5.2-G3.6.3-RESULT.md')
check('A7-identity-null', /`\/v5\/status\.identity`\s*\|\s*`null`/.test(g363), 'G3.6.3 snapshot identity null')
check('A7-four-blocks', (g363.match(/\*\*BLOCK\*\*/g) ?? []).length >= 4, 'G3.6.3 BLOCK rows')

// B3 (blocker): no immutability tooling (ACL) in the deployment tools.
const toolDir = join(REPO, 'probe', 'tools')
const toolFiles = readdirSync(toolDir).filter((f) => f.endsWith('.js'))
const toolText = toolFiles.map((f) => readFileSync(join(toolDir, f), 'utf8')).join('\n')
check('B3-no-acl', !/icacls|attrib\s+\+R/i.test(toolText), 'no icacls/attrib invocation')

// C1 (blocker): junction metadata capture is not implemented.
check('C1-no-junction-json', !/junction\.json/.test(toolText), 'no junction.json writer in tools')
const backupCli = readFileSync(join(toolDir, 'g364-cli.mjs'), 'utf8')
check('C1-single-root', (backupCli.match(/buildBackupManifest\(/g) ?? []).length <= 1, 'backup CLI builds one manifest per invocation')

// C2/C3: backup verification + restore pre-flight exist and are tested.
const backupSrc = readFileSync(join(toolDir, 'g364-backup.js'), 'utf8')
check('C2-verify', /export function verifyBackup/.test(backupSrc), 'verifyBackup exported')
check('C3-preflight', /BACKUP_SIZE_MISMATCH/.test(backupSrc) && /BACKUP_FILE_CORRUPT/.test(backupSrc), 'pre-flight size/hash checks')
check('C4-nonatomic', !/renameSync\([^)]*toDir/.test(backupSrc), 'restore writes in place (no tree rename)')

// D2-D5 (blocker): execution tooling absent.
check('D2-no-switch-tool', !/mklink|renameSync\(.*current/i.test(toolText), 'no junction switch tool')
check('D3-no-lock', !/deploy-lock\.json/.test(toolText), 'no deploy lock implementation')
check('D6-identity-eval', /export function evaluateHostIdentity/.test(readFileSync(join(toolDir, 'g364-identity.js'), 'utf8')), 'host identity evaluator exists')

// E1': isolated test inventory.
const testFiles = readdirSync(join(REPO, 'probe', 'test')).filter((f) => f.endsWith('.test.mjs'))
check('E1-test-files', testFiles.length === 28, `test files=${testFiles.length}`)

// Report sections required by the task.
const report = readFileSync(REPORT, 'utf8')
for (const [id, needle] of [
  ['R1-verdict', /NOT READY/],
  ['R2-matrix', /## 2\. 部署准入条件矩阵/],
  ['R3-classify', /### 3\.1 BLOCKER/],
  ['R4-gaps', /## 5\. 证据缺口清单/],
  ['R5-order', /## 6\. 部署前必须完成的任务与依赖顺序/],
  ['R6-criteria', /## 7\. 部署准入标准/],
  ['R7-unverified', /## 8\. 本轮未验证事项与边界/],
  ['R8-stale-note', /约 2 小时前、非当前/],
]) check(id, needle.test(report), needle.source)

// No real-environment operation markers.
check('N1-no-real-ops', /0 次真实 Host GET\/POST/.test(report) && /0 次重启\/部署/.test(report), 'report states 0 real ops')

const failed = results.filter((r) => !r.ok)
console.log('')
console.log(`RESULT total=${results.length} pass=${results.length - failed.length} fail=${failed.length}`)
if (failed.length > 0) {
  console.log('FAILED: ' + failed.map((f) => f.id).join(', '))
  process.exitCode = 1
}

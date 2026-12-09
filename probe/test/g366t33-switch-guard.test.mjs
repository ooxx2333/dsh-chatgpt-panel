// V5.2-G3.6.6 T3.3: switch-guard finalization tests.
//   - scenario count: 22 drill scenarios (T1..T19 + T11b + T13b + T13c)
//   - node:test cases: 3 (full drill, wrong expectedCurrent, right expectedCurrent)
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildRelease } from '../tools/g364-release.js'
import { switchCurrent, runSwitchDrill } from '../tools/g366t31-switch-drill.js'

const probeRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const repoRoot = resolve(probeRoot, '..')
const RELEASE_COMMIT = process.env.T31_RELEASE_COMMIT || '00d5fed01c43bf64f55c732a01e06e4a443414b5'

function makeSwitchEnv(root) {
  const A = join(root, 'releases', 'A')
  const B = join(root, 'releases', 'B')
  mkdirSync(A, { recursive: true })
  mkdirSync(B, { recursive: true })
  writeFileSync(join(A, 'a.txt'), 'A\n')
  writeFileSync(join(B, 'b.txt'), 'B\n')
  const current = join(root, 'current')
  execFileSync('cmd', ['/c', 'mklink', '/J', current, A], { stdio: 'pipe' })
  return { A, B, current }
}

test('T3.3 full drill: 22 scenarios pass, junction ends where it started', () => {
  const work = mkdtempSync(join(tmpdir(), 'g366t33-test-'))
  try {
    const releaseDir = join(work, 'release')
    buildRelease({ repo: repoRoot, commit: RELEASE_COMMIT, outDir: releaseDir })
    const { report } = runSwitchDrill({ releaseDir, identityPath: join(releaseDir, 'build-identity.json'), repoRoot })
    const failed = report.scenarios.filter((s) => !s.pass)
    assert.equal(failed.length, 0, `failed: ${failed.map((s) => s.id).join(',')}`)
    assert.equal(report.scenarios.length, 22)
    assert.equal(report.passed, 22)
    const by = (id) => report.scenarios.find((s) => s.id === id)
    assert.equal(by('T11').actual.code, 'TARGET_MISSING')
    assert.equal(by('T11b').actual.detected, true)
    assert.equal(by('T13b').actual.code, 'UNEXPECTED_CURRENT')
    assert.equal(by('T13b').actual.noNewSwapLeftovers, true)
    assert.equal(by('T13b').actual.targetUnchanged, true)
    assert.equal(by('T13c').actual.ok, true)
    assert.equal(report.junction.finalTarget, report.junction.initialTarget)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
})

test('T3.3 switchCurrent rejects a wrong expectedCurrent on the real call path', () => {
  const work = mkdtempSync(join(tmpdir(), 'g366t33-wrong-'))
  try {
    const { A, B, current } = makeSwitchEnv(work)
    // current points at A, the caller claims it should be B.
    const result = switchCurrent({ current, target: A, expectedCurrent: B })
    assert.equal(result.ok, false)
    assert.equal(result.error, 'UNEXPECTED_CURRENT')
    assert.equal(result.stage, 'precheck')
    assert.equal(result.junctionSwitched, false)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
})

test('T3.3 switchCurrent accepts the correct expectedCurrent', () => {
  const work = mkdtempSync(join(tmpdir(), 'g366t33-right-'))
  try {
    const { A, B, current } = makeSwitchEnv(work)
    const result = switchCurrent({ current, target: B, expectedCurrent: A })
    assert.equal(result.ok, true)
    assert.equal(result.junctionSwitched, true)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
})

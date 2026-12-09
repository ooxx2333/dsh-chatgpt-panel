// V5.2-G3.6.6 T3.1: junction-switch drill as a node:test suite.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildRelease } from '../tools/g364-release.js'
import { runSwitchDrill } from '../tools/g366t31-switch-drill.js'

const probeRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const repoRoot = resolve(probeRoot, '..')
const RELEASE_COMMIT = process.env.T31_RELEASE_COMMIT || '00d5fed01c43bf64f55c732a01e06e4a443414b5'

test('T3.1 junction switch / rollback lifecycle passes every scenario', () => {
  const work = mkdtempSync(join(tmpdir(), 'g366t31-test-'))
  try {
    const releaseDir = join(work, 'release')
    buildRelease({ repo: repoRoot, commit: RELEASE_COMMIT, outDir: releaseDir })
    const { report } = runSwitchDrill({ releaseDir, identityPath: join(releaseDir, 'build-identity.json'), repoRoot })
    const failed = report.scenarios.filter((s) => !s.pass)
    assert.equal(failed.length, 0, `failed: ${failed.map((s) => s.id).join(',')}`)
    assert.equal(report.passed, 14)
    const t9 = report.scenarios.find((s) => s.id === 'T9')
    assert.equal(t9.actual.junctionSwitched, true)
    assert.equal(t9.actual.currentPointsTo, 'A')
    assert.equal(t9.actual.filesSame, true)
    assert.equal(t9.actual.digestSame, true)
    assert.equal(report.junction.finalTarget, report.junction.initialTarget)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
})

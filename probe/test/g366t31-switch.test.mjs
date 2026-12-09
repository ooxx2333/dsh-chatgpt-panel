// V5.2-G3.6.6 T3.2: junction switch / rollback drill (19 scenarios) as node:test.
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

test('T3.2 scenarios (T1..T19) keep passing after T3.3', () => {
  const work = mkdtempSync(join(tmpdir(), 'g366t32-test-'))
  try {
    const releaseDir = join(work, 'release')
    buildRelease({ repo: repoRoot, commit: RELEASE_COMMIT, outDir: releaseDir })
    const { report } = runSwitchDrill({ releaseDir, identityPath: join(releaseDir, 'build-identity.json'), repoRoot })
    const failed = report.scenarios.filter((s) => !s.pass)
    assert.equal(failed.length, 0, `failed: ${failed.map((s) => s.id).join(',')}`)
    assert.equal(report.passed, report.scenarios.length)
    assert.equal(report.passed, 22)
    const by = (id) => report.scenarios.find((s) => s.id === id)

    assert.equal(by('T15').actual.rollbackSuccess, true)
    assert.equal(by('T15').actual.identityAccepted, true)
    assert.equal(by('T16').actual.codeIsCorrupt, true)
    assert.equal(by('T16').partialFilesAfterFailure, 0)
    assert.equal(by('T17').actual.stage, 'between-renames')
    assert.equal(by('T17').actual.recovered, true)
    assert.equal(by('T18').actual.stage, 'interrupted-after-swap')
    assert.equal(by('T18').actual.ok, false)
    assert.equal(report.junction.finalTarget, report.junction.initialTarget)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
})


// V5.2-G3.6.6 T3: isolated deploy / rollback drill as a node:test suite.
//
// The drill builds the T2 release from its own commit into a temp dir, then runs
// the whole lifecycle against that copy. No real Host, junction, profile, queue
// or state file is touched.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildRelease } from '../tools/g364-release.js'
import { runDrill } from '../tools/g366t3-drill.js'

const probeRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const repoRoot = resolve(probeRoot, '..')
const RELEASE_COMMIT = process.env.T3_RELEASE_COMMIT || '00d5fed01c43bf64f55c732a01e06e4a443414b5'

test('T3 isolated deploy/rollback drill passes every scenario', () => {
  const work = mkdtempSync(join(tmpdir(), 'g366t3-test-'))
  try {
    const releaseDir = join(work, 'release')
    buildRelease({ repo: repoRoot, commit: RELEASE_COMMIT, outDir: releaseDir })
    const { report } = runDrill({
      releaseDir,
      identityPath: join(releaseDir, 'build-identity.json'),
      repoRoot,
    })
    const failed = report.scenarios.filter((s) => !s.pass)
    assert.equal(failed.length, 0, `failed scenarios: ${failed.map((s) => `${s.id} ${s.scenario}`).join('; ')}`)
    assert.equal(report.passed, 13)
    const s1 = report.scenarios.find((s) => s.id === 'S1')
    assert.equal(s1.toolOk, true)
    assert.equal(s1.includesHidden, true)
    const s7 = report.scenarios.find((s) => s.id === 'S7')
    assert.equal(s7.actual.sameAsBaseline, true)
    assert.ok(s7.actual.fileCount >= 18, `rollback restored ${s7.actual.fileCount} files`)
    const s13 = report.scenarios.find((s) => s.id === 'S13')
    assert.equal(s13.actual.sameAsRelease, true)
    rmSync(work, { recursive: true, force: true })
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
})

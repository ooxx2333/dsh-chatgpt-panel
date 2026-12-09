// V5.2-G3.6.6 T4: isolated deploy runner tests (temp directories only).
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { runDrill } from '../tools/g366t4-drill.js'
import { TERMINAL } from '../tools/g366t4-runner.js'

const repo = process.cwd()
const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim()
const run = runDrill({ repo, commit })
const byId = Object.fromEntries(run.results.map((r) => [r.id, r]))

test('drill runs 15 isolated scenarios and every expectation holds', () => {
  assert.equal(run.results.length, 15)
  const failed = run.results.filter((r) => !r.pass).map((r) => `${r.id}:${r.terminal}`)
  assert.deepEqual(failed, [])
})

test('normal deploy records every fact separately', () => {
  const { facts } = byId['S01-normal']
  assert.equal(facts.terminalState, TERMINAL.SUCCESS)
  assert.equal(facts.releaseVerified, true)
  assert.equal(facts.identityAccepted, true)
  assert.equal(facts.backupVerified, true)
  assert.equal(facts.expectedCurrentAccepted, true)
  assert.equal(facts.junctionSwitched, true)
  assert.equal(facts.rollbackAttempted, false)
})

test('release, identity, backup and expectedCurrent failures stop before any switch', () => {
  for (const id of ['S02-identity-source-mismatch', 'S03-release-file-modified', 'S04-backup-verify-fails', 'S05-expectedCurrent-mismatch']) {
    const { facts } = byId[id]
    assert.equal(facts.junctionSwitched, false, id)
    assert.equal(facts.rollbackAttempted, false, id)
  }
})

test('a junction that moved but failed post-verification is rolled back, not reported ok', () => {
  const { facts } = byId['S08-stop-after-swap-rollback-ok']
  assert.equal(facts.junctionSwitched, true)
  assert.equal(facts.terminalState, TERMINAL.ROLLED_BACK)
  assert.equal(facts.rollbackSuccess, true)
})

test('failed rollback ends BLOCKED with the scene retained and never reports success', () => {
  const { facts, evidence } = byId['S10-rollback-fails-blocked']
  assert.equal(facts.terminalState, TERMINAL.BLOCKED)
  assert.notEqual(facts.terminalState, TERMINAL.SUCCESS)
  assert.equal(facts.rollbackAttempted, true)
  assert.equal(facts.rollbackSuccess, false)
  assert.ok(evidence.facts.currentPointsTo)
})

test('paths outside the allowed root are rejected before any filesystem action', () => {
  for (const id of ['S13-target-outside-allowed-root', 'S14-current-outside-allowed-root']) {
    const { facts } = byId[id]
    assert.equal(facts.terminalState, TERMINAL.INPUT_REJECTED, id)
    assert.equal(facts.releaseVerified, false, id)
    assert.equal(facts.junctionSwitched, false, id)
  }
})

test('stale expectation and missing current are honest mismatches', () => {
  assert.equal(byId['S11-repeat-deploy-stale-expectation'].facts.terminalState, TERMINAL.EXPECTED_CURRENT_MISMATCH)
  assert.equal(byId['S12-current-missing'].facts.currentPointsTo, null)
})

test.after(() => {
  try {
    rmSync(run.root, { recursive: true, force: true })
  } catch {
    /* temp cleanup only */
  }
})

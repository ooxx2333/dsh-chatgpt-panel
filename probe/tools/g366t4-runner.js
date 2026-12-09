// V5.2-G3.6.6 T4: isolated deploy runner state machine.
// Runs entirely against directories under an explicit `allowedRoot` (the drill
// passes a fresh OS temp dir). It never touches the real Host, real junction,
// profile, state files, queue or lock.
//
// Facts are recorded separately and never collapsed into one `ok`:
//   backupVerified / releaseVerified / expectedCurrentAccepted /
//   junctionSwitched / currentPointsTo / identityAccepted /
//   rollbackAttempted / rollbackSuccess / terminalState
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { buildBackupManifest, copyBackup, verifyBackup } from './g364-backup.js'
import { verifyRelease } from './g364-release.js'
import { switchCurrent } from './g366t31-switch-drill.js'

export const DEPLOY_SCHEMA = 'g366t4-deploy/1'

export const TERMINAL = Object.freeze({
  INPUT_REJECTED: 'INPUT_REJECTED',
  RELEASE_INVALID: 'RELEASE_INVALID',
  IDENTITY_INVALID: 'IDENTITY_INVALID',
  BACKUP_INVALID: 'BACKUP_INVALID',
  EXPECTED_CURRENT_MISMATCH: 'EXPECTED_CURRENT_MISMATCH',
  SWITCH_FAILED: 'SWITCH_FAILED',
  SWITCH_FAILED_RECOVERED: 'SWITCH_FAILED_RECOVERED',
  ROLLED_BACK: 'ROLLED_BACK',
  BLOCKED: 'BLOCKED',
  SUCCESS: 'SUCCESS',
})

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')

function canonSafe(path) {
  try {
    return realpathSync.native(path)
  } catch {
    return null
  }
}

function inside(root, path) {
  const r = canonSafe(root)
  const p = canonSafe(path) ?? canonSafe(join(path, '..'))
  if (!r || !p) return false
  return p === r || p.startsWith(`${r}\\`) || p.startsWith(`${r}/`)
}

export function junctionTarget(link) {
  try {
    if (!lstatSync(link).isSymbolicLink()) return null
    return realpathSync.native(readlinkSync(link))
  } catch {
    return null
  }
}

export function verifyDirIdentity(dir, expectCommit = null) {
  try {
    const id = JSON.parse(readFileSync(join(dir, 'build-identity.json'), 'utf8'))
    const names = Object.keys(id.files ?? {})
    if (names.length === 0) return { ok: false, code: 'IDENTITY_EMPTY', checked: 0 }
    if (expectCommit && id.sourceCommit !== expectCommit) return { ok: false, code: 'IDENTITY_SOURCE_MISMATCH', checked: names.length, sourceCommit: id.sourceCommit }
    const bad = names.filter((name) => {
      try {
        return sha256(readFileSync(join(dir, name))) !== id.files[name]
      } catch {
        return true
      }
    })
    return { ok: bad.length === 0, code: bad.length ? 'IDENTITY_FILE_MISMATCH' : null, checked: names.length, mismatches: bad.length, sourceCommit: id.sourceCommit }
  } catch (error) {
    return { ok: false, code: 'IDENTITY_UNREADABLE', error: error.message, checked: 0 }
  }
}

/**
 * Deploy `target` over `current`, expecting `current` to point at `expectedCurrent`.
 * `hooks` exist only to inject failures in the isolated drill:
 *   beforeSwitch()  — throw to fail before the prepare step;
 *   betweenRenames  — boolean, fail after the first rename;
 *   stopAfterSwap   — boolean, crash after both renames;
 *   postIdentity()  — return false to fail the post-switch identity check;
 *   corruptBackup() — mutate the backup dir after it is copied.
 */
export function runDeploy({ current, target, expectedCurrent, allowedRoot, backupDir, expectCommit = null, hooks = {} }) {
  const facts = {
    backupVerified: false,
    releaseVerified: false,
    expectedCurrentAccepted: false,
    junctionSwitched: false,
    currentPointsTo: null,
    identityAccepted: false,
    rollbackAttempted: false,
    rollbackSuccess: false,
    terminalState: 'STARTED',
    stage: 'input',
    error: null,
  }
  const evidence = { current, target, expectedCurrent, backupDir, releaseDigest: null, backupDigest: null, identity: null, switch: null }

  const finish = (terminal, patch = {}) => {
    Object.assign(facts, patch)
    facts.terminalState = terminal
    facts.currentPointsTo = junctionTarget(current)
    evidence.facts = facts
    return { facts, evidence }
  }

  // 1. inputs / allowed root
  if (!inside(allowedRoot, current) || !inside(allowedRoot, target) || !inside(allowedRoot, backupDir)) {
    return finish(TERMINAL.INPUT_REJECTED, { error: 'PATH_OUTSIDE_ALLOWED_ROOT' })
  }
  if (!canonSafe(target)) {
    return finish(TERMINAL.INPUT_REJECTED, { error: 'TARGET_MISSING' })
  }

  // 2. release integrity
  const release = verifyRelease({ dir: target })
  evidence.releaseDigest = release.digest ?? null
  if (!release.ok) {
    return finish(TERMINAL.RELEASE_INVALID, { error: release.reasons?.[0]?.code ?? 'RELEASE_INVALID' })
  }
  facts.releaseVerified = true

  // 3. release identity
  const identity = verifyDirIdentity(target, expectCommit)
  evidence.identity = identity
  if (!identity.ok) {
    return finish(TERMINAL.IDENTITY_INVALID, { error: identity.code })
  }

  // 4. expectedCurrent
  const expectedReal = canonSafe(expectedCurrent)
  const currentReal = junctionTarget(current)
  facts.currentPointsTo = currentReal
  if (!expectedReal || currentReal !== expectedReal) {
    return finish(TERMINAL.EXPECTED_CURRENT_MISMATCH, { error: 'UNEXPECTED_CURRENT' })
  }
  facts.expectedCurrentAccepted = true

  // 5. backup of the running release, then verify the backup
  facts.stage = 'backup'
  try {
    const manifest = buildBackupManifest({ root: expectedReal, kind: 'plugin-tree' })
    copyBackup({ root: expectedReal, outDir: backupDir, manifest })
    if (typeof hooks.corruptBackup === 'function') hooks.corruptBackup(backupDir)
    const verified = verifyBackup({ dir: backupDir, manifest })
    evidence.backupDigest = verified.digest ?? null
    facts.backupVerified = verified.ok === true
  } catch (error) {
    facts.backupVerified = false
    evidence.backupError = error.message
  }
  if (!facts.backupVerified) {
    return finish(TERMINAL.BACKUP_INVALID, { error: 'BACKUP_NOT_VERIFIED' })
  }

  // 6. prepare + switch
  facts.stage = 'switch'
  if (typeof hooks.beforeSwitch === 'function') {
    try {
      hooks.beforeSwitch()
    } catch (error) {
      evidence.switch = { ok: false, stage: 'prepare', error: `PREPARE_FAILED:${error.message}` }
      return finish(TERMINAL.SWITCH_FAILED, { error: evidence.switch.error })
    }
  }
  const sw = switchCurrent({
    current,
    target,
    expectedCurrent,
    failBetweenRenames: hooks.betweenRenames === true,
    stopAfterSwap: hooks.stopAfterSwap === true,
  })
  evidence.switch = sw
  facts.junctionSwitched = sw.junctionSwitched
  facts.currentPointsTo = junctionTarget(current)

  const attemptRollback = (terminalIfOk, errorCode) => {
    facts.rollbackAttempted = true
    const rb = switchCurrent({ current, target: expectedCurrent })
    facts.rollbackSuccess = rb.ok === true && junctionTarget(current) === canonSafe(expectedCurrent)
    facts.currentPointsTo = junctionTarget(current)
    evidence.rollback = { ok: rb.ok, stage: rb.stage, error: rb.error ?? null }
    facts.error = errorCode
    return finish(facts.rollbackSuccess ? terminalIfOk : TERMINAL.BLOCKED, {})
  }

  if (!sw.ok) {
    if (facts.currentPointsTo === expectedReal) {
      // Nothing moved (or the first rename was recovered): safe, no switch.
      return finish(sw.stage === 'between-renames' ? TERMINAL.SWITCH_FAILED_RECOVERED : TERMINAL.SWITCH_FAILED, {
        error: sw.error ?? 'SWITCH_FAILED',
      })
    }
    // The junction moved but the call did not claim success: roll back.
    return attemptRollback(TERMINAL.ROLLED_BACK, sw.error ?? 'SWITCH_UNVERIFIED')
  }

  // 7. post-switch path + release + identity re-verification
  facts.stage = 'post-verify'
  if (junctionTarget(current) !== canonSafe(target)) {
    return attemptRollback(TERMINAL.ROLLED_BACK, 'CURRENT_POINTS_ELSEWHERE')
  }
  const postRelease = verifyRelease({ dir: target })
  const postIdentity = verifyDirIdentity(target, expectCommit)
  evidence.postIdentity = postIdentity
  const hookOk = typeof hooks.postIdentity === 'function' ? hooks.postIdentity(target) !== false : true
  if (!postRelease.ok || !postIdentity.ok || !hookOk) {
    return attemptRollback(TERMINAL.ROLLED_BACK, 'POST_VERIFY_FAILED')
  }
  facts.identityAccepted = true

  return finish(TERMINAL.SUCCESS)
}

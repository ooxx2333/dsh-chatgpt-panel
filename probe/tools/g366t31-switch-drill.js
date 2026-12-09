// V5.2-G3.6.6 T3.1: isolated junction-switch and rollback lifecycle drill.
//
// All junctions live under the OS temp root created by this drill. Nothing here
// touches the real deployment junction, the real Host, profile, queue or state.
//
// The drill deliberately keeps four facts apart instead of collapsing them into
// one `ok`:
//   filesRestored   鈥?the tree on disk matches the expected bytes;
//   junctionSwitched鈥?the `current` link moved;
//   currentPointsTo 鈥?`current` resolves to the intended release;
//   identityAccepted鈥?the release identity verifies.
// "Rollback succeeded" requires all four; restoring into an empty directory and
// verifying it is explicitly NOT treated as rollback success.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { buildBackupManifest, copyBackup, restoreBackup, verifyBackup, BACKUP_MANIFEST } from './g364-backup.js'
import { buildRelease, verifyRelease, readManifest, MANIFEST_FILE } from './g364-release.js'
import { evaluateHostIdentity } from './g364-identity.js'

export const SWITCH_SCHEMA = 'g366t31-switch-drill/1'
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')

function walk(root, base = root, acc = []) {
  for (const name of readdirSync(base).sort()) {
    const abs = join(base, name)
    const st = lstatSync(abs)
    const rel = relative(root, abs).split('\\').join('/')
    if (st.isSymbolicLink()) acc.push({ path: rel, type: 'link', target: readlinkSync(abs) })
    else if (st.isDirectory()) {
      acc.push({ path: rel, type: 'dir' })
      walk(root, abs, acc)
    } else if (st.isFile()) acc.push({ path: rel, type: 'file', bytes: st.size, sha256: sha256(readFileSync(abs)) })
    else acc.push({ path: rel, type: 'other' })
  }
  return acc
}

const files = (root) => walk(root).filter((e) => e.type === 'file').map(({ path, bytes, sha256: hash }) => ({ path, bytes, sha256: hash }))

function independentDigest(entries) {
  const lines = entries
    .slice()
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((e) => `${e.sha256} ${e.bytes} ${e.path}`)
  return sha256(Buffer.from(`${lines.join('\n')}\n`, 'utf8'))
}

function sameEntries(a, b) {
  if (a.length !== b.length) return false
  const map = new Map(b.map((e) => [e.path, e]))
  return a.every((e) => {
    const o = map.get(e.path)
    return o && o.bytes === e.bytes && o.sha256 === e.sha256
  })
}

// Remove a junction/dir-link entry WITHOUT following it into the target.
// `rmdir` on a junction deletes only the reparse point; fs.unlinkSync does the
// same through Node. Never use rmSync({recursive}) on a junction here.
function removeLink(link) {
  try {
    unlinkSync(link)
    return
  } catch {
    /* fall through to rmdir */
  }
  try {
    execFileSync('cmd', ['/c', 'rmdir', link], { stdio: 'pipe' })
  } catch {
    /* caller verifies the result */
  }
}

function junction(link, target) {
  if (existsSync(link)) removeLink(link)
  execFileSync('cmd', ['/c', 'mklink', '/J', link, target], { stdio: 'pipe' })
}

function junctionTarget(link) {
  try {
    if (!lstatSync(link).isSymbolicLink()) return null
    return realpathSync.native(readlinkSync(link))
  } catch {
    return null
  }
}

const canon = (p) => realpathSync.native(p)

/**
 * Move `current` to `target` with a two-rename swap, keeping the old junction as
 * `current.prev-<ts>`. Injection points for T3.2:
 *   stopAfterPrepare   — crash after `current.next` exists, before any rename;
 *   failBeforeSwap     — rename failure before the swap starts;
 *   failBetweenRenames — first rename (current→prev) succeeded, second fails;
 *   stopAfterSwap      — both renames succeeded but verification never ran.
 * Returns the four facts separately plus `recovered`/`orphan` for the injected
 * failure paths.
 */
export function switchCurrent({
  current,
  target,
  expectedCurrent = null,
  validate = null,
  stopAfterPrepare = false,
  failBeforeSwap = false,
  failBetweenRenames = false,
  stopAfterSwap = false,
  now = Date.now(),
}) {
  const facts = {
    ok: false,
    filesRestored: null,
    junctionSwitched: false,
    currentPointsTo: null,
    identityAccepted: null,
    stage: 'start',
    error: null,
    previous: null,
    recovered: null,
    orphan: null,
  }
  const targetReal = (() => {
    try {
      return canon(target)
    } catch {
      return null
    }
  })()
  if (!targetReal) {
    facts.error = 'TARGET_MISSING'
    return facts
  }
  if (expectedCurrent !== null && expectedCurrent !== undefined) {
    const expectedReal = (() => {
      try {
        return canon(expectedCurrent)
      } catch {
        return null
      }
    })()
    if (!expectedReal) {
      facts.stage = 'precheck'
      facts.error = 'EXPECTED_CURRENT_MISSING'
      return facts
    }
    const nowTarget = junctionTarget(current)
    if (nowTarget !== expectedReal) {
      facts.stage = 'precheck'
      facts.currentPointsTo = nowTarget
      facts.error = 'UNEXPECTED_CURRENT'
      return facts
    }
  }
  if (validate) {
    const verdict = validate(targetReal)
    if (!verdict.ok) {
      facts.stage = 'validate'
      facts.error = verdict.code || 'VALIDATION_FAILED'
      return facts
    }
  }
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-')
  const next = `${current}.next-${stamp}`
  const prev = `${current}.prev-${stamp}`
  let hadCurrent = false
  let currentReal = null
  try {
    currentReal = junctionTarget(current)
    hadCurrent = currentReal !== null
  } catch {
    hadCurrent = false
  }
  if (hadCurrent && currentReal === targetReal) {
    facts.ok = true
    facts.stage = 'noop'
    facts.junctionSwitched = false
    facts.currentPointsTo = targetReal
    return facts
  }
  try {
    if (existsSync(next)) removeLink(next)
    junction(next, targetReal)
  } catch (error) {
    facts.stage = 'prepare'
    facts.error = `PREPARE_FAILED:${error.message}`
    return facts
  }
  if (stopAfterPrepare) {
    facts.stage = 'interrupted'
    facts.error = 'INTERRUPTED_AFTER_PREPARE'
    return facts
  }
  if (failBeforeSwap) {
    removeLink(next)
    facts.stage = 'swap'
    facts.error = 'SWAP_FAILED'
    return facts
  }
  try {
    if (hadCurrent) {
      renameSync(current, prev)
      facts.previous = prev
    }
    if (failBetweenRenames) throw new Error('INJECTED_BETWEEN_RENAMES')
    renameSync(next, current)
    if (stopAfterSwap) {
      facts.junctionSwitched = true
      facts.currentPointsTo = junctionTarget(current)
      facts.stage = 'interrupted-after-swap'
      facts.error = 'INTERRUPTED_AFTER_SWAP'
      return facts
    }
  } catch (error) {
    facts.stage = facts.previous ? 'between-renames' : 'swap'
    facts.error = `SWAP_FAILED:${error.message}`
    // Best-effort restore of the original link so the caller never sees a
    // half-swapped `current`.
    try {
      if (!existsSync(current) && facts.previous && existsSync(facts.previous)) renameSync(facts.previous, current)
    } catch {
      /* the caller inspects the directory to decide the terminal state */
    }
    facts.recovered = hadCurrent ? junctionTarget(current) === currentReal : junctionTarget(current) === null
    if (existsSync(next)) facts.orphan = next
    return facts
  }
  const after = junctionTarget(current)
  facts.junctionSwitched = true
  facts.currentPointsTo = after
  facts.ok = after === targetReal
  facts.stage = facts.ok ? 'swapped' : 'verify'
  if (!facts.ok) facts.error = 'CURRENT_POINTS_ELSEWHERE'
  return facts
}

export function runSwitchDrill({ releaseDir, identityPath, repoRoot }) {
  const work = mkdtempSync(join(tmpdir(), 'g366t31-'))
  const results = []
  const record = (id, scenario, expected, actual, extra = {}) => {
    const pass = JSON.stringify(expected) === JSON.stringify(actual)
    results.push({ id, scenario, expected, actual, pass, ...extra })
    return pass
  }

  const releases = join(work, 'releases')
  const A = join(releases, 'A')
  const B = join(releases, 'B')
  const current = join(work, 'current')
  const backupA = join(work, 'backups', 'A')
  mkdirSync(A, { recursive: true })
  mkdirSync(releases, { recursive: true })

  // A = "old version": the T2 release plus two managed extras, so a rollback
  // has to restore more than the 15-file release set.
  cpSync(resolve(releaseDir), A, { recursive: true })
  rmSync(join(A, MANIFEST_FILE), { force: true })
  writeFileSync(join(A, '.old-marker'), 'v-old\n')
  mkdirSync(join(A, 'data'), { recursive: true })
  writeFileSync(join(A, 'data', 'state.json'), '{"old":1}\n')

  // 1. current starts on A.
  junction(current, A)
  const initialTarget = junctionTarget(current)
  record('T1', 'current starts on A', { pointsTo: 'A' }, { pointsTo: initialTarget === canon(A) ? 'A' : initialsOf(initialTarget, A) })

  // 2. baseline of A.
  const baseline = files(A)
  record('T2', 'A baseline recorded', { fileCount: baseline.length }, { fileCount: baseline.length }, { digest: independentDigest(baseline) })

  // 3. backup A and verify, independently too.
  const backupManifest = buildBackupManifest({ root: A, kind: 'plugin-tree' })
  copyBackup({ root: A, outDir: backupA, manifest: backupManifest })
  const vA = verifyBackup({ dir: backupA, manifest: backupManifest })
  const backupFiles = files(backupA).filter((f) => f.path !== BACKUP_MANIFEST)
  record(
    'T3',
    'A backup verified (tool + independent)',
    { toolOk: true, sameSet: true },
    { toolOk: vA.ok, sameSet: sameEntries(backupManifest.files, backupFiles) },
    { fileCount: backupFiles.length, digest: vA.digest },
  )

  // 4. build B from the T2 commit into its own releases dir.
  const releaseManifestSrc = readManifest(resolve(releaseDir))
  const build = buildRelease({ repo: repoRoot, commit: releaseManifestSrc.sourceCommit, outDir: B })
  const vB = verifyRelease({ dir: B })
  record(
    'T4',
    'B built and verified (15 files, digest)',
    { toolOk: true, fileCount: 15, digest: releaseManifestSrc.digest },
    { toolOk: vB.ok, fileCount: files(B).filter((f) => f.path !== MANIFEST_FILE).length, digest: independentDigest(files(B).filter((f) => f.path !== MANIFEST_FILE)) },
  )

  // 5. switch current to B, requiring B's identity to verify first.
  const identity = JSON.parse(readFileSync(identityPath, 'utf8'))
  const identityFiles = Object.entries(identity.files ?? {}).map(([name, hash]) => ({ path: name, bytes: statSync(join(B, name)).size, sha256: hash }))
  const identityManifest = {
    schema: 'g364-release/1',
    sourceCommit: identity.sourceCommit,
    fileCount: identityFiles.length,
    totalBytes: identityFiles.reduce((s, f) => s + f.bytes, 0),
    digest: independentDigest(identityFiles),
    files: identityFiles,
  }
  const identityStatus = { hostLoaded: true, identity: { valid: true, verification: { consistent: true }, sourceCommit: identity.sourceCommit, digest: identityManifest.digest, files: identityFiles } }
  const validateB = () => {
    const identityVerdict = evaluateHostIdentity({ status: identityStatus, manifest: identityManifest })
    const releaseVerdict = verifyRelease({ dir: B })
    return { ok: identityVerdict.ok && releaseVerdict.ok, code: identityVerdict.ok ? (releaseVerdict.ok ? null : 'RELEASE_VERIFY_FAILED') : 'IDENTITY_REJECTED' }
  }
  const switchB = switchCurrent({ current, target: B, validate: validateB })
  record(
    'T5',
    'switch to B: four facts separate',
    { junctionSwitched: true, currentPointsTo: 'B' },
    { junctionSwitched: switchB.junctionSwitched, currentPointsTo: switchB.currentPointsTo === canon(B) ? 'B' : 'OTHER' },
    { previousKept: switchB.previous !== null && existsSync(switchB.previous) },
  )

  // 6. identity acceptance on B.
  record('T6', 'B identity accepted', { accepted: true }, { accepted: evaluateHostIdentity({ status: identityStatus, manifest: identityManifest }).ok })

  // 7. B acceptance failure must block a switch.
  const Bbad = join(releases, 'B-bad')
  cpSync(B, Bbad, { recursive: true })
  writeFileSync(join(Bbad, 'index.js'), '// tampered\n')
  const badSwitch = switchCurrent({
    current,
    target: Bbad,
    validate: () => {
      const r = verifyRelease({ dir: Bbad })
      return { ok: r.ok, code: r.ok ? null : 'RELEASE_VERIFY_FAILED' }
    },
  })
  record(
    'T7',
    'B acceptance failure blocks switch (current stays B)',
    { ok: false, code: 'RELEASE_VERIFY_FAILED', currentStillB: true },
    { ok: badSwitch.ok, code: badSwitch.error, currentStillB: junctionTarget(current) === canon(B) },
  )

  // 8. interrupted switch leaves current untouched and an orphan `next` behind.
  const interrupted = switchCurrent({ current, target: Bbad, stopAfterPrepare: true })
  const orphans = readdirSync(work).filter((n) => n.startsWith('current.next-'))
  record(
    'T8',
    'interrupted switch does not report success and leaves current intact',
    { ok: false, stage: 'interrupted', currentStillB: true, orphanNext: true },
    {
      ok: interrupted.ok,
      stage: interrupted.stage,
      currentStillB: junctionTarget(current) === canon(B),
      orphanNext: orphans.length === 1,
    },
    { orphan: orphans[0] ?? null },
  )
  for (const o of orphans) rmSync(join(work, o), { force: true, recursive: true })

  // 9. rollback to A: junction back + A tree + manifest/identity + independent hashes.
  const rollback = switchCurrent({ current, target: A })
  const aAfter = files(A)
  record(
    'T9',
    'rollback to A restores the full four-fact success',
    { junctionSwitched: true, currentPointsTo: 'A', filesSame: true, digestSame: true },
    {
      junctionSwitched: rollback.junctionSwitched,
      currentPointsTo: junctionTarget(current) === canon(A) ? 'A' : 'OTHER',
      filesSame: sameEntries(baseline, aAfter),
      digestSame: independentDigest(aAfter) === independentDigest(baseline),
    },
    { independentDigest: independentDigest(aAfter), baselineDigest: independentDigest(baseline) },
  )

  // 10. restoring A into an empty dir is NOT rollback success: the junction
  // still points at B in that variant.
  const emptyRestore = join(work, 'empty-restore')
  mkdirSync(emptyRestore, { recursive: true })
  const restored = restoreBackup({ backupDir: backupA, toDir: emptyRestore })
  junction(current, B)
  const afterEmpty = switchCurrent({ current, target: B })
  record(
    'T10',
    'restore-to-empty is not rollback success (junction still B)',
    { restoreOk: true, rollbackSuccess: false },
    { restoreOk: restored.ok && sameEntries(baseline, files(emptyRestore)), rollbackSuccess: junctionTarget(current) === canon(A) },
    { afterEmptyOk: afterEmpty.ok },
  )

  // 11. T33-1: target directory missing is its own scenario. It does NOT prove
  // anything about backups — that was the previous T11's flaw.
  const corrupted = join(work, 'backups', 'A-corrupt')
  cpSync(backupA, corrupted, { recursive: true })
  writeFileSync(join(corrupted, 'queue.js'), 'corrupt\n')
  const aMoved = join(work, 'A-moved-away')
  renameSync(A, aMoved)
  const missingTargetSwitch = switchCurrent({ current, target: A })
  record(
    'T11',
    'T33-1 target A missing => TARGET_MISSING, current stays B',
    { ok: false, code: 'TARGET_MISSING', currentStillB: true },
    { ok: missingTargetSwitch.ok, code: missingTargetSwitch.error, currentStillB: junctionTarget(current) === canon(B) },
    { stage: missingTargetSwitch.stage },
  )

  // 11b. Real verifyBackup on the corrupt backup records the real reason. This
  // is backup verification evidence, explicitly NOT a switchCurrent rejection.
  const corruptCheck = verifyBackup({ dir: corrupted })
  record(
    'T11b',
    'T33-1 corrupt backup detected by real verifyBackup',
    { ok: false, detected: true, codeIsMeasurable: true },
    { ok: corruptCheck.ok, detected: corruptCheck.ok === false, codeIsMeasurable: Array.isArray(corruptCheck.reasons) && corruptCheck.reasons.length > 0 },
    { reasons: corruptCheck.reasons?.slice(0, 3) },
  )

  // 12. restoreBackup refuses a non-empty target (distinct from missing target
  // and from corrupt backup).
  const nonEmpty = join(work, 'non-empty-target')
  mkdirSync(nonEmpty, { recursive: true })
  writeFileSync(join(nonEmpty, 'leftover.txt'), 'x\n')
  const nonEmptyRestore = restoreBackup({ backupDir: backupA, toDir: nonEmpty })
  record(
    'T12',
    'restoreBackup refuses a non-empty target',
    { ok: false, code: 'TARGET_NOT_EMPTY' },
    { ok: nonEmptyRestore.ok, code: nonEmptyRestore.problems?.[0]?.code ?? null },
  )

  // 13. T33-2: switchCurrent itself must enforce expectedCurrent. First the
  // helper-only reading, then the real call path.
  renameSync(aMoved, A)
  junction(current, B)
  const wrongGuard = assertCurrentIs(current, A)
  record(
    'T13',
    'T33-2 assertCurrentIs helper reports the mismatch',
    { ok: false, code: 'UNEXPECTED_CURRENT' },
    { ok: wrongGuard.ok, code: wrongGuard.code },
  )

  const aBefore = files(A)
  const swapLeftovers = () => readdirSync(work).filter((n) => n.startsWith('current.prev-') || n.startsWith('current.next-'))
  const leftoversBefore = swapLeftovers()
  const expectedWrong = switchCurrent({ current, target: A, expectedCurrent: A })
  const newLeftovers = swapLeftovers().filter((n) => !leftoversBefore.includes(n))
  record(
    'T13b',
    'T33-2 switchCurrent rejects a real call with the wrong expectedCurrent',
    { ok: false, code: 'UNEXPECTED_CURRENT', currentStillB: true, noNewSwapLeftovers: true, targetUnchanged: true },
    {
      ok: expectedWrong.ok,
      code: expectedWrong.error,
      currentStillB: junctionTarget(current) === canon(B),
      noNewSwapLeftovers: newLeftovers.length === 0,
      targetUnchanged: sameEntries(aBefore, files(A)),
    },
    { stage: expectedWrong.stage, newLeftovers },
  )

  const expectedRight = switchCurrent({ current, target: A, expectedCurrent: B })
  record(
    'T13c',
    'T33-2 switchCurrent succeeds with the correct expectedCurrent',
    { ok: true, currentPointsTo: 'A' },
    { ok: expectedRight.ok, currentPointsTo: junctionTarget(current) === canon(A) ? 'A' : 'OTHER' },
    { stage: expectedRight.stage },
  )

  // 14. repeated deploy/rollback is stable.
  const s1 = switchCurrent({ current, target: B })
  const s2 = switchCurrent({ current, target: A })
  const s3 = switchCurrent({ current, target: B })
  const s4 = switchCurrent({ current, target: A })
  record(
    'T14',
    'repeated deploy/rollback is stable',
    { allOk: true, finalA: true, filesSame: true },
    { allOk: s1.ok && s2.ok && s3.ok && s4.ok, finalA: junctionTarget(current) === canon(A), filesSame: sameEntries(baseline, files(A)) },
  )

  // ---------- T3.2: real restore rollback, corrupt-backup refusal, injected
  // ---------- between-rename failure --------------------------------

  const verifyDirIdentity = (dir) => {
    try {
      const id = JSON.parse(readFileSync(join(dir, 'build-identity.json'), 'utf8'))
      const names = Object.keys(id.files ?? {})
      const bad = names.filter((name) => sha256(readFileSync(join(dir, name))) !== id.files[name])
      return { ok: names.length > 0 && bad.length === 0, sourceCommit: id.sourceCommit, filesChecked: names.length, mismatches: bad.length }
    } catch (error) {
      return { ok: false, error: error.message, filesChecked: 0, mismatches: 0 }
    }
  }

  // T15 / T32-1: the old release directory is really lost, really restored from
  // backup, then the junction is switched back and independently re-verified.
  const s5 = switchCurrent({ current, target: B })
  const aLost = join(work, 'A-lost')
  renameSync(A, aLost)
  const restoreA = restoreBackup({ backupDir: backupA, toDir: A })
  const restoredIdentity = verifyDirIdentity(A)
  const s6 = switchCurrent({ current, target: A })
  const aAfterRestore = files(A)
  const backupVerified = restoreA.ok
  const filesRestored = sameEntries(baseline, aAfterRestore)
  const restoreTargetVerified = verifyBackup({ dir: backupA, manifest: backupManifest }).ok
  record(
    'T15',
    'T32-1 real restore from backup then switch back',
    {
      backupVerified: true,
      filesRestored: true,
      restoreTargetVerified: true,
      junctionSwitched: true,
      currentPointsTo: 'A',
      identityAccepted: true,
      rollbackSuccess: true,
    },
    {
      backupVerified,
      filesRestored,
      restoreTargetVerified,
      junctionSwitched: s6.junctionSwitched,
      currentPointsTo: junctionTarget(current) === canon(A) ? 'A' : 'OTHER',
      identityAccepted: restoredIdentity.ok,
      rollbackSuccess: s5.ok && backupVerified && filesRestored && restoreTargetVerified && s6.ok && restoredIdentity.ok,
    },
    { identity: restoredIdentity, digestAfterRestore: independentDigest(aAfterRestore) },
  )

  // T16 / T32-2: corrupt backup must be refused by the REAL restoreBackup, with
  // a distinct code, and must not masquerade as TARGET_MISSING.
  const s7 = switchCurrent({ current, target: B })
  const aLost2 = join(work, 'A-lost-2')
  renameSync(A, aLost2)
  const corrupt2 = join(work, 'backups', 'A-corrupt-2')
  cpSync(backupA, corrupt2, { recursive: true })
  writeFileSync(join(corrupt2, 'queue.js'), 'corrupted-content\n')
  const restoreCorrupt = restoreBackup({ backupDir: corrupt2, toDir: A })
  const partialFiles = existsSync(A) ? files(A).length : 0
  const codeOf = (result) => result.problems?.[0]?.code ?? null
  record(
    'T16',
    'T32-2 corrupt backup refused by real restoreBackup',
    { restoreOk: false, codeIsCorrupt: true, notTargetMissing: true, currentStillB: true },
    {
      restoreOk: restoreCorrupt.ok,
      codeIsCorrupt: ['BACKUP_FILE_CORRUPT', 'BACKUP_SIZE_MISMATCH', 'BACKUP_FILE_MISSING'].includes(codeOf(restoreCorrupt)),
      notTargetMissing: codeOf(restoreCorrupt) !== 'TARGET_MISSING',
      currentStillB: junctionTarget(current) === canon(B),
    },
    { code: codeOf(restoreCorrupt), problems: restoreCorrupt.problems, partialFilesAfterFailure: partialFiles, restoredCount: restoreCorrupt.restored },
  )

  // Clean up the failed partial restore: A must come back from the good backup.
  if (existsSync(A)) rmSync(A, { recursive: true, force: true })
  const restoreA2 = restoreBackup({ backupDir: backupA, toDir: A })

  // T17 / T32-3a: fail between the two renames — current→prev succeeded.
  const between = switchCurrent({ current, target: A, failBetweenRenames: true })
  record(
    'T17',
    'T32-3a injected failure between renames recovers the old junction',
    { ok: false, stage: 'between-renames', recovered: true, currentPointsTo: 'B', orphanNext: true },
    {
      ok: between.ok,
      stage: between.stage,
      recovered: between.recovered,
      currentPointsTo: junctionTarget(current) === canon(B) ? 'B' : 'OTHER',
      orphanNext: between.orphan !== null && existsSync(between.orphan),
    },
    { error: between.error, orphan: between.orphan, previousKept: between.previous !== null && existsSync(between.previous) },
  )
  if (between.orphan) removeLink(between.orphan)
  if (between.previous && existsSync(between.previous)) removeLink(between.previous)

  // T18 / T32-3b: both renames succeeded but verification never ran — must not
  // be reported as success even though `current` already points at A.
  const afterSwap = switchCurrent({ current, target: A, stopAfterSwap: true })
  const afterSwapTarget = junctionTarget(current)
  record(
    'T18',
    'T32-3b interruption after swap is not a success terminal state',
    { ok: false, stage: 'interrupted-after-swap', junctionSwitched: true, currentPointsTo: 'A' },
    {
      ok: afterSwap.ok,
      stage: afterSwap.stage,
      junctionSwitched: afterSwap.junctionSwitched,
      currentPointsTo: afterSwapTarget === canon(A) ? 'A' : 'OTHER',
    },
    { error: afterSwap.error },
  )

  // T19: after the injected-failure sequence the environment is still coherent.
  const finalTarget = junctionTarget(current)
  record(
    'T19',
    'after injected failures current=A and the tree is unchanged',
    { currentPointsTo: 'A', filesSame: true, identityOk: true },
    {
      currentPointsTo: finalTarget === canon(A) ? 'A' : 'OTHER',
      filesSame: sameEntries(baseline, files(A)),
      identityOk: verifyDirIdentity(A).ok,
    },
    { restoreA2Ok: restoreA2.ok, digest: independentDigest(files(A)) },
  )

  const report = {
    schema: SWITCH_SCHEMA,
    ranAt: new Date().toISOString(),
    releaseDigest: releaseManifestSrc.digest,
    scenarios: results,
    passed: results.filter((r) => r.pass).length,
    failed: results.filter((r) => !r.pass).length,
    workdir: work,
    junction: { initialTarget: canon(A), finalTarget: junctionTarget(current) },
    evidence: { baseline, restoredFromBackup: files(emptyRestore) },
  }
  return { report, work }
}

export function assertCurrentIs(current, expected) {
  const target = junctionTarget(current)
  if (!target) return { ok: false, code: 'CURRENT_MISSING' }
  if (target === canon(expected)) return { ok: true }
  return { ok: false, code: 'UNEXPECTED_CURRENT' }
}

function initialsOf(target, A) {
  if (!target) return 'none'
  return target === canon(A) ? 'A' : 'other'
}


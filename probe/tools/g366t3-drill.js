// V5.2-G3.6.6 T3: isolated deployment / rollback drill.
//
// Everything runs in a temp directory under the OS temp root. Nothing here
// touches the real Host, the real deployment junction, the profile, the queue
// or any state file. The drill drives the G3.6.4 release/backup/restore tools
// and independently re-checks every filesystem result, because `ok:true` is
// never accepted on its own.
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
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import {
  buildBackupManifest,
  copyBackup,
  restoreBackup,
  verifyBackup,
  BACKUP_MANIFEST,
} from './g364-backup.js'
import { buildRelease, verifyRelease, readManifest, digestEntries, MANIFEST_FILE } from './g364-release.js'
import { evaluateHostIdentity } from './g364-identity.js'

export const DRILL_SCHEMA = 'g366t3-drill/1'
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')

function walk(root, base = root, acc = []) {
  for (const name of readdirSync(base).sort()) {
    const abs = join(base, name)
    const st = lstatSync(abs)
    const rel = relative(root, abs).split('\\').join('/')
    if (st.isSymbolicLink()) acc.push({ path: rel, type: 'link' })
    else if (st.isDirectory()) {
      acc.push({ path: rel, type: 'dir' })
      walk(root, abs, acc)
    } else if (st.isFile()) acc.push({ path: rel, type: 'file', bytes: st.size, sha256: sha256(readFileSync(abs)) })
    else acc.push({ path: rel, type: 'other' })
  }
  return acc
}

function fileEntries(root) {
  return walk(root).filter((e) => e.type === 'file').map(({ path, bytes, sha256: hash }) => ({ path, bytes, sha256: hash }))
}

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
    const other = map.get(e.path)
    return other && other.bytes === e.bytes && other.sha256 === e.sha256
  })
}

function fakeStatus(identity, { mutate = null } = {}) {
  const files = identity.files.map((f) => ({ path: f.path, bytes: f.bytes, sha256: f.sha256 }))
  if (mutate === 'hash') files[0].sha256 = 'a'.repeat(64)
  if (mutate === 'drop') files.pop()
  if (mutate === 'extra') files.push({ path: 'extra.js', bytes: 1, sha256: 'b'.repeat(64) })
  const digest = independentDigest(files)
  return {
    hostLoaded: true,
    identity: {
      valid: true,
      verification: { consistent: true },
      sourceCommit: identity.sourceCommit,
      generatedAt: identity.generatedAt,
      digest,
      files,
    },
  }
}

function identityManifest(identity) {
  const files = identity.files.map((f) => ({ path: f.path, bytes: f.bytes, sha256: f.sha256 }))
  return {
    schema: 'g364-release/1',
    generator: 't3-drill',
    sourceCommit: identity.sourceCommit,
    commitTime: null,
    releaseRoot: 'probe',
    fileCount: files.length,
    totalBytes: files.reduce((sum, e) => sum + e.bytes, 0),
    digest: independentDigest(files),
    files,
  }
}

function makeJunction(link, target) {
  execFileSync('cmd', ['/c', 'mklink', '/J', link, target], { stdio: 'pipe' })
}

export function runDrill({ releaseDir, identityPath, repoRoot }) {
  const work = mkdtempSync(join(tmpdir(), 'g366t3-'))
  const results = []
  const record = (id, scenario, expected, actual, extra = {}) => {
    const pass = JSON.stringify(expected) === JSON.stringify(actual)
    results.push({ id, scenario, expected, actual, pass, ...extra })
    return pass
  }

  const release = resolve(releaseDir)
  const rawIdentity = JSON.parse(readFileSync(identityPath, 'utf8'))
  // build-identity.json stores `files` as a { name: sha256 } object; the drill
  // needs the same { path, bytes, sha256 } shape the Host exposes at runtime.
  const identity = {
    sourceCommit: rawIdentity.sourceCommit,
    generatedAt: rawIdentity.generatedAt,
    files: Object.entries(rawIdentity.files ?? {}).map(([name, hash]) => {
      const abs = join(release, name)
      const st = statSync(abs)
      return { path: name, bytes: st.size, sha256: hash }
    }),
  }
  const releaseManifest = readManifest(release)
  const baseline = join(work, 'predeploy')

  // A simulated plugin tree is deliberately larger than the 15-file release:
  // hidden files, an extra data dir and a managed state file must all be backed
  // up, otherwise rollback would silently lose them.
  cpSync(release, baseline, { recursive: true })
  rmSync(join(baseline, MANIFEST_FILE), { force: true })
  mkdirSync(join(baseline, 'data'), { recursive: true })
  writeFileSync(join(baseline, 'data', 'state.json'), '{"n":1}\n')
  writeFileSync(join(baseline, '.hidden-config'), 'hidden=1\n')
  writeFileSync(join(baseline, 'data', 'notes.txt'), 'extra managed file\n')

  const before = fileEntries(baseline)

  // S1: backup covers the whole tree, not only the release set.
  const backupDir = join(work, 'backup')
  let backupOk = false
  let backupDetail = {}
  try {
    const manifest = buildBackupManifest({ root: baseline, kind: 'plugin-tree' })
    copyBackup({ root: baseline, outDir: backupDir, manifest })
    const verified = verifyBackup({ dir: backupDir, manifest })
    const independent = fileEntries(backupDir).filter((e) => e.path !== BACKUP_MANIFEST)
    const manifestPaths = manifest.files.map((f) => f.path).sort()
    const independentPaths = independent.map((f) => f.path).sort()
    backupOk = verified.ok && sameEntries(manifest.files, independent) && JSON.stringify(manifestPaths) === JSON.stringify(independentPaths)
    backupDetail = {
      toolOk: verified.ok,
      manifestFiles: manifest.fileCount,
      independentFiles: independent.length,
      digestMatch: verified.digest === independentDigest(independent),
      includesHidden: manifestPaths.includes('.hidden-config'),
      includesData: manifestPaths.includes('data/state.json') && manifestPaths.includes('data/notes.txt'),
    }
  } catch (error) {
    backupDetail = { error: String(error.message) }
  }
  record('S1', 'backup covers full tree (hidden + extra + release files)', { ok: true, coversTree: true }, { ok: backupOk, coversTree: backupOk && backupDetail.includesHidden && backupDetail.includesData }, backupDetail)

  // S2: backup verification detects missing / modified / added files.
  const damaged = join(work, 'backup-damaged')
  cpSync(backupDir, damaged, { recursive: true })
  rmSync(join(damaged, 'queue.js'), { force: true })
  const missingCheck = verifyBackup({ dir: damaged })
  const modified = join(work, 'backup-modified')
  cpSync(backupDir, modified, { recursive: true })
  writeFileSync(join(modified, 'queue.js'), 'tampered\n')
  const modifiedCheck = verifyBackup({ dir: modified })
  const added = join(work, 'backup-added')
  cpSync(backupDir, added, { recursive: true })
  writeFileSync(join(added, 'intruder.txt'), 'x\n')
  const addedCheck = verifyBackup({ dir: added })
  const codes = (r) => r.reasons.map((x) => x.code).sort()
  record(
    'S2',
    'backup verify fails closed on missing / modified / added file',
    { missing: true, modified: true, added: true },
    {
      missing: codes(missingCheck).includes('FILE_MISSING'),
      modified: codes(modifiedCheck).includes('FILE_MODIFIED'),
      added: codes(addedCheck).includes('FILE_ADDED'),
    },
    {
      missingCodes: codes(missingCheck),
      modifiedCodes: codes(modifiedCheck),
      addedCodes: codes(addedCheck),
      toolOk: { missing: missingCheck.ok, modified: modifiedCheck.ok, added: addedCheck.ok },
    },
  )

  // S3: deploy the release into an empty target and verify it.
  const deployed = join(work, 'deployed')
  mkdirSync(deployed, { recursive: true })
  cpSync(release, deployed, { recursive: true })
  const deployVerify = verifyRelease({ dir: deployed })
  const deployedEntries = fileEntries(deployed).filter((e) => e.path !== MANIFEST_FILE)
  record(
    'S3',
    'deployed tree matches release manifest and release set',
    { ok: true, fileCount: releaseManifest.fileCount, digestMatch: true },
    {
      ok: deployVerify.ok,
      fileCount: deployedEntries.length,
      digestMatch: independentDigest(deployedEntries) === releaseManifest.digest,
    },
    { reasons: deployVerify.reasons },
  )

  // S4: identity match / mismatch, plus the 12-vs-15 coverage gap.
  const match = evaluateHostIdentity({ status: fakeStatus(identity), manifest: identityManifest(identity) })
  const hashMismatch = evaluateHostIdentity({ status: fakeStatus(identity, { mutate: 'hash' }), manifest: identityManifest(identity) })
  const missingFile = evaluateHostIdentity({ status: fakeStatus(identity, { mutate: 'drop' }), manifest: identityManifest(identity) })
  const extraFile = evaluateHostIdentity({ status: fakeStatus(identity, { mutate: 'extra' }), manifest: identityManifest(identity) })
  const gap = evaluateHostIdentity({ status: fakeStatus(identity), manifest: releaseManifest })
  const codesOf = (r) => (r.reasons ?? []).map((x) => x.code)
  record(
    'S4',
    'identity match passes; mismatch/drop/extra fail closed',
    { match: true, hashMismatchDetected: true, missingDetected: true, extraDetected: true },
    {
      match: match.ok,
      hashMismatchDetected: codesOf(hashMismatch).includes('FILE_HASH_MISMATCH'),
      missingDetected: codesOf(missingFile).includes('FILE_MISSING'),
      extraDetected: codesOf(extraFile).includes('FILE_EXTRA'),
    },
    {
      hashMismatchCodes: codesOf(hashMismatch).sort(),
      missingCodes: codesOf(missingFile).sort(),
      extraCodes: codesOf(extraFile).sort(),
      gap15vs12: { ok: gap.ok, codes: codesOf(gap).sort() },
    },
  )

  // S5: interrupted deploy (only half the files) must never verify.
  const half = join(work, 'half')
  mkdirSync(half, { recursive: true })
  const releaseFiles = readdirSync(release).filter((n) => n !== MANIFEST_FILE).sort()
  for (const name of releaseFiles.slice(0, Math.ceil(releaseFiles.length / 2))) {
    cpSync(join(release, name), join(half, name))
  }
  cpSync(join(release, MANIFEST_FILE), join(half, MANIFEST_FILE))
  const halfCheck = verifyRelease({ dir: half })
  record(
    'S5',
    'half-copied deploy is rejected (no false success)',
    { ok: false, hasMissing: true },
    { ok: halfCheck.ok, hasMissing: halfCheck.reasons.some((r) => r.code === 'FILE_MISSING' || r.code === 'COUNT_MISMATCH' || r.code === 'DIGEST_MISMATCH') },
    { reasons: halfCheck.reasons.map((r) => r.code).sort() },
  )

  // S6: tampered deployed file is rejected.
  const tampered = join(work, 'tampered')
  cpSync(deployed, tampered, { recursive: true })
  writeFileSync(join(tampered, 'index.js'), '// tampered\n')
  const tamperedCheck = verifyRelease({ dir: tampered })
  record(
    'S6',
    'tampered deploy rejected',
    { ok: false, modifiedDetected: true },
    { ok: tamperedCheck.ok, modifiedDetected: tamperedCheck.reasons.some((r) => r.code === 'DIGEST_MISMATCH' || r.code === 'FILE_HASH_MISMATCH') },
    { reasons: tamperedCheck.reasons.map((r) => r.code).sort() },
  )

  // S7: rollback into a fresh directory restores the full baseline tree.
  const restoreTarget = join(work, 'restored')
  mkdirSync(restoreTarget, { recursive: true })
  const restore = restoreBackup({ backupDir, toDir: restoreTarget })
  const restoredEntries = fileEntries(restoreTarget)
  record(
    'S7',
    'rollback restores full pre-deploy tree byte-for-byte',
    { ok: true, sameAsBaseline: true, fileCount: before.length },
    { ok: restore.ok, sameAsBaseline: sameEntries(before, restoredEntries), fileCount: restoredEntries.length },
    { reasons: restore.ok ? [] : restore.problems.map((p) => p.code).sort(), digestMatch: independentDigest(restoredEntries) === independentDigest(before) },
  )

  // S8: restore refuses a non-empty target (no half-overwrite of a live deploy).
  writeFileSync(join(deployed, 'intruder.txt'), 'x\n')
  const nonEmpty = restoreBackup({ backupDir, toDir: deployed })
  record(
    'S8',
    'restore refuses non-empty target',
    { ok: false, code: 'TARGET_NOT_EMPTY', untouched: true },
    {
      ok: nonEmpty.ok,
      code: nonEmpty.problems?.[0]?.code ?? null,
      untouched: existsSync(join(deployed, 'queue.js')) && readFileSync(join(deployed, 'intruder.txt'), 'utf8') === 'x\n',
    },
  )

  // S9: corrupt/missing backup source is rejected before any write.
  const corrupt = join(work, 'backup-corrupt')
  cpSync(backupDir, corrupt, { recursive: true })
  writeFileSync(join(corrupt, 'client.js'), 'corrupt\n')
  const corruptTarget = join(work, 'target-from-corrupt')
  mkdirSync(corruptTarget, { recursive: true })
  const corruptRestore = restoreBackup({ backupDir: corrupt, toDir: corruptTarget })
  record(
    'S9',
    'corrupt backup rejected before write (target stays empty)',
    { ok: false, emptyTarget: true, corruptDetected: true },
    {
      ok: corruptRestore.ok,
      emptyTarget: readdirSync(corruptTarget).length === 0,
      corruptDetected: (corruptRestore.problems ?? []).some((p) => p.code === 'BACKUP_FILE_CORRUPT' || p.code === 'BACKUP_SIZE_MISMATCH'),
    },
    { codes: (corruptRestore.problems ?? []).map((p) => p.code).sort() },
  )

  // S10: symlinked/junction target root is refused.
  const linkTarget = join(work, 'junction-target')
  const linkPath = join(work, 'junction-link')
  mkdirSync(linkTarget, { recursive: true })
  makeJunction(linkPath, linkTarget)
  const linkRestore = restoreBackup({ backupDir, toDir: linkPath })
  record(
    'S10',
    'junction restore root refused',
    { ok: false, code: 'TARGET_ROOT_SYMLINK' },
    { ok: linkRestore.ok, code: linkRestore.problems?.[0]?.code ?? null },
  )

  // S11: path traversal manifest entry is rejected before any write.
  const baseManifest = JSON.parse(readFileSync(join(backupDir, BACKUP_MANIFEST), 'utf8'))
  const evil = JSON.parse(JSON.stringify(baseManifest))
  evil.files.push({ path: '../evil.txt', bytes: 1, sha256: 'c'.repeat(64) })
  evil.fileCount = evil.files.length
  const evilTarget = join(work, 'target-from-evil')
  mkdirSync(evilTarget, { recursive: true })
  const evilRestore = restoreBackup({ backupDir, toDir: evilTarget, manifest: evil })
  record(
    'S11',
    'manifest path traversal rejected before write',
    { ok: false, traversalDetected: true, outsideAbsent: true },
    {
      ok: evilRestore.ok,
      traversalDetected: (evilRestore.problems ?? []).some((p) => p.code === 'PATH_TRAVERSAL'),
      outsideAbsent: !existsSync(join(work, 'evil.txt')),
    },
    { codes: (evilRestore.problems ?? []).map((p) => p.code).sort() },
  )

  // S12: repeated runs are stable (same digests).
  const backup2 = join(work, 'backup2')
  copyBackup({ root: baseline, outDir: backup2 })
  const v1 = verifyBackup({ dir: backupDir })
  const v2 = verifyBackup({ dir: backup2 })
  const repeated = restoreBackup({ backupDir: backup2, toDir: join(work, 'restored2') })
  record(
    'S12',
    'repeat backup/restore yields identical digests',
    { sameDigest: true, restoreOk: true },
    { sameDigest: v1.digest === v2.digest, restoreOk: repeated.ok },
  )

  // S13: rebuild the release from the same commit is byte-identical (uses git
  // objects only; proves the deploy artifact is reproducible).
  const rebuilt = join(work, 'rebuilt')
  const build = buildRelease({ repo: repoRoot, commit: releaseManifest.sourceCommit, outDir: rebuilt })
  const rebuiltEntries = fileEntries(rebuilt).filter((e) => e.path !== MANIFEST_FILE)
  record(
    'S13',
    'release rebuild from commit is byte-identical',
    { sameAsRelease: true, digest: releaseManifest.digest },
    {
      sameAsRelease: independentDigest(rebuiltEntries) === releaseManifest.digest,
      digest: independentDigest(rebuiltEntries),
    },
    { buildDigest: build.manifest.digest },
  )

  const cleanup = () => rmSync(work, { recursive: true, force: true })
  const report = {
    schema: DRILL_SCHEMA,
    ranAt: new Date().toISOString(),
    releaseDir: release,
    releaseDigest: releaseManifest.digest,
    identitySourceCommit: identity.sourceCommit,
    scenarios: results,
    passed: results.filter((r) => r.pass).length,
    failed: results.filter((r) => !r.pass).length,
    workdir: work,
    evidence: {
      baselineFiles: before,
      restoredFiles: restoredEntries,
      backupEntries: fileEntries(backupDir).filter((e) => e.path !== BACKUP_MANIFEST),
      identityFiles: identity.files,
    },
  }
  return { report, cleanup }
}

export function drillFromArgv(argv) {
  const releaseDir = argv[2]
  const identityPath = argv[3]
  const outPath = argv[4]
  const repoRoot = argv[5] || resolve(releaseDir, '..', '..')
  const { report } = runDrill({ releaseDir, identityPath, repoRoot })
  const text = `${JSON.stringify(report, null, 2)}\n`
  if (outPath) writeFileSync(outPath, text)
  process.stdout.write(`${JSON.stringify({ passed: report.passed, failed: report.failed, scenarios: report.scenarios.map((s) => [s.id, s.pass]) }, null, 2)}\n`)
  process.exitCode = report.failed === 0 ? 0 : 1
}

// V5.2-G3.6.4 isolated demo: builds two releases in a temp dir, verifies them,
// tampers with a copy, swaps a *temp* junction between two versions, enforces
// read-only immutability, and exercises backup -> restore -> verify.
//
// Never touches the real deployment directory, the real junction, the profile
// or the state files.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { chmodSync, cpSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildRelease, verifyRelease, readManifest, normalizeCommit, listReleaseFiles } from './g364-release.js'
import { buildBackupManifest, copyBackup, verifyBackup, restoreBackup } from './g364-backup.js'
import { evaluateHostIdentity } from './g364-identity.js'

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '..', '..')
const outJson = process.argv[2] ? resolve(process.argv[2]) : null
const base = join(process.env.TEMP || process.cwd(), `g364-demo-${Date.now()}`)
mkdirSync(base, { recursive: true })

function git(args) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true }).trim()
}
function hashFile(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}
function filesOf(root, base2 = root, acc = []) {
  for (const name of readdirSync(base2).sort()) {
    const abs = join(base2, name)
    const st = statSync(abs)
    if (st.isDirectory()) filesOf(root, abs, acc)
    else acc.push(join(abs))
  }
  return acc
}
function mklink(link, target) {
  execFileSync('cmd', ['/c', 'mklink', '/J', link, target], { windowsHide: true })
}
function unlink(link) {
  execFileSync('cmd', ['/c', 'rmdir', link], { windowsHide: true })
}
function moveLink(from, to) {
  execFileSync('cmd', ['/c', 'move', '/y', from, to], { windowsHide: true, stdio: 'pipe' })
}

const report = { steps: [], ok: true }
function step(name, payload) {
  report.steps.push({ step: name, ...payload })
}

const headCommit = normalizeCommit(repo, 'HEAD')
const releaseA = join(base, 'releases', 'a')
const a = buildRelease({ repo, commit: headCommit, outDir: releaseA })
const releaseA2 = join(base, 'releases', 'a-again')
const a2 = buildRelease({ repo, commit: headCommit, outDir: releaseA2 })
step('build-same-commit-twice', {
  ok: a.manifest.digest === a2.manifest.digest && readFileSync(join(releaseA, 'release-manifest.json'), 'utf8') === readFileSync(join(releaseA2, 'release-manifest.json'), 'utf8'),
  digest: a.manifest.digest,
  sourceCommit: a.manifest.sourceCommit,
})

const verifyA = verifyRelease({ dir: releaseA })
step('verify-clean-release', { ok: verifyA.ok, fileCount: verifyA.fileCount, digest: verifyA.digest })

const tampered = join(base, 'tampered')
cpSync(releaseA, tampered, { recursive: true })
writeFileSync(join(tampered, 'v5-audit.js'), '// tampered in demo\n')
const verifyTampered = verifyRelease({ dir: tampered })
step('verify-tampered-copy', {
  ok: verifyTampered.ok === false,
  reasons: verifyTampered.reasons.slice(0, 4),
})

const current = join(base, 'current')
mklink(current, releaseA)
const viaJunction = verifyRelease({ dir: current })
step('verify-through-temp-junction', { ok: viaJunction.ok, digest: viaJunction.digest })

// Older commit with a different release content (predates release-files.json,
// so pass the historical set explicitly; same validation applies).
const versions = []
let other = null
for (const commit of git(['rev-list', '--max-count=400', 'HEAD']).split('\n')) {
  let pkg
  try {
    pkg = git(['show', `${commit}:probe/package.json`])
  } catch {
    continue
  }
  const v = JSON.parse(pkg).version
  if (versions.length === 0) versions.push(v)
  if (v !== versions[0]) {
    other = commit
    break
  }
}
const headFiles = listReleaseFiles(repo, headCommit)
const historical = headFiles.filter((file) => {
  try {
    git(['cat-file', '-e', `${other}:probe/${file}`])
    return true
  } catch {
    return false
  }
})
const releaseB = join(base, 'releases', 'b', `${other.slice(0, 8)}`)
const b = buildRelease({ repo, commit: other, outDir: releaseB, files: historical })
step('build-older-commit', {
  ok: b.manifest.digest !== a.manifest.digest,
  oldCommit: b.manifest.sourceCommit,
  oldVersion: JSON.parse(git(['show', `${other}:probe/package.json`])).version,
  oldDigest: b.manifest.digest,
})

// Atomic-ish switch: prepare the new junction under a temp name, then rename
// over the old one and drop the previous link.
const staged = join(base, 'current.next')
mklink(staged, releaseB)
const retired = join(base, 'current.retired')
moveLink(current, retired)
moveLink(staged, current)
const afterSwitch = verifyRelease({ dir: current })
const switchedManifest = readManifest(current)
step('junction-switch-round-trip', {
  ok: afterSwitch.ok && switchedManifest.sourceCommit === b.manifest.sourceCommit && afterSwitch.digest === b.manifest.digest,
  activeCommit: switchedManifest.sourceCommit,
  activeDigest: afterSwitch.digest,
})
// Switch back so the demo ends on the HEAD release.
const stagedBack = join(base, 'current.back')
mklink(stagedBack, releaseA)
const retired2 = join(base, 'current.retired2')
moveLink(current, retired2)
moveLink(stagedBack, current)
step('junction-switch-back', { ok: verifyRelease({ dir: current }).digest === a.manifest.digest })

// Immutability: read-only files reject writes; verification still passes.
const immut = join(base, 'immutable')
cpSync(releaseA, immut, { recursive: true })
for (const file of filesOf(immut)) chmodSync(file, 0o444)
let writeBlocked = false
try {
  writeFileSync(join(immut, 'v5-audit.js'), '// should not land\n')
} catch {
  writeBlocked = true
}
const verifyImmutable = verifyRelease({ dir: immut })
step('readonly-immutability', { writeBlocked, verifyStillOk: verifyImmutable.ok, reasons: verifyImmutable.reasons.slice(0, 4) })
for (const file of filesOf(immut)) chmodSync(file, 0o666)

// Backup -> restore -> verify (isolated copies only).
const backupSource = releaseA
const backupDir = join(base, 'backup')
const manifest = buildBackupManifest({ root: backupSource, kind: 'release-tree', extra: { junctionTarget: releaseA, linkType: 'junction' } })
copyBackup({ root: backupSource, outDir: backupDir, manifest })
const verifyBackupResult = verifyBackup({ dir: backupDir, manifest })
const restored = join(base, 'restored')
const restoreResult = restoreBackup({ backupDir, toDir: restored, manifest })
const sourceHashes = filesOf(backupSource).map((f) => [f.slice(backupSource.length), hashFile(f)])
const restoredHashes = filesOf(restored).map((f) => [f.slice(restored.length), hashFile(f)])
step('backup-restore', {
  ok: verifyBackupResult.ok && restoreResult.ok && JSON.stringify(sourceHashes) === JSON.stringify(restoredHashes),
  files: manifest.fileCount,
  digest: verifyBackupResult.digest,
})

// Host identity chain: a manifest-matching identity passes; hostLoaded alone fails.
const matchingStatus = {
  hostLoaded: true,
  identity: { valid: true, verification: { consistent: true }, sourceCommit: a.manifest.sourceCommit, digest: a.manifest.digest, fileCount: a.manifest.fileCount, files: a.manifest.files },
}
const matchVerdict = evaluateHostIdentity({ status: matchingStatus, manifest: a.manifest })
const noIdentityVerdict = evaluateHostIdentity({ status: { hostLoaded: true }, manifest: a.manifest })
step('host-identity', {
  ok: matchVerdict.ok && noIdentityVerdict.ok === false,
  match: matchVerdict.ok,
  missingReason: noIdentityVerdict.reasons.map((r) => r.code),
})

report.base = base
report.ok = report.steps.every((s) => s.ok !== false)
if (outJson) {
  mkdirSync(dirname(outJson), { recursive: true })
  writeFileSync(outJson, `${JSON.stringify(report, null, 2)}\n`)
}
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)






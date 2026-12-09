// V5.2-G3.6.4 isolated tests: deterministic release, tamper detection,
// worktree independence, backup/restore and the Host identity chain.
// All filesystem work happens under the OS temp directory.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import {
  buildRelease,
  verifyRelease,
  readManifest,
  normalizeCommit,
  listReleaseFiles,
  sha256,
  digestEntries,
} from '../tools/g364-release.js'
import { buildBackupManifest, copyBackup, verifyBackup, restoreBackup } from '../tools/g364-backup.js'
import { evaluateHostIdentity, CODES } from '../tools/g364-identity.js'

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '..', '..')

function git(args, cwd = repo) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true }).trim()
}

function temp(prefix) {
  return mkdtempSync(join(tmpdir(), `g364-${prefix}-`))
}

function head() {
  return git(['rev-parse', 'HEAD'])
}

test('release set comes from the commit and excludes dev directories', () => {
  const files = listReleaseFiles(repo, head())
  assert.ok(files.includes('index.js'))
  assert.ok(files.includes('v5-audit.js'))
  assert.ok(!files.some((f) => /^(test|test-spec|tools)\//.test(f)), 'no dev files may ship')
  assert.equal(new Set(files).size, files.length)
})

test('two builds of the same commit are byte-identical', () => {
  const commit = head()
  const a = temp('a')
  const b = temp('b')
  buildRelease({ repo, commit, outDir: a })
  buildRelease({ repo, commit, outDir: b })
  const ma = readFileSync(join(a, 'release-manifest.json'), 'utf8')
  const mb = readFileSync(join(b, 'release-manifest.json'), 'utf8')
  assert.equal(ma, mb)
  assert.equal(verifyRelease({ dir: a }).digest, verifyRelease({ dir: b }).digest)
})

test('verify passes on a clean release and detects a modified file', () => {
  const dir = temp('mod')
  buildRelease({ repo, commit: head(), outDir: dir })
  assert.equal(verifyRelease({ dir }).ok, true)
  writeFileSync(join(dir, 'v5-audit.js'), '// tampered\n')
  const result = verifyRelease({ dir })
  assert.equal(result.ok, false)
  assert.ok(result.reasons.some((r) => r.code === 'FILE_MODIFIED' && r.path === 'v5-audit.js'))
  assert.ok(result.reasons.some((r) => r.code === 'DIGEST_MISMATCH'))
})

test('verify detects added and removed files', () => {
  const dir = temp('addrm')
  buildRelease({ repo, commit: head(), outDir: dir })
  writeFileSync(join(dir, 'extra.js'), 'export {}\n')
  assert.ok(verifyRelease({ dir }).reasons.some((r) => r.code === 'FILE_EXTRA' && r.path === 'extra.js'))
  rmSync(join(dir, 'extra.js'))
  rmSync(join(dir, 'v5-status.js'))
  assert.ok(verifyRelease({ dir }).reasons.some((r) => r.code === 'FILE_MISSING' && r.path === 'v5-status.js'))
})

test('same commit built from a different clone/branch yields the same digest', () => {
  const commit = head()
  const original = temp('orig')
  buildRelease({ repo, commit, outDir: original })
  const before = verifyRelease({ dir: original }).digest

  const cloneDir = temp('clone')
  execFileSync('git', ['clone', '--quiet', '--no-hardlinks', repo, cloneDir], { windowsHide: true })
  execFileSync('git', ['-C', cloneDir, 'checkout', '--quiet', '--detach', 'HEAD'], { windowsHide: true })
  const fromClone = temp('fromclone')
  buildRelease({ repo: cloneDir, commit, outDir: fromClone })
  assert.equal(readManifest(fromClone).digest, readManifest(original).digest)
  assert.equal(verifyRelease({ dir: original }).digest, before, 'original release dir must not move when the worktree changes')
})

test('a different commit produces a different release digest', () => {
  const headCommit = head()
  const versions = []
  const list = git(['rev-list', '--max-count=400', 'HEAD']).split('\n')
  let other = null
  for (const commit of list) {
    let pkg
    try {
      pkg = git(['show', `${commit}:probe/package.json`])
    } catch {
      continue
    }
    const version = JSON.parse(pkg).version
    if (versions.length === 0) versions.push(version)
    if (version !== versions[0]) {
      other = commit
      break
    }
  }
  assert.ok(other, 'expected an older commit with a different probe version')
  // Older commits predate probe/release-files.json; pass the historical set
  // explicitly (same validation), keeping only files that exist in that commit.
  const headFiles = listReleaseFiles(repo, headCommit)
  const historical = headFiles.filter((file) => {
    try {
      git(['cat-file', '-e', `${other}:probe/${file}`])
      return true
    } catch {
      return false
    }
  })
  const a = temp('v1')
  const b = temp('v2')
  buildRelease({ repo, commit: headCommit, outDir: a })
  buildRelease({ repo, commit: other, outDir: b, files: historical })
  assert.notEqual(readManifest(a).digest, readManifest(b).digest)
  assert.equal(readManifest(b).sourceCommit, normalizeCommit(repo, other))
})

test('backup -> copy -> verify -> restore keeps every byte', () => {
  const source = temp('src')
  mkdirSync(join(source, 'nested'), { recursive: true })
  writeFileSync(join(source, 'a.txt'), 'alpha\n')
  writeFileSync(join(source, 'nested', 'b.bin'), Buffer.from([0, 1, 2, 255]))
  const manifest = buildBackupManifest({ root: source, kind: 'plugin-tree' })
  assert.equal(manifest.fileCount, 2)

  const backupDir = temp('bak')
  copyBackup({ root: source, outDir: backupDir, manifest })
  assert.equal(verifyBackup({ dir: backupDir, manifest }).ok, true)

  const restored = temp('restore')
  const result = restoreBackup({ backupDir, toDir: restored })
  assert.equal(result.ok, true)
  assert.equal(readFileSync(join(restored, 'a.txt'), 'utf8'), 'alpha\n')
  assert.deepEqual([...readFileSync(join(restored, 'nested', 'b.bin'))], [0, 1, 2, 255])
})

test('backup verification fails on missing and modified files', () => {
  const source = temp('src2')
  mkdirSync(source, { recursive: true })
  writeFileSync(join(source, 'a.txt'), 'alpha\n')
  writeFileSync(join(source, 'b.txt'), 'beta\n')
  const manifest = buildBackupManifest({ root: source })
  const backupDir = temp('bak2')
  copyBackup({ root: source, outDir: backupDir, manifest })

  writeFileSync(join(backupDir, 'a.txt'), 'tampered\n')
  assert.ok(verifyBackup({ dir: backupDir, manifest }).reasons.some((r) => r.code === 'FILE_MODIFIED' && r.path === 'a.txt'))

  rmSync(join(backupDir, 'b.txt'))
  assert.ok(verifyBackup({ dir: backupDir, manifest }).reasons.some((r) => r.code === 'FILE_MISSING' && r.path === 'b.txt'))
})

test('restore refuses a corrupted backup file', () => {
  const source = temp('src3')
  mkdirSync(source, { recursive: true })
  writeFileSync(join(source, 'a.txt'), 'alpha\n')
  const manifest = buildBackupManifest({ root: source })
  const backupDir = temp('bak3')
  copyBackup({ root: source, outDir: backupDir, manifest })
  writeFileSync(join(backupDir, 'a.txt'), 'corrupt\n')

  const restored = temp('restore3')
  const result = restoreBackup({ backupDir, toDir: restored })
  assert.equal(result.ok, false)
  assert.ok(result.problems.some((p) => (p.code === 'BACKUP_FILE_CORRUPT' || p.code === 'BACKUP_SIZE_MISMATCH') && p.path === 'a.txt'))
  assert.equal(existsSync(join(restored, 'a.txt')), false)
})

test('host identity: missing identity fails even when hostLoaded is true', () => {
  const files = [{ path: 'x.js', bytes: 10, sha256: 'c'.repeat(64) }]
  const manifest = { schema: 'g364-release/1', sourceCommit: 'a'.repeat(40), digest: digestEntries(files), fileCount: 1, totalBytes: 10, files }
  const verdict = evaluateHostIdentity({ status: { hostLoaded: true, identity: null }, manifest })
  assert.equal(verdict.ok, false)
  assert.ok(verdict.reasons.some((r) => r.code === CODES.IDENTITY_MISSING))
})

test('host identity: mismatched commit, digest or file hash fails', () => {
  const files = [{ path: 'x.js', bytes: 10, sha256: 'c'.repeat(64) }]
  const manifest = { schema: 'g364-release/1', sourceCommit: 'a'.repeat(40), digest: digestEntries(files), fileCount: 1, totalBytes: 10, files }
  const good = { hostLoaded: true, identity: { valid: true, verification: { consistent: true }, sourceCommit: 'a'.repeat(40), files: [{ path: 'x.js', bytes: 10, sha256: 'c'.repeat(64) }] } }
  assert.equal(evaluateHostIdentity({ status: good, manifest }).ok, true)

  const wrongCommit = JSON.parse(JSON.stringify(good))
  wrongCommit.identity.sourceCommit = 'd'.repeat(40)
  assert.ok(evaluateHostIdentity({ status: wrongCommit, manifest }).reasons.some((r) => r.code === CODES.SOURCE_COMMIT_MISMATCH))

  const wrongDigest = JSON.parse(JSON.stringify(good))
  wrongDigest.identity.digest = 'e'.repeat(64)
  assert.ok(evaluateHostIdentity({ status: wrongDigest, manifest }).reasons.some((r) => r.code === CODES.DIGEST_MISMATCH))

  const wrongFile = JSON.parse(JSON.stringify(good))
  wrongFile.identity.files[0].sha256 = 'f'.repeat(64)
  assert.ok(evaluateHostIdentity({ status: wrongFile, manifest }).reasons.some((r) => r.code === CODES.FILE_HASH_MISMATCH && r.path === 'x.js'))

  assert.ok(evaluateHostIdentity({ status: { hostLoaded: false, identity: null }, manifest }).reasons.some((r) => r.code === CODES.HOST_NOT_LOADED))
})

test('release digest covers file bytes, not just names', () => {
  const dir = temp('bytes')
  buildRelease({ repo, commit: head(), outDir: dir })
  const before = readManifest(dir)
  const original = readFileSync(join(dir, 'v5-audit.js'))
  writeFileSync(join(dir, 'v5-audit.js'), Buffer.concat([original, Buffer.from('//x')]))
  assert.notEqual(sha256(readFileSync(join(dir, 'v5-audit.js'))), before.files.find((f) => f.path === 'v5-audit.js').sha256)
  assert.equal(verifyRelease({ dir }).ok, false)
})



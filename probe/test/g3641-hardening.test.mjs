// V5.2-G3.6.4.1 isolated tests: malicious manifests, restore integrity,
// strict identity and build-directory safety. Everything runs in %TEMP%.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import {
  buildRelease,
  verifyRelease,
  digestEntries,
  STAGING_MARK,
} from '../tools/g364-release.js'
import {
  buildBackupManifest,
  copyBackup,
  verifyBackup,
  restoreBackup,
  validateBackupManifest,
  BACKUP_SCHEMA,
} from '../tools/g364-backup.js'
import { evaluateHostIdentity, CODES } from '../tools/g364-identity.js'

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '..', '..')

function temp(name) {
  return mkdtempSync(join(tmpdir(), `g3641-${name}-`))
}

function seed(root) {
  mkdirSync(join(root, 'nested'), { recursive: true })
  writeFileSync(join(root, 'a.txt'), 'alpha\n')
  writeFileSync(join(root, 'nested', 'b.txt'), 'beta\n')
}

function backupOf(root) {
  const manifest = buildBackupManifest({ root, kind: 'plugin-tree', schema: BACKUP_SCHEMA })
  const dir = temp('bak')
  copyBackup({ root, outDir: dir, manifest })
  return { manifest, dir }
}

function evilManifest(base, patchFile) {
  const entries = base.files.map((f) => ({ ...f }))
  patchFile(entries)
  const digest = digestEntries(entries.filter((e) => typeof e.path === 'string' && typeof e.sha256 === 'string'))
  return {
    ...base,
    files: entries,
    fileCount: entries.length,
    totalBytes: entries.reduce((sum, e) => sum + (Number.isInteger(e.bytes) ? e.bytes : 0), 0),
    digest,
  }
}

// ---------------------------------------------------------------- A. paths

test('restore rejects ../ traversal before writing anything', () => {
  const source = temp('src')
  seed(source)
  const { manifest, dir } = backupOf(source)
  const target = temp('tgt')
  const sentinel = join(target, '..', `sentinel-${Date.now()}.txt`)
  writeFileSync(sentinel, 'untouched\n')
  const before = readFileSync(sentinel, 'utf8')

  const evil = evilManifest(manifest, (entries) => {
    entries[0].path = '../outside.txt'
  })
  const result = restoreBackup({ backupDir: dir, toDir: target, manifest: evil })
  assert.equal(result.ok, false)
  assert.ok(result.problems.some((p) => p.code === 'PATH_TRAVERSAL'))
  assert.equal(readdirSync(target).length, 0)
  assert.equal(readFileSync(sentinel, 'utf8'), before)
})

test('restore rejects absolute, drive and UNC paths', () => {
  const source = temp('src2')
  seed(source)
  const { manifest, dir } = backupOf(source)
  for (const bad of ['C:/Windows/evil.txt', '/etc/passwd', '//server/share/evil.txt', '\\\\server\\share\\x']) {
    const target = temp('tgt2')
    const evil = evilManifest(manifest, (entries) => {
      entries[0].path = bad
    })
    const validation = validateBackupManifest(evil)
    assert.equal(validation.ok, false, `manifest with ${bad} must be rejected`)
    const result = restoreBackup({ backupDir: dir, toDir: target, manifest: evil })
    assert.equal(result.ok, false)
    assert.equal(readdirSync(target).length, 0)
  }
})

test('restore rejects backslash bypass and dot segments', () => {
  const source = temp('src3')
  seed(source)
  const { manifest, dir } = backupOf(source)
  for (const bad of ['..\\outside.txt', 'nested\\..\\..\\x', 'a//b', './a.txt']) {
    const target = temp('tgt3')
    const evil = evilManifest(manifest, (entries) => {
      entries[0].path = bad
    })
    const result = restoreBackup({ backupDir: dir, toDir: target, manifest: evil })
    assert.equal(result.ok, false, `path ${bad} must fail`)
    assert.equal(readdirSync(target).length, 0)
  }
})

test('restore rejects duplicate paths and invalid entry types', () => {
  const source = temp('src4')
  seed(source)
  const { manifest, dir } = backupOf(source)

  const dup = evilManifest(manifest, (entries) => {
    entries[1].path = entries[0].path
  })
  assert.ok(validateBackupManifest(dup).problems.some((p) => p.code === 'PATH_DUPLICATE'))
  const targetDup = temp('tgt4')
  assert.equal(restoreBackup({ backupDir: dir, toDir: targetDup, manifest: dup }).ok, false)
  assert.equal(readdirSync(targetDup).length, 0)

  const badTypes = evilManifest(manifest, (entries) => {
    entries[0].bytes = 'many'
    entries[1].sha256 = 'not-a-hash'
  })
  assert.equal(validateBackupManifest(badTypes).ok, false)
  const targetTypes = temp('tgt4b')
  assert.equal(restoreBackup({ backupDir: dir, toDir: targetTypes, manifest: badTypes }).ok, false)
  assert.equal(readdirSync(targetTypes).length, 0)
})

test('restore refuses to follow a junction inside the target', (t) => {
  const source = temp('src5')
  seed(source)
  const { manifest, dir } = backupOf(source)
  const target = temp('tgt5')
  const outside = temp('outside5')
  try {
    execFileSync('cmd', ['/c', 'mklink', '/J', join(target, 'nested'), outside], { windowsHide: true, stdio: 'pipe' })
  } catch {
    t.skip('junction creation not available in this environment')
    return
  }
  const st = lstatSync(join(target, 'nested'))
  assert.equal(st.isSymbolicLink(), true)
  const result = restoreBackup({ backupDir: dir, toDir: target, manifest })
  assert.equal(result.ok, false)
  // A junction entry makes the target non-empty; the target is refused before
  // any path is followed, and the junction target stays untouched.
  assert.ok(result.problems.some((p) => p.code === 'TARGET_NOT_EMPTY' || p.code === 'TARGET_SYMLINK'))
  assert.deepEqual(readdirSync(outside), [])
})

test('backup refuses to follow a junction in the source tree', () => {
  const source = temp('src5b')
  seed(source)
  const outside = temp('outside5b')
  writeFileSync(join(outside, 'secret.txt'), 'secret\n')
  try {
    execFileSync('cmd', ['/c', 'mklink', '/J', join(source, 'linked'), outside], { windowsHide: true, stdio: 'pipe' })
  } catch {
    return
  }
  assert.throws(() => buildBackupManifest({ root: source }), /symlink/)
})

// ------------------------------------------------------------ B. integrity

test('restore into a fresh directory verifies every file and the digest', () => {
  const source = temp('src6')
  seed(source)
  const { manifest, dir } = backupOf(source)
  const target = join(temp('tgt6'), 'restored')
  const result = restoreBackup({ backupDir: dir, toDir: target, manifest })
  assert.equal(result.ok, true)
  assert.equal(result.verification.fileCount, manifest.fileCount)
  assert.equal(result.verification.totalBytes, manifest.totalBytes)
  assert.equal(result.verification.digest, manifest.digest)
  assert.equal(readFileSync(join(target, 'a.txt'), 'utf8'), 'alpha\n')
})

test('restore refuses a non-empty target and writes nothing', () => {
  const source = temp('src7')
  seed(source)
  const { manifest, dir } = backupOf(source)
  const target = temp('tgt7')
  writeFileSync(join(target, 'preexisting.txt'), 'keep\n')
  const result = restoreBackup({ backupDir: dir, toDir: target, manifest })
  assert.equal(result.ok, false)
  assert.ok(result.problems.some((p) => p.code === 'TARGET_NOT_EMPTY'))
  assert.deepEqual(readdirSync(target), ['preexisting.txt'])
})

test('post-restore verification catches modified, missing and extra files', () => {
  const source = temp('src8')
  seed(source)
  const { manifest, dir } = backupOf(source)
  const target = join(temp('tgt8'), 'restored')
  assert.equal(restoreBackup({ backupDir: dir, toDir: target, manifest }).ok, true)

  writeFileSync(join(target, 'a.txt'), 'changed\n')
  assert.ok(verifyBackup({ dir: target, manifest }).reasons.some((r) => r.code === 'FILE_MODIFIED' && r.path === 'a.txt'))
  writeFileSync(join(target, 'a.txt'), 'alpha\n')

  rmSync(join(target, 'nested', 'b.txt'))
  assert.ok(verifyBackup({ dir: target, manifest }).reasons.some((r) => r.code === 'FILE_MISSING' && r.path === 'nested/b.txt'))
  writeFileSync(join(target, 'nested', 'b.txt'), 'beta\n')

  writeFileSync(join(target, 'extra.txt'), 'extra\n')
  assert.ok(verifyBackup({ dir: target, manifest }).reasons.some((r) => r.code === 'FILE_ADDED' && r.path === 'extra.txt'))
})

test('restore aborts on a corrupted backup file without partial output', () => {
  const source = temp('src9')
  seed(source)
  const { manifest, dir } = backupOf(source)
  writeFileSync(join(dir, 'a.txt'), 'corrupt\n')
  const target = temp('tgt9')
  const result = restoreBackup({ backupDir: dir, toDir: target, manifest })
  assert.equal(result.ok, false)
  assert.ok(result.problems.some((p) => p.code === 'BACKUP_FILE_CORRUPT' || p.code === 'BACKUP_SIZE_MISMATCH'))
  const left = readdirSync(target)
  assert.ok(!left.includes('a.txt'), 'corrupt file must not be written')
})

// ------------------------------------------------------------- C. identity

function fixture() {
  const files = [
    { path: 'a.js', bytes: 10, sha256: 'a'.repeat(64) },
    { path: 'b.js', bytes: 20, sha256: 'b'.repeat(64) },
  ]
  const manifest = {
    schema: 'g364-release/1',
    sourceCommit: 'c'.repeat(40),
    digest: digestEntries(files),
    fileCount: 2,
    totalBytes: 30,
    files,
  }
  const identity = {
    valid: true,
    verification: { consistent: true },
    sourceCommit: 'c'.repeat(40),
    files: files.map((f) => ({ ...f })),
  }
  return { manifest, identity }
}

function verdictFor(patch) {
  const { manifest, identity } = fixture()
  const status = { hostLoaded: true, identity: { ...identity, ...(patch.identity || {}) } }
  for (const key of patch.deleteIdentityKeys || []) delete status.identity[key]
  return evaluateHostIdentity({ status, manifest: patch.manifest || manifest })
}

test('identity: strict valid / verification fields are mandatory', () => {
  const base = verdictFor({})
  assert.equal(base.ok, true, JSON.stringify(base.reasons))

  assert.ok(verdictFor({ deleteIdentityKeys: ['valid'] }).reasons.some((r) => r.code === CODES.IDENTITY_INVALID))
  assert.ok(verdictFor({ identity: { valid: false } }).reasons.some((r) => r.code === CODES.IDENTITY_INVALID))
  assert.ok(verdictFor({ deleteIdentityKeys: ['verification'] }).reasons.some((r) => r.code === CODES.IDENTITY_INCONSISTENT))
  assert.ok(verdictFor({ identity: { verification: { consistent: false } } }).reasons.some((r) => r.code === CODES.IDENTITY_INCONSISTENT))
})

test('identity: sourceCommit must be 40-hex and equal to the manifest', () => {
  assert.ok(verdictFor({ identity: { sourceCommit: 'abc' } }).reasons.some((r) => r.code === CODES.SOURCE_COMMIT_FORMAT))
  assert.ok(verdictFor({ identity: { sourceCommit: 'd'.repeat(40) } }).reasons.some((r) => r.code === CODES.SOURCE_COMMIT_MISMATCH))
})

test('identity: duplicate, missing, extra, wrong bytes and wrong hash all fail', () => {
  const dup = fixture()
  dup.identity.files[1] = { ...dup.identity.files[0] }
  const dupStatus = { hostLoaded: true, identity: dup.identity }
  assert.ok(evaluateHostIdentity({ status: dupStatus, manifest: dup.manifest }).reasons.some((r) => r.code === CODES.PATH_DUPLICATE))

  const { manifest, identity } = fixture()
  const missing = { ...identity, files: [identity.files[0]] }
  assert.ok(evaluateHostIdentity({ status: { hostLoaded: true, identity: missing }, manifest }).reasons.some((r) => r.code === CODES.FILE_MISSING))

  const extra = { ...identity, files: [...identity.files, { path: 'z.js', bytes: 1, sha256: 'e'.repeat(64) }] }
  assert.ok(evaluateHostIdentity({ status: { hostLoaded: true, identity: extra }, manifest }).reasons.some((r) => r.code === CODES.FILE_EXTRA))

  const wrongBytes = JSON.parse(JSON.stringify(identity))
  wrongBytes.files[0].bytes = 11
  assert.ok(evaluateHostIdentity({ status: { hostLoaded: true, identity: wrongBytes }, manifest }).reasons.some((r) => r.code === CODES.BYTES_MISMATCH))

  const wrongHash = JSON.parse(JSON.stringify(identity))
  wrongHash.files[0].sha256 = 'f'.repeat(64)
  const v = evaluateHostIdentity({ status: { hostLoaded: true, identity: wrongHash }, manifest })
  assert.ok(v.reasons.some((r) => r.code === CODES.FILE_HASH_MISMATCH))
  assert.ok(v.reasons.some((r) => r.code === CODES.DIGEST_MISMATCH))
})

test('identity: malformed or incomplete manifests are rejected', () => {
  const { manifest, identity } = fixture()
  const status = { hostLoaded: true, identity }
  const noSchema = { ...manifest }
  delete noSchema.schema
  assert.ok(evaluateHostIdentity({ status, manifest: noSchema }).reasons.some((r) => r.code === CODES.MANIFEST_INVALID))

  const badCount = { ...manifest, fileCount: 3 }
  assert.ok(evaluateHostIdentity({ status, manifest: badCount }).reasons.some((r) => r.code === CODES.FILE_COUNT_MISMATCH))

  const badTotal = { ...manifest, totalBytes: 99 }
  assert.ok(evaluateHostIdentity({ status, manifest: badTotal }).reasons.some((r) => r.code === CODES.MANIFEST_INVALID))

  const badDigest = { ...manifest, digest: 'not-a-digest' }
  assert.ok(evaluateHostIdentity({ status, manifest: badDigest }).reasons.some((r) => r.code === CODES.MANIFEST_INVALID))

  const badSha = JSON.parse(JSON.stringify(manifest))
  badSha.files[0].sha256 = 'nope'
  badSha.digest = digestEntries(badSha.files.filter((f) => /^[0-9a-f]{64}$/.test(f.sha256)))
  assert.ok(evaluateHostIdentity({ status, manifest: badSha }).reasons.some((r) => r.code === CODES.MANIFEST_INVALID || r.code === CODES.FILE_HASH_MISMATCH))
})

// ---------------------------------------------------------------- D. build

test('build writes into an empty directory and verifies itself', () => {
  const dir = temp('release-empty')
  const result = buildRelease({ repo, commit: 'HEAD', outDir: dir })
  assert.equal(result.reused, false)
  assert.equal(existsSync(join(dir, 'release-manifest.json')), true)
  assert.equal(verifyRelease({ dir }).ok, true)
})

test('build refuses a non-empty directory', () => {
  const dir = temp('release-dirty')
  writeFileSync(join(dir, 'junk.txt'), 'junk\n')
  assert.throws(() => buildRelease({ repo, commit: 'HEAD', outDir: dir }), /non-empty directory/)
  assert.deepEqual(readdirSync(dir), ['junk.txt'])
})

test('rebuilding the same commit reuses the existing release without overwriting', () => {
  const dir = temp('release-reuse')
  const first = buildRelease({ repo, commit: 'HEAD', outDir: dir })
  const manifestBytes = readFileSync(join(dir, 'release-manifest.json'))
  const indexBytes = readFileSync(join(dir, 'index.js'))
  const second = buildRelease({ repo, commit: 'HEAD', outDir: dir })
  assert.equal(second.reused, true)
  assert.equal(second.manifest.digest, first.manifest.digest)
  assert.deepEqual(readFileSync(join(dir, 'release-manifest.json')), manifestBytes)
  assert.deepEqual(readFileSync(join(dir, 'index.js')), indexBytes)
})

test('a staging directory is never a valid release', () => {
  const parent = temp('release-staging')
  const staging = join(parent, `partial${STAGING_MARK}123`)
  mkdirSync(staging)
  writeFileSync(join(staging, 'index.js'), '// partial\n')
  assert.equal(verifyRelease({ dir: staging }).ok, false)
  assert.ok(verifyRelease({ dir: staging }).reasons.some((r) => r.code === 'MANIFEST_MISSING'))
})


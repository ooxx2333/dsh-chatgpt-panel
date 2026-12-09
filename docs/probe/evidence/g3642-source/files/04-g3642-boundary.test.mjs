// V5.2-G3.6.4.2 isolated tests: restore-root boundary, full pre-flight
// verification, identity path checks and release-tree link rejection.
// Everything runs in %TEMP%.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { buildRelease, verifyRelease, digestEntries } from '../tools/g364-release.js'
import {
  buildBackupManifest,
  copyBackup,
  restoreBackup,
  BACKUP_MANIFEST,
  BACKUP_SCHEMA,
} from '../tools/g364-backup.js'
import { evaluateHostIdentity, CODES } from '../tools/g364-identity.js'

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '..', '..')

function temp(name) {
  return mkdtempSync(join(tmpdir(), `g3642-${name}-`))
}

function seed(root, names = ['a.txt', 'b.txt', 'c.txt']) {
  for (const name of names) writeFileSync(join(root, name), `${name}\n`)
}

function backupOf(files = ['a.txt', 'b.txt', 'c.txt']) {
  const source = temp('src')
  seed(source, files)
  const manifest = buildBackupManifest({ root: source, kind: 'plugin-tree', schema: BACKUP_SCHEMA })
  const dir = temp('bak')
  copyBackup({ root: source, outDir: dir, manifest })
  return { manifest, dir }
}

function junction(link, target) {
  try {
    execFileSync('cmd', ['/c', 'mklink', '/J', link, target], { windowsHide: true, stdio: 'pipe' })
    return true
  } catch {
    return false
  }
}

function fileLink(link, target) {
  try {
    symlinkSync(target, link, 'file')
    return true
  } catch {
    return false
  }
}

// ------------------------------------------------------ A. restore root

test('root: a missing path is created and restored', () => {
  const { manifest, dir } = backupOf()
  const target = join(temp('root-missing'), 'fresh')
  const result = restoreBackup({ backupDir: dir, toDir: target, manifest })
  assert.equal(result.ok, true, JSON.stringify(result.problems))
  assert.equal(readdirSync(target).length, 3)
})

test('root: an existing empty directory is accepted', () => {
  const { manifest, dir } = backupOf()
  const target = temp('root-empty')
  assert.equal(restoreBackup({ backupDir: dir, toDir: target, manifest }).ok, true)
})

test('root: a symlinked root is refused', () => {
  const { manifest, dir } = backupOf()
  const outside = temp('root-outside')
  const link = join(temp('root-link'), 'link')
  if (!junction(link, outside)) return
  const result = restoreBackup({ backupDir: dir, toDir: link, manifest })
  assert.equal(result.ok, false)
  assert.ok(result.problems.some((p) => p.code === 'TARGET_ROOT_SYMLINK'))
  assert.deepEqual(readdirSync(outside), [], 'outside directory must stay empty')
})

test('root: a junction to an external empty directory is refused', () => {
  const { manifest, dir } = backupOf()
  const outside = temp('root-outside2')
  const holder = temp('root-holder2')
  const link = join(holder, 'jn')
  if (!junction(link, outside)) return
  const sentinel = join(outside, 'sentinel.txt')
  writeFileSync(sentinel, 'keep\n')
  const result = restoreBackup({ backupDir: dir, toDir: link, manifest })
  assert.equal(result.ok, false)
  assert.ok(result.problems.some((p) => p.code === 'TARGET_ROOT_SYMLINK'))
  assert.equal(readFileSync(sentinel, 'utf8'), 'keep\n')
  assert.deepEqual(readdirSync(outside), ['sentinel.txt'])
})

test('root: a file path is refused', () => {
  const { manifest, dir } = backupOf()
  const target = join(temp('root-file'), 'not-a-dir')
  writeFileSync(target, 'x\n')
  const result = restoreBackup({ backupDir: dir, toDir: target, manifest })
  assert.equal(result.ok, false)
  assert.ok(result.problems.some((p) => p.code === 'TARGET_ROOT_NOT_DIRECTORY'))
  assert.equal(readFileSync(target, 'utf8'), 'x\n')
})

test('root: rejecting never writes outside or inside', () => {
  const { manifest, dir } = backupOf()
  for (const kind of ['symlink', 'file']) {
    const holder = temp(`root-${kind}`)
    const target = join(holder, 'root')
    if (kind === 'file') writeFileSync(target, 'x\n')
    else if (!junction(target, temp('root-outside3'))) continue
    const result = restoreBackup({ backupDir: dir, toDir: target, manifest })
    assert.equal(result.ok, false)
    assert.equal(readdirSync(holder).filter((n) => n !== 'root').length, 0)
  }
})

// ------------------------------------------------ B. full pre-flight

test('pre-flight: a corrupt first / middle / last file writes nothing', () => {
  for (const file of ['a.txt', 'b.txt', 'c.txt']) {
    const { manifest, dir } = backupOf()
    writeFileSync(join(dir, file), 'corrupt\n')
    const target = temp(`pre-${file}`)
    const result = restoreBackup({ backupDir: dir, toDir: target, manifest })
    assert.equal(result.ok, false, `corrupt ${file} must fail`)
    assert.ok(result.problems.some((p) => p.code === 'BACKUP_SIZE_MISMATCH' || p.code === 'BACKUP_FILE_CORRUPT'))
    assert.deepEqual(readdirSync(target), [], `no file may be written for corrupt ${file}`)
  }
})

test('pre-flight: a missing backup file writes nothing', () => {
  const { manifest, dir } = backupOf()
  rmSync(join(dir, 'b.txt'))
  const target = temp('pre-missing')
  const result = restoreBackup({ backupDir: dir, toDir: target, manifest })
  assert.equal(result.ok, false)
  assert.ok(result.problems.some((p) => p.code === 'BACKUP_FILE_MISSING'))
  assert.deepEqual(readdirSync(target), [])
})

test('pre-flight: a backup file replaced by a junction writes nothing', () => {
  const { manifest, dir } = backupOf()
  const outside = temp('pre-outside')
  writeFileSync(join(outside, 'b.txt'), 'b.txt\n')
  rmSync(join(dir, 'b.txt'))
  if (!junction(join(dir, 'b.txt'), outside)) return
  const target = temp('pre-link')
  const result = restoreBackup({ backupDir: dir, toDir: target, manifest })
  assert.equal(result.ok, false)
  assert.ok(result.problems.some((p) => p.code === 'BACKUP_SYMLINK'))
  assert.deepEqual(readdirSync(target), [])
})

test('pre-flight: a corrupt manifest file itself is never written', () => {
  const { manifest, dir } = backupOf()
  const bytes = readFileSync(join(dir, 'c.txt'))
  writeFileSync(join(dir, 'c.txt'), Buffer.concat([bytes, Buffer.from('x')]))
  const target = temp('pre-c')
  const result = restoreBackup({ backupDir: dir, toDir: target, manifest })
  assert.equal(result.ok, false)
  assert.deepEqual(readdirSync(target), [])
})

// ------------------------------------------------------- C. identity

test('identity: a malicious path is refused even when manifest and identity agree', () => {
  const files = [{ path: '../escape.txt', bytes: 4, sha256: 'a'.repeat(64) }]
  const manifest = { schema: 'g364-release/1', sourceCommit: 'c'.repeat(40), digest: digestEntries(files), fileCount: 1, totalBytes: 4, files }
  const identity = { valid: true, verification: { consistent: true }, sourceCommit: 'c'.repeat(40), files: files.map((f) => ({ ...f })) }
  const verdict = evaluateHostIdentity({ status: { hostLoaded: true, identity }, manifest })
  assert.equal(verdict.ok, false)
  assert.ok(verdict.reasons.some((r) => r.code === 'PATH_TRAVERSAL'))
})

test('identity: an absolute path in identity alone is refused', () => {
  const files = [{ path: 'ok.txt', bytes: 4, sha256: 'a'.repeat(64) }]
  const manifest = { schema: 'g364-release/1', sourceCommit: 'c'.repeat(40), digest: digestEntries(files), fileCount: 1, totalBytes: 4, files }
  const identity = { valid: true, verification: { consistent: true }, sourceCommit: 'c'.repeat(40), files: [{ path: 'C:/windows/x', bytes: 4, sha256: 'a'.repeat(64) }] }
  const verdict = evaluateHostIdentity({ status: { hostLoaded: true, identity }, manifest })
  assert.equal(verdict.ok, false)
  assert.ok(verdict.reasons.some((r) => r.code === 'PATH_DRIVE') || verdict.reasons.some((r) => r.code === 'PATH_ABSOLUTE'))
})

test('identity: backslash and UNC paths are refused', () => {
  for (const bad of ['a\\b.txt', '//server/share/x', '..\\x']) {
    const files = [{ path: bad, bytes: 4, sha256: 'a'.repeat(64) }]
    const manifest = { schema: 'g364-release/1', sourceCommit: 'c'.repeat(40), digest: digestEntries(files), fileCount: 1, totalBytes: 4, files }
    const identity = { valid: true, verification: { consistent: true }, sourceCommit: 'c'.repeat(40), files: files.map((f) => ({ ...f })) }
    const verdict = evaluateHostIdentity({ status: { hostLoaded: true, identity }, manifest })
    assert.equal(verdict.ok, false, `${bad} must be refused`)
    assert.ok(verdict.reasons.some((r) => String(r.code).startsWith('PATH_')), JSON.stringify(verdict.reasons))
  }
})

// ------------------------------------------------------- D. release tree

test('release: a normal directory verifies', () => {
  const dir = temp('rel-ok')
  buildRelease({ repo, commit: 'HEAD', outDir: dir })
  const check = verifyRelease({ dir })
  assert.equal(check.ok, true, JSON.stringify(check.reasons))
})

test('release: a file link to an outside file fails and is not read', () => {
  const dir = temp('rel-link')
  buildRelease({ repo, commit: 'HEAD', outDir: dir })
  const outside = temp('rel-outside')
  writeFileSync(join(outside, 'secret.txt'), 'secret\n')
  if (!fileLink(join(dir, 'leak.txt'), join(outside, 'secret.txt'))) return
  const check = verifyRelease({ dir })
  assert.equal(check.ok, false)
  assert.ok(check.reasons.some((r) => r.code === 'LINK_IN_RELEASE' && r.path === 'leak.txt'))
  assert.notEqual(check.digest, undefined)
})

test('release: a directory junction to an outside tree fails, contents excluded', () => {
  const dir = temp('rel-junction')
  buildRelease({ repo, commit: 'HEAD', outDir: dir })
  const before = verifyRelease({ dir })
  const outside = temp('rel-outside2')
  writeFileSync(join(outside, 'external.js'), 'external\n')
  if (!junction(join(dir, 'linked'), outside)) return
  const after = verifyRelease({ dir })
  assert.equal(after.ok, false)
  assert.ok(after.reasons.some((r) => r.code === 'LINK_IN_RELEASE' && r.path === 'linked'))
  // The linked tree is not counted as release content.
  assert.equal(after.fileCount, before.fileCount)
  assert.equal(after.digest, before.digest)
})

test('release: verify reports an explicit reason, never throws', () => {
  const dir = temp('rel-empty')
  const check = verifyRelease({ dir })
  assert.equal(check.ok, false)
  assert.equal(check.reasons[0].code, 'MANIFEST_MISSING')
})

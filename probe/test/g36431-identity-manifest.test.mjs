// V5.2-G3.6.4.3.1 — isolated tests for inode degradation and manifest reuse.
//
// No Host, no WebView, no real release, no real backup: every directory lives in
// a fresh temp dir and is removed in `after`.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readFileThroughHandle, sameObject, verifyRelease, buildRelease, FILE_LIST } from '../tools/g364-release.js'
import { readVerifiedFile } from '../tools/g364-backup.js'

const roots = []
function tempDir(prefix = 'g36431-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  roots.push(dir)
  return dir
}

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

/** A throwaway repo with a deterministic one-file release. */
function repoFixture() {
  const dir = tempDir('g36431-repo-')
  git(dir, ['init', '-q'])
  git(dir, ['config', 'user.email', 'g36431@example.invalid'])
  git(dir, ['config', 'user.name', 'g36431'])
  mkdirSync(join(dir, 'probe'), { recursive: true })
  writeFileSync(join(dir, 'probe', 'a.txt'), 'alpha\n')
  writeFileSync(join(dir, 'probe', FILE_LIST), JSON.stringify({ files: ['a.txt'] }))
  git(dir, ['add', '.'])
  git(dir, ['commit', '-q', '-m', 'one'])
  return { dir, first: git(dir, ['rev-parse', 'HEAD']) }
}

function identityOf(path) {
  const st = statSync(path)
  return { dev: st.dev, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs }
}

// --- A. sameObject: stable inode and documented degraded semantics -----------

test('A1 sameObject: stable inode with identical fields is the same object', () => {
  const a = { dev: 1, ino: 42, size: 9, mtimeMs: 100 }
  assert.equal(sameObject(a, { ...a }), true)
})

test('A2 sameObject: stable inode mismatch is rejected', () => {
  assert.equal(sameObject({ dev: 1, ino: 42, size: 9, mtimeMs: 100 }, { dev: 1, ino: 43, size: 9, mtimeMs: 100 }), false)
})

test('A3 sameObject: ino=0 with a different size is rejected', () => {
  assert.equal(sameObject({ dev: 1, ino: 0, size: 9, mtimeMs: 100 }, { dev: 1, ino: 0, size: 10, mtimeMs: 100 }), false)
})

test('A4 sameObject: ino=0 with a different mtime is rejected', () => {
  assert.equal(sameObject({ dev: 1, ino: 0, size: 9, mtimeMs: 100 }, { dev: 1, ino: 0, size: 9, mtimeMs: 101 }), false)
})

test('A5 sameObject: ino=0 with a different dev is rejected', () => {
  assert.equal(sameObject({ dev: 1, ino: 0, size: 9, mtimeMs: 100 }, { dev: 2, ino: 0, size: 9, mtimeMs: 100 }), false)
})

test('A6 sameObject: ino=0 with dev/size/mtime equal is accepted (degraded rule)', () => {
  assert.equal(sameObject({ dev: 1, ino: 0, size: 9, mtimeMs: 100 }, { dev: 1, ino: 0, size: 9, mtimeMs: 100 }), true)
})

test('A7 sameObject: both sides missing dev fails closed (size/mtime alone is not identity)', () => {
  assert.equal(sameObject({ size: 9, mtimeMs: 100 }, { size: 9, mtimeMs: 100 }), false)
})

test('A10 sameObject: one side missing dev fails closed', () => {
  assert.equal(sameObject({ dev: 1, ino: 0, size: 9, mtimeMs: 100 }, { ino: 0, size: 9, mtimeMs: 100 }), false)
})

test('A11 sameObject: a NaN dev is not a usable field', () => {
  assert.equal(sameObject({ dev: NaN, ino: 0, size: 9, mtimeMs: 100 }, { dev: NaN, ino: 0, size: 9, mtimeMs: 100 }), false)
})

test('A12 sameObject: stable inode without dev fails closed', () => {
  assert.equal(sameObject({ ino: 42, size: 9, mtimeMs: 100 }, { ino: 42, size: 9, mtimeMs: 100 }), false)
})

test('A13 sameObject: one stable inode and one unstable inode fails closed', () => {
  assert.equal(sameObject({ dev: 1, ino: 42, size: 9, mtimeMs: 100 }, { dev: 1, ino: 0, size: 9, mtimeMs: 100 }), false)
})

test('A8 sameObject: NaN ino is not a stable id and still compares size/mtime', () => {
  assert.equal(sameObject({ dev: 1, ino: NaN, size: 9, mtimeMs: 100 }, { dev: 1, ino: NaN, size: 10, mtimeMs: 100 }), false)
})

test('A9 sameObject: size or mtime unavailable fails closed', () => {
  assert.equal(sameObject({ dev: 1, ino: 0, size: NaN, mtimeMs: 100 }, { dev: 1, ino: 0, size: NaN, mtimeMs: 100 }), false)
  assert.equal(sameObject({ dev: 1, ino: 0, size: 9, mtimeMs: undefined }, { dev: 1, ino: 0, size: 9, mtimeMs: undefined }), false)
})

// --- B. backup reader -------------------------------------------------------

test('B1 readVerifiedFile: matching identity is read', () => {
  const dir = tempDir()
  const file = join(dir, 'a.txt')
  writeFileSync(file, 'alpha\n')
  const read = readVerifiedFile(file, identityOf(file))
  assert.equal(read.code, undefined)
  assert.equal(read.bytes.toString('utf8'), 'alpha\n')
})

test('B2 readVerifiedFile: ino=0 and size differ -> BACKUP_FILE_REPLACED', () => {
  const dir = tempDir()
  const file = join(dir, 'a.txt')
  writeFileSync(file, 'alpha\n')
  const real = identityOf(file)
  const read = readVerifiedFile(file, { ...real, ino: 0, size: real.size + 1 })
  assert.equal(read.code, 'BACKUP_FILE_REPLACED')
})

test('B3 readVerifiedFile: ino=0 and mtime differ -> BACKUP_FILE_REPLACED', () => {
  const dir = tempDir()
  const file = join(dir, 'a.txt')
  writeFileSync(file, 'alpha\n')
  const real = identityOf(file)
  const read = readVerifiedFile(file, { ...real, ino: 0, mtimeMs: real.mtimeMs + 1 })
  assert.equal(read.code, 'BACKUP_FILE_REPLACED')
})

test('B4 readVerifiedFile: ino=0 and dev differ -> BACKUP_FILE_REPLACED', () => {
  const dir = tempDir()
  const file = join(dir, 'a.txt')
  writeFileSync(file, 'alpha\n')
  const real = identityOf(file)
  const read = readVerifiedFile(file, { ...real, ino: 0, dev: real.dev + 1 })
  assert.equal(read.code, 'BACKUP_FILE_REPLACED')
})

test('B5 readVerifiedFile: stable inode mismatch -> BACKUP_FILE_REPLACED', () => {
  const dir = tempDir()
  const file = join(dir, 'a.txt')
  writeFileSync(file, 'alpha\n')
  const real = identityOf(file)
  const read = readVerifiedFile(file, { ...real, ino: real.ino + 1 })
  assert.equal(read.code, 'BACKUP_FILE_REPLACED')
})

test('B6 readVerifiedFile: missing dev -> BACKUP_FILE_REPLACED', () => {
  const dir = tempDir()
  const file = join(dir, 'a.txt')
  writeFileSync(file, 'alpha\n')
  const real = identityOf(file)
  const { dev, ...withoutDev } = real
  const read = readVerifiedFile(file, withoutDev)
  assert.equal(read.code, 'BACKUP_FILE_REPLACED')
})

// --- C. release reader ------------------------------------------------------

test('C1 readFileThroughHandle: matching identity is read', () => {
  const dir = tempDir()
  const file = join(dir, 'a.txt')
  writeFileSync(file, 'alpha\n')
  const read = readFileThroughHandle(file, identityOf(file))
  assert.equal(read.code, undefined)
  assert.equal(read.bytes.toString('utf8'), 'alpha\n')
})

test('C2 readFileThroughHandle: ino=0 and size differ -> FILE_REPLACED', () => {
  const dir = tempDir()
  const file = join(dir, 'a.txt')
  writeFileSync(file, 'alpha\n')
  const real = identityOf(file)
  const read = readFileThroughHandle(file, { ...real, ino: 0, size: real.size + 1 })
  assert.equal(read.code, 'FILE_REPLACED')
})

test('C3 readFileThroughHandle: ino=0 and mtime differ -> FILE_REPLACED', () => {
  const dir = tempDir()
  const file = join(dir, 'a.txt')
  writeFileSync(file, 'alpha\n')
  const real = identityOf(file)
  const read = readFileThroughHandle(file, { ...real, ino: 0, mtimeMs: real.mtimeMs + 1 })
  assert.equal(read.code, 'FILE_REPLACED')
})

test('C4 readFileThroughHandle: ino=0 and dev differ -> FILE_REPLACED', () => {
  const dir = tempDir()
  const file = join(dir, 'a.txt')
  writeFileSync(file, 'alpha\n')
  const real = identityOf(file)
  const read = readFileThroughHandle(file, { ...real, ino: 0, dev: real.dev + 1 })
  assert.equal(read.code, 'FILE_REPLACED')
})

test('C5 readFileThroughHandle: stable inode mismatch -> FILE_REPLACED', () => {
  const dir = tempDir()
  const file = join(dir, 'a.txt')
  writeFileSync(file, 'alpha\n')
  const real = identityOf(file)
  const read = readFileThroughHandle(file, { ...real, ino: real.ino + 1 })
  assert.equal(read.code, 'FILE_REPLACED')
})

test('C6 readFileThroughHandle: missing dev -> FILE_REPLACED', () => {
  const dir = tempDir()
  const file = join(dir, 'a.txt')
  writeFileSync(file, 'alpha\n')
  const real = identityOf(file)
  const { dev, ...withoutDev } = real
  const read = readFileThroughHandle(file, withoutDev)
  assert.equal(read.code, 'FILE_REPLACED')
})

// --- D. manifest reuse without a second path read ---------------------------

test('D1 buildRelease: rebuilding the same commit reuses the verified manifest', () => {
  const { dir, first } = repoFixture()
  const out = join(tempDir(), 'release')
  const built = buildRelease({ repo: dir, commit: first, outDir: out })
  assert.equal(built.reused, false)
  const again = buildRelease({ repo: dir, commit: first, outDir: out })
  assert.equal(again.reused, true)
  assert.equal(again.manifest.sourceCommit, first)
  assert.equal(again.manifest.digest, built.manifest.digest)
})

test('D2 buildRelease: a different commit is refused', () => {
  const { dir, first } = repoFixture()
  const out = join(tempDir(), 'release')
  buildRelease({ repo: dir, commit: first, outDir: out })
  writeFileSync(join(dir, 'probe', 'b.txt'), 'beta\n')
  git(dir, ['add', '.'])
  git(dir, ['commit', '-q', '-m', 'two'])
  const second = git(dir, ['rev-parse', 'HEAD'])
  assert.throws(() => buildRelease({ repo: dir, commit: second, outDir: out }), /non-empty directory/)
})

test('D3 verifyRelease: returns the manifest read through the checked handle', () => {
  const { dir, first } = repoFixture()
  const out = join(tempDir(), 'release')
  const built = buildRelease({ repo: dir, commit: first, outDir: out })
  const checked = verifyRelease({ dir: out })
  assert.equal(checked.ok, true)
  assert.equal(checked.manifest.sourceCommit, first)
  assert.equal(checked.manifest.digest, built.manifest.digest)
  const onDisk = JSON.parse(readFileSync(join(out, 'release-manifest.json'), 'utf8'))
  assert.deepEqual(checked.manifest, onDisk)
})

test('D4 buildRelease: a manifest swapped for a junction after verification is not reused', () => {
  const { dir, first } = repoFixture()
  const out = join(tempDir(), 'release')
  buildRelease({ repo: dir, commit: first, outDir: out })
  const outside = tempDir('g36431-outside-')
  writeFileSync(join(outside, 'manifest.json'), JSON.stringify({ sourceCommit: first, files: [], fileCount: 0, digest: 'x' }))
  rmSync(join(out, 'release-manifest.json'))
  execFileSync('cmd', ['/c', 'mklink', '/J', join(out, 'release-manifest.json'), outside], { stdio: 'ignore' })
  assert.equal(existsSync(join(out, 'release-manifest.json')), true)
  assert.throws(() => buildRelease({ repo: dir, commit: first, outDir: out }), /non-empty directory/)
  const checked = verifyRelease({ dir: out })
  assert.equal(checked.ok, false)
  assert.ok(checked.reasons.some((r) => r.code === 'MANIFEST_SYMLINK'), JSON.stringify(checked.reasons))
})

test('D5 buildRelease: the reuse branch never calls the path-based readManifest()', () => {
  const source = readFileSync(new URL('../tools/g364-release.js', import.meta.url), 'utf8')
  const start = source.indexOf('export function buildRelease')
  const end = source.indexOf('export function readManifest')
  assert.ok(start > 0 && end > start)
  const body = source.slice(start, end)
  assert.equal(/readManifest\s*\(/.test(body), false, 'buildRelease must not reopen the manifest by path')
  assert.equal(/check\.manifest/.test(body), true)
})

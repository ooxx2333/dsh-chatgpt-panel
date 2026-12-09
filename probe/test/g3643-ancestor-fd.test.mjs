// V5.2-G3.6.4.3 isolated tests: ancestor junction walk for restore, and
// handle-based reads for backup files, release files and the release manifest.
// Everything runs in %TEMP%; no real Host, profile or state file is touched.
//
// A test that cannot create a junction on this machine calls t.skip() and is
// reported as skipped by node:test, so it can never masquerade as a pass.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { buildRelease, verifyRelease, readFileThroughHandle } from '../tools/g364-release.js'
import {
  BACKUP_SCHEMA,
  buildBackupManifest,
  copyBackup,
  fdReadSafety,
  inspectAncestorChain,
  readVerifiedFile,
  restoreBackup,
} from '../tools/g364-backup.js'

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '..', '..')

function temp(name) {
  return mkdtempSync(join(tmpdir(), `g3643-${name}-`))
}

function seedBackup() {
  const source = temp('src')
  for (const name of ['a.txt', 'b.txt']) writeFileSync(join(source, name), `${name}\n`)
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

function hasJunctionSupport(t) {
  const probeTarget = temp('probe-target')
  const probeLink = join(temp('probe-holder'), 'jn')
  if (junction(probeLink, probeTarget)) return true
  t.skip('junction creation is not available on this machine')
  return false
}

// ------------------------------------------------- ancestor chain

test('ancestor: a plain parent chain restores and verifies', () => {
  const { manifest, dir } = seedBackup()
  const target = join(temp('plain'), 'deep', 'nested', 'root')
  const result = restoreBackup({ backupDir: dir, toDir: target, manifest })
  assert.equal(result.ok, true, JSON.stringify(result.problems))
  assert.deepEqual(readdirSync(target).sort(), ['a.txt', 'b.txt'])
  assert.equal(result.verification.reasons.length, 0)
})

test('ancestor: the walk starts at the drive root and sees real directories', () => {
  const target = join(temp('walk'), 'a', 'b')
  const chain = inspectAncestorChain(target)
  assert.equal(chain.ok, true, JSON.stringify(chain.problems))
})

test('ancestor: the target root itself being a junction is still refused', (t) => {
  if (!hasJunctionSupport(t)) return
  const { manifest, dir } = seedBackup()
  const outside = temp('root-outside')
  const link = join(temp('root-link'), 'jn')
  if (!junction(link, outside)) return t.skip('junction creation failed')
  const result = restoreBackup({ backupDir: dir, toDir: link, manifest })
  assert.equal(result.ok, false)
  assert.ok(result.problems.some((p) => p.code === 'TARGET_ROOT_SYMLINK'))
  assert.deepEqual(readdirSync(outside), [])
})

test('ancestor: a junction in the parent path is refused', (t) => {
  if (!hasJunctionSupport(t)) return
  const { manifest, dir } = seedBackup()
  const outside = temp('link-parent-outside')
  mkdirSync(join(outside, 'child'))
  const link = join(temp('link-parent'), 'jn')
  if (!junction(link, outside)) return t.skip('junction creation failed')
  const result = restoreBackup({ backupDir: dir, toDir: join(link, 'child'), manifest })
  assert.equal(result.ok, false)
  assert.ok(
    result.problems.some((p) => p.code === 'TARGET_ANCESTOR_SYMLINK'),
    JSON.stringify(result.problems),
  )
  assert.deepEqual(readdirSync(join(outside, 'child')), [])
})

test('ancestor: a junction higher up the chain is refused before mkdir', (t) => {
  if (!hasJunctionSupport(t)) return
  const { manifest, dir } = seedBackup()
  const outside = temp('high-outside')
  mkdirSync(join(outside, 'a', 'b'), { recursive: true })
  const link = join(temp('high-link'), 'jn')
  if (!junction(link, outside)) return t.skip('junction creation failed')
  const result = restoreBackup({ backupDir: dir, toDir: join(link, 'a', 'b', 'new-child'), manifest })
  assert.equal(result.ok, false)
  assert.ok(
    result.problems.some((p) => p.code === 'TARGET_ANCESTOR_SYMLINK'),
    JSON.stringify(result.problems),
  )
  assert.equal(readdirSync(join(outside, 'a', 'b')).length, 0, 'nothing may be created through the junction')
})

test('ancestor: rejection leaves an outside sentinel untouched', (t) => {
  if (!hasJunctionSupport(t)) return
  const { manifest, dir } = seedBackup()
  const outside = temp('sentinel-outside')
  const sentinel = join(outside, 'sentinel.txt')
  writeFileSync(sentinel, 'keep\n')
  const link = join(temp('sentinel-link'), 'jn')
  if (!junction(link, outside)) return t.skip('junction creation failed')
  const result = restoreBackup({ backupDir: dir, toDir: join(link, 'sub'), manifest })
  assert.equal(result.ok, false)
  assert.equal(readFileSync(sentinel, 'utf8'), 'keep\n')
  assert.deepEqual(readdirSync(outside), ['sentinel.txt'])
})

// ------------------------------------------------- handle reads

test('fd: a handle read of a replaced file reports FILE_REPLACED', (t) => {
  const file = join(temp('replace-file'), 'data.bin')
  writeFileSync(file, 'AAAA')
  const before = lstatSync(file)
  if (!Number.isFinite(before.ino) || before.ino === 0) {
    t.skip('platform does not expose a stable file identity')
    return
  }
  rmSync(file)
  writeFileSync(file, 'BBBB')
  const read = readFileThroughHandle(file, before)
  assert.equal(read.code, 'FILE_REPLACED')
})

test('fd: a backup file replaced by a junction is refused and not read', (t) => {
  const { manifest, dir } = seedBackup()
  const outsideDir = temp('fd-outside')
  writeFileSync(join(outsideDir, 'a.txt'), 'secret\n')
  rmSync(join(dir, 'a.txt'))
  if (!junction(join(dir, 'a.txt'), outsideDir)) {
    t.skip('junction creation failed')
    return
  }
  const result = restoreBackup({ backupDir: dir, toDir: temp('fd-target'), manifest })
  assert.equal(result.ok, false)
  assert.ok(result.problems.some((p) => p.code === 'BACKUP_SYMLINK'), JSON.stringify(result.problems))
  assert.equal(readFileSync(join(outsideDir, 'a.txt'), 'utf8'), 'secret\n')
})

test('fd: fdReadSafety reports the platform semantics honestly', () => {
  const safety = fdReadSafety()
  assert.equal(typeof safety.oNoFollow, 'boolean')
  assert.equal(safety.oNoFollow, process.platform !== 'win32')
  assert.equal(safety.degraded, process.platform === 'win32')
})

// ------------------------------------------------- release root / handle

test('release: a junction as the release root is refused', (t) => {
  if (!hasJunctionSupport(t)) return
  const release = temp('rel-root-target')
  writeFileSync(join(release, 'x.txt'), 'x\n')
  const link = join(temp('rel-root-link'), 'jn')
  if (!junction(link, release)) return t.skip('junction creation failed')
  const check = verifyRelease({ dir: link })
  assert.equal(check.ok, false)
  assert.ok(check.reasons.some((r) => r.code === 'RELEASE_ROOT_SYMLINK'))
})

test('release: a missing root reports RELEASE_ROOT_MISSING', () => {
  const check = verifyRelease({ dir: join(temp('rel-missing'), 'nope') })
  assert.equal(check.ok, false)
  assert.ok(check.reasons.some((r) => r.code === 'RELEASE_ROOT_MISSING'))
})

test('release: a manifest replaced by a link is refused', (t) => {
  if (!hasJunctionSupport(t)) return
  const out = temp('rel-manifest')
  const built = buildRelease({ repo, commit: 'HEAD', outDir: out })
  assert.equal(built.reused, false)
  const manifestPath = join(out, 'release-manifest.json')
  const outside = join(temp('rel-manifest-outside'), 'outside.json')
  writeFileSync(outside, '{"files":[]}\n')
  rmSync(manifestPath)
  // A directory junction named like the manifest is still a link at that path,
  // which is what MANIFEST_SYMLINK must catch; a file symlink is only a fallback
  // because it needs extra privileges on many Windows machines.
  if (!junction(manifestPath, temp('rel-manifest-link-target'))) {
    try {
      symlinkSync(outside, manifestPath, 'file')
    } catch {
      t.skip('file link creation is not permitted on this machine')
      return
    }
  }
  const check = verifyRelease({ dir: out })
  assert.equal(check.ok, false)
  assert.ok(check.reasons.some((r) => r.code === 'MANIFEST_SYMLINK'))
})

test('release: a normal build from HEAD verifies through handle reads', () => {
  const out = temp('rel-ok')
  const built = buildRelease({ repo, commit: 'HEAD', outDir: out })
  const check = verifyRelease({ dir: out })
  assert.equal(check.ok, true, JSON.stringify(check.reasons))
  assert.equal(check.fileCount, built.manifest.fileCount)
  assert.equal(check.digest, built.manifest.digest)
})

test('release: a handle read with a stale stat reports FILE_REPLACED', (t) => {
  const dir = temp('rel-replace')
  const file = join(dir, 'data.txt')
  writeFileSync(file, 'one\n')
  const before = lstatSync(file)
  if (!Number.isFinite(before.ino) || before.ino === 0) {
    t.skip('platform does not expose a stable file identity')
    return
  }
  rmSync(file)
  writeFileSync(file, 'two\n')
  const read = readFileThroughHandle(file, before)
  assert.equal(read.code, 'FILE_REPLACED')
})

test('release: a build into a junction directory is refused', (t) => {
  if (!hasJunctionSupport(t)) return
  const outside = temp('rel-outside')
  const link = join(temp('rel-link'), 'jn')
  if (!junction(link, outside)) return t.skip('junction creation failed')
  assert.throws(() => buildRelease({ repo, commit: 'HEAD', outDir: link }), /symlink or junction/)
})

console.log(`fdReadSafety: ${JSON.stringify(fdReadSafety())}`)

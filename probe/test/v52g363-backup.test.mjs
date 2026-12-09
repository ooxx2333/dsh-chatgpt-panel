import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildManifest, compareManifests, coverage, REQUIRED_BACKUP_OBJECTS } from '../tools/v52g363-backup.js'

const hash = (text) => createHash('sha256').update(text).digest('hex')

test('buildManifest sorts paths and produces a stable digest', () => {
  const left = buildManifest([
    { path: 'b.js', size: 2, sha256: hash('bb') },
    { path: 'a.js', size: 1, sha256: hash('a') },
  ])
  const right = buildManifest([
    { path: 'a.js', size: 1, sha256: hash('a') },
    { path: 'b.js', size: 2, sha256: hash('bb') },
  ])
  assert.equal(left.digest, right.digest)
  assert.deepEqual(left.files.map((file) => file.path), ['a.js', 'b.js'])
  assert.equal(left.count, 2)
  assert.equal(left.totalBytes, 3)
})

test('identical manifests compare clean', () => {
  const manifest = buildManifest([{ path: 'index.js', size: 3, sha256: hash('abc') }])
  assert.deepEqual(compareManifests(manifest, manifest), {
    ok: true,
    added: [],
    removed: [],
    changed: [],
    expectedCount: 1,
    actualCount: 1,
  })
})

test('a file added after the backup is detected', () => {
  const before = buildManifest([{ path: 'index.js', size: 1, sha256: hash('a') }])
  const after = buildManifest([
    { path: 'index.js', size: 1, sha256: hash('a') },
    { path: 'extra.js', size: 1, sha256: hash('x') },
  ])
  const result = compareManifests(before, after)
  assert.equal(result.ok, false)
  assert.deepEqual(result.added, ['extra.js'])
})

test('a file missing from the backup is detected as removed', () => {
  const expected = buildManifest([
    { path: 'index.js', size: 1, sha256: hash('a') },
    { path: 'queue.js', size: 1, sha256: hash('q') },
  ])
  const backup = buildManifest([{ path: 'index.js', size: 1, sha256: hash('a') }])
  const result = compareManifests(expected, backup)
  assert.equal(result.ok, false)
  assert.deepEqual(result.removed, ['queue.js'])
})

test('changed content and changed size are both reported', () => {
  const expected = buildManifest([
    { path: 'a.js', size: 1, sha256: hash('a') },
    { path: 'b.js', size: 2, sha256: hash('bb') },
  ])
  const actual = buildManifest([
    { path: 'a.js', size: 1, sha256: hash('A') },
    { path: 'b.js', size: 3, sha256: hash('bbb') },
  ])
  const result = compareManifests(expected, actual)
  assert.deepEqual(result.changed, ['a.js', 'b.js'])
  assert.equal(result.ok, false)
})

test('coverage reports missing backup objects', () => {
  assert.deepEqual(coverage(REQUIRED_BACKUP_OBJECTS), { complete: true, missing: [] })
  assert.deepEqual(coverage(['plugin-tree', 'junction-link']), {
    complete: false,
    missing: ['profile-config', 'state-files', 'runtime-logs'],
  })
})

test('manifest over a real temp directory detects add/remove/modify in a backup copy', () => {
  const root = mkdtempSync(join(tmpdir(), 'g363-backup-'))
  try {
    const source = join(root, 'source')
    const backup = join(root, 'backup')
    mkdirSync(source)
    mkdirSync(backup)
    for (const [name, body] of [['index.js', 'one'], ['queue.js', 'two']]) {
      writeFileSync(join(source, name), body)
      writeFileSync(join(backup, name), body)
    }
    const describe = (dir, names) =>
      buildManifest(names.map((name) => {
        const body = readFileSync(join(dir, name))
        return { path: name, size: body.length, sha256: createHash('sha256').update(body).digest('hex') }
      }))
    const names = ['index.js', 'queue.js']
    assert.equal(compareManifests(describe(source, names), describe(backup, names)).ok, true)

    writeFileSync(join(backup, 'index.js'), 'changed')
    writeFileSync(join(backup, 'extra.js'), 'x')
    const mutated = describe(backup, ['index.js', 'queue.js', 'extra.js'])
    const diff = compareManifests(describe(source, names), mutated)
    assert.deepEqual(diff.changed, ['index.js'])
    assert.deepEqual(diff.added, ['extra.js'])
    assert.equal(diff.ok, false)

    rmSync(join(backup, 'queue.js'))
    const dropped = compareManifests(describe(source, names), describe(backup, ['index.js', 'extra.js']))
    assert.deepEqual(dropped.removed, ['queue.js'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('snapshot tool no longer shadows the output path inside the host-probe branch', () => {
  const source = readFileSync(new URL('../tools/v52g36-snapshot.mjs', import.meta.url), 'utf8')
  assert.equal(/const\s+out\s*=\s*join\(dirname\(resolve\(out\)\)/.test(source), false)
  assert.match(source, /const factsOut = join\(dirname\(resolve\(out\)\)/)
})

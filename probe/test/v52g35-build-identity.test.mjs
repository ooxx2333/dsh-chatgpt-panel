// V5.2-G3.5: build identity inspection.
//
// The tests drive a real temp directory tree and the production inspector; the
// only injected seam is readFile, used for the "manifest unreadable" case.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  MANIFEST_NAME,
  REASONS,
  TRACKED_FILES,
  assertClean,
  buildManifest,
  inspectBuildIdentity,
  sha256,
} from '../build-identity.js'

const COMMIT = 'fe9088109e14d76d0c2f5b57f906418ea010dbd0'
const AT = '2026-12-09T12:50:00.000Z'

function tree() {
  const dir = mkdtempSync(join(tmpdir(), 'g35-identity-'))
  for (const name of TRACKED_FILES) {
    mkdirSync(dirname(join(dir, name)), { recursive: true })
    writeFileSync(join(dir, name), `// ${name}\nexport const x = 1\n`)
  }
  return dir
}

function withManifest(dir, overrides = {}) {
  const manifest = { ...buildManifest({ root: dir, sourceCommit: COMMIT, generatedAt: AT }), ...overrides }
  writeFileSync(join(dir, MANIFEST_NAME), JSON.stringify(manifest, null, 2))
  return manifest
}

test('missing manifest reports manifest-missing and no identity', () => {
  const dir = tree()
  try {
    const identity = inspectBuildIdentity({ root: dir })
    assert.equal(identity.valid, false)
    assert.equal(identity.reason, REASONS.MANIFEST_MISSING)
    assert.equal(identity.sourceCommit, null)
    assert.equal(Object.keys(identity.files).length, 0)
    assert.deepEqual(identity.mismatch, [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('unreadable manifest is treated as missing, not as a crash', () => {
  const dir = tree()
  try {
    const identity = inspectBuildIdentity({
      root: dir,
      readFile: () => {
        throw new Error('EACCES')
      },
    })
    assert.equal(identity.reason, REASONS.MANIFEST_MISSING)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('invalid JSON reports manifest-invalid', () => {
  const dir = tree()
  try {
    writeFileSync(join(dir, MANIFEST_NAME), '{ not json')
    assert.equal(inspectBuildIdentity({ root: dir }).reason, REASONS.MANIFEST_INVALID)
    writeFileSync(join(dir, MANIFEST_NAME), '[]')
    assert.equal(inspectBuildIdentity({ root: dir }).reason, REASONS.MANIFEST_INVALID)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('bad sourceCommit / generatedAt report manifest-invalid', () => {
  const dir = tree()
  try {
    withManifest(dir, { sourceCommit: 'not-a-commit' })
    assert.equal(inspectBuildIdentity({ root: dir }).reason, REASONS.MANIFEST_INVALID)
    withManifest(dir, { generatedAt: 'not-a-date' })
    assert.equal(inspectBuildIdentity({ root: dir }).reason, REASONS.MANIFEST_INVALID)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('missing tracked entry reports manifest-incomplete (a partial manifest is not usable)', () => {
  const dir = tree()
  try {
    const manifest = withManifest(dir)
    delete manifest.files['queue.js']
    writeFileSync(join(dir, MANIFEST_NAME), JSON.stringify(manifest))
    const identity = inspectBuildIdentity({ root: dir })
    assert.equal(identity.valid, false)
    assert.equal(identity.reason, REASONS.MANIFEST_INCOMPLETE)
    assert.equal(identity.sourceCommit, COMMIT)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('matching tree reports ok with per-file match evidence and a frozen object', () => {
  const dir = tree()
  try {
    withManifest(dir)
    const identity = inspectBuildIdentity({ root: dir })
    assert.equal(identity.valid, true)
    assert.equal(identity.reason, REASONS.OK)
    assert.equal(identity.sourceCommit, COMMIT)
    assert.equal(identity.generatedAt, AT)
    assert.deepEqual(identity.mismatch, [])
    for (const name of TRACKED_FILES) {
      assert.equal(identity.files[name].match, true)
      assert.equal(identity.files[name].actual, identity.files[name].expected)
      assert.equal(identity.files[name].actual, sha256(readFileSync(join(dir, name))))
    }
    assert.equal(Object.isFrozen(identity), true)
    assert.equal(Object.isFrozen(identity.files), true)
    assert.equal(Object.isFrozen(identity.files['index.js']), true)
    assert.equal(Object.isFrozen(identity.mismatch), true)
    assert.throws(() => {
      identity.sourceCommit = 'another-commit'
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('post-generation edits are detected as source-mismatch', () => {
  const dir = tree()
  try {
    withManifest(dir)
    writeFileSync(join(dir, 'v5-audit.js'), '// edited after the manifest was written\n')
    const identity = inspectBuildIdentity({ root: dir })
    assert.equal(identity.valid, false)
    assert.equal(identity.reason, REASONS.SOURCE_MISMATCH)
    assert.deepEqual(identity.mismatch, ['v5-audit.js'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a deleted tracked file is a mismatch, not a pass', () => {
  const dir = tree()
  try {
    withManifest(dir)
    rmSync(join(dir, 'queue.js'))
    const identity = inspectBuildIdentity({ root: dir })
    assert.equal(identity.reason, REASONS.SOURCE_MISMATCH)
    assert.deepEqual(identity.mismatch, ['queue.js'])
    assert.equal(identity.files['queue.js'].actual, null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('inspection is a start-time snapshot: later disk edits do not mutate an existing result', () => {
  const dir = tree()
  try {
    withManifest(dir)
    const start = inspectBuildIdentity({ root: dir })
    writeFileSync(join(dir, 'index.js'), '// switched after the Host imported the old file\n')
    assert.equal(start.valid, true, 'the already-computed identity must not change')
    const later = inspectBuildIdentity({ root: dir })
    assert.equal(later.valid, false)
    assert.equal(later.reason, REASONS.SOURCE_MISMATCH)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('buildManifest covers every tracked file and refuses invalid inputs', () => {
  const dir = tree()
  try {
    const manifest = buildManifest({ root: dir, sourceCommit: COMMIT, generatedAt: AT })
    assert.equal(manifest.schema, 1)
    assert.equal(manifest.sourceCommit, COMMIT)
    assert.deepEqual(Object.keys(manifest.files).sort(), [...TRACKED_FILES].sort())
    for (const name of TRACKED_FILES) {
      assert.equal(manifest.files[name], sha256(readFileSync(join(dir, name))))
    }
    assert.throws(() => buildManifest({ root: dir, sourceCommit: '', generatedAt: AT }), /sourceCommit/)
    assert.throws(() => buildManifest({ root: dir, sourceCommit: COMMIT, generatedAt: 'nope' }), /generatedAt/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('assertClean refuses a dirty worktree (identity must describe a commit)', () => {
  assert.doesNotThrow(() => assertClean(''))
  assert.doesNotThrow(() => assertClean('  \n'))
  assert.throws(() => assertClean(' M probe/index.js\n'), /clean worktree/)
})

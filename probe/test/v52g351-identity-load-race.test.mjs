// V5.2-G3.5.1: the hash bracket around dynamic imports.
//
// The race: ESM reads statically imported files during instantiation, before
// any module body runs, so a hash taken in the entry body cannot describe the
// bytes the loader used. These tests cover the bracket that replaces static
// imports: hash -> import -> hash -> seal.
//
// `sealIdentity` is pure and `loadProbe` takes the loader as a parameter, so
// the "file changed during load" case is exercised deterministically instead
// of with a timing-based filesystem race.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { REASONS, TRACKED_FILES, VERIFICATION, buildManifest, inspectBuildIdentity, sealIdentity } from '../build-identity.js'
import { loadProbe } from '../load-probe.js'

const COMMIT = 'a45abc30fc40a44a676b595bbd394d79293e928f'
const AT = '2026-12-09T13:10:00.000Z'
const PROBE_DIR = fileURLToPath(new URL('..', import.meta.url))

function tree() {
  const dir = mkdtempSync(join(tmpdir(), 'g351-race-'))
  for (const name of TRACKED_FILES) {
    mkdirSync(dirname(join(dir, name)), { recursive: true })
    writeFileSync(join(dir, name), `// ${name}\nexport const x = 1\n`)
  }
  writeFileSync(join(dir, 'build-identity.json'), JSON.stringify(buildManifest({ root: dir, sourceCommit: COMMIT, generatedAt: AT }), null, 2))
  return dir
}

function cleanup(dirs) {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
}

test('a stable window seals to a consistent identity', () => {
  const dir = tree()
  try {
    const a = inspectBuildIdentity({ root: dir })
    const b = inspectBuildIdentity({ root: dir })
    assert.equal(a.valid, true)
    const sealed = sealIdentity(a, b)
    assert.equal(sealed.valid, true)
    assert.equal(sealed.reason, REASONS.OK)
    assert.equal(sealed.verification.method, VERIFICATION.METHOD)
    assert.equal(sealed.verification.consistent, true)
    assert.deepEqual(sealed.verification.changed, [])
    assert.equal(Object.isFrozen(sealed), true)
    assert.equal(Object.isFrozen(sealed.verification), true)
  } finally {
    cleanup([dir])
  }
})

test('a change inside the window is refusal, not a clean result', () => {
  const dir = tree()
  try {
    const before = inspectBuildIdentity({ root: dir })
    writeFileSync(join(dir, 'queue.js'), '// deployed mid-start\n')
    const sealed = sealIdentity(before, inspectBuildIdentity({ root: dir }))
    assert.equal(sealed.valid, false)
    assert.equal(sealed.reason, REASONS.SOURCE_CHANGED_DURING_LOAD)
    assert.deepEqual(sealed.mismatch, ['queue.js'])
    assert.equal(sealed.verification.consistent, false)
    assert.deepEqual(sealed.verification.changed, ['queue.js'])
  } finally {
    cleanup([dir])
  }
})

test('a manifest appearing inside the window is also a change', () => {
  const dir = tree()
  try {
    rmSync(join(dir, 'build-identity.json'))
    const before = inspectBuildIdentity({ root: dir })
    assert.equal(before.reason, REASONS.MANIFEST_MISSING)
    writeFileSync(join(dir, 'build-identity.json'), JSON.stringify(buildManifest({ root: dir, sourceCommit: COMMIT, generatedAt: AT })))
    const sealed = sealIdentity(before, inspectBuildIdentity({ root: dir }))
    assert.equal(sealed.reason, REASONS.SOURCE_CHANGED_DURING_LOAD)
    assert.equal(sealed.verification.consistent, false)
  } finally {
    cleanup([dir])
  }
})

test('a stable degraded identity keeps its reason and is marked consistent', () => {
  const dir = tree()
  try {
    rmSync(join(dir, 'build-identity.json'))
    const sealed = sealIdentity(inspectBuildIdentity({ root: dir }), inspectBuildIdentity({ root: dir }))
    assert.equal(sealed.reason, REASONS.MANIFEST_MISSING)
    assert.equal(sealed.valid, false)
    assert.equal(sealed.verification.consistent, true)
  } finally {
    cleanup([dir])
  }
})

test('loadProbe reports a file written by the loader as source-changed-during-load', async () => {
  const dir = tree()
  try {
    const loaded = await loadProbe({
      root: dir,
      load: async () => {
        writeFileSync(join(dir, 'v5-audit.js'), '// replaced while the modules were being imported\n')
        return { ok: true }
      },
    })
    assert.equal(loaded.before.valid, true)
    assert.equal(loaded.after.valid, false)
    assert.equal(loaded.identity.valid, false)
    assert.equal(loaded.identity.reason, REASONS.SOURCE_CHANGED_DURING_LOAD)
    assert.deepEqual(loaded.identity.mismatch, ['v5-audit.js'])
    assert.deepEqual(loaded.mods, { ok: true })
  } finally {
    cleanup([dir])
  }
})

test('loadProbe keeps a stable window valid and returns the modules', async () => {
  const dir = tree()
  try {
    const loaded = await loadProbe({ root: dir, load: async () => ({ ok: 'modules' }) })
    assert.equal(loaded.identity.valid, true)
    assert.equal(loaded.identity.verification.consistent, true)
    assert.deepEqual(loaded.mods, { ok: 'modules' })
  } finally {
    cleanup([dir])
  }
})

test('the real bracket imports every bracketed module and never reports a false ok', async () => {
  const loaded = await loadProbe({ root: PROBE_DIR })
  assert.equal(typeof loaded.mods.queue.createQueue, 'function')
  assert.equal(typeof loaded.mods.endpoints.createEndpoints, 'function')
  assert.equal(typeof loaded.mods.http.createResultHandler, 'function')
  assert.equal(typeof loaded.mods.audit.createRefusalAudit, 'function')
  assert.equal(typeof loaded.mods.release.createReleaseHandler, 'function')
  assert.equal(typeof loaded.mods.status.buildStatusBody, 'function')
  assert.equal(loaded.identity.verification.consistent, true)
  assert.equal(typeof loaded.identity.valid, 'boolean')
  if (loaded.identity.valid) assert.equal(loaded.identity.reason, REASONS.OK)
})

// The premise of the fix, demonstrated on real files rather than asserted in
// prose: with a static import the dependency is evaluated before the importing
// module's body, so a hash placed in the body runs after the loader read it.
test('a static import evaluates before the importing module body, a dynamic one after the call', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'g351-order-'))
  const log = join(dir, 'order.log')
  try {
    writeFileSync(
      join(dir, 'dep.mjs'),
      `import { appendFileSync } from 'node:fs'\nappendFileSync(${JSON.stringify(log)}, 'dep-eval\\n')\n`,
    )
    writeFileSync(
      join(dir, 'entry.mjs'),
      `import './dep.mjs'\nimport { appendFileSync } from 'node:fs'\nappendFileSync(${JSON.stringify(log)}, 'entry-body\\n')\n`,
    )
    await import(new URL(`file:///${join(dir, 'entry.mjs').replace(/\\/g, '/')}?static=1`))
    let lines = readFileSync(log, 'utf8').trim().split('\n')
    assert.deepEqual(lines, ['dep-eval', 'entry-body'], 'static dependency evaluates before the importer body')

    writeFileSync(log, '')
    const dynamicEntry = join(dir, 'dynamic.mjs')
    writeFileSync(
      dynamicEntry,
      `import { appendFileSync } from 'node:fs'\nappendFileSync(${JSON.stringify(log)}, 'before-import\\n')\nawait import('./dep.mjs?dynamic=1')\nappendFileSync(${JSON.stringify(log)}, 'after-import\\n')\n`,
    )
    await import(new URL(`file:///${dynamicEntry.replace(/\\/g, '/')}?dynamic=1`))
    lines = readFileSync(log, 'utf8').trim().split('\n')
    assert.deepEqual(lines, ['before-import', 'dep-eval', 'after-import'])
  } finally {
    cleanup([dir])
  }
})

// V5.2-G3.6.6 T6-C: isolated release -> load -> execute -> identity tests.
//
// Each test asserts one thing and names the layer it exercises:
//   DISK      -- file bytes / manifest verification
//   LOAD      -- what the module loader read (hash bracket)
//   RUNTIME   -- the host instance identity reported by the running process
//   EXECUTED  -- behaviour produced by the loaded bytes
//
// They are deliberately not folded into one "smoke" test: a failure must point
// at the layer, not at "the deployment".
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, writeFileSync, unlinkSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  PROBE_DIR,
  gitAvailable,
  git,
  headCommit,
  buildReleaseFromCommit,
  copyRelease,
  resealCopy,
  makeJunction,
  removeDir,
  bootProbe,
  inspect,
  sha256,
} from './t6-helpers.mjs'
import { loadProbe } from '../load-probe.js'
import { evaluateTrust, TRUST_REASONS } from '../v6-instance.js'
import { RELEASE_REASONS } from '../v6-release.js'

const SKIP = gitAvailable() ? false : 'git is not available'

function tempDir(prefix = 't6-') {
  return mkdtempSync(join(tmpdir(), prefix))
}

function buildOnce() {
  const base = tempDir()
  const dir = join(base, 'release')
  const built = buildReleaseFromCommit(headCommit(), dir)
  return { base, dir, built }
}

test('DISK: build is deterministic and verifies', { skip: SKIP }, () => {
  const a = buildOnce()
  const b = buildOnce()
  try {
    const first = inspect(a.dir)
    const second = inspect(b.dir)
    assert.equal(first.ok, true)
    assert.equal(first.reason, RELEASE_REASONS.OK)
    assert.equal(first.digest, second.digest)
    assert.equal(first.sourceCommit, headCommit())
    assert.deepEqual(first.mismatch, [])
    assert.deepEqual(first.extras, [])
  } finally {
    removeDir(a.base)
    removeDir(b.base)
  }
})

test('DISK: tampered business module is a source mismatch', { skip: SKIP }, () => {
  const { base, dir } = buildOnce()
  try {
    const target = join(dir, 'queue.js')
    writeFileSync(target, readFileSync(target, 'utf8') + '\n// tampered\n')
    const result = inspect(dir)
    assert.equal(result.ok, false)
    assert.equal(result.reason, RELEASE_REASONS.SOURCE_MISMATCH)
    assert.ok(result.mismatch.includes('queue.js'))
  } finally {
    removeDir(base)
  }
})

test('DISK: tampered entry file is a source mismatch', { skip: SKIP }, () => {
  const { base, dir } = buildOnce()
  try {
    const target = join(dir, 'index.js')
    writeFileSync(target, readFileSync(target, 'utf8') + '\n// tampered entry\n')
    const result = inspect(dir)
    assert.equal(result.ok, false)
    assert.ok(result.mismatch.includes('index.js'))
  } finally {
    removeDir(base)
  }
})

test('DISK: tampered config (package.json) is a source mismatch', { skip: SKIP }, () => {
  const { base, dir } = buildOnce()
  try {
    const target = join(dir, 'package.json')
    const json = JSON.parse(readFileSync(target, 'utf8'))
    json.version = '9.9.9'
    writeFileSync(target, JSON.stringify(json, null, 2) + '\n')
    const result = inspect(dir)
    assert.equal(result.ok, false)
    assert.ok(result.mismatch.includes('package.json'))
  } finally {
    removeDir(base)
  }
})

test('DISK: an extra file is rejected', { skip: SKIP }, () => {
  const { base, dir } = buildOnce()
  try {
    writeFileSync(join(dir, 'stray.js'), '// not in the release\n')
    const result = inspect(dir)
    assert.equal(result.ok, false)
    assert.equal(result.reason, RELEASE_REASONS.EXTRA_FILES)
    assert.ok(result.extras.includes('stray.js'))
  } finally {
    removeDir(base)
  }
})

test('DISK: a missing file is rejected', { skip: SKIP }, () => {
  const { base, dir } = buildOnce()
  try {
    unlinkSync(join(dir, 'v5-status.js'))
    const result = inspect(dir)
    assert.equal(result.ok, false)
    assert.ok(result.mismatch.includes('v5-status.js'))
  } finally {
    removeDir(base)
  }
})

test('DISK: a junction as release root is rejected', { skip: SKIP }, () => {
  const { base, dir } = buildOnce()
  const link = join(base, 'link')
  try {
    const made = makeJunction(link, dir)
    if (made.status !== 0) {
      // junction creation is allowed for unprivileged users on Windows; if the
      // environment forbids it, the scenario is not verifiable here.
      return
    }
    const result = inspect(link)
    assert.equal(result.ok, false)
    assert.equal(result.reason, RELEASE_REASONS.LINKED)
  } finally {
    removeDir(base)
  }
})

test('DISK: the dev worktree is not a valid release', () => {
  const result = inspect(PROBE_DIR)
  assert.equal(result.ok, false)
  assert.equal(result.reason, RELEASE_REASONS.IN_WORKTREE)
})

test('LOAD: a verified release seals a consistent identity', { skip: SKIP }, async () => {
  const { base, dir } = buildOnce()
  try {
    const loaded = await loadProbe({ root: dir, version: 'test', pid: 4242, now: () => '2026-12-09T00:00:00.000Z', bootId: 'b1' })
    assert.equal(loaded.identity.valid, true)
    assert.equal(loaded.identity.verification.consistent, true)
    assert.equal(loaded.release.ok, true)
    assert.equal(loaded.release.stable, true)
    assert.equal(loaded.trust.trusted, true)
    assert.match(loaded.instance.hostInstanceId, /^[0-9a-f]{64}$/)
    assert.equal(loaded.instance.pid, 4242)
  } finally {
    removeDir(base)
  }
})

test('LOAD: a tampered release is not trusted', { skip: SKIP }, async () => {
  const { base, dir } = buildOnce()
  try {
    writeFileSync(join(dir, 'queue.js'), readFileSync(join(dir, 'queue.js'), 'utf8') + '\n// tampered\n')
    const loaded = await loadProbe({ root: dir, version: 'test' })
    assert.equal(loaded.identity.valid, false)
    assert.equal(loaded.trust.trusted, false)
    assert.ok(loaded.trust.reasons.includes(TRUST_REASONS.RELEASE_UNTRUSTED))
  } finally {
    removeDir(base)
  }
})

test('LOAD: a change inside the import window is reported', { skip: SKIP }, async () => {
  const { base, dir } = buildOnce()
  try {
    const loaded = await loadProbe({
      root: dir,
      load: async () => {
        appendFileSync(join(dir, 'queue.js'), '\n// changed during load\n')
        return { ok: true }
      },
    })
    assert.equal(loaded.identity.valid, false)
    assert.equal(loaded.identity.reason, 'source-changed-during-load')
    assert.equal(loaded.trust.trusted, false)
  } finally {
    removeDir(base)
  }
})

test('RUNTIME: the host boots from the release and reports a matching instance', { skip: SKIP }, async () => {
  const { base, dir, built } = buildOnce()
  const probe = await bootProbe(dir)
  try {
    const status = await probe.status()
    assert.equal(status.trust.trusted, true)
    assert.deepEqual(status.trust.reasons, [])
    assert.equal(status.release.ok, true)
    assert.equal(status.release.sourceCommit, headCommit())
    assert.equal(status.release.digest, built.digest)
    assert.equal(status.instance.pid, probe.pid)
    assert.equal(status.instance.releaseDigest, built.digest)
    const next = await probe.next()
    assert.notEqual(next.status, 503)
  } finally {
    probe.kill()
    removeDir(base)
  }
})

test('RUNTIME: an untrusted release fails closed on protected routes', { skip: SKIP }, async () => {
  const { base, dir } = buildOnce()
  writeFileSync(join(dir, 'queue.js'), readFileSync(join(dir, 'queue.js'), 'utf8') + '\n// tampered\n')
  const probe = await bootProbe(dir)
  try {
    const status = await probe.status()
    assert.equal(status.trust.trusted, false)
    assert.ok(status.trust.reasons.includes(TRUST_REASONS.RELEASE_UNTRUSTED))
    const next = await probe.next()
    assert.equal(next.status, 503)
    assert.equal(next.body.error, 'IDENTITY_UNTRUSTED')
    const report = await probe.report()
    assert.equal(report.status, 503)
  } finally {
    probe.kill()
    removeDir(base)
  }
})

test('RUNTIME: a disk change after boot is visible as disk mismatch, not as a new identity', { skip: SKIP }, async () => {
  const { base, dir } = buildOnce()
  const probe = await bootProbe(dir)
  try {
    const before = await probe.status()
    assert.equal(before.identity.valid, true)
    assert.equal(before.disk.release.ok, true)
    appendFileSync(join(dir, 'queue.js'), '\n// changed while running\n')
    const after = await probe.status()
    // The loaded identity is frozen at import time...
    assert.equal(after.identity.valid, true)
    assert.equal(after.instance.hostInstanceId, before.instance.hostInstanceId)
    // ...while the read-only disk recheck notices the concurrent writer.
    assert.equal(after.disk.release.ok, false)
    assert.ok(after.disk.release.mismatch.includes('queue.js'))
  } finally {
    probe.kill()
    removeDir(base)
  }
})

test('EXECUTED: the running code follows the manifest, not the original commit', { skip: SKIP }, async () => {
  const { base, dir } = buildOnce()
  const copy = join(base, 'resigned')
  copyRelease(dir, copy)
  try {
    const statusPath = join(copy, 'v5-status.js')
    const source = readFileSync(statusPath, 'utf8')
    assert.ok(source.includes("PROBE_NAME = 'chatgpt-bridge-probe'"))
    writeFileSync(statusPath, source.replace("PROBE_NAME = 'chatgpt-bridge-probe'", "PROBE_NAME = 'chatgpt-bridge-probe-t6x'"))
    resealCopy(copy, headCommit())
    const verified = inspect(copy)
    assert.equal(verified.ok, true)
    const probe = await bootProbe(copy)
    try {
      const status = await probe.status()
      assert.equal(status.name, 'chatgpt-bridge-probe-t6x')
      assert.equal(status.trust.trusted, true)
    } finally {
      probe.kill()
    }
  } finally {
    removeDir(base)
  }
})

test('DISK: a release built from a commit ignores uncommitted worktree edits', { skip: SKIP }, () => {
  const base = tempDir()
  const readmePath = join(PROBE_DIR, 'README.md')
  const original = readFileSync(readmePath)
  try {
    // An uncommitted edit to a file that is part of the release set must not
    // leak into a build that is driven by a commit.
    appendFileSync(readmePath, '\n<!-- uncommitted worktree edit -->\n')
    const dir = join(base, 'release-from-commit')
    buildReleaseFromCommit(headCommit(), dir)
    const committed = git(['show', `HEAD:probe/README.md`]).stdout
    assert.equal(sha256(readFileSync(join(dir, 'README.md'))), sha256(committed))
    assert.notEqual(sha256(readFileSync(join(dir, 'README.md'))), sha256(readFileSync(readmePath)))
    assert.equal(inspect(dir).ok, true)
  } finally {
    writeFileSync(readmePath, original)
  }
  assert.equal(sha256(readFileSync(readmePath)), sha256(original))
  removeDir(base)
})

test('RUNTIME: an instance whose release digest differs is untrusted', () => {
  const trust = evaluateTrust({
    release: { ok: true, digest: 'a'.repeat(64), sourceCommit: 'b'.repeat(40) },
    loaded: { valid: true, sourceCommit: 'b'.repeat(40), verification: { consistent: true } },
    instance: { releaseDigest: 'c'.repeat(64) },
  })
  assert.equal(trust.trusted, false)
  assert.ok(trust.reasons.includes(TRUST_REASONS.INSTANCE_MISMATCH))
})

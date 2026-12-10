// V5.2-G3.5: verifiable build identity for the deployed probe.
//
// The problem this solves: the Host imports probe/*.js once at process start
// and Node never re-reads those files, so after a later checkout `git HEAD`
// says nothing about the code that is actually running (V5.2-G3.4 was blocked
// exactly by this). `/v5/status` therefore needs an identity that is:
//
//   1. generated from a clean tree (so the recorded hashes describe a commit),
//   2. fixed at plugin load (a later edit on disk cannot change what the running
//      Host reports), and
//   3. verifiable (the manifest's hashes are recomputed against the files that
//      the module loader reads, so a manifest that does not match the source is
//      visible as `valid:false` instead of being trusted).
//
// What this does NOT claim: it is not a signature and cannot resist an actor
// who rewrites both the manifest and the sources. It is a mismatch detector
// for the normal deployment paths (link install, copy install, packaging).
//
// The generator is probe/tools/make-build-identity.mjs; see
// docs/probe/BUILD-IDENTITY.md for the deployment flow.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export const MANIFEST_NAME = 'build-identity.json'

// The files that make up the Host half (client.js is included because the
// bundle ships it next to the Host code; its content is part of the build).
export const TRACKED_FILES = Object.freeze([
  'index.js',
  'build-identity.js',
  'v5-status.js',
  'v5-http.js',
  'v5-release.js',
  'v5-endpoints.js',
  'v5-audit.js',
  'queue.js',
  'release-auth.js',
  'load-probe.js',
  // V5.2-G3.6.6 T7.1-R5.2: the requestId registry / result lookup is Host code.
  'r5-store.js',
  'v6-release.js',
  'v6-instance.js',
  // V5.2-G3.6.6 T7.1-R5.1: the R5 runtime is part of the shipped Host code now;
  // a release that changes it must change the build identity.
  'r5-runtime/turn-key.js',
  'r5-runtime/webview-session.js',
  'r5-runtime/bridge.js',
  'r5-runtime/real-guest-adapter.js',
  'client.js',
  'package.json',
])

export const REASONS = Object.freeze({
  OK: 'ok',
  MANIFEST_MISSING: 'manifest-missing',
  MANIFEST_INVALID: 'manifest-invalid',
  MANIFEST_INCOMPLETE: 'manifest-incomplete',
  SOURCE_MISMATCH: 'source-mismatch',
  // V5.2-G3.5.1: the files changed between the before/after hashes that
  // bracket the dynamic import of the Host modules.
  SOURCE_CHANGED_DURING_LOAD: 'source-changed-during-load',
})

export const VERIFICATION = Object.freeze({
  METHOD: 'hash-bracket-dynamic-import',
})

const SHA256_RE = /^[0-9a-f]{64}$/
const COMMIT_RE = /^[0-9a-f]{7,64}$/

/** SHA-256 hex of a Buffer/string. */
export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function frozen(result) {
  return Object.freeze(result)
}

function failed(reason, extra = {}) {
  return frozen({
    valid: false,
    reason,
    sourceCommit: null,
    generatedAt: null,
    files: Object.freeze({}),
    mismatch: Object.freeze([]),
    ...extra,
  })
}

/**
 * Inspect the on-disk manifest and recompute every tracked file hash.
 *
 * `readFile` is injectable so tests can drive missing files and broken reads
 * without touching the real tree. The returned object is deeply frozen: once
 * built it cannot be edited by request handlers.
 */
export function inspectBuildIdentity({ root, readFile = (path) => readFileSync(path), manifestName = MANIFEST_NAME } = {}) {
  let raw
  try {
    raw = readFile(join(root, manifestName))
  } catch {
    return failed(REASONS.MANIFEST_MISSING)
  }

  let manifest
  try {
    manifest = JSON.parse(String(raw))
  } catch {
    return failed(REASONS.MANIFEST_INVALID)
  }
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return failed(REASONS.MANIFEST_INVALID)
  }
  if (typeof manifest.sourceCommit !== 'string' || !COMMIT_RE.test(manifest.sourceCommit)) {
    return failed(REASONS.MANIFEST_INVALID)
  }
  if (typeof manifest.generatedAt !== 'string' || Number.isNaN(Date.parse(manifest.generatedAt))) {
    return failed(REASONS.MANIFEST_INVALID)
  }
  if (manifest.files === null || typeof manifest.files !== 'object' || Array.isArray(manifest.files)) {
    return failed(REASONS.MANIFEST_INVALID)
  }

  for (const name of TRACKED_FILES) {
    const expected = manifest.files[name]
    if (typeof expected !== 'string' || !SHA256_RE.test(expected)) {
      return failed(REASONS.MANIFEST_INCOMPLETE, { sourceCommit: manifest.sourceCommit, generatedAt: manifest.generatedAt })
    }
  }

  const files = {}
  const mismatch = []
  for (const name of TRACKED_FILES) {
    const expected = manifest.files[name]
    let actual = null
    try {
      actual = sha256(readFile(join(root, name)))
    } catch {
      actual = null
    }
    files[name] = Object.freeze({ expected, actual, match: actual === expected })
    if (actual !== expected) mismatch.push(name)
  }

  return frozen({
    valid: mismatch.length === 0,
    reason: mismatch.length === 0 ? REASONS.OK : REASONS.SOURCE_MISMATCH,
    sourceCommit: manifest.sourceCommit,
    generatedAt: manifest.generatedAt,
    files: Object.freeze(files),
    mismatch: Object.freeze(mismatch),
  })
}

/**
 * Build a manifest object from the files currently on disk. Pure: the caller
 * supplies the commit and timestamp, so this is testable without git.
 */
export function buildManifest({ root, sourceCommit, generatedAt, readFile = (path) => readFileSync(path) } = {}) {
  if (typeof sourceCommit !== 'string' || !COMMIT_RE.test(sourceCommit)) {
    throw new Error('buildManifest: sourceCommit must be a hex commit SHA')
  }
  if (typeof generatedAt !== 'string' || Number.isNaN(Date.parse(generatedAt))) {
    throw new Error('buildManifest: generatedAt must be an ISO timestamp')
  }
  const files = {}
  for (const name of TRACKED_FILES) files[name] = sha256(readFile(join(root, name)))
  return { schema: 1, sourceCommit, generatedAt, files }
}

/** The generator refuses to run on a dirty tree: hashes must describe a commit. */
export function assertClean(porcelain) {
  if (typeof porcelain !== 'string' || porcelain.trim() !== '') {
    throw new Error('build identity must be generated from a clean worktree (commit or stash first)')
  }
}

function sameFileSnapshots(before, after) {
  const names = new Set([...Object.keys(before.files ?? {}), ...Object.keys(after.files ?? {})])
  const changed = []
  for (const name of names) {
    const a = before.files?.[name]
    const b = after.files?.[name]
    if (!a || !b || a.expected !== b.expected || a.actual !== b.actual) changed.push(name)
  }
  return changed
}

/**
 * Compare two inspections taken before and after a block of dynamic imports.
 *
 * V5.2-G3.5.1: with static imports Node instantiates (reads + parses) the whole
 * graph *before* any module body runs, so hashing inside the entry body can
 * never bracket the loader's reads. Dynamic `import()` happens at the call
 * site instead, which lets `loadProbe` hash, import, hash again.
 *
 * What a `consistent:true` result proves: the files on disk had the same bytes
 * at the start and the end of the import window, and the manifest matched both
 * times -- so the modules were read from those bytes, unless the files were
 * changed and changed back inside that (millisecond) window.
 *
 * What it does not prove: the entry module (`index.js`) and the helpers that
 * run before the bracket (`build-identity.js`, `load-probe.js`) were already
 * read before the first hash; and an atomic swap + revert inside the window
 * would still slip through. Deployment immutability during Host start remains
 * the engineering precondition.
 */
export function sealIdentity(before, after) {
  const changed = sameFileSnapshots(before, after)
  const manifestStable = before.reason === after.reason
    && before.sourceCommit === after.sourceCommit
    && before.generatedAt === after.generatedAt
  if (manifestStable && changed.length === 0) {
    return frozen({
      ...before,
      verification: Object.freeze({ method: VERIFICATION.METHOD, consistent: true, changed: Object.freeze([]) }),
    })
  }
  return frozen({
    valid: false,
    reason: REASONS.SOURCE_CHANGED_DURING_LOAD,
    sourceCommit: after.sourceCommit ?? before.sourceCommit,
    generatedAt: after.generatedAt ?? before.generatedAt,
    files: after.files ?? before.files,
    mismatch: Object.freeze(changed),
    verification: Object.freeze({ method: VERIFICATION.METHOD, consistent: false, changed: Object.freeze(changed) }),
  })
}

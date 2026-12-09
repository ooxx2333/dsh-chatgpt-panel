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
  'client.js',
  'package.json',
])

export const REASONS = Object.freeze({
  OK: 'ok',
  MANIFEST_MISSING: 'manifest-missing',
  MANIFEST_INVALID: 'manifest-invalid',
  MANIFEST_INCOMPLETE: 'manifest-incomplete',
  SOURCE_MISMATCH: 'source-mismatch',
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

// V5.2-G3.6.6 T6-B/T6-A: release identity for an immutable deploy directory.
//
// This module answers three different questions, and keeps them apart:
//
//   1. release identity   -- "what did the build tool put in this directory?"
//      (release-manifest.json: sourceCommit + per-file sha256 + one digest)
//   2. loaded-file identity -- "what bytes did the Host actually read?"
//      (load-probe.js hash bracket + build-identity.js manifest)
//   3. host instance identity -- "which running process is this?"
//      (v6-instance.js: release digest + pid + start time + boot id)
//
// Nothing here claims to prove that in-memory code is untampered: it is a
// mismatch detector. A release directory that is writable by the same OS user
// can be changed by that user; see docs/probe/T6-IMMUTABLE-RELEASE.md for the
// threat model and its limits.
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { join, posix, resolve } from 'node:path'

export const RELEASE_MANIFEST_NAME = 'release-manifest.json'

export const RELEASE_REASONS = Object.freeze({
  OK: 'ok',
  MANIFEST_MISSING: 'manifest-missing',
  MANIFEST_INVALID: 'manifest-invalid',
  NOT_A_DIRECTORY: 'not-a-directory',
  LINKED: 'linked',
  IN_WORKTREE: 'in-worktree',
  MISSING_FILES: 'missing-files',
  EXTRA_FILES: 'extra-files',
  SOURCE_MISMATCH: 'source-mismatch',
  SIZE_MISMATCH: 'size-mismatch',
  DIGEST_MISMATCH: 'digest-mismatch',
  NOT_A_FILE: 'not-a-file',
  MANIFEST_PATH_UNSAFE: 'manifest-path-unsafe',
})

const SHA256_RE = /^[0-9a-f]{64}$/
const COMMIT_RE = /^[0-9a-f]{7,64}$/
const DRIVE_RE = /^[A-Za-z]:/

/** Why a release-relative POSIX path is unacceptable, or null when it is fine. */
export function releasePathProblem(name) {
  if (typeof name !== 'string' || name.length === 0) return 'path-empty'
  if (name.includes('\0')) return 'path-nul'
  if (name.includes('\\')) return 'path-backslash'
  if (name.startsWith('/') || DRIVE_RE.test(name)) return 'path-absolute'
  const segments = name.split('/')
  if (segments.some((segment) => segment.length === 0)) return 'path-empty-segment'
  if (segments.some((segment) => segment === '.' || segment === '..')) return 'path-dot-segment'
  if (posix.normalize(name) !== name) return 'path-normalize'
  return null
}

function frozen(value) {
  return Object.freeze(value)
}

export function releaseDigest(files) {
  const names = Object.keys(files).sort()
  const lines = names.map((name) => `${name}\t${files[name].size}\t${files[name].sha256}`)
  return createHash('sha256').update(lines.join('\n') + (lines.length ? '\n' : '')).digest('hex')
}

function failed(reason, extra = {}) {
  return frozen({
    ok: false,
    reason,
    sourceCommit: null,
    digest: null,
    files: Object.freeze({}),
    mismatch: Object.freeze([]),
    extras: Object.freeze([]),
    links: Object.freeze([]),
    inWorktree: null,
    ...extra,
  })
}

/** Walk every entry under `root` (relative POSIX-style paths), no depth limit. */
export function listTree(root, { readdir = readdirSync, lstat = lstatSync } = {}) {
  const out = []
  const walk = (rel) => {
    const abs = rel ? join(root, ...rel.split('/')) : root
    for (const name of readdir(abs)) {
      const childRel = rel ? `${rel}/${name}` : name
      const stat = lstat(join(abs, name))
      if (stat.isDirectory()) walk(childRel)
      else out.push({ path: childRel, stat })
    }
  }
  walk('')
  return out.sort((a, b) => a.path.localeCompare(b.path))
}

/** A directory is "inside a worktree" if any ancestor contains `.git`. */
export function detectWorktree(root, { exists = (p) => { try { lstatSync(p); return true } catch { return false } } } = {}) {
  let current = resolve(root)
  for (let depth = 0; depth < 40; depth += 1) {
    if (exists(join(current, '.git'))) return current
    const parent = resolve(current, '..')
    if (parent === current) return null
    current = parent
  }
  return null
}

/**
 * Inspect a deploy directory against its release manifest.
 *
 * Injectable `readFile`/`lstat`/`realpath` keep the failure paths testable
 * without racing a real filesystem.
 */
export function inspectRelease({
  root,
  readFile = (path) => readFileSync(path),
  lstat = (path) => lstatSync(path),
  realpath = (path) => realpathSync(path),
  readdir = (path) => readdirSync(path),
  manifestName = RELEASE_MANIFEST_NAME,
} = {}) {
  let rootStat
  try {
    rootStat = lstat(root)
  } catch {
    return failed(RELEASE_REASONS.NOT_A_DIRECTORY)
  }
  // A junction/symlink would let the "release directory" be an alias of a
  // mutable worktree, so it is rejected before anything is read.
  if (rootStat.isSymbolicLink()) return failed(RELEASE_REASONS.LINKED)
  if (!rootStat.isDirectory()) return failed(RELEASE_REASONS.NOT_A_DIRECTORY)
  try {
    if (resolve(realpath(root)) !== resolve(root)) return failed(RELEASE_REASONS.LINKED)
  } catch {
    return failed(RELEASE_REASONS.NOT_A_DIRECTORY)
  }
  const worktree = detectWorktree(root)
  if (worktree) return failed(RELEASE_REASONS.IN_WORKTREE, { inWorktree: worktree })

  let raw
  try {
    raw = readFile(join(root, manifestName))
  } catch {
    return failed(RELEASE_REASONS.MANIFEST_MISSING)
  }
  let manifest
  try {
    manifest = JSON.parse(String(raw))
  } catch {
    return failed(RELEASE_REASONS.MANIFEST_INVALID)
  }
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return failed(RELEASE_REASONS.MANIFEST_INVALID)
  }
  if (manifest.schema !== 1) return failed(RELEASE_REASONS.MANIFEST_INVALID)
  if (typeof manifest.sourceCommit !== 'string' || !COMMIT_RE.test(manifest.sourceCommit)) {
    return failed(RELEASE_REASONS.MANIFEST_INVALID)
  }
  if (typeof manifest.digest !== 'string' || !SHA256_RE.test(manifest.digest)) {
    return failed(RELEASE_REASONS.MANIFEST_INVALID)
  }
  if (manifest.files === null || typeof manifest.files !== 'object' || Array.isArray(manifest.files)) {
    return failed(RELEASE_REASONS.MANIFEST_INVALID)
  }
  // A manifest key that escapes the release root must be rejected before any
  // file is read: a verifier must never describe bytes from outside the root.
  for (const name of Object.keys(manifest.files)) {
    const problem = releasePathProblem(name)
    if (problem) return failed(RELEASE_REASONS.MANIFEST_PATH_UNSAFE, { path: name, problem })
  }

  const files = {}
  const mismatch = []
  const links = []
  const expectedNames = []
  for (const [name, record] of Object.entries(manifest.files)) {
    expectedNames.push(name)
    if (typeof record?.sha256 !== 'string' || !SHA256_RE.test(record.sha256)) {
      return failed(RELEASE_REASONS.MANIFEST_INVALID)
    }
    if (!Number.isSafeInteger(record.size) || record.size < 0) {
      return failed(RELEASE_REASONS.MANIFEST_INVALID)
    }
  }
  if (expectedNames.length === 0) return failed(RELEASE_REASONS.MANIFEST_INVALID)

  for (const name of expectedNames.sort()) {
    const abs = join(root, ...name.split('/'))
    let stat
    try {
      stat = lstat(abs)
    } catch {
      mismatch.push(name)
      files[name] = frozen({ expected: manifest.files[name].sha256, actual: null, match: false })
      continue
    }
    if (stat.isSymbolicLink()) links.push(name)
    if (!stat.isFile()) {
      mismatch.push(name)
      files[name] = frozen({ expected: manifest.files[name].sha256, actual: null, match: false })
      continue
    }
    let actual = null
    try {
      const bytes = readFile(abs)
      actual = createHash('sha256').update(bytes).digest('hex')
      if (bytes.length !== manifest.files[name].size) {
        mismatch.push(name)
        files[name] = frozen({ expected: manifest.files[name].sha256, actual, match: false, reason: RELEASE_REASONS.SIZE_MISMATCH })
        continue
      }
    } catch {
      actual = null
    }
    const match = actual === manifest.files[name].sha256
    files[name] = frozen({ expected: manifest.files[name].sha256, actual, match })
    if (!match) mismatch.push(name)
  }

  // Anything outside the manifest is an unmanaged file: a release directory
  // that grows files is not the directory that was verified.
  const extras = []
  for (const entry of listTree(root, { readdir, lstat })) {
    if (entry.path === manifestName) continue
    if (!expectedNames.includes(entry.path)) extras.push(entry.path)
  }

  const expectedDigest = releaseDigest(Object.fromEntries(
    expectedNames.map((name) => [name, { size: manifest.files[name].size, sha256: manifest.files[name].sha256 }]),
  ))
  const actualDigest = releaseDigest(Object.fromEntries(
    expectedNames.map((name) => [name, { size: manifest.files[name].size, sha256: files[name]?.actual ?? 'x' }]),
  ))
  const digestOk = expectedDigest === manifest.digest && actualDigest === manifest.digest

  const linksExtra = links.filter((name) => !expectedNames.includes(name))
  const extraLinks = []
  for (const entry of listTree(root, { readdir, lstat })) {
    if (entry.stat.isSymbolicLink() && !expectedNames.includes(entry.path) && entry.path !== manifestName) {
      extraLinks.push(entry.path)
    }
  }

  let reason = RELEASE_REASONS.OK
  if (links.length) reason = RELEASE_REASONS.LINKED
  else if (mismatch.length) reason = RELEASE_REASONS.SOURCE_MISMATCH
  else if (extras.length || extraLinks.length) reason = RELEASE_REASONS.EXTRA_FILES
  else if (!digestOk) reason = RELEASE_REASONS.DIGEST_MISMATCH

  return frozen({
    ok: reason === RELEASE_REASONS.OK,
    reason,
    sourceCommit: manifest.sourceCommit,
    digest: manifest.digest,
    expectedDigest,
    actualDigest,
    files: frozen(files),
    mismatch: frozen(mismatch),
    extras: frozen(extras),
    links: frozen([...links, ...extraLinks]),
    inWorktree: null,
  })
}

function readFileSafe(path) {
  try {
    return readFileSync(path)
  } catch {
    return null
  }
}

export { readFileSafe }

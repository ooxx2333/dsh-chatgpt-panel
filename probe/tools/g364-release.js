// V5.2-G3.6.4: deterministic release builder + verifier.
//
// A release is built *from a Git commit*, not from a checked-out worktree:
// every shipped file is read with `git show <commit>:probe/<path>`, so the
// build result does not depend on the current branch, on uncommitted edits, or
// on which worktree happens to be open.
//
// What this file does NOT do: it is not a signature and it is not tamper-proof.
// A local process with write access to the release directory can change a file
// and also rewrite the manifest. The digest only makes changes *detectable*.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join, relative } from 'node:path'

export const MANIFEST_FILE = 'release-manifest.json'
export const FILE_LIST = 'release-files.json'
export const SCHEMA = 'g364-release/1'
export const STAGING_MARK = '.staging-'
const PREFIX = 'probe/'
const DEV_DIR = /^(test|test-spec|tools)(\/|$)/
const SAFE_PATH = /^[A-Za-z0-9._/-]+$/
const IS_WINDOWS = process.platform === 'win32'

/**
 * Open, type-check, identity-check and read one file through a single handle.
 * Windows has no O_NOFOLLOW, so identity is compared after open: this narrows
 * the replace race but does not eliminate it (documented in the RESULT doc).
 */
export function readFileThroughHandle(file, before) {
  const flags = IS_WINDOWS ? constants.O_RDONLY : constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)
  let fd
  try {
    fd = openSync(file, flags)
  } catch (error) {
    return { code: error.code === 'ENOENT' ? 'FILE_MISSING' : 'FILE_UNREADABLE', error: error.code }
  }
  try {
    const st = fstatSync(fd)
    if (!st.isFile()) return { code: 'UNSUPPORTED_TYPE' }
    if (before && !sameObject(before, st)) return { code: 'FILE_REPLACED' }
    return { bytes: readFileSync(fd), stat: st }
  } catch (error) {
    return { code: 'FILE_UNREADABLE', error: error.code }
  } finally {
    closeSync(fd)
  }
}

function gitBuffer(repo, args) {
  return execFileSync('git', ['-C', repo, ...args], {
    windowsHide: true,
    maxBuffer: 128 * 1024 * 1024,
  })
}

function gitText(repo, args) {
  return gitBuffer(repo, args).toString('utf8')
}

export function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

export function digestEntries(entries) {
  const lines = entries
    .slice()
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((e) => `${e.sha256} ${e.bytes} ${e.path}`)
  return sha256(Buffer.from(`${lines.join('\n')}\n`, 'utf8'))
}

export function normalizeCommit(repo, ref) {
  return gitText(repo, ['rev-parse', '--verify', `${ref}^{commit}`]).trim()
}

export function commitTime(repo, commit) {
  return gitText(repo, ['show', '-s', '--format=%cI', commit]).trim()
}

function validateFileList(files) {
  if (!Array.isArray(files) || files.length === 0) throw new Error('release-files.json: empty list')
  const seen = new Set()
  for (const file of files) {
    if (typeof file !== 'string' || !SAFE_PATH.test(file)) throw new Error(`unsafe path: ${String(file)}`)
    if (file.startsWith('/') || file.split('/').includes('..')) throw new Error(`unsafe path: ${file}`)
    if (DEV_DIR.test(file)) throw new Error(`dev file in release set: ${file}`)
    if (seen.has(file)) throw new Error(`duplicate path: ${file}`)
    seen.add(file)
  }
  return files.slice().sort()
}

/**
 * Release set for a commit.
 * Reads `probe/release-files.json` from that commit; `override` exists for
 * commits that predate the list (historical audit builds), and is validated
 * exactly the same way.
 */
export function listReleaseFiles(repo, commit, override) {
  if (override) {
    const files = validateFileList(override)
    for (const file of files) {
      try {
        gitBuffer(repo, ['cat-file', '-e', `${commit}:${PREFIX}${file}`])
      } catch {
        throw new Error(`file missing at ${commit}: ${file}`)
      }
    }
    return files
  }
  let raw
  try {
    raw = gitText(repo, ['show', `${commit}:${PREFIX}${FILE_LIST}`])
  } catch {
    throw new Error(`release list missing at ${commit}:${PREFIX}${FILE_LIST}`)
  }
  const parsed = JSON.parse(raw)
  const files = parsed && Array.isArray(parsed.files) ? parsed.files : null
  if (!files) throw new Error('release-files.json: missing files array')
  return validateFileList(files)
}

export function readCommitFile(repo, commit, file) {
  return gitBuffer(repo, ['show', `${commit}:${PREFIX}${file}`])
}

/**
 * Build the release into `outDir` from `commit`.
 * Deterministic: same commit + same release-files.json => identical bytes
 * (the manifest uses the commit time, never the wall clock).
 */
/**
 * Build into `outDir`.
 * - an existing, fully valid release of the same commit is only verified and
 *   returned (`reused: true`), never overwritten;
 * - any other non-empty directory is refused;
 * - the build runs in a sibling staging directory, is verified there, and is
 *   only renamed into place after the manifest checks out. A failed build
 *   leaves a `.staging-*` directory that `verifyRelease` rejects, so it can
 *   never be mistaken for a publishable release.
 */
export function buildRelease({ repo, commit, outDir, files: override }) {
  const full = normalizeCommit(repo, commit)
  const files = listReleaseFiles(repo, full, override)

  let exists = false
  let rootLink = false
  try {
    const st = lstatSync(outDir)
    exists = st.isDirectory()
    rootLink = st.isSymbolicLink()
  } catch {
    exists = false
  }
  if (rootLink) throw new Error(`refusing to build into a symlink or junction: ${outDir}`)
  if (exists) {
    const present = readdirSync(outDir)
    if (present.length === 0) {
      rmSync(outDir, { recursive: true, force: true })
    } else {
      const check = verifyRelease({ dir: outDir })
      if (check.ok && check.manifest && check.manifest.sourceCommit === full) {
        // Reuse the manifest that verification read through a checked handle.
        // Re-opening it by path here would reintroduce the very race the
        // verifier is meant to close.
        return { outDir, manifest: check.manifest, reused: true }
      }
      throw new Error(`refusing to build into a non-empty directory: ${outDir}`)
    }
  }

  const staging = `${outDir}${STAGING_MARK}${process.pid}-${Date.now().toString(36)}`
  mkdirSync(staging, { recursive: true })
  try {
    const entries = []
    for (const file of files) {
      const bytes = readCommitFile(repo, full, file)
      const target = join(staging, file)
      mkdirSync(join(target, '..'), { recursive: true })
      writeFileSync(target, bytes)
      entries.push({ path: file, bytes: bytes.length, sha256: sha256(bytes) })
    }
    const manifest = {
      schema: SCHEMA,
      generator: 'probe/tools/g364-release.js',
      sourceCommit: full,
      commitTime: commitTime(repo, full),
      releaseRoot: PREFIX.slice(0, -1),
      fileCount: entries.length,
      totalBytes: entries.reduce((sum, e) => sum + e.bytes, 0),
      digest: digestEntries(entries),
      files: entries,
    }
    writeFileSync(join(staging, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`)
    const check = verifyRelease({ dir: staging })
    if (!check.ok) throw new Error(`built release failed verification: ${check.reasons[0]?.code ?? 'unknown'}`)
    renameSync(staging, outDir)
    return { outDir, manifest, reused: false }
  } catch (error) {
    // Leave the staging dir in place on purpose: it is visibly `.staging-*` and
    // fails verifyRelease, which is exactly how an interrupted build is told
    // apart from a publishable release.
    throw error
  }
}

/**
 * Walk the release directory with lstat. Links and non-regular entries are
 * reported, never followed: the verifier must not read bytes outside the
 * release directory.
 */
function scanRelease(root, base = root, acc = { files: [], links: [], unsupported: [] }) {
  for (const name of readdirSync(base).sort()) {
    const abs = join(base, name)
    const rel = relative(root, abs).split('\\').join('/')
    const st = lstatSync(abs)
    if (st.isSymbolicLink()) acc.links.push({ path: rel })
    else if (st.isDirectory()) scanRelease(root, abs, acc)
    else if (st.isFile()) acc.files.push({ path: rel, stat: st })
    else acc.unsupported.push({ path: rel })
  }
  return acc
}

/**
 * Identity comparison between the lstat taken before a read and the fstat of the
 * handle that was actually read.
 *
 * With a stable inode on both sides, dev/ino/size/mtime must all match. When the
 * platform does not expose a stable inode (Windows reports 0 for some file
 * systems), the comparison degrades to the fields the platform does provide —
 * dev, size and mtime — and is reported as degraded by `fdReadSafety()`. If
 * even those fields are unavailable the comparison fails closed: an object that
 * cannot be identified is never treated as the same object.
 */
export function sameObject(a, b) {
  if (!a || !b) return false
  const sameSize = Number.isFinite(a.size) && Number.isFinite(b.size) && a.size === b.size
  const sameMtime = Number.isFinite(a.mtimeMs) && Number.isFinite(b.mtimeMs) && a.mtimeMs === b.mtimeMs
  const devKnown = Number.isFinite(a.dev) && Number.isFinite(b.dev)
  const sameDev = devKnown ? a.dev === b.dev : null
  const stableIno = (s) => Number.isFinite(s.ino) && s.ino !== 0
  if (stableIno(a) && stableIno(b)) {
    return sameDev !== false && a.ino === b.ino && sameSize && sameMtime
  }
  // Degraded: no stable inode. dev (when both expose it) plus size and mtime is
  // the strongest comparison available; a missing field means "cannot tell".
  return sameDev !== false && sameSize && sameMtime
}

/**
 * Convenience reader for callers that already trust the path. It is NOT the
 * safety interface: it opens the manifest by path and cannot detect a swap
 * between the directory scan and the open. Verification must use
 * `verifyRelease()`, whose returned `manifest` comes from a single checked
 * handle.
 */
export function readManifest(dir, manifestPath = join(dir, MANIFEST_FILE)) {
  return JSON.parse(readFileSync(manifestPath, 'utf8'))
}

/**
 * Recompute the directory against the manifest and report every divergence.
 * `reasons[].code`: RELEASE_ROOT_MISSING | RELEASE_ROOT_SYMLINK |
 * RELEASE_ROOT_NOT_DIRECTORY | MANIFEST_MISSING | MANIFEST_SYMLINK |
 * MANIFEST_NOT_A_FILE | MANIFEST_UNREADABLE | FILE_MISSING | FILE_EXTRA |
 * FILE_MODIFIED | FILE_REPLACED | FILE_UNREADABLE | COUNT_MISMATCH | DIGEST_MISMATCH.
 *
 * Files (including the manifest) are read through a single handle and the
 * handle's identity is compared with the lstat from the directory scan. On
 * Windows this narrows, but cannot eliminate, the replace race.
 */
export function verifyRelease({ dir, manifest: given }) {
  const fail = (code) => ({ ok: false, reasons: [{ code }], fileCount: 0, totalBytes: 0, digest: null, manifest: null })
  let rootStat
  try {
    rootStat = lstatSync(dir)
  } catch {
    return fail('RELEASE_ROOT_MISSING')
  }
  if (rootStat.isSymbolicLink()) return fail('RELEASE_ROOT_SYMLINK')
  if (!rootStat.isDirectory()) return fail('RELEASE_ROOT_NOT_DIRECTORY')

  let manifest = given
  if (!manifest) {
    let manifestStat
    try {
      manifestStat = lstatSync(join(dir, MANIFEST_FILE))
    } catch {
      return fail('MANIFEST_MISSING')
    }
    if (manifestStat.isSymbolicLink()) return fail('MANIFEST_SYMLINK')
    if (!manifestStat.isFile()) return fail('MANIFEST_NOT_A_FILE')
    const read = readFileThroughHandle(join(dir, MANIFEST_FILE), manifestStat)
    if (read.code) return fail('MANIFEST_UNREADABLE')
    try {
      manifest = JSON.parse(read.bytes.toString('utf8'))
    } catch {
      return fail('MANIFEST_UNREADABLE')
    }
  }
  const reasons = []
  const actual = []
  const present = new Set()
  const scan = scanRelease(dir)
  for (const link of scan.links) reasons.push({ code: 'LINK_IN_RELEASE', path: link.path })
  for (const other of scan.unsupported) reasons.push({ code: 'UNSUPPORTED_TYPE', path: other.path })
  for (const file of scan.files) {
    if (file.path === MANIFEST_FILE) continue
    present.add(file.path)
    const read = readFileThroughHandle(join(dir, file.path), file.stat)
    if (read.code) {
      reasons.push({ code: read.code, path: file.path })
      continue
    }
    actual.push({ path: file.path, bytes: read.bytes.length, sha256: sha256(read.bytes) })
  }
  const expected = new Map(manifest.files.map((f) => [f.path, f]))
  for (const entry of manifest.files) {
    if (!present.has(entry.path)) reasons.push({ code: 'FILE_MISSING', path: entry.path })
    else {
      const found = actual.find((a) => a.path === entry.path)
      if (found && (found.sha256 !== entry.sha256 || found.bytes !== entry.bytes)) {
        reasons.push({ code: 'FILE_MODIFIED', path: entry.path })
      }
    }
  }
  for (const file of present) if (!expected.has(file)) reasons.push({ code: 'FILE_EXTRA', path: file })
  if (actual.length !== manifest.fileCount) reasons.push({ code: 'COUNT_MISMATCH' })
  const digest = digestEntries(actual)
  if (digest !== manifest.digest) reasons.push({ code: 'DIGEST_MISMATCH' })
  return {
    ok: reasons.length === 0,
    reasons,
    fileCount: actual.length,
    totalBytes: actual.reduce((sum, e) => sum + e.bytes, 0),
    digest,
    manifest,
  }
}



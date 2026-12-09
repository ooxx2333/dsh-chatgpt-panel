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
import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'

export const MANIFEST_FILE = 'release-manifest.json'
export const FILE_LIST = 'release-files.json'
export const SCHEMA = 'g364-release/1'
export const STAGING_MARK = '.staging-'
const PREFIX = 'probe/'
const DEV_DIR = /^(test|test-spec|tools)(\/|$)/
const SAFE_PATH = /^[A-Za-z0-9._/-]+$/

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
  try {
    exists = statSync(outDir).isDirectory()
  } catch {
    exists = false
  }
  if (exists) {
    const present = readdirSync(outDir)
    if (present.length === 0) {
      rmSync(outDir, { recursive: true, force: true })
    } else {
      const check = verifyRelease({ dir: outDir })
      if (check.ok && readManifest(outDir).sourceCommit === full) {
        return { outDir, manifest: readManifest(outDir), reused: true }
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
    else if (st.isFile()) acc.files.push(rel)
    else acc.unsupported.push({ path: rel })
  }
  return acc
}

export function readManifest(dir, manifestPath = join(dir, MANIFEST_FILE)) {
  return JSON.parse(readFileSync(manifestPath, 'utf8'))
}

/**
 * Recompute the directory against the manifest and report every divergence.
 * `reasons[].code`: MANIFEST_MISSING | FILE_MISSING | FILE_EXTRA | FILE_MODIFIED |
 * COUNT_MISMATCH | DIGEST_MISMATCH.
 */
export function verifyRelease({ dir, manifest: given }) {
  let manifest = given
  if (!manifest) {
    let manifestStat
    try {
      manifestStat = lstatSync(join(dir, MANIFEST_FILE))
    } catch {
      return { ok: false, reasons: [{ code: 'MANIFEST_MISSING' }], fileCount: 0, totalBytes: 0, digest: null }
    }
    if (manifestStat.isSymbolicLink()) {
      return { ok: false, reasons: [{ code: 'MANIFEST_SYMLINK' }], fileCount: 0, totalBytes: 0, digest: null }
    }
    if (!manifestStat.isFile()) {
      return { ok: false, reasons: [{ code: 'MANIFEST_NOT_A_FILE' }], fileCount: 0, totalBytes: 0, digest: null }
    }
    try {
      manifest = readManifest(dir)
    } catch {
      return { ok: false, reasons: [{ code: 'MANIFEST_UNREADABLE' }], fileCount: 0, totalBytes: 0, digest: null }
    }
  }
  const reasons = []
  const actual = []
  const present = new Set()
  const scan = scanRelease(dir)
  for (const link of scan.links) reasons.push({ code: 'LINK_IN_RELEASE', path: link.path })
  for (const other of scan.unsupported) reasons.push({ code: 'UNSUPPORTED_TYPE', path: other.path })
  for (const file of scan.files) {
    if (file === MANIFEST_FILE) continue
    present.add(file)
    const bytes = readFileSync(join(dir, file))
    actual.push({ path: file, bytes: bytes.length, sha256: sha256(bytes) })
  }
  const expected = new Map(manifest.files.map((f) => [f.path, f]))
  for (const entry of manifest.files) {
    if (!present.has(entry.path)) reasons.push({ code: 'FILE_MISSING', path: entry.path })
    else {
      const found = actual.find((a) => a.path === entry.path)
      if (found.sha256 !== entry.sha256 || found.bytes !== entry.bytes) {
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
  }
}



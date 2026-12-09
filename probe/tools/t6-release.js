// V5.2-G3.6.6 T6-B + T6.1: build an immutable release directory from a Git commit.
//
// The release set is defined by probe/release-files.json *in the commit being
// released*, so a release cannot silently pick up worktree-only files. Every
// byte is read with `git show <commit>:probe/<path>`, i.e. from the object
// database, never from the working tree. That makes the build reproducible even
// while the worktree has uncommitted edits or a different branch checked out.
//
// T6.1: the identity file list is also read from the commit being built (its
// probe/build-identity.js TRACKED_FILES). Importing TRACKED_FILES from the
// current worktree was wrong: a historical commit could be sealed with a list
// from a different branch. The commit is now the only source of truth, and the
// release list, the identity list and the files actually written must agree.
//
// T6.1: every entry must be a normalised relative POSIX path. Names are checked
// before anything is created or written, so a rejected list cannot leave
// partial output or touch a file outside the release directory.
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createHash } from 'node:crypto'
import { releaseDigest, releasePathProblem } from '../v6-release.js'

export const RELEASE_LIST_PATH = 'probe/release-files.json'
export const TRACKED_LIST_PATH = 'probe/build-identity.js'

export class ReleaseBuildError extends Error {
  constructor(code, message, extra = {}) {
    super(message)
    this.name = 'ReleaseBuildError'
    this.code = code
    Object.assign(this, extra)
  }
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

/** Read one file from a commit; injectable for tests. */
export function gitShowFile({ repo, commit, path, run }) {
  const out = run(['git', '-C', repo, 'show', `${commit}:${path}`])
  if (out.code !== 0) throw new Error(`git show ${commit}:${path} failed: ${out.stderr}`)
  return out.stdout
}

/**
 * Parse TRACKED_FILES out of the build-identity.js source of a commit.
 *
 * The file is a plain ES module exporting one string array; a targeted parse is
 * enough and avoids importing code straight out of the object database.
 */
export function parseTrackedFiles(source) {
  const text = String(source)
  // The declaration is either a plain array or `Object.freeze([...])`.
  const match = /TRACKED_FILES\s*=\s*(?:Object\.freeze\()?\s*\[([\s\S]*?)\]/.exec(text)
  if (!match) throw new ReleaseBuildError('TRACKED_LIST_INVALID', 'build-identity.js has no TRACKED_FILES array')
  const names = [...match[1].matchAll(/'([^']*)'|"([^"]*)"/g)].map((m) => m[1] ?? m[2])
  if (names.length === 0) throw new ReleaseBuildError('TRACKED_LIST_INVALID', 'TRACKED_FILES is empty')
  const seen = new Set()
  for (const name of names) {
    const problem = releasePathProblem(name)
    if (problem) throw new ReleaseBuildError('TRACKED_PATH_UNSAFE', `TRACKED_FILES entry is unsafe (${problem}): ${name}`, { path: name })
    if (seen.has(name)) throw new ReleaseBuildError('TRACKED_LIST_INVALID', `duplicate TRACKED_FILES entry: ${name}`)
    seen.add(name)
  }
  return names
}

/** The identity file list of a commit, never of the current worktree. */
export function trackedFilesAtCommit({ repo, commit, run }) {
  let raw
  try {
    raw = gitShowFile({ repo, commit, path: TRACKED_LIST_PATH, run })
  } catch (error) {
    throw new ReleaseBuildError('TRACKED_LIST_MISSING', `cannot read ${TRACKED_LIST_PATH} at ${commit}: ${error.message}`)
  }
  return parseTrackedFiles(raw)
}

/**
 * Materialise a release directory.
 *
 * `run(args)` returns { code, stdout(Buffer), stderr(string) }; `writeFile(bytes)`
 * and `mkdir()` are injectable so the file-set logic is testable without git.
 */
export function buildRelease({
  repo,
  commit,
  outDir,
  run,
  writeFile = (path, bytes) => writeFileSync(path, bytes),
  mkdir = (path) => mkdirSync(path, { recursive: true }),
  readOnly = false,
  generatedAt = null,
} = {}) {
  if (typeof commit !== 'string' || !/^[0-9a-f]{7,64}$/.test(commit)) {
    throw new ReleaseBuildError('COMMIT_INVALID', 'buildRelease: commit must be a hex SHA')
  }
  let list
  try {
    list = JSON.parse(String(gitShowFile({ repo, commit, path: RELEASE_LIST_PATH, run })))
  } catch (error) {
    if (error instanceof ReleaseBuildError) throw error
    throw new ReleaseBuildError('RELEASE_LIST_MISSING', `cannot read ${RELEASE_LIST_PATH} at ${commit}: ${error.message}`)
  }
  if (!Array.isArray(list.files) || list.files.length === 0) {
    throw new ReleaseBuildError('RELEASE_LIST_INVALID', 'release-files.json has no files')
  }
  const unique = [...new Set(list.files)]
  if (unique.length !== list.files.length) {
    throw new ReleaseBuildError('RELEASE_LIST_DUPLICATE', 'duplicate entries in release-files.json')
  }

  // Both lists come from the commit, and both are validated before anything is
  // created or written: a rejected list must leave no partial output and must
  // not touch a file outside outDir. The identity list is read first so an
  // unsafe tracked name is reported as such even when the release list repeats it.
  const tracked = trackedFilesAtCommit({ repo, commit, run })

  for (const name of unique) {
    const problem = releasePathProblem(name)
    if (problem) {
      throw new ReleaseBuildError('RELEASE_PATH_UNSAFE', `unsafe release path (${problem}): ${name}`, { path: name })
    }
  }

  const missingTracked = tracked.filter((name) => !unique.includes(name))
  if (missingTracked.length) {
    throw new ReleaseBuildError(
      'TRACKED_MISSING_FROM_RELEASE',
      `release list misses identity-tracked files: ${missingTracked.join(', ')}`,
      { missing: missingTracked },
    )
  }

  mkdir(outDir)
  const files = {}
  const written = []
  for (const name of unique) {
    const bytes = gitShowFile({ repo, commit, path: `probe/${name}`, run })
    const dest = join(outDir, ...name.split('/'))
    mkdir(dirname(dest))
    writeFile(dest, bytes)
    written.push(dest)
    files[name] = { size: bytes.length, sha256: sha256(bytes) }
  }

  if (generatedAt === null) {
    const out = run(['git', '-C', repo, 'show', '-s', '--format=%cI', commit])
    if (out.code === 0) generatedAt = String(out.stdout).trim()
  }
  if (typeof generatedAt !== 'string' || Number.isNaN(Date.parse(generatedAt))) {
    throw new ReleaseBuildError('GENERATED_AT_INVALID', 'buildRelease: cannot determine generatedAt')
  }
  const identity = {
    schema: 1,
    sourceCommit: commit,
    generatedAt,
    files: Object.fromEntries(tracked.map((name) => [name, files[name].sha256])),
  }
  const identityBytes = Buffer.from(JSON.stringify(identity, null, 2) + '\n')
  writeFile(join(outDir, 'build-identity.json'), identityBytes)
  written.push(join(outDir, 'build-identity.json'))
  files['build-identity.json'] = { size: identityBytes.length, sha256: sha256(identityBytes) }

  const manifest = {
    schema: 1,
    sourceCommit: commit,
    generatedAt,
    digest: releaseDigest(files),
    files,
  }
  writeFile(join(outDir, 'release-manifest.json'), Buffer.from(JSON.stringify(manifest, null, 2) + '\n'))
  if (readOnly) {
    for (const path of written) chmodSync(path, 0o444)
    chmodSync(join(outDir, 'release-manifest.json'), 0o444)
  }
  return { manifest, files: written.length }
}

/** Resolve the full SHA for a ref so the manifest records a commit, not a name. */
export function resolveCommit({ repo, ref, run }) {
  const out = run(['git', '-C', repo, 'rev-parse', ref])
  if (out.code !== 0) throw new Error(`git rev-parse ${ref} failed: ${out.stderr}`)
  return String(out.stdout).trim()
}

// V5.2-G3.6.6 T6-B: build an immutable release directory from a Git commit.
//
// The release set is defined by probe/release-files.json *in the commit being
// released*, so a release cannot silently pick up worktree-only files. Every
// byte is read with `git show <commit>:probe/<path>`, i.e. from the object
// database, never from the working tree. That makes the build reproducible even
// while the worktree has uncommitted edits or a different branch checked out.
//
// `build-identity.json` is generated here from the same commit (its sourceCommit
// is the commit being released), so the load-time identity and the release
// manifest agree by construction. `generatedAt` defaults to the commit time, so
// two builds of the same commit produce byte-identical output.
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createHash } from 'node:crypto'
import { releaseDigest } from '../v6-release.js'
import { TRACKED_FILES } from '../build-identity.js'

export const RELEASE_LIST_PATH = 'probe/release-files.json'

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
    throw new Error('buildRelease: commit must be a hex SHA')
  }
  const listRaw = gitShowFile({ repo, commit, path: RELEASE_LIST_PATH, run })
  const list = JSON.parse(String(listRaw))
  if (!Array.isArray(list.files) || list.files.length === 0) {
    throw new Error('buildRelease: release-files.json has no files')
  }
  const unique = [...new Set(list.files)]
  if (unique.length !== list.files.length) throw new Error('buildRelease: duplicate entries in release-files.json')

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

  const missing = TRACKED_FILES.filter((name) => !files[name])
  if (missing.length) throw new Error(`buildRelease: release set misses tracked files: ${missing.join(', ')}`)
  if (generatedAt === null) {
    const out = run(['git', '-C', repo, 'show', '-s', '--format=%cI', commit])
    if (out.code === 0) generatedAt = String(out.stdout).trim()
  }
  if (typeof generatedAt !== 'string' || Number.isNaN(Date.parse(generatedAt))) {
    throw new Error('buildRelease: cannot determine generatedAt')
  }
  const identity = {
    schema: 1,
    sourceCommit: commit,
    generatedAt,
    files: Object.fromEntries(TRACKED_FILES.map((name) => [name, files[name].sha256])),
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

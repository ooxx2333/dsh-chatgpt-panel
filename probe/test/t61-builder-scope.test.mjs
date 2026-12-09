// V5.2-G3.6.6 T6.1: builder manifest source and path-boundary tests.
//
// The builder is exercised against real, isolated Git repositories: two commits
// with different identity file lists, built while the worktree is checked out at
// the other commit. No test touches the development repository's branch.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { buildRelease, parseTrackedFiles, trackedFilesAtCommit } from '../tools/t6-release.js'
import { inspectRelease, releasePathProblem, RELEASE_REASONS } from '../v6-release.js'

const REAL_REPO = resolve(import.meta.dirname, '..', '..')

function run(args) {
  try {
    const stdout = execFileSync(args[0], args.slice(1), {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_AUTHOR_DATE: '2026-01-02T03:04:05Z', GIT_COMMITTER_DATE: '2026-01-02T03:04:05Z' },
    })
    return { code: 0, stdout, stderr: '' }
  } catch (error) {
    return { code: error.status ?? 1, stdout: error.stdout ?? Buffer.alloc(0), stderr: String(error.stderr ?? error.message) }
  }
}

function write(root, rel, content) {
  const path = join(root, ...rel.split('/'))
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, content)
}

function commit(root, message) {
  run(['git', '-C', root, 'add', '-A'])
  const out = run(['git', '-C', root, 'commit', '-q', '-m', message])
  assert.equal(out.code, 0, `git commit failed: ${out.stderr}`)
  return String(run(['git', '-C', root, 'rev-parse', 'HEAD']).stdout).trim()
}

function tempRepo() {
  const root = mkdtempSync(join(tmpdir(), 't61-repo-'))
  run(['git', 'init', '-q', '-b', 'main', root])
  run(['git', '-C', root, 'config', 'user.name', 'T61'])
  run(['git', '-C', root, 'config', 'user.email', 't61@example.invalid'])
  return root
}

const identityFile = (tracked) => `// generated\nexport const TRACKED_FILES = [\n${tracked.map((n) => `  '${n}',`).join('\n')}\n]\n`

/** Commit A: identity + release set = {a.js, shared.js}. */
function commitA(root) {
  write(root, 'probe/release-files.json', JSON.stringify({ files: ['a.js', 'shared.js'] }))
  write(root, 'probe/build-identity.js', identityFile(['a.js', 'shared.js']))
  write(root, 'probe/a.js', 'export const a = 1\n')
  write(root, 'probe/shared.js', 'export const s = 1\n')
  return commit(root, 'A')
}

/** Commit B: identity + release set = {b.js, shared.js}. */
function commitB(root) {
  write(root, 'probe/release-files.json', JSON.stringify({ files: ['b.js', 'shared.js'] }))
  write(root, 'probe/build-identity.js', identityFile(['b.js', 'shared.js']))
  write(root, 'probe/b.js', 'export const b = 1\n')
  write(root, 'probe/shared.js', 'export const s = 2\n')
  return commit(root, 'B')
}

function build(root, sha) {
  const outDir = join(mkdtempSync(join(tmpdir(), 't61-out-')), 'release')
  const result = buildRelease({ repo: root, commit: sha, outDir, run })
  return { outDir, result, manifestText: readFileSync(join(outDir, 'release-manifest.json'), 'utf8') }
}

test('T61-1 tracked list is read from the target commit, not the worktree', () => {
  const root = tempRepo()
  const a = commitA(root)
  const b = commitB(root)
  run(['git', '-C', root, 'checkout', '-q', 'main'])
  assert.equal(trackedFilesAtCommit({ repo: root, commit: a, run }).join(','), 'a.js,shared.js')
  assert.equal(trackedFilesAtCommit({ repo: root, commit: b, run }).join(','), 'b.js,shared.js')
  assert.equal(parseTrackedFiles(identityFile(['x.js'])).join(','), 'x.js')
})

test('T61-2 building B while checked out at A is identical to building B at B', () => {
  const root = tempRepo()
  const a = commitA(root)
  run(['git', '-C', root, 'branch', 'a'])
  const b = commitB(root)
  run(['git', '-C', root, 'branch', 'b'])

  run(['git', '-C', root, 'checkout', '-q', 'a'])
  assert.equal(String(run(['git', '-C', root, 'rev-parse', 'HEAD']).stdout).trim(), a)
  const fromA = build(root, b)

  run(['git', '-C', root, 'checkout', '-q', 'b'])
  assert.equal(String(run(['git', '-C', root, 'rev-parse', 'HEAD']).stdout).trim(), b)
  const fromB = build(root, b)

  assert.equal(fromA.manifestText, fromB.manifestText)
  assert.equal(fromA.result.manifest.digest, fromB.result.manifest.digest)
  assert.deepEqual(Object.keys(fromA.result.manifest.files).sort(), ['b.js', 'build-identity.json', 'shared.js'])
  assert.ok(!('a.js' in fromA.result.manifest.files))
  assert.equal(fromA.result.manifest.sourceCommit, b)
})

test('T61-3 building A while checked out at B excludes B-only files', () => {
  const root = tempRepo()
  const a = commitA(root)
  run(['git', '-C', root, 'branch', 'a'])
  commitB(root)
  run(['git', '-C', root, 'branch', 'b'])
  run(['git', '-C', root, 'checkout', '-q', 'b'])

  const fromB = build(root, a)
  assert.deepEqual(Object.keys(fromB.result.manifest.files).sort(), ['a.js', 'build-identity.json', 'shared.js'])
  assert.ok(!('b.js' in fromB.result.manifest.files))
  assert.match(fromB.manifestText, /shared\.js/)

  run(['git', '-C', root, 'checkout', '-q', 'a'])
  const fromA = build(root, a)
  assert.equal(fromB.manifestText, fromA.manifestText)
})

test('T61-4 tracked list missing from release list is refused', () => {
  const root = tempRepo()
  write(root, 'probe/release-files.json', JSON.stringify({ files: ['a.js'] }))
  write(root, 'probe/build-identity.js', identityFile(['a.js', 'shared.js']))
  write(root, 'probe/a.js', 'x\n')
  write(root, 'probe/shared.js', 'y\n')
  const sha = commit(root, 'mismatch')
  const outRoot = mkdtempSync(join(tmpdir(), 't61-out-'))
  const outDir = join(outRoot, 'release')
  assert.throws(
    () => buildRelease({ repo: root, commit: sha, outDir, run }),
    (error) => error.code === 'TRACKED_MISSING_FROM_RELEASE' && /shared\.js/.test(error.message),
  )
  assert.equal(existsSync(outDir), false)
})

test('T61-5 duplicate release entries are refused before writing', () => {
  const root = tempRepo()
  write(root, 'probe/release-files.json', JSON.stringify({ files: ['a.js', 'a.js'] }))
  write(root, 'probe/build-identity.js', identityFile(['a.js']))
  write(root, 'probe/a.js', 'x\n')
  const sha = commit(root, 'dup')
  const outDir = join(mkdtempSync(join(tmpdir(), 't61-out-')), 'release')
  assert.throws(() => buildRelease({ repo: root, commit: sha, outDir, run }), (error) => error.code === 'RELEASE_LIST_DUPLICATE')
  assert.equal(existsSync(outDir), false)
})

const UNSAFE = [
  ['../outside.js', 'path-dot-segment'],
  ['a/../../outside.js', 'path-dot-segment'],
  ['/abs.js', 'path-absolute'],
  ['C:\\x.js', 'path-backslash'],
  ['C:/x.js', 'path-absolute'],
  ['a\\b.js', 'path-backslash'],
  ['a//b.js', 'path-empty-segment'],
  ['a/./b.js', 'path-dot-segment'],
  ['', 'path-empty'],
  ['a/', 'path-empty-segment'],
]

test('T61-6 unsafe release paths are rejected and nothing outside is touched', () => {
  for (const [name, problem] of UNSAFE) {
    assert.equal(releasePathProblem(name), problem, `problem for ${JSON.stringify(name)}`)
    const root = tempRepo()
    write(root, 'probe/release-files.json', JSON.stringify({ files: [name, 'a.js'] }))
    write(root, 'probe/build-identity.js', identityFile(['a.js']))
    write(root, 'probe/a.js', 'x\n')
    const sha = commit(root, 'unsafe')
    const base = mkdtempSync(join(tmpdir(), 't61-unsafe-'))
    const sentinel = join(base, 'outside.js')
    writeFileSync(sentinel, 'sentinel')
    const outDir = join(base, 'release')
    assert.throws(
      () => buildRelease({ repo: root, commit: sha, outDir, run }),
      (error) => error.code === 'RELEASE_PATH_UNSAFE',
      `expected rejection for ${JSON.stringify(name)}`,
    )
    assert.equal(existsSync(outDir), false)
    assert.equal(readFileSync(sentinel, 'utf8'), 'sentinel')
    assert.equal(existsSync(join(base, 'outside.js')), true)
  }
})

test('T61-7 unsafe TRACKED_FILES entry is refused', () => {
  const root = tempRepo()
  write(root, 'probe/release-files.json', JSON.stringify({ files: ['../evil.js'] }))
  write(root, 'probe/build-identity.js', identityFile(['../evil.js']))
  const sha = commit(root, 'unsafe-tracked')
  const outDir = join(mkdtempSync(join(tmpdir(), 't61-out-')), 'release')
  assert.throws(() => buildRelease({ repo: root, commit: sha, outDir, run }), (error) => error.code === 'TRACKED_PATH_UNSAFE')
  assert.equal(existsSync(outDir), false)
})

test('T61-8 validator rejects an escaping manifest key without reading outside', () => {
  const root = tempRepo()
  const a = commitA(root)
  const { outDir } = build(root, a)
  const manifestPath = join(outDir, 'release-manifest.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  manifest.files['../outside.js'] = { size: 8, sha256: 'a'.repeat(64) }
  writeFileSync(manifestPath, JSON.stringify(manifest))

  const read = []
  const result = inspectRelease({
    root: outDir,
    readFile: (path) => {
      read.push(path)
      return readFileSync(path)
    },
  })
  assert.equal(result.ok, false)
  assert.equal(result.reason, RELEASE_REASONS.MANIFEST_PATH_UNSAFE)
  assert.equal(result.path, '../outside.js')
  assert.ok(read.every((path) => resolve(path).startsWith(resolve(outDir))))
})

test('T61-9 a normal build verifies and reports ok', () => {
  const root = tempRepo()
  const a = commitA(root)
  const { outDir } = build(root, a)
  const result = inspectRelease({ root: outDir })
  assert.equal(result.ok, true, result.reason)
  assert.equal(result.sourceCommit, a)
})

test('T61-10 the real HEAD commit still builds reproducibly', () => {
  const sha = String(execFileSync('git', ['-C', REAL_REPO, 'rev-parse', 'HEAD']).toString()).trim()
  const first = build(REAL_REPO, sha)
  const second = build(REAL_REPO, sha)
  assert.equal(first.manifestText, second.manifestText)
  assert.equal(first.result.manifest.sourceCommit, sha)
  assert.ok('build-identity.json' in first.result.manifest.files)
  assert.equal(inspectRelease({ root: first.outDir }).ok, true)
})

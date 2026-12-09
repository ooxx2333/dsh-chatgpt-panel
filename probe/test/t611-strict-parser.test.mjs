// V5.2-G3.6.6 T6.1.1: strict TRACKED_FILES parser tests.
//
// Each malformed declaration is exercised end to end through buildRelease(), so
// the assertion is not just "the parser throws": a rejected declaration must
// leave no release directory behind and must not produce a build-identity.json
// that silently lists only the strings the old regex happened to find.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { buildRelease, parseTrackedFiles } from '../tools/t6-release.js'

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
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

function tempRepo(identitySource, releaseFiles = ['a.js', 'shared.js']) {
  const root = mkdtempSync(join(tmpdir(), 't611-repo-'))
  run(['git', 'init', '-q', '-b', 'main', root])
  run(['git', '-C', root, 'config', 'user.name', 'T611'])
  run(['git', '-C', root, 'config', 'user.email', 't611@example.invalid'])
  write(root, 'probe/release-files.json', JSON.stringify({ files: releaseFiles }))
  write(root, 'probe/build-identity.js', identitySource)
  write(root, 'probe/a.js', 'export const a = 1\n')
  write(root, 'probe/shared.js', 'export const s = 1\n')
  run(['git', '-C', root, 'add', '-A'])
  const out = run(['git', '-C', root, 'commit', '-q', '-m', 'fixture'])
  assert.equal(out.code, 0, `commit failed: ${out.stderr}`)
  const sha = String(run(['git', '-C', root, 'rev-parse', 'HEAD']).stdout).trim()
  return { root, sha }
}

function buildAt(repo, sha) {
  const outDir = join(mkdtempSync(join(tmpdir(), 't611-out-')), 'release')
  const result = buildRelease({ repo, commit: sha, outDir, run })
  return { outDir, result }
}

function rejects(identitySource, code, { releaseFiles } = {}) {
  const { root, sha } = tempRepo(identitySource, releaseFiles)
  const outDir = join(mkdtempSync(join(tmpdir(), 't611-out-')), 'release')
  assert.throws(
    () => buildRelease({ repo: root, commit: sha, outDir, run }),
    (error) => error.code === code,
    `expected ${code}`,
  )
  assert.equal(existsSync(outDir), false, 'a rejected declaration must not create the release directory')
}

const ok = (tracked) => `export const TRACKED_FILES = [${tracked.map((n) => `'${n}'`).join(', ')}]\n`

test('T611-1 a plain string array is accepted', () => {
  assert.deepEqual(parseTrackedFiles(ok(['a.js', 'shared.js'])), ['a.js', 'shared.js'])
  const { root, sha } = tempRepo(ok(['a.js', 'shared.js']))
  const { result } = buildAt(root, sha)
  assert.deepEqual(Object.keys(result.manifest.files).sort(), ['a.js', 'build-identity.json', 'shared.js'])
})

test('T611-2 Object.freeze([...]) is accepted', () => {
  const source = `export const TRACKED_FILES = Object.freeze(['a.js', 'shared.js'])\n`
  assert.deepEqual(parseTrackedFiles(source), ['a.js', 'shared.js'])
  const { root, sha } = tempRepo(source)
  const { result } = buildAt(root, sha)
  assert.ok('a.js' in result.manifest.files)
})

test('T611-3 a numeric element rejects the whole list', () => {
  rejects(`export const TRACKED_FILES = ['a.js', 42, 'shared.js']\n`, 'TRACKED_ELEMENT_INVALID')
})

test('T611-4 a call expression element rejects the whole list', () => {
  rejects(`export const TRACKED_FILES = ['a.js', helper(), 'shared.js']\n`, 'TRACKED_ELEMENT_INVALID')
})

test('T611-5 a spread element rejects the whole list', () => {
  rejects(`export const TRACKED_FILES = ['a.js', ...more, 'shared.js']\n`, 'TRACKED_ELEMENT_INVALID')
})

test('T611-6 a template literal element rejects the whole list', () => {
  rejects('export const TRACKED_FILES = [`a.js`, `shared.js`]\n', 'TRACKED_ELEMENT_INVALID')
})

test('T611-7 a declaration inside a comment is neither used nor trusted', () => {
  rejects(`// TRACKED_FILES = ['../evil.js']\nexport const nothing = 1\n`, 'TRACKED_DECL_MISSING')
  const source = `// TRACKED_FILES = ['../evil.js']\nexport const TRACKED_FILES = ['a.js', 'shared.js']\n`
  assert.deepEqual(parseTrackedFiles(source), ['a.js', 'shared.js'])
  const { root, sha } = tempRepo(source)
  const { result } = buildAt(root, sha)
  assert.deepEqual(Object.keys(result.manifest.files).sort(), ['a.js', 'build-identity.json', 'shared.js'])
})

test('T611-8 two declarations are refused', () => {
  rejects(`export const TRACKED_FILES = ['a.js']\nexport const TRACKED_FILES = ['shared.js']\n`, 'TRACKED_DECL_MULTIPLE')
})

test('T611-9 a missing declaration is refused', () => {
  rejects(`export const OTHER = ['a.js']\n`, 'TRACKED_DECL_MISSING')
})

test('T611-10 an unclosed array is refused', () => {
  rejects(`export const TRACKED_FILES = ['a.js', 'shared.js'\n`, 'TRACKED_DECL_UNCLOSED')
})

test('T611-11 an unclosed Object.freeze( is refused', () => {
  rejects(`export const TRACKED_FILES = Object.freeze(['a.js', 'shared.js']\n`, 'TRACKED_DECL_UNCLOSED')
})

test('T611-12 an empty array is refused', () => {
  rejects(`export const TRACKED_FILES = []\n`, 'TRACKED_LIST_EMPTY')
})

test('T611-13 duplicate paths are refused', () => {
  rejects(`export const TRACKED_FILES = ['a.js', 'a.js']\n`, 'TRACKED_LIST_INVALID')
})

test('T611-14 an unsafe path is refused', () => {
  rejects(`export const TRACKED_FILES = ['a.js', '../evil.js']\n`, 'TRACKED_PATH_UNSAFE', { releaseFiles: ['a.js', '../evil.js'] })
})

test('T611-15 a non-array right-hand side is refused', () => {
  rejects(`export const TRACKED_FILES = identity()\n`, 'TRACKED_DECL_UNSUPPORTED')
})

test('T611-16 one valid string does not rescue a malformed list', () => {
  // The old regex would have emitted a manifest for just a.js; the strict parser
  // must reject before any directory or identity file exists.
  rejects(`export const TRACKED_FILES = ['a.js', { name: 'shared.js' }]\n`, 'TRACKED_ELEMENT_INVALID')
})

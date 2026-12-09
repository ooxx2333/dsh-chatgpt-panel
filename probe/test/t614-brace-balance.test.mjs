// V5.2-G3.6.6 T6.1.4: the brace structure of build-identity.js must be balanced.
// An extra `}` or an unclosed `{` is a structure error, not something to clamp
// away: silent clamping could shift a nested declaration to depth 0.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { buildRelease, parseTrackedFiles } from '../tools/t6-release.js'

function run(args) {
  try {
    return { code: 0, stdout: execFileSync(args[0], args.slice(1), { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env } }), stderr: '' }
  } catch (error) {
    return { code: error.status ?? 1, stdout: error.stdout ?? Buffer.alloc(0), stderr: String(error.stderr ?? error.message) }
  }
}

function write(root, rel, content) {
  const path = join(root, ...rel.split('/'))
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

function tempRepo(identitySource) {
  const root = mkdtempSync(join(tmpdir(), 't614-repo-'))
  run(['git', 'init', '-q', '-b', 'main', root])
  run(['git', '-C', root, 'config', 'user.name', 'T614'])
  run(['git', '-C', root, 'config', 'user.email', 't614@example.invalid'])
  write(root, 'probe/release-files.json', JSON.stringify({ files: ['a.js'] }))
  write(root, 'probe/build-identity.js', identitySource)
  write(root, 'probe/a.js', 'export const a = 1\n')
  run(['git', '-C', root, 'add', '-A'])
  const out = run(['git', '-C', root, 'commit', '-q', '-m', 'fixture'])
  assert.equal(out.code, 0, `commit failed: ${out.stderr}`)
  const sha = String(run(['git', '-C', root, 'rev-parse', 'HEAD']).stdout).trim()
  return { root, sha }
}

function accepts(identitySource) {
  const { root, sha } = tempRepo(identitySource)
  const outDir = join(mkdtempSync(join(tmpdir(), 't614-out-')), 'release')
  buildRelease({ repo: root, commit: sha, outDir, run })
  const identity = JSON.parse(readFileSync(join(outDir, 'build-identity.json'), 'utf8'))
  assert.deepEqual(Object.keys(identity.files), ['a.js'])
}

function rejects(identitySource, code = 'TRACKED_SOURCE_INVALID') {
  const { root, sha } = tempRepo(identitySource)
  const outDir = join(mkdtempSync(join(tmpdir(), 't614-out-')), 'release')
  assert.throws(
    () => buildRelease({ repo: root, commit: sha, outDir, run }),
    (error) => error.code === code,
    `expected ${code}`,
  )
  assert.equal(existsSync(outDir), false, 'a structure error must not create the release directory')
  assert.equal(existsSync(join(outDir, 'build-identity.json')), false, 'no identity file may be written')
}

const DECL = "export const TRACKED_FILES = ['a.js']\n"

// --- structure errors -------------------------------------------------

test('T614-1 leading unmatched } before a valid export', () => {
  rejects(`}\n${DECL}`)
})

test('T614-2 unmatched } before the declaration after a block', () => {
  rejects(`if (true) { const x = 1 }\n}\n${DECL}`)
})

test('T614-3 unclosed { after the declaration', () => {
  rejects(`${DECL}function f() {\n`)
})

test('T614-4 unclosed function body containing the declaration', () => {
  rejects(`function f() {\n  const TRACKED_FILES = ['a.js']\n`)
})

test('T614-5 unclosed class body', () => {
  rejects(`class A {\n  m() {\n    return 1\n  }\n`)
})

test('T614-6 extra } together with a missing {', () => {
  rejects(`function f() {\n  return 1\n}\n}\n${DECL}`)
})

test('T614-7 only an unmatched }', () => {
  rejects('}\n')
})

test('T614-8 only an unclosed {', () => {
  rejects('{\n')
})

test('T614-9 parseTrackedFiles rejects unbalanced braces directly', () => {
  assert.throws(() => parseTrackedFiles(`}\n${DECL}`), (error) => error.code === 'TRACKED_SOURCE_INVALID')
  assert.throws(() => parseTrackedFiles(`${DECL}{`), (error) => error.code === 'TRACKED_SOURCE_INVALID')
})

// --- accepted balanced structures ------------------------------------

test('T614-10 normal top-level export', () => {
  accepts(DECL)
})

test('T614-11 balanced function, conditional and bare block', () => {
  accepts(`function f(a) { if (a) { return { ok: true } } return {} }\nif (true) { const x = 1 }\n{\n  const y = 2\n}\n${DECL}`)
})

test('T614-12 balanced object literal before the declaration', () => {
  accepts(`const o = { a: 1, b: { c: 2 } }\nconst arr = [{ d: 3 }]\n${DECL}`)
})

test('T614-13 balanced class with methods', () => {
  accepts(`class A {\n  constructor() { this.x = { y: 1 } }\n  m() { return {} }\n}\n${DECL}`)
})

test('T614-14 braces inside strings, templates, regex and comments are not structure', () => {
  accepts('const s = "{{{ }}}"\nconst t = `{{ not code }}`\nconst r = /[{}]+/g\n// } not code\n/* { not code */\n' + DECL)
})

test('T614-15 freeze form with balanced source', () => {
  accepts("export const TRACKED_FILES = Object.freeze(['a.js'])\nconst helper = () => ({ ok: 1 })\n")
})

test('T614-16 trailing comma, comments and no semicolon still accepted', () => {
  accepts("export const TRACKED_FILES = /* a */ [ 'a.js', ] /* b */\nexport const OTHER = { x: 1 }\n")
})

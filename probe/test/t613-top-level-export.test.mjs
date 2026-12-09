// V5.2-G3.6.6 T6.1.3: only a module-top-level `export const|let|var
// TRACKED_FILES = ...` is accepted. Nested locals, unexported top-level
// bindings and indirect exports must never produce an identity list.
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
  const root = mkdtempSync(join(tmpdir(), 't613-repo-'))
  run(['git', 'init', '-q', '-b', 'main', root])
  run(['git', '-C', root, 'config', 'user.name', 'T613'])
  run(['git', '-C', root, 'config', 'user.email', 't613@example.invalid'])
  write(root, 'probe/release-files.json', JSON.stringify({ files: ['a.js', 'shared.js'] }))
  write(root, 'probe/build-identity.js', identitySource)
  write(root, 'probe/a.js', 'export const a = 1\n')
  write(root, 'probe/shared.js', 'export const s = 1\n')
  run(['git', '-C', root, 'add', '-A'])
  const out = run(['git', '-C', root, 'commit', '-q', '-m', 'fixture'])
  assert.equal(out.code, 0, `commit failed: ${out.stderr}`)
  const sha = String(run(['git', '-C', root, 'rev-parse', 'HEAD']).stdout).trim()
  return { root, sha }
}

function accepts(identitySource) {
  const { root, sha } = tempRepo(identitySource)
  const outDir = join(mkdtempSync(join(tmpdir(), 't613-out-')), 'release')
  buildRelease({ repo: root, commit: sha, outDir, run })
  const identity = JSON.parse(readFileSync(join(outDir, 'build-identity.json'), 'utf8'))
  assert.deepEqual(Object.keys(identity.files).sort(), ['a.js', 'shared.js'])
}

function rejects(identitySource, code) {
  const { root, sha } = tempRepo(identitySource)
  const outDir = join(mkdtempSync(join(tmpdir(), 't613-out-')), 'release')
  assert.throws(
    () => buildRelease({ repo: root, commit: sha, outDir, run }),
    (error) => error.code === code,
    `expected ${code}`,
  )
  assert.equal(existsSync(outDir), false, 'a rejected declaration must not create the release directory')
  assert.equal(existsSync(join(outDir, 'build-identity.json')), false, 'no identity file may be written')
}

const LIST = "['a.js', 'shared.js']"

// --- accepted --------------------------------------------------------

test('T613-1 exported top-level const', () => {
  accepts(`export const TRACKED_FILES = ${LIST}\n`)
})

test('T613-2 exported top-level freeze', () => {
  accepts(`export const TRACKED_FILES = Object.freeze(${LIST})\n`)
})

test('T613-3 export and declaration separated by comments/whitespace', () => {
  accepts(`export /* identity */ const /* list */ TRACKED_FILES = ${LIST};\n`)
})

test('T613-4 semicolon, trailing comma and comments still accepted', () => {
  accepts("export const TRACKED_FILES = /* a */ [ 'a.js', 'shared.js', ] /* b */ ;\n")
})

test('T613-5 no semicolon followed by another top-level statement', () => {
  accepts(`export const TRACKED_FILES = ${LIST}\nexport const OTHER = 1\n`)
})

test('T613-6 declaration after a top-level block is still top-level', () => {
  accepts(`if (true) { const x = 1 }\nexport const TRACKED_FILES = ${LIST}\n`)
})

// --- rejected: not top-level / not exported -------------------------

test('T613-7 local declaration inside a function', () => {
  rejects(`function unrelated() {\n  const TRACKED_FILES = ${LIST}\n}\n`, 'TRACKED_DECL_MISSING')
})

test('T613-8 local declaration inside a bare block', () => {
  rejects(`{\n  const TRACKED_FILES = ${LIST}\n}\n`, 'TRACKED_DECL_MISSING')
})

test('T613-9 local declaration inside a conditional block', () => {
  rejects(`if (Math.random() > 2) {\n  const TRACKED_FILES = ${LIST}\n}\n`, 'TRACKED_DECL_MISSING')
})

test('T613-10 declaration inside a class method', () => {
  rejects(`class A {\n  m() {\n    const TRACKED_FILES = ${LIST}\n  }\n}\n`, 'TRACKED_DECL_MISSING')
})

test('T613-11 unexported top-level declaration', () => {
  rejects(`const TRACKED_FILES = ${LIST}\n`, 'TRACKED_DECL_MISSING')
})

test('T613-12 top-level export plus a nested local of the same name', () => {
  rejects(`export const TRACKED_FILES = ${LIST}\nfunction f() {\n  const TRACKED_FILES = ['a.js']\n}\n`, 'TRACKED_DECL_MULTIPLE')
})

test('T613-13 fake export text in a string', () => {
  rejects(`const S = "export const TRACKED_FILES = ${LIST}"\n`, 'TRACKED_DECL_MISSING')
})

test('T613-14 fake export text in a comment', () => {
  rejects(`// export const TRACKED_FILES = ${LIST}\n/* export const TRACKED_FILES = ${LIST} */\n`, 'TRACKED_DECL_MISSING')
})

test('T613-15 fake export text in a template literal', () => {
  rejects(`const T = \`export const TRACKED_FILES = ${LIST}\`\n`, 'TRACKED_DECL_MISSING')
})

test('T613-16 fake export text in a regex', () => {
  rejects("const R = /export const TRACKED_FILES = \\['a\\.js'\\]/\n", 'TRACKED_DECL_MISSING')
})

test('T613-17 indirect export through export { ... }', () => {
  rejects(`const TRACKED_FILES = ${LIST}\nexport { TRACKED_FILES }\n`, 'TRACKED_EXPORT_UNSUPPORTED')
})

test('T613-18 export default assignment is not a supported declaration', () => {
  rejects(`export default TRACKED_FILES = ${LIST}\n`, 'TRACKED_DECL_MISSING')
})

test('T613-19 parseTrackedFiles accepts the exported form directly', () => {
  assert.deepEqual(parseTrackedFiles(`export const TRACKED_FILES = ${LIST}\n`), ['a.js', 'shared.js'])
})

test('T613-20 parseTrackedFiles rejects a nested-only declaration directly', () => {
  assert.throws(
    () => parseTrackedFiles(`function f() { const TRACKED_FILES = ${LIST} }\n`),
    (error) => error.code === 'TRACKED_DECL_MISSING',
  )
})

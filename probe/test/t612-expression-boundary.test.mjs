// V5.2-G3.6.6 T6.1.2: the TRACKED_FILES right-hand side must be the whole
// expression. Each trailing-expression case is exercised end to end so the
// assertion is "rejected before any release artifact exists", not merely "the
// parser threw".
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { buildRelease, parseTrackedFiles } from '../tools/t6-release.js'

function run(args) {
  try {
    const stdout = execFileSync(args[0], args.slice(1), { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env } })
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

function tempRepo(identitySource) {
  const root = mkdtempSync(join(tmpdir(), 't612-repo-'))
  run(['git', 'init', '-q', '-b', 'main', root])
  run(['git', '-C', root, 'config', 'user.name', 'T612'])
  run(['git', '-C', root, 'config', 'user.email', 't612@example.invalid'])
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

function build(identitySource) {
  const { root, sha } = tempRepo(identitySource)
  const outDir = join(mkdtempSync(join(tmpdir(), 't612-out-')), 'release')
  return { root, outDir, build: () => buildRelease({ repo: root, commit: sha, outDir, run }) }
}

function accepts(identitySource) {
  const { outDir, build: builder } = build(identitySource)
  builder()
  assert.equal(existsSync(join(outDir, 'build-identity.json')), true)
  const identity = JSON.parse(readFileSync(join(outDir, 'build-identity.json'), 'utf8'))
  assert.deepEqual(Object.keys(identity.files).sort(), ['a.js', 'shared.js'])
}

function rejects(identitySource, code) {
  const { outDir, build: builder } = build(identitySource)
  assert.throws(builder, (error) => error.code === code, `expected ${code}`)
  assert.equal(existsSync(outDir), false, 'a rejected expression must not create the release directory')
}

const list = "['a.js', 'shared.js']"

// --- normal forms -------------------------------------------------------

test('T612-N1 plain static array with semicolon', () => {
  accepts(`export const TRACKED_FILES = ${list};\n`)
})

test('T612-N2 Object.freeze array', () => {
  accepts(`export const TRACKED_FILES = Object.freeze(${list})\n`)
})

test('T612-N3 no semicolon, next statement on a new line (ASI)', () => {
  accepts(`export const TRACKED_FILES = ${list}\nexport const OTHER = 1\n`)
})

test('T612-N4 trailing comma', () => {
  accepts("export const TRACKED_FILES = ['a.js', 'shared.js',]\n")
})

test('T612-N5 comments and whitespace around the value', () => {
  accepts("export const TRACKED_FILES = /* head */ [ /* a */ 'a.js' , 'shared.js' /* b */ ] /* tail */ ;\n")
})

test('T612-N6 multiline freeze followed by other exports', () => {
  accepts("export const TRACKED_FILES = Object.freeze([\n  'a.js',\n  'shared.js',\n])\n\nexport const REASONS = Object.freeze([])\n")
})

// --- trailing expressions that must be rejected ------------------------

test('T612-T1 .concat(...) after the array', () => {
  rejects(`export const TRACKED_FILES = ${list}.concat(['a.js'])\n`, 'TRACKED_TRAILING_EXPRESSION')
})

test('T612-T2 + array', () => {
  rejects(`export const TRACKED_FILES = ${list} + ['a.js']\n`, 'TRACKED_TRAILING_EXPRESSION')
})

test('T612-T3 || array', () => {
  rejects(`export const TRACKED_FILES = ${list} || ['a.js']\n`, 'TRACKED_TRAILING_EXPRESSION')
})

test('T612-T4 conditional expression', () => {
  rejects(`export const TRACKED_FILES = cond ? ${list} : ['a.js']\n`, 'TRACKED_DECL_UNSUPPORTED')
})

test('T612-T5 comma expression in parentheses', () => {
  rejects(`export const TRACKED_FILES = (${list}, ['a.js'])\n`, 'TRACKED_DECL_UNSUPPORTED')
})

test('T612-T6 Object.freeze(...).concat(...)', () => {
  rejects(`export const TRACKED_FILES = Object.freeze(${list}).concat(['a.js'])\n`, 'TRACKED_TRAILING_EXPRESSION')
})

test('T612-T7 Object.freeze(...)[\'concat\'](...)', () => {
  rejects(`export const TRACKED_FILES = Object.freeze(${list})['concat'](['a.js'])\n`, 'TRACKED_TRAILING_EXPRESSION')
})

test('T612-T8 extra call after the array', () => {
  rejects(`export const TRACKED_FILES = ${list}(fn)\n`, 'TRACKED_TRAILING_EXPRESSION')
})

test('T612-T9 extra property access after the array', () => {
  rejects(`export const TRACKED_FILES = ${list}.length\n`, 'TRACKED_TRAILING_EXPRESSION')
})

// --- declaration-detection boundaries ---------------------------------

test('T612-S1 a regex literal containing the declaration text is not a declaration', () => {
  const source = "const R = /TRACKED_FILES = \\['a\\.js'\\]/\nexport const OTHER = 1\n"
  assert.throws(() => parseTrackedFiles(source), (error) => error.code === 'TRACKED_DECL_MISSING')
  rejects(source, 'TRACKED_DECL_MISSING')
})

test('T612-S2 a string containing the declaration text is not a declaration', () => {
  rejects(`const S = "TRACKED_FILES = ${list}"\n`, 'TRACKED_DECL_MISSING')
})

test('T612-S3 a template literal containing the declaration text is not a declaration', () => {
  rejects(`const T = \`TRACKED_FILES = ${list}\`\n`, 'TRACKED_DECL_MISSING')
})

test('T612-S4 a comment containing the declaration text is not a declaration', () => {
  rejects(`// TRACKED_FILES = ${list}\n/* TRACKED_FILES = ${list} */\n`, 'TRACKED_DECL_MISSING')
})

test('T612-S5 an object property assignment is not a declaration', () => {
  rejects(`const o = {}\no.TRACKED_FILES = ${list}\n`, 'TRACKED_DECL_MISSING')
})

test('T612-S6 a real multiline declaration next to a regex is accepted', () => {
  accepts("const R = /^[0-9a-f]{64}$/\nexport const TRACKED_FILES = Object.freeze([\n  'a.js',\n  'shared.js',\n])\n")
})

// V5.2-G3.6.6 T6.1.2 evidence: every trailing-expression and syntax-boundary
// case, its expected/actual error code, and proof that nothing was written to
// the release directory.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { buildRelease } from './t6-release.js'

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
  const root = mkdtempSync(join(tmpdir(), 't612-ev-'))
  run(['git', 'init', '-q', '-b', 'main', root])
  run(['git', '-C', root, 'config', 'user.name', 'T612'])
  run(['git', '-C', root, 'config', 'user.email', 't612@example.invalid'])
  write(root, 'probe/release-files.json', JSON.stringify({ files: ['a.js', 'shared.js'] }))
  write(root, 'probe/build-identity.js', identitySource)
  write(root, 'probe/a.js', 'export const a = 1\n')
  write(root, 'probe/shared.js', 'export const s = 1\n')
  run(['git', '-C', root, 'add', '-A'])
  run(['git', '-C', root, 'commit', '-q', '-m', 'fixture'])
  return { root, sha: String(run(['git', '-C', root, 'rev-parse', 'HEAD']).stdout).trim() }
}

const LIST = "['a.js', 'shared.js']"

const CASES = [
  // normal forms
  { id: 'N1-plain', source: `export const TRACKED_FILES = ${LIST};\n`, expect: null },
  { id: 'N2-freeze', source: `export const TRACKED_FILES = Object.freeze(${LIST})\n`, expect: null },
  { id: 'N3-no-semicolon', source: `export const TRACKED_FILES = ${LIST}\nexport const OTHER = 1\n`, expect: null },
  { id: 'N4-trailing-comma', source: "export const TRACKED_FILES = ['a.js', 'shared.js',]\n", expect: null },
  { id: 'N5-comments', source: "export const TRACKED_FILES = /* head */ [ /* a */ 'a.js' , 'shared.js' /* b */ ] /* tail */ ;\n", expect: null },
  { id: 'N6-multiline-freeze', source: "export const TRACKED_FILES = Object.freeze([\n  'a.js',\n  'shared.js',\n])\n\nexport const REASONS = Object.freeze([])\n", expect: null },
  // trailing expressions
  { id: 'T1-concat', source: `export const TRACKED_FILES = ${LIST}.concat(['a.js'])\n`, expect: 'TRACKED_TRAILING_EXPRESSION' },
  { id: 'T2-plus', source: `export const TRACKED_FILES = ${LIST} + ['a.js']\n`, expect: 'TRACKED_TRAILING_EXPRESSION' },
  { id: 'T3-or', source: `export const TRACKED_FILES = ${LIST} || ['a.js']\n`, expect: 'TRACKED_TRAILING_EXPRESSION' },
  { id: 'T4-conditional', source: `export const TRACKED_FILES = cond ? ${LIST} : ['a.js']\n`, expect: 'TRACKED_DECL_UNSUPPORTED' },
  { id: 'T5-comma-expression', source: `export const TRACKED_FILES = (${LIST}, ['a.js'])\n`, expect: 'TRACKED_DECL_UNSUPPORTED' },
  { id: 'T6-freeze-concat', source: `export const TRACKED_FILES = Object.freeze(${LIST}).concat(['a.js'])\n`, expect: 'TRACKED_TRAILING_EXPRESSION' },
  { id: 'T7-freeze-index-call', source: `export const TRACKED_FILES = Object.freeze(${LIST})['concat'](['a.js'])\n`, expect: 'TRACKED_TRAILING_EXPRESSION' },
  { id: 'T8-call', source: `export const TRACKED_FILES = ${LIST}(fn)\n`, expect: 'TRACKED_TRAILING_EXPRESSION' },
  { id: 'T9-property', source: `export const TRACKED_FILES = ${LIST}.length\n`, expect: 'TRACKED_TRAILING_EXPRESSION' },
  // syntax boundaries
  { id: 'S1-regex', source: "const R = /TRACKED_FILES = \\['a\\.js'\\]/\nexport const OTHER = 1\n", expect: 'TRACKED_DECL_MISSING' },
  { id: 'S2-string', source: `const S = "TRACKED_FILES = ${LIST}"\n`, expect: 'TRACKED_DECL_MISSING' },
  { id: 'S3-template', source: `const T = \`TRACKED_FILES = ${LIST}\`\n`, expect: 'TRACKED_DECL_MISSING' },
  { id: 'S4-comment', source: `// TRACKED_FILES = ${LIST}\n/* TRACKED_FILES = ${LIST} */\n`, expect: 'TRACKED_DECL_MISSING' },
  { id: 'S5-property', source: `const o = {}\no.TRACKED_FILES = ${LIST}\n`, expect: 'TRACKED_DECL_MISSING' },
  { id: 'S6-regex-plus-real', source: "const R = /^[0-9a-f]{64}$/\nexport const TRACKED_FILES = Object.freeze([\n  'a.js',\n  'shared.js',\n])\n", expect: null },
]

const results = []
for (const item of CASES) {
  const { root, sha } = tempRepo(item.source)
  const outDir = join(mkdtempSync(join(tmpdir(), 't612-ev-out-')), 'release')
  let actual = null
  try {
    buildRelease({ repo: root, commit: sha, outDir, run })
  } catch (error) {
    actual = error.code ?? 'UNKNOWN'
  }
  results.push({
    id: item.id,
    expectedError: item.expect,
    actualError: actual,
    ok: actual === item.expect,
    outDirCreated: existsSync(outDir),
    identityCreated: existsSync(join(outDir, 'build-identity.json')),
  })
}

const failed = results.filter((r) => !r.ok || (r.expectedError !== null && (r.outDirCreated || r.identityCreated)))
const summary = {
  tool: 'V5.2-G3.6.6 T6.1.2',
  generatedAt: new Date().toISOString(),
  cases: results.length,
  passed: results.length - failed.length,
  failed: failed.length,
  normalForms: results.filter((r) => r.id.startsWith('N')).length,
  trailingExpressions: results.filter((r) => r.id.startsWith('T')).length,
  syntaxBoundaries: results.filter((r) => r.id.startsWith('S')).length,
  results,
}
console.log(JSON.stringify(summary, null, 2))
if (failed.length > 0) process.exitCode = 1

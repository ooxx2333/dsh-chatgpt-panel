// V5.2-G3.6.6 T6.1.4 evidence: brace balance must hold before any identity is
// accepted, and an unbalanced source must leave no release artifacts behind.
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
  const root = mkdtempSync(join(tmpdir(), 't614-ev-'))
  run(['git', 'init', '-q', '-b', 'main', root])
  run(['git', '-C', root, 'config', 'user.name', 'T614'])
  run(['git', '-C', root, 'config', 'user.email', 't614@example.invalid'])
  write(root, 'probe/release-files.json', JSON.stringify({ files: ['a.js'] }))
  write(root, 'probe/build-identity.js', identitySource)
  write(root, 'probe/a.js', 'export const a = 1\n')
  run(['git', '-C', root, 'add', '-A'])
  run(['git', '-C', root, 'commit', '-q', '-m', 'fixture'])
  return { root, sha: String(run(['git', '-C', root, 'rev-parse', 'HEAD']).stdout).trim() }
}

const D = "export const TRACKED_FILES = ['a.js']\n"
const INVALID = 'TRACKED_SOURCE_INVALID'

const CASES = [
  { id: 'R1-leading-close', source: `}\n${D}`, expect: INVALID },
  { id: 'R2-close-after-block', source: `if (true) { const x = 1 }\n}\n${D}`, expect: INVALID },
  { id: 'R3-unclosed-after-decl', source: `${D}function f() {\n`, expect: INVALID },
  { id: 'R4-unclosed-function', source: `function f() {\n  const TRACKED_FILES = ['a.js']\n`, expect: INVALID },
  { id: 'R5-unclosed-class', source: `class A {\n  m() {\n    return 1\n  }\n`, expect: INVALID },
  { id: 'R6-extra-and-missing', source: `function f() {\n  return 1\n}\n}\n${D}`, expect: INVALID },
  { id: 'R7-only-close', source: '}\n', expect: INVALID },
  { id: 'R8-only-open', source: '{\n', expect: INVALID },
  { id: 'A1-normal', source: D, expect: null },
  { id: 'A2-blocks', source: `function f(a) { if (a) { return { ok: true } } return {} }\nif (true) { const x = 1 }\n{\n  const y = 2\n}\n${D}`, expect: null },
  { id: 'A3-object-literal', source: `const o = { a: 1, b: { c: 2 } }\n${D}`, expect: null },
  { id: 'A4-class', source: `class A {\n  constructor() { this.x = { y: 1 } }\n  m() { return {} }\n}\n${D}`, expect: null },
  { id: 'A5-lexical-braces', source: 'const s = "{{{ }}}"\nconst t = `{{ not code }}`\nconst r = /[{}]+/g\n// } not code\n/* { not code */\n' + D, expect: null },
  { id: 'A6-freeze', source: "export const TRACKED_FILES = Object.freeze(['a.js'])\nconst helper = () => ({ ok: 1 })\n", expect: null },
]

const results = []
for (const item of CASES) {
  const { root, sha } = tempRepo(item.source)
  const outDir = join(mkdtempSync(join(tmpdir(), 't614-ev-out-')), 'release')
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
console.log(JSON.stringify({
  tool: 'V5.2-G3.6.6 T6.1.4',
  generatedAt: new Date().toISOString(),
  cases: results.length,
  passed: results.length - failed.length,
  failed: failed.length,
  rejected: results.filter((r) => r.expectedError !== null).length,
  accepted: results.filter((r) => r.expectedError === null).length,
  results,
}, null, 2))
if (failed.length > 0) process.exitCode = 1

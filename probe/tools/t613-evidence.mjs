// V5.2-G3.6.6 T6.1.3 evidence: top-level export constraint.
// Each rejected form must fail with a specific code and create nothing.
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
  const root = mkdtempSync(join(tmpdir(), 't613-ev-'))
  run(['git', 'init', '-q', '-b', 'main', root])
  run(['git', '-C', root, 'config', 'user.name', 'T613'])
  run(['git', '-C', root, 'config', 'user.email', 't613@example.invalid'])
  write(root, 'probe/release-files.json', JSON.stringify({ files: ['a.js'] }))
  write(root, 'probe/build-identity.js', identitySource)
  write(root, 'probe/a.js', 'export const a = 1\n')
  run(['git', '-C', root, 'add', '-A'])
  run(['git', '-C', root, 'commit', '-q', '-m', 'fixture'])
  return { root, sha: String(run(['git', '-C', root, 'rev-parse', 'HEAD']).stdout).trim() }
}

const L = "['a.js']"

const CASES = [
  { id: 'A1-exported-const', source: `export const TRACKED_FILES = ${L}\n`, expect: null },
  { id: 'A2-exported-freeze', source: `export const TRACKED_FILES = Object.freeze(${L})\n`, expect: null },
  { id: 'A3-comment-between', source: `export /* c */ const TRACKED_FILES = ${L};\n`, expect: null },
  { id: 'A4-no-semicolon', source: `export const TRACKED_FILES = ${L}\nexport const OTHER = 1\n`, expect: null },
  { id: 'A5-after-block', source: `if (true) { const x = 1 }\nexport const TRACKED_FILES = ${L}\n`, expect: null },
  { id: 'R1-function-local', source: `function f() {\n  const TRACKED_FILES = ${L}\n}\n`, expect: 'TRACKED_DECL_MISSING' },
  { id: 'R2-bare-block-local', source: `{\n  const TRACKED_FILES = ${L}\n}\n`, expect: 'TRACKED_DECL_MISSING' },
  { id: 'R3-if-block-local', source: `if (Math.random() > 2) {\n  const TRACKED_FILES = ${L}\n}\n`, expect: 'TRACKED_DECL_MISSING' },
  { id: 'R4-class-method-local', source: `class A {\n  m() {\n    const TRACKED_FILES = ${L}\n  }\n}\n`, expect: 'TRACKED_DECL_MISSING' },
  { id: 'R5-unexported-top-level', source: `const TRACKED_FILES = ${L}\n`, expect: 'TRACKED_DECL_MISSING' },
  { id: 'R6-export-plus-nested', source: `export const TRACKED_FILES = ${L}\nfunction f() {\n  const TRACKED_FILES = ['a.js']\n}\n`, expect: 'TRACKED_DECL_MULTIPLE' },
  { id: 'R7-fake-in-string', source: `const S = "export const TRACKED_FILES = ${L}"\n`, expect: 'TRACKED_DECL_MISSING' },
  { id: 'R8-fake-in-comment', source: `// export const TRACKED_FILES = ${L}\n`, expect: 'TRACKED_DECL_MISSING' },
  { id: 'R9-fake-in-template', source: `const T = \`export const TRACKED_FILES = ${L}\`\n`, expect: 'TRACKED_DECL_MISSING' },
  { id: 'R10-fake-in-regex', source: "const R = /export const TRACKED_FILES = \\['a\\.js'\\]/\n", expect: 'TRACKED_DECL_MISSING' },
  { id: 'R11-indirect-export', source: `const TRACKED_FILES = ${L}\nexport { TRACKED_FILES }\n`, expect: 'TRACKED_EXPORT_UNSUPPORTED' },
  { id: 'R12-export-default', source: `export default TRACKED_FILES = ${L}\n`, expect: 'TRACKED_DECL_MISSING' },
]

const results = []
for (const item of CASES) {
  const { root, sha } = tempRepo(item.source)
  const outDir = join(mkdtempSync(join(tmpdir(), 't613-ev-out-')), 'release')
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
  tool: 'V5.2-G3.6.6 T6.1.3',
  generatedAt: new Date().toISOString(),
  cases: results.length,
  passed: results.length - failed.length,
  failed: failed.length,
  accepted: results.filter((r) => r.expectedError === null).length,
  rejected: results.filter((r) => r.expectedError !== null).length,
  results,
}, null, 2))
if (failed.length > 0) process.exitCode = 1

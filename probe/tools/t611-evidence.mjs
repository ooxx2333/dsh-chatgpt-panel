// V5.2-G3.6.6 T6.1.1: evidence for the strict TRACKED_FILES parser.
//
// For every malformed declaration the generator records the rejection code and
// proves that buildRelease() did not create the output directory, i.e. no
// partial build-identity.json can exist after a rejected parse.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { buildRelease } from './t6-release.js'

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

function repoWith(identitySource, releaseFiles) {
  const root = mkdtempSync(join(tmpdir(), 't611-ev-'))
  run(['git', 'init', '-q', '-b', 'main', root])
  run(['git', '-C', root, 'config', 'user.name', 'T611'])
  run(['git', '-C', root, 'config', 'user.email', 't611@example.invalid'])
  write(root, 'probe/release-files.json', JSON.stringify({ files: releaseFiles }))
  write(root, 'probe/build-identity.js', identitySource)
  write(root, 'probe/a.js', 'export const a = 1\n')
  write(root, 'probe/shared.js', 'export const s = 1\n')
  run(['git', '-C', root, 'add', '-A'])
  const commit = run(['git', '-C', root, 'commit', '-q', '-m', 'fixture'])
  if (commit.code !== 0) throw new Error(`commit failed: ${commit.stderr}`)
  return { root, sha: String(run(['git', '-C', root, 'rev-parse', 'HEAD']).stdout).trim() }
}

export const CASES = [
  { name: 'number-element', source: "export const TRACKED_FILES = ['a.js', 42, 'shared.js']\n" },
  { name: 'call-element', source: "export const TRACKED_FILES = ['a.js', helper(), 'shared.js']\n" },
  { name: 'spread-element', source: "export const TRACKED_FILES = ['a.js', ...more, 'shared.js']\n" },
  { name: 'template-element', source: 'export const TRACKED_FILES = [`a.js`, `shared.js`]\n' },
  { name: 'object-element', source: "export const TRACKED_FILES = ['a.js', { name: 'shared.js' }]\n" },
  { name: 'comment-only', source: "// TRACKED_FILES = ['a.js']\nexport const nothing = 1\n" },
  { name: 'two-declarations', source: "export const TRACKED_FILES = ['a.js']\nexport const TRACKED_FILES = ['shared.js']\n" },
  { name: 'missing', source: 'export const OTHER = [1]\n' },
  { name: 'unclosed-array', source: "export const TRACKED_FILES = ['a.js', 'shared.js'\n" },
  { name: 'unclosed-freeze', source: "export const TRACKED_FILES = Object.freeze(['a.js', 'shared.js']\n" },
  { name: 'empty', source: 'export const TRACKED_FILES = []\n' },
  { name: 'duplicate', source: "export const TRACKED_FILES = ['a.js', 'a.js']\n" },
  { name: 'traversal', source: "export const TRACKED_FILES = ['a.js', '../evil.js']\n", releaseFiles: ['a.js', '../evil.js'] },
  { name: 'non-array', source: 'export const TRACKED_FILES = identity()\n' },
]

export function collectEvidence() {
  const cases = []
  for (const item of CASES) {
    const { root, sha } = repoWith(item.source, item.releaseFiles ?? ['a.js', 'shared.js'])
    const outDir = join(mkdtempSync(join(tmpdir(), 't611-ev-out-')), 'release')
    let code = null
    try {
      buildRelease({ repo: root, commit: sha, outDir, run })
    } catch (error) {
      code = error.code ?? 'unknown'
    }
    cases.push({ name: item.name, rejectedWith: code, outDirCreated: existsSync(outDir) })
  }
  return {
    schema: 1,
    generatedAt: new Date().toISOString(),
    cases,
    allRejected: cases.every((item) => item.rejectedWith && !item.outDirCreated),
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const out = process.argv[2]
  if (!out) {
    console.error('usage: node tools/t611-evidence.mjs <out.json>')
    process.exit(2)
  }
  const evidence = collectEvidence()
  mkdirSync(dirname(resolve(out)), { recursive: true })
  writeFileSync(out, JSON.stringify(evidence, null, 2) + '\n')
  console.log(JSON.stringify({ allRejected: evidence.allRejected, cases: evidence.cases.length }))
}

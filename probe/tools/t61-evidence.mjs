// V5.2-G3.6.6 T6.1: evidence generator for the builder-scope fix.
//
// Runs the cross-build experiment in a throw-away Git repository and records the
// outcome as JSON. It never touches the development repository's branch and
// never writes outside the system temp directory except for the --out file.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { buildRelease } from './t6-release.js'
import { inspectRelease } from '../v6-release.js'

export const REAL_REPO = resolve(import.meta.dirname, '..', '..')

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

function commit(root, message) {
  run(['git', '-C', root, 'add', '-A'])
  const out = run(['git', '-C', root, 'commit', '-q', '-m', message])
  if (out.code !== 0) throw new Error(`git commit failed: ${out.stderr}`)
  return String(run(['git', '-C', root, 'rev-parse', 'HEAD']).stdout).trim()
}

const identityFile = (tracked) => `export const TRACKED_FILES = Object.freeze([\n${tracked.map((n) => `  '${n}',`).join('\n')}\n])\n`

function tempRepo() {
  const root = mkdtempSync(join(tmpdir(), 't61-evidence-'))
  run(['git', 'init', '-q', '-b', 'main', root])
  run(['git', '-C', root, 'config', 'user.name', 'T61'])
  run(['git', '-C', root, 'config', 'user.email', 't61@example.invalid'])
  return root
}

function buildTo(root, sha) {
  const outDir = join(mkdtempSync(join(tmpdir(), 't61-ev-')), 'release')
  const { manifest } = buildRelease({ repo: root, commit: sha, outDir, run })
  return { outDir, manifest, manifestText: readFileSync(join(outDir, 'release-manifest.json'), 'utf8') }
}

export function collectEvidence({ realRepo = REAL_REPO } = {}) {
  const root = tempRepo()
  write(root, 'probe/release-files.json', JSON.stringify({ files: ['a.js', 'shared.js'] }))
  write(root, 'probe/build-identity.js', identityFile(['a.js', 'shared.js']))
  write(root, 'probe/a.js', 'export const a = 1\n')
  write(root, 'probe/shared.js', 'export const s = 1\n')
  const a = commit(root, 'A')
  run(['git', '-C', root, 'branch', 'a'])

  write(root, 'probe/release-files.json', JSON.stringify({ files: ['b.js', 'shared.js'] }))
  write(root, 'probe/build-identity.js', identityFile(['b.js', 'shared.js']))
  write(root, 'probe/b.js', 'export const b = 1\n')
  write(root, 'probe/shared.js', 'export const s = 2\n')
  const b = commit(root, 'B')
  run(['git', '-C', root, 'branch', 'b'])

  run(['git', '-C', root, 'checkout', '-q', 'a'])
  const bFromA = buildTo(root, b)
  run(['git', '-C', root, 'checkout', '-q', 'b'])
  const bFromB = buildTo(root, b)
  const aFromB = buildTo(root, a)
  run(['git', '-C', root, 'checkout', '-q', 'a'])
  const aFromA = buildTo(root, a)

  const unsafe = []
  for (const name of ['../outside.js', 'a/../../outside.js', '/abs.js', 'C:/x.js', 'a//b.js', 'a/./b.js']) {
    const repo = tempRepo()
    write(repo, 'probe/release-files.json', JSON.stringify({ files: [name, 'a.js'] }))
    write(repo, 'probe/build-identity.js', identityFile(['a.js']))
    write(repo, 'probe/a.js', 'x\n')
    const sha = commit(repo, 'unsafe')
    const base = mkdtempSync(join(tmpdir(), 't61-sentinel-'))
    writeFileSync(join(base, 'outside.js'), 'sentinel')
    const outDir = join(base, 'release')
    let code = null
    let created = false
    try {
      buildRelease({ repo, commit: sha, outDir, run })
      created = true
    } catch (error) {
      code = error.code ?? 'unknown'
    }
    unsafe.push({
      name,
      rejectedWith: code,
      outDirCreated: created,
      sentinelIntact: readFileSync(join(base, 'outside.js'), 'utf8') === 'sentinel',
    })
  }

  const headSha = String(run(['git', '-C', realRepo, 'rev-parse', 'HEAD']).stdout).trim()
  const head = buildTo(realRepo, headSha)

  return {
    schema: 1,
    generatedAt: new Date().toISOString(),
    git: {
      baseBranch: String(run(['git', '-C', realRepo, 'rev-parse', '--abbrev-ref', 'HEAD']).stdout).trim(),
      baseCommit: headSha,
    },
    crossBuild: {
      commitA: a,
      commitB: b,
      bFromA: { sourceCommit: bFromA.manifest.sourceCommit, digest: bFromA.manifest.digest, files: Object.keys(bFromA.manifest.files).sort() },
      bFromB: { sourceCommit: bFromB.manifest.sourceCommit, digest: bFromB.manifest.digest, files: Object.keys(bFromB.manifest.files).sort() },
      aFromB: { sourceCommit: aFromB.manifest.sourceCommit, digest: aFromB.manifest.digest, files: Object.keys(aFromB.manifest.files).sort() },
      aFromA: { sourceCommit: aFromA.manifest.sourceCommit, digest: aFromA.manifest.digest, files: Object.keys(aFromA.manifest.files).sort() },
      bFromAEqualsBFromB: bFromA.manifestText === bFromB.manifestText,
      aFromBEqualsAFromA: aFromB.manifestText === aFromA.manifestText,
      aExcludedFromBuildB: !('a.js' in bFromB.manifest.files),
      bExcludedFromBuildA: !('b.js' in aFromA.manifest.files),
    },
    unsafePaths: unsafe,
    headBuild: {
      sourceCommit: head.manifest.sourceCommit,
      digest: head.manifest.digest,
      files: Object.keys(head.manifest.files).length,
      verified: inspectRelease({ root: head.outDir }).ok,
    },
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const out = process.argv[2]
  if (!out) {
    console.error('usage: node tools/t61-evidence.mjs <out.json>')
    process.exit(2)
  }
  const evidence = collectEvidence()
  mkdirSync(dirname(resolve(out)), { recursive: true })
  writeFileSync(out, JSON.stringify(evidence, null, 2) + '\n')
  console.log(JSON.stringify({
    crossBuildOk: evidence.crossBuild.bFromAEqualsBFromB && evidence.crossBuild.aFromBEqualsAFromA,
    unsafeAllRejected: evidence.unsafePaths.every((item) => item.rejectedWith && !item.outDirCreated && item.sentinelIntact),
    headVerified: evidence.headBuild.verified,
  }))
}

// V5.2-G3.6.6 T6-B CLI: build / verify an immutable release directory.
//
//   node probe/tools/t6-release.mjs build --repo <path> --commit <sha|ref> --out <dir> [--readonly]
//   node probe/tools/t6-release.mjs verify --dir <dir>
//
// Exit codes: 0 ok, 1 unexpected error, 2 verification failed.
import { spawnSync } from 'node:child_process'
import { buildRelease, resolveCommit } from './t6-release.js'
import { inspectRelease } from '../v6-release.js'

function run(args) {
  const out = spawnSync(args[0], args.slice(1), { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 })
  return {
    code: out.status ?? 1,
    stdout: out.stdout ?? Buffer.alloc(0),
    stderr: String(out.stderr ?? ''),
  }
}

function arg(name, fallback = null) {
  const index = process.argv.indexOf(name)
  return index === -1 ? fallback : process.argv[index + 1]
}

const command = process.argv[2]
try {
  if (command === 'build') {
    const repo = arg('--repo')
    const out = arg('--out')
    const ref = arg('--commit', 'HEAD')
    if (!repo || !out) throw new Error('build requires --repo and --out')
    const commit = resolveCommit({ repo, ref, run })
    const result = buildRelease({ repo, commit, outDir: out, run, readOnly: process.argv.includes('--readonly') })
    const verified = inspectRelease({ root: out })
    console.log(JSON.stringify({ ok: verified.ok, commit, digest: result.manifest.digest, files: result.files, reason: verified.reason }, null, 2))
    process.exit(verified.ok ? 0 : 2)
  } else if (command === 'verify') {
    const dir = arg('--dir')
    if (!dir) throw new Error('verify requires --dir')
    const verified = inspectRelease({ root: dir })
    console.log(JSON.stringify({
      ok: verified.ok,
      reason: verified.reason,
      sourceCommit: verified.sourceCommit,
      digest: verified.digest,
      files: Object.keys(verified.files).length,
      mismatch: verified.mismatch,
      extras: verified.extras,
      links: verified.links,
    }, null, 2))
    process.exit(verified.ok ? 0 : 2)
  } else {
    console.error('usage: t6-release.mjs build|verify ...')
    process.exit(1)
  }
} catch (error) {
  console.error(`T6_RELEASE_ERROR: ${error?.message ?? error}`)
  process.exit(1)
}

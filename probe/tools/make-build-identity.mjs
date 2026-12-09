// Generates probe/build-identity.json from a clean worktree.
//
// Flow (see docs/probe/BUILD-IDENTITY.md):
//   1. commit the code you want to deploy;
//   2. run `node probe/tools/make-build-identity.mjs` (refuses a dirty tree);
//   3. commit the manifest on its own;
//   4. deploy that tree (link install, copy install, or package).
//
// `--check` verifies the existing manifest against the files on disk without
// writing anything (exit 0 = match, 1 = mismatch or missing), which is what the
// deployment step should run before declaring a Host "on this commit".
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MANIFEST_NAME, TRACKED_FILES, assertClean, buildManifest, inspectBuildIdentity, sha256 } from '../build-identity.js'

const probeRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const repoRoot = resolve(probeRoot, '..')

function git(args) {
  return execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' }).trim()
}

function main() {
  const check = process.argv.includes('--check')

  if (check) {
    const identity = inspectBuildIdentity({ root: probeRoot })
    if (identity.valid) {
      console.log(`identity ok: ${identity.sourceCommit} (${identity.generatedAt})`)
      return 0
    }
    console.error(`identity NOT ok: ${identity.reason}${identity.mismatch.length ? ` (${identity.mismatch.join(', ')})` : ''}`)
    return 1
  }

  try {
    assertClean(git(['status', '--porcelain']))
  } catch (error) {
    console.error(String(error.message))
    return 1
  }

  const sourceCommit = git(['rev-parse', 'HEAD'])
  const generatedAt = new Date().toISOString()
  const manifest = buildManifest({ root: probeRoot, sourceCommit, generatedAt })
  writeFileSync(join(probeRoot, MANIFEST_NAME), JSON.stringify(manifest, null, 2) + '\n')
  console.log(`wrote ${MANIFEST_NAME} for ${sourceCommit}`)
  for (const name of TRACKED_FILES) console.log(`  ${name} ${sha256(readFileSync(join(probeRoot, name)))}`)
  return 0
}

process.exitCode = main()

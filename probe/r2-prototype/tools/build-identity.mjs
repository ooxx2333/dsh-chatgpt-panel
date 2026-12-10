#!/usr/bin/env node
// Build a deterministic identity manifest for a git commit:
//   node tools/build-identity.mjs --repo <path> --commit <sha> [--prefix probe/r2-prototype] --out version.json
// File contents are read with `git show <commit>:<prefix>/<name>`, never from
// the working tree, so the identity depends only on the target commit.
import { writeFileSync } from 'node:fs'
import { buildIdentityFromCommit } from '../build-from-git.js'

function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`)
  return index === -1 ? fallback : process.argv[index + 1]
}

const repo = arg('repo')
const commit = arg('commit')
const prefix = arg('prefix', 'probe/r2-prototype')
const out = arg('out', 'version.json')

if (!repo || !commit) {
  console.error('usage: node tools/build-identity.mjs --repo <path> --commit <sha> [--prefix <dir>] --out <file>')
  process.exit(2)
}

const { manifest } = buildIdentityFromCommit({ repo, commit, prefix })
writeFileSync(out, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
console.log(JSON.stringify({ ok: true, out, sourceCommit: manifest.sourceCommit, digest: manifest.digest, files: Object.keys(manifest.files) }))

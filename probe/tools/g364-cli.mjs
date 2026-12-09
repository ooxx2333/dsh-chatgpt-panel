// V5.2-G3.6.4 CLI: build / verify / backup / verify-backup / restore / identity.
// Every command is local and touches only the paths it is given; the CLI never
// points at the real deployment directory unless a caller asks it to.
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildRelease, verifyRelease, readManifest } from './g364-release.js'
import { buildBackupManifest, copyBackup, verifyBackup, restoreBackup } from './g364-backup.js'
import { evaluateHostIdentity } from './g364-identity.js'

const here = dirname(fileURLToPath(import.meta.url))
const repoDefault = resolve(here, '..', '..')

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`)
  return i === -1 ? fallback : process.argv[i + 1]
}

function out(payload) {
  const text = `${JSON.stringify(payload, null, 2)}\n`
  const target = arg('out')
  if (target) writeFileSync(resolve(target), text)
  process.stdout.write(text)
}

const command = process.argv[2]

if (command === 'build') {
  const repo = resolve(arg('repo', repoDefault))
  const commit = arg('commit', 'HEAD')
  const dir = resolve(arg('dir', join(repo, '..', 'release-out')))
  const result = buildRelease({ repo, commit, outDir: dir })
  out({ ok: true, outDir: result.outDir, manifest: result.manifest })
} else if (command === 'verify') {
  out(verifyRelease({ dir: resolve(arg('dir', '')) }))
} else if (command === 'backup') {
  const root = resolve(arg('root', ''))
  const dir = resolve(arg('dir', ''))
  const manifest = buildBackupManifest({ root, kind: arg('kind', 'plugin-tree') })
  copyBackup({ root, outDir: dir, manifest })
  out(verifyBackup({ dir, manifest }))
} else if (command === 'verify-backup') {
  out(verifyBackup({ dir: resolve(arg('dir', '')) }))
} else if (command === 'restore') {
  const backupDir = resolve(arg('backup', ''))
  const toDir = resolve(arg('to', ''))
  const result = restoreBackup({ backupDir, toDir })
  const verify = verifyBackup({ dir: backupDir })
  out({ ok: result.ok && verify.ok, restore: result, sourceBackup: verify })
} else if (command === 'identity') {
  const status = JSON.parse(readFileSync(resolve(arg('status', '')), 'utf8'))
  const manifest = readManifest(resolve(arg('manifest', '')))
  out(evaluateHostIdentity({ status, manifest }))
} else {
  process.stderr.write('usage: build|verify|backup|verify-backup|restore|identity [--flags]\n')
  process.exitCode = 2
}

// V5.2-G3.6.4: backup manifest, verification and restore into an isolated dir.
//
// Backup object model: a manifest lists every file under one root with its
// size and SHA256 plus an aggregate digest. `verify` recomputes and reports
// FILE_ADDED / FILE_MISSING / FILE_MODIFIED; `restore` writes into a *target*
// directory (never the source) and verifies each written file again.
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { sha256, digestEntries } from './g364-release.js'

export const BACKUP_MANIFEST = 'backup-manifest.json'
export const BACKUP_SCHEMA = 'g364-backup/1'

function walk(root, base = root, acc = []) {
  for (const name of readdirSync(base).sort()) {
    const abs = join(base, name)
    const st = statSync(abs)
    if (st.isDirectory()) walk(root, abs, acc)
    else if (st.isFile()) acc.push(relative(root, abs).split('\\').join('/'))
  }
  return acc
}

export function buildBackupManifest({ root, kind = 'plugin-tree', extra = {} }) {
  const entries = walk(root).map((file) => {
    const bytes = readFileSync(join(root, file))
    return { path: file, bytes: bytes.length, sha256: sha256(bytes) }
  })
  return {
    schema: BACKUP_SCHEMA,
    kind,
    ...extra,
    fileCount: entries.length,
    totalBytes: entries.reduce((sum, e) => sum + e.bytes, 0),
    digest: digestEntries(entries),
    files: entries,
  }
}

export function copyBackup({ root, outDir, manifest }) {
  const next = manifest || buildBackupManifest({ root })
  mkdirSync(outDir, { recursive: true })
  for (const entry of next.files) {
    const target = join(outDir, entry.path)
    mkdirSync(join(target, '..'), { recursive: true })
    writeFileSync(target, readFileSync(join(root, entry.path)))
  }
  writeFileSync(join(outDir, BACKUP_MANIFEST), `${JSON.stringify(next, null, 2)}\n`)
  return next
}

export function verifyBackup({ dir, manifest }) {
  const expected = manifest || JSON.parse(readFileSync(join(dir, BACKUP_MANIFEST), 'utf8'))
  const reasons = []
  const present = new Set()
  const actual = []
  for (const file of walk(dir)) {
    if (file === BACKUP_MANIFEST) continue
    present.add(file)
    const bytes = readFileSync(join(dir, file))
    actual.push({ path: file, bytes: bytes.length, sha256: sha256(bytes) })
  }
  const byPath = new Map(expected.files.map((f) => [f.path, f]))
  for (const entry of expected.files) {
    if (!present.has(entry.path)) reasons.push({ code: 'FILE_MISSING', path: entry.path })
    else {
      const found = actual.find((a) => a.path === entry.path)
      if (found.sha256 !== entry.sha256) reasons.push({ code: 'FILE_MODIFIED', path: entry.path })
    }
  }
  for (const file of present) if (!byPath.has(file)) reasons.push({ code: 'FILE_ADDED', path: file })
  const digest = digestEntries(actual)
  if (digest !== expected.digest) reasons.push({ code: 'DIGEST_MISMATCH' })
  return { ok: reasons.length === 0, reasons, fileCount: actual.length, digest }
}

/** Restore into `toDir` and verify every restored file; never touches the source. */
export function restoreBackup({ backupDir, toDir, manifest }) {
  const expected = manifest || JSON.parse(readFileSync(join(backupDir, BACKUP_MANIFEST), 'utf8'))
  const problems = []
  for (const entry of expected.files) {
    const source = join(backupDir, entry.path)
    const target = join(toDir, entry.path)
    try {
      const bytes = readFileSync(source)
      if (sha256(bytes) !== entry.sha256) {
        problems.push({ code: 'BACKUP_FILE_CORRUPT', path: entry.path })
        continue
      }
      mkdirSync(join(target, '..'), { recursive: true })
      writeFileSync(target, bytes)
      const written = readFileSync(target)
      if (sha256(written) !== entry.sha256) problems.push({ code: 'RESTORE_HASH_MISMATCH', path: entry.path })
    } catch {
      problems.push({ code: 'RESTORE_FAILED', path: entry.path })
    }
  }
  return { ok: problems.length === 0, restored: expected.files.length, problems }
}

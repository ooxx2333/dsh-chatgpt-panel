// V5.2-G3.6.4.1: hardened backup / restore.
//
// Threat model for restore: the backup directory is data, not code. A manifest
// path like `../outside.txt`, `C:\Windows\x`, `//server/share/x` or `a\..\b`
// must be rejected *before* the first byte is written, and a symlinked parent
// inside the target must not be able to redirect the write outside the root.
//
// Restore also verifies the finished target directory against the manifest:
// count, total bytes, per-file SHA256 and aggregate digest, and fails on extra,
// missing or modified files.
import { lstatSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { digestEntries, sha256 } from './g364-release.js'

export const BACKUP_MANIFEST = 'backup-manifest.json'
export const BACKUP_SCHEMA = 'g364-backup/1'

const SHA256_RE = /^[0-9a-f]{64}$/
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i

function walk(root, base = root, acc = []) {
  for (const name of readdirSync(base).sort()) {
    const abs = join(base, name)
    const st = lstatSync(abs)
    if (st.isSymbolicLink()) throw new Error("refusing to back up a symlink: " + relative(root, abs))
    if (st.isDirectory()) walk(root, abs, acc)
    else if (st.isFile()) acc.push(relative(root, abs).split('\\').join('/'))
  }
  return acc
}

/**
 * Validate one manifest-relative path and add a problem for every violation.
 * Accepted form is a forward-slash relative path with no `.`/`..` segments,
 * no backslashes, no drive/UNC prefix, no reserved device names.
 */
export function checkRelativePath(path, seen = new Set()) {
  const problems = []
  const add = (code, detail) => problems.push({ code, path: String(path), detail })
  if (typeof path !== 'string') {
    add('PATH_NOT_STRING')
    return problems
  }
  if (path.length === 0) {
    add('EMPTY_PATH')
    return problems
  }
  if (path.includes('\0')) add('PATH_NUL')
  if (path.includes('\\')) add('PATH_BACKSLASH')
  if (/^[A-Za-z]:/.test(path)) add('PATH_DRIVE')
  if (path.startsWith('//')) add('PATH_UNC')
  if (path.startsWith('/')) add('PATH_ABSOLUTE')
  const segments = path.split('/')
  if (segments.some((s) => s === '' || s === '.' || s === '..')) add('PATH_TRAVERSAL')
  if (segments.some((s) => RESERVED.test(s))) add('PATH_RESERVED')
  if (segments.some((s) => /[ .]$/.test(s))) add('PATH_AMBIGUOUS')
  if (seen.has(path)) add('PATH_DUPLICATE')
  return problems
}

export function validateBackupManifest(manifest) {
  const problems = []
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return { ok: false, problems: [{ code: 'MANIFEST_INVALID' }] }
  }
  if (manifest.schema !== BACKUP_SCHEMA) problems.push({ code: 'MANIFEST_SCHEMA' })
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    problems.push({ code: 'MANIFEST_FILES' })
    return { ok: false, problems }
  }
  if (!Number.isInteger(manifest.fileCount) || manifest.fileCount !== manifest.files.length) {
    problems.push({ code: 'FILE_COUNT_MISMATCH' })
  }
  if (!Number.isInteger(manifest.totalBytes) || manifest.totalBytes < 0) problems.push({ code: 'TOTAL_BYTES_INVALID' })
  if (typeof manifest.digest !== 'string' || !SHA256_RE.test(manifest.digest)) problems.push({ code: 'DIGEST_FORMAT' })
  const seen = new Set()
  let sum = 0
  for (const entry of manifest.files) {
    if (!entry || typeof entry !== 'object') {
      problems.push({ code: 'ENTRY_INVALID' })
      continue
    }
    problems.push(...checkRelativePath(entry.path, seen))
    if (typeof entry.path === 'string') seen.add(entry.path)
    if (!Number.isInteger(entry.bytes) || entry.bytes < 0) problems.push({ code: 'BYTES_INVALID', path: entry.path })
    else sum += entry.bytes
    if (typeof entry.sha256 !== 'string' || !SHA256_RE.test(entry.sha256)) {
      problems.push({ code: 'SHA_FORMAT', path: entry.path })
    }
  }
  if (Number.isInteger(manifest.totalBytes) && manifest.totalBytes !== sum) problems.push({ code: 'TOTAL_BYTES_MISMATCH' })
  // The manifest must be internally consistent before it is trusted.
  if (problems.length === 0 && manifest.digest !== digestEntries(manifest.files)) {
    problems.push({ code: 'DIGEST_MISMATCH' })
  }
  return { ok: problems.length === 0, problems }
}

function isInside(root, target) {
  const rel = relative(root, target)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

/** Reject any existing ancestor (or the file itself) that is not a plain directory/file. */
function checkTargetAncestors(root, filePath) {
  const segments = filePath.split('/')
  let current = root
  for (let i = 0; i < segments.length - 1; i += 1) {
    current = join(current, segments[i])
    let st
    try {
      st = lstatSync(current)
    } catch {
      return null
    }
    if (st.isSymbolicLink()) return { code: 'TARGET_SYMLINK', path: filePath }
    if (!st.isDirectory()) return { code: 'TARGET_NOT_A_DIRECTORY', path: filePath }
  }
  return null
}

function scanTarget(root) {
  const entries = []
  const walkDir = (base) => {
    for (const name of readdirSync(base).sort()) {
      const abs = join(base, name)
      const st = lstatSync(abs)
      if (st.isSymbolicLink()) {
        entries.push({ path: relative(root, abs).split('\\').join('/'), symlink: true })
      } else if (st.isDirectory()) walkDir(abs)
      else if (st.isFile()) {
        const bytes = readFileSync(abs)
        entries.push({ path: relative(root, abs).split('\\').join('/'), bytes: bytes.length, sha256: sha256(bytes) })
      } else {
        entries.push({ path: relative(root, abs).split('\\').join('/'), unsupported: true })
      }
    }
  }
  walkDir(root)
  return entries
}

export function buildBackupManifest({ root, kind = 'plugin-tree', extra = {} }) {
  const files = walk(root)
  const entries = []
  for (const file of files) {
    const abs = join(root, file)
    const st = lstatSync(abs)
    if (st.isSymbolicLink()) throw new Error(`refusing to back up a symlink: ${file}`)
    if (!st.isFile()) throw new Error(`refusing to back up a non-regular file: ${file}`)
    const bytes = readFileSync(abs)
    entries.push({ path: file, bytes: bytes.length, sha256: sha256(bytes) })
  }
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
  const validation = validateBackupManifest(next)
  if (!validation.ok) throw new Error(`invalid backup manifest: ${validation.problems[0].code}`)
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
  const validation = validateBackupManifest(expected)
  if (!validation.ok) return { ok: false, reasons: validation.problems, fileCount: 0, digest: null }
  const actual = scanTarget(dir).filter((e) => e.path !== BACKUP_MANIFEST)
  const reasons = []
  const present = new Set(actual.map((e) => e.path))
  const byPath = new Map(expected.files.map((f) => [f.path, f]))
  for (const entry of expected.files) {
    if (!present.has(entry.path)) reasons.push({ code: 'FILE_MISSING', path: entry.path })
  }
  for (const found of actual) {
    const entry = byPath.get(found.path)
    if (!entry) reasons.push({ code: 'FILE_ADDED', path: found.path })
    else if (found.symlink || found.unsupported) reasons.push({ code: 'FILE_TYPE_UNSUPPORTED', path: found.path })
    else if (found.sha256 !== entry.sha256 || found.bytes !== entry.bytes) {
      reasons.push({ code: 'FILE_MODIFIED', path: found.path })
    }
  }
  const digest = digestEntries(actual.filter((e) => !e.symlink && !e.unsupported))
  if (digest !== expected.digest) reasons.push({ code: 'DIGEST_MISMATCH' })
  return { ok: reasons.length === 0, reasons, fileCount: actual.length, digest }
}

/**
 * Restore into a *new or empty* target, then verify the whole target.
 * The manifest is fully validated (paths + digest) before the first write.
 */
/** Classify the restore root with lstat: link / directory / other / missing / unknown. */
function classifyTargetRoot(root) {
  try {
    const st = lstatSync(root)
    if (st.isSymbolicLink()) return 'link'
    if (st.isDirectory()) return 'directory'
    return 'other'
  } catch (error) {
    if (error.code === 'ENOENT') return 'missing'
    return 'unknown'
  }
}

/**
 * Restore into a *new or empty* target, then verify the whole target.
 * The manifest is fully validated (paths + digest) and every backup file is
 * read and hashed before the first write, so a corrupt source can never leave a
 * half-restored target. The write phase itself is not atomic (no rename of a
 * whole tree), so a crash mid-write still leaves partial files.
 */
export function restoreBackup({ backupDir, toDir, manifest }) {
  let expected = manifest
  if (!expected) {
    try {
      expected = JSON.parse(readFileSync(join(backupDir, BACKUP_MANIFEST), 'utf8'))
    } catch {
      return { ok: false, restored: 0, problems: [{ code: 'BACKUP_MANIFEST_UNREADABLE' }], verification: null }
    }
  }
  const validation = validateBackupManifest(expected)
  if (!validation.ok) {
    return { ok: false, restored: 0, problems: validation.problems, verification: null }
  }

  const root = resolve(toDir)
  const rootKind = classifyTargetRoot(root)
  if (rootKind === 'link') {
    return { ok: false, restored: 0, problems: [{ code: 'TARGET_ROOT_SYMLINK', path: root }], verification: null }
  }
  if (rootKind === 'other') {
    return { ok: false, restored: 0, problems: [{ code: 'TARGET_ROOT_NOT_DIRECTORY', path: root }], verification: null }
  }
  if (rootKind === 'unknown') {
    return { ok: false, restored: 0, problems: [{ code: 'TARGET_ROOT_UNVERIFIABLE', path: root }], verification: null }
  }
  if (rootKind === 'missing') {
    mkdirSync(root, { recursive: true })
    if (classifyTargetRoot(root) !== 'directory') {
      return { ok: false, restored: 0, problems: [{ code: 'TARGET_ROOT_UNVERIFIABLE', path: root }], verification: null }
    }
  } else if (readdirSync(root).length > 0) {
    return { ok: false, restored: 0, problems: [{ code: 'TARGET_NOT_EMPTY' }], verification: null }
  }

  // Plan every write before touching the disk: path boundary + target ancestors.
  const problems = []
  const plans = []
  for (const entry of expected.files) {
    const target = resolve(root, entry.path)
    if (!isInside(root, target)) {
      problems.push({ code: 'TARGET_OUTSIDE_ROOT', path: entry.path })
      continue
    }
    const ancestor = checkTargetAncestors(root, entry.path)
    if (ancestor) {
      problems.push(ancestor)
      continue
    }
    plans.push({ entry, target })
  }
  if (problems.length > 0) return { ok: false, restored: 0, problems, verification: null }

  // Read and verify EVERY backup file before the first write.
  const buffers = new Map()
  for (const { entry } of plans) {
    const source = join(backupDir, entry.path)
    let st
    try {
      st = lstatSync(source)
    } catch {
      problems.push({ code: 'BACKUP_FILE_MISSING', path: entry.path })
      continue
    }
    if (st.isSymbolicLink()) {
      problems.push({ code: 'BACKUP_SYMLINK', path: entry.path })
      continue
    }
    if (!st.isFile()) {
      problems.push({ code: 'BACKUP_UNSUPPORTED_TYPE', path: entry.path })
      continue
    }
    const bytes = readFileSync(source)
    if (bytes.length !== entry.bytes) {
      problems.push({ code: 'BACKUP_SIZE_MISMATCH', path: entry.path })
      continue
    }
    if (sha256(bytes) !== entry.sha256) {
      problems.push({ code: 'BACKUP_FILE_CORRUPT', path: entry.path })
      continue
    }
    buffers.set(entry.path, bytes)
  }
  if (problems.length > 0) return { ok: false, restored: 0, problems, verification: null }

  for (const { entry, target } of plans) {
    const bytes = buffers.get(entry.path)
    mkdirSync(join(target, '..'), { recursive: true })
    writeFileSync(target, bytes)
    const written = lstatSync(target)
    if (!written.isFile() || sha256(readFileSync(target)) !== entry.sha256) {
      return { ok: false, restored: 0, problems: [{ code: 'RESTORE_HASH_MISMATCH', path: entry.path }], verification: null }
    }
  }

  const actual = scanTarget(root)
  const verification = { fileCount: actual.length, totalBytes: 0, digest: digestEntries(actual), reasons: [] }
  const byPath = new Map(expected.files.map((f) => [f.path, f]))
  for (const found of actual) {
    const entry = byPath.get(found.path)
    if (!entry) {
      verification.reasons.push({ code: 'TARGET_FILE_EXTRA', path: found.path })
      continue
    }
    if (found.symlink) verification.reasons.push({ code: 'TARGET_SYMLINK', path: found.path })
    else if (found.unsupported) verification.reasons.push({ code: 'TARGET_UNSUPPORTED_TYPE', path: found.path })
    else {
      verification.totalBytes += found.bytes
      if (found.sha256 !== entry.sha256) verification.reasons.push({ code: 'TARGET_FILE_MODIFIED', path: found.path })
    }
  }
  for (const entry of expected.files) if (!actual.some((a) => a.path === entry.path)) {
    verification.reasons.push({ code: 'TARGET_FILE_MISSING', path: entry.path })
  }
  if (verification.fileCount !== expected.fileCount) verification.reasons.push({ code: 'TARGET_COUNT_MISMATCH' })
  if (verification.totalBytes !== expected.totalBytes) verification.reasons.push({ code: 'TARGET_TOTAL_BYTES_MISMATCH' })
  if (verification.digest !== expected.digest) verification.reasons.push({ code: 'TARGET_DIGEST_MISMATCH' })

  const ok = verification.reasons.length === 0
  return { ok, restored: ok ? plans.length : 0, problems: ok ? [] : verification.reasons, verification }
}


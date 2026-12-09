// V5.2-G3.6.3: pure helpers for the pre-deployment backup manifest.
//
// The manifest is the only thing the backup step is allowed to trust: it lists
// every object that must be restorable (plugin tree, junction link, profile
// wiring, state files, logs) with path/size/sha256, and comparison must detect
// additions, removals and modifications in both directions.
//
// No I/O here on purpose: the caller collects facts (read-only, from the live
// directory) and the tests exercise these functions in an isolated temp dir.
import { createHash } from 'node:crypto'

export const REQUIRED_BACKUP_OBJECTS = Object.freeze([
  'plugin-tree',
  'junction-link',
  'profile-config',
  'state-files',
  'runtime-logs',
])

const sha256Of = (text) => createHash('sha256').update(text).digest('hex')
const normalizePath = (path) => String(path).replace(/\\/g, '/')

export function buildManifest(entries) {
  const files = entries
    .map((entry) => ({
      path: normalizePath(entry.path),
      size: Number(entry.size),
      sha256: String(entry.sha256).toLowerCase(),
    }))
    .sort((left, right) => left.path.localeCompare(right.path))
  const body = files.map((file) => `${file.sha256}  ${String(file.size).padStart(10)}  ${file.path}`).join('\n')
  return {
    count: files.length,
    totalBytes: files.reduce((sum, file) => sum + file.size, 0),
    files,
    digest: sha256Of(body),
  }
}

// Missing = a required object id that the caller did not record at all.
export function coverage(recordedIds) {
  const present = new Set(recordedIds)
  const missing = REQUIRED_BACKUP_OBJECTS.filter((id) => !present.has(id))
  return { complete: missing.length === 0, missing }
}

export function compareManifests(expected, actual) {
  const index = (manifest) => new Map(manifest.files.map((file) => [file.path, file]))
  const expectedIndex = index(expected)
  const actualIndex = index(actual)
  const added = []
  const removed = []
  const changed = []
  for (const [path, file] of actualIndex) {
    const previous = expectedIndex.get(path)
    if (!previous) added.push(path)
    else if (previous.sha256 !== file.sha256 || previous.size !== file.size) changed.push(path)
  }
  for (const path of expectedIndex.keys()) {
    if (!actualIndex.has(path)) removed.push(path)
  }
  return {
    ok: added.length === 0 && removed.length === 0 && changed.length === 0,
    added: added.sort(),
    removed: removed.sort(),
    changed: changed.sort(),
    expectedCount: expectedIndex.size,
    actualCount: actualIndex.size,
  }
}

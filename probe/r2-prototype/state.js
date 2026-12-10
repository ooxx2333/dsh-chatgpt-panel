// R2 isolated state generation.
//
// The prototype must never read or inherit the legacy probe state (queue,
// channel lock, results, events). Isolation is enforced by construction:
//  - a generation has its own root directory, created by this module only;
//  - legacy path markers are rejected;
//  - generation roots must be disjoint from any legacy path the caller names.
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'

export const GENERATION_VERSION = 'r2-generation-1'

export const LEGACY_DIR_MARKERS = ['chatgpt-bridge-probe']
export const LEGACY_FILE_MARKERS = [
  'v51-queue.json',
  'v5-commands.ndjson',
  'v5-results.ndjson',
  'v5-events.ndjson',
  'v5-verdicts.ndjson',
  'v5-channel-lock.json',
  'result.json',
  'events.ndjson',
]

export class StateIsolationError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'StateIsolationError'
    this.code = code
  }
}

export function normalizeRoot(root) {
  if (typeof root !== 'string' || root.trim() === '') {
    throw new StateIsolationError('STATE_ROOT_INVALID', 'a state root path is required')
  }
  return resolve(root)
}

function comparable(path) {
  return resolve(path).toLowerCase().replace(/\\/g, '/')
}

export function assertNotLegacyRoot(root) {
  const normalized = normalizeRoot(root)
  const lower = comparable(normalized)
  for (const marker of LEGACY_DIR_MARKERS) {
    if (lower === marker || lower.includes(`/${marker}/`) || lower.endsWith(`/${marker}`)) {
      throw new StateIsolationError('STATE_ROOT_LEGACY', `refusing legacy state directory: ${normalized}`)
    }
  }
  for (const file of LEGACY_FILE_MARKERS) {
    if (existsSync(join(normalized, file))) {
      throw new StateIsolationError('STATE_LEGACY_FILE_PRESENT', `legacy state file inside generation root: ${file}`)
    }
  }
  return normalized
}

function realpathIfExists(path) {
  try {
    return realpathSync.native ? realpathSync.native(path) : realpathSync(path)
  } catch {
    return resolve(path)
  }
}

export function assertDisjoint(paths) {
  const real = paths.filter(Boolean).map((path) => realpathIfExists(path))
  for (let i = 0; i < real.length; i += 1) {
    for (let j = i + 1; j < real.length; j += 1) {
      const a = comparable(real[i])
      const b = comparable(real[j])
      if (a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)) {
        throw new StateIsolationError('STATE_PATH_OVERLAP', `state paths overlap: ${real[i]} <-> ${real[j]}`)
      }
    }
  }
  return real
}

export function createGeneration({ root, generationId, now = () => new Date().toISOString() }) {
  const normalized = assertNotLegacyRoot(root)
  mkdirSync(normalized, { recursive: true })
  const recordPath = join(normalized, 'generation.json')
  if (existsSync(recordPath)) {
    throw new StateIsolationError('STATE_GENERATION_EXISTS', `generation already initialized: ${normalized}`)
  }
  const record = Object.freeze({
    version: GENERATION_VERSION,
    generationId: generationId ?? `gen-${basename(normalized)}`,
    createdAt: now(),
    parent: null,
    legacyInherited: false,
  })
  writeFileSync(recordPath, `${JSON.stringify(record, null, 2)}\n`, 'utf8')
  return record
}

export function loadGeneration(root) {
  const normalized = assertNotLegacyRoot(root)
  const recordPath = join(normalized, 'generation.json')
  if (!existsSync(recordPath)) {
    throw new StateIsolationError('STATE_GENERATION_MISSING', `no generation record in ${normalized}`)
  }
  const record = JSON.parse(readFileSync(recordPath, 'utf8'))
  if (record.version !== GENERATION_VERSION) {
    throw new StateIsolationError('STATE_GENERATION_INVALID', `unsupported generation version: ${record.version}`)
  }
  if (record.legacyInherited !== false || record.parent !== null) {
    throw new StateIsolationError('STATE_GENERATION_INVALID', 'generation must not inherit legacy state')
  }
  return Object.freeze(record)
}

export function assertIsolated({ root, legacyPaths = [] }) {
  const normalized = assertNotLegacyRoot(root)
  loadGeneration(normalized)
  assertDisjoint([normalized, ...legacyPaths])
  return normalized
}

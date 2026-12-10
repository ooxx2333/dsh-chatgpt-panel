// V5.2-G3.6.6 T7.1-R5.2: durable requestId -> commandId mapping and result lookup.
//
// R5.1 kept two things in memory only:
//   * `r5Requests` (requestId -> commandId), so a Host restart answered 404 for
//     requests that were still in the persisted queue;
//   * `results` (the payloads pushed by the client), so `/v5/r5/result` lost
//     turnKey / assistantMessageId / correlation after the same restart.
//
// This module fixes both without a second result system:
//   * the mapping is persisted to `v5-r5-requests.json` with an atomic
//     write+rename, and is rebuilt from the `r5-enqueued` audit lines in
//     `v5-commands.ndjson` when the registry is missing, truncated or corrupt;
//   * results are read back from the existing `v5-results.ndjson` by exact
//     commandId match only — never "the latest result".
//
// Failure semantics: `record()` never leaves an in-memory mapping behind when
// the durable write fails, so the caller cannot be told "duplicate" for a
// request that would disappear on restart. The queue itself stays the single
// source of truth for command status; this store only answers "which command
// was that requestId" and "what did the client report for it".
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const REGISTRY_FILE = 'v5-r5-requests.json'
export const COMMANDS_FILE = 'v5-commands.ndjson'
export const RESULTS_FILE = 'v5-results.ndjson'

function sha256(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex')
}

function safeParse(text) {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

export function readJsonLines(text) {
  const entries = []
  if (!text) return entries
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.trim()) continue
    const value = safeParse(line)
    if (value) entries.push(value)
  }
  return entries
}

export function createR5Store({ dir, io = {} } = {}) {
  const readFile = io.readFile ?? readFileSync
  const writeFile = io.writeFile ?? writeFileSync
  const rename = io.rename ?? renameSync
  const mkdir = io.mkdir ?? mkdirSync
  const remove = io.remove ?? rmSync

  const registryPath = join(dir, REGISTRY_FILE)
  const commandsPath = join(dir, COMMANDS_FILE)
  const resultsPath = join(dir, RESULTS_FILE)
  const tempPath = registryPath + '.tmp'

  let requests = null
  let loadInfo = { registryError: null, registryEntries: 0, recovered: 0, recoveredFrom: [] }

  function readText(path) {
    try {
      return readFile(path, 'utf8')
    } catch {
      return null
    }
  }

  function readRegistryEntries() {
    const text = readText(registryPath)
    if (text === null) return { entries: {}, error: existsSync(registryPath) ? 'unreadable' : null }
    if (!text.trim()) return { entries: {}, error: 'empty' }
    const parsed = safeParse(text)
    if (!parsed || typeof parsed.requests !== 'object' || parsed.requests === null || Array.isArray(parsed.requests)) {
      return { entries: {}, error: 'invalid-json' }
    }
    return { entries: { ...parsed.requests }, error: null }
  }

  function recoverFromAudit(entries) {
    let recovered = 0
    for (const line of readJsonLines(readText(commandsPath) ?? '')) {
      if (line.event !== 'r5-enqueued') continue
      const requestId = line.requestId
      const command = line.command ?? {}
      const commandId = command.id ?? line.commandId
      if (!requestId || !commandId || entries[requestId]) continue
      const textSha256 = command.textSha256 ?? (typeof command.text === 'string' ? sha256(command.text) : null)
      entries[requestId] = {
        commandId,
        conversationId: command.conversationId ?? line.conversationId ?? null,
        textSha256,
        createdAt: command.createdAt ?? line.at ?? null,
        recoveredFrom: COMMANDS_FILE,
        recoveredAt: line.at ?? null,
      }
      recovered += 1
    }
    return recovered
  }

  function load() {
    if (requests) return loadInfo
    const { entries, error } = readRegistryEntries()
    const registryEntries = Object.keys(entries).length
    const recovered = recoverFromAudit(entries)
    requests = entries
    loadInfo = {
      registryError: error,
      registryEntries,
      recovered,
      recoveredFrom: recovered > 0 ? [COMMANDS_FILE] : [],
    }
    return loadInfo
  }

  function save() {
    try {
      mkdir(dir, { recursive: true })
      writeFile(tempPath, JSON.stringify({ updatedAt: new Date().toISOString(), requests }, null, 2) + '\n')
      rename(tempPath, registryPath)
      return { ok: true }
    } catch (error) {
      try {
        remove(tempPath, { force: true })
      } catch {}
      return { ok: false, error: String(error?.message ?? error) }
    }
  }

  return {
    load,

    get(requestId) {
      load()
      return requests[requestId] ?? null
    },

    entries() {
      load()
      return { ...requests }
    },

    // Persist first, keep in memory only on success. A failed write therefore
    // cannot make a later replay look like a duplicate that will vanish.
    record(requestId, entry) {
      load()
      requests[requestId] = entry
      const saved = save()
      if (!saved.ok) delete requests[requestId]
      return saved
    },

    // Exact commandId match only; the last well-formed line wins because the
    // client may report the same terminal state more than once (idempotent
    // replay) and the later copy is the more complete one.
    resultFor(commandId) {
      if (!commandId) return null
      let found = null
      let malformed = 0
      const text = readText(resultsPath)
      if (text === null) return null
      for (const line of String(text).split(/\r?\n/)) {
        if (!line.trim()) continue
        const value = safeParse(line)
        if (!value) {
          malformed += 1
          continue
        }
        if (value.commandId === commandId) found = value
      }
      return found
    },

    resultSummary(commandId) {
      const entry = this.resultFor(commandId)
      if (!entry) return { available: false, entry: null, summary: null }
      return {
        available: true,
        entry,
        summary: {
          turnKey: entry.turnKey ?? null,
          assistantMessageId: entry.assistantMessageId ?? null,
          correlation: entry.correlation ?? null,
          basis: entry.basis ?? null,
          status: entry.status ?? null,
          duplicate: entry.duplicate ?? null,
          at: entry.receivedAt ?? null,
        },
      }
    },

    stats() {
      load()
      return { ...loadInfo, entries: Object.keys(requests).length }
    },
  }
}

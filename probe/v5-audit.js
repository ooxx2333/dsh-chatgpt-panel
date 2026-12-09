// V5.2-C: bounded, sanitising refusal audit.
//
// Every refusal that an unauthenticated caller can trigger funnels through one
// small object:
//   * the raw commandId / clientId / epoch never reach the log — only a shape
//     verdict and a short sha256 fingerprint of values that passed the shape
//     check;
//   * at most `maxPerWindow` entries are written per fixed window; the rest are
//     counted, not persisted;
//   * memory is O(window history), never O(distinct commandIds);
//   * no state is persisted, so a Host restart starts a fresh — still bounded —
//     window instead of inheriting a disabled limiter.
//
// Counters (V5.2-G3.3 / D5):
//   total       process-lifetime refusals seen by this Host;
//   written     records persisted in the *current* window;
//   suppressed  refusals dropped by the per-window cap in the current window;
//   failed      append or clock failures in the current window.
// Within one window `written + suppressed + failed` equals that window's
// refusals; `total` is process-wide and is NOT that sum. `history` keeps only
// the last 20 archived windows, so it cannot reconstruct `total`.
import { createHash } from 'node:crypto'
import { statSync, truncateSync } from 'node:fs'

export const AUDIT_WINDOW_MS = 60_000
export const AUDIT_MAX_PER_WINDOW = 30
export const AUDIT_WINDOW_HISTORY = 20
export const COMMAND_ID_MAX_LENGTH = 64
const COMMAND_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/
const CODE_RE = /^[A-Z][A-Z0-9_]{0,39}$/
const EVENT_RE = /^[a-z][a-z0-9-]{0,39}$/
const IDENTITY_MAX_LENGTH = 64
const LOG_FILE = 'v5-commands.ndjson'

// Only finite numbers are usable timestamps. NaN/±Infinity/Date-invalid all
// collapse to null and are treated as "clock is broken" by every caller below.
export function finiteOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

export function isoOrNull(value) {
  const ms = finiteOrNull(value)
  return ms === null ? null : new Date(ms).toISOString()
}

export function fingerprint(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex').slice(0, 12)
}

// Shape verdict for an untrusted commandId. Only a bounded, well-formed value
// is ever fingerprinted; everything else is reduced to a verdict.
export function safeCommandId(value) {
  if (value === undefined || value === null) return { present: false, format: 'absent', hash: null }
  if (typeof value !== 'string') return { present: true, format: 'invalid', hash: null }
  if (value.length > COMMAND_ID_MAX_LENGTH || !COMMAND_ID_RE.test(value)) return { present: true, format: 'invalid', hash: null }
  return { present: true, format: 'valid', hash: fingerprint(value) }
}

function defaultSizeOf(file) {
  try {
    return statSync(file).size
  } catch (error) {
    // Absent file: nothing existed, so there is no size to restore. Returning
    // null (rather than 0) keeps the rollback path from creating the file.
    if (error?.code === 'ENOENT') return null
    throw error
  }
}

function defaultTruncateTo(file, size) {
  truncateSync(file, size)
}

export function createRefusalAudit({
  append,
  now = Date.now,
  windowMs = AUDIT_WINDOW_MS,
  maxPerWindow = AUDIT_MAX_PER_WINDOW,
  historyLimit = AUDIT_WINDOW_HISTORY,
  sizeOf = defaultSizeOf,
  truncateTo = defaultTruncateTo,
} = {}) {
  if (typeof append !== 'function') throw new Error('createRefusalAudit requires append')

  // D4: a broken clock at construction must not leave windowStart = NaN and
  // poison every later stats()/refuse() conversion. null means "no usable
  // window yet"; the first finite tick re-establishes it.
  let windowStart = finiteOrNull(now())
  let written = 0
  let suppressed = 0
  let failed = 0
  let total = 0
  let lastSuppressedAt = null
  const history = []

  function rotate(at) {
    if (windowStart === null) {
      // Clock recovery (or first usable tick after a bad constructor clock).
      // The window restarts here; counters accumulated while the clock was
      // broken stay in the current window so the per-window relation holds.
      windowStart = at
      return
    }
    if (at - windowStart < windowMs) return
    history.push({ windowStart: isoOrNull(windowStart), written, suppressed, failed })
    if (history.length > historyLimit) history.splice(0, history.length - historyLimit)
    windowStart = at
    written = 0
    suppressed = 0
    failed = 0
  }

  // Records one refusal. Never throws: a storage or clock failure is counted
  // and reported in the return value so the refusal keeps its own HTTP status.
  //
  // V5.2-G3.1: `written` moves only after a successful append.
  // V5.2-G3.3/D3: the pre-append size is recorded and a failed append is rolled
  // back with truncate, so a partial line cannot glue onto the next record.
  function refuse({ event = 'result-refused', code = null, commandId, hasClientId = false, hasEpoch = false, clientId = null, epoch = null } = {}) {
    const at = finiteOrNull(now())
    total += 1
    if (at === null) {
      // D4 fail-closed: no write, no rotation, no window advance; the request is
      // still counted, so a broken clock can neither silence nor uncap the log.
      failed += 1
      return { written: false, suppressed: false, failed: true, reason: 'clock-invalid' }
    }
    rotate(at)
    if (written >= maxPerWindow) {
      suppressed += 1
      lastSuppressedAt = at
      return { written: false, suppressed: true, failed: false, reason: 'window-full' }
    }
    const id = safeCommandId(commandId)
    const entry = {
      at: isoOrNull(at),
      event: typeof event === 'string' && EVENT_RE.test(event) ? event : 'refused',
      authorized: false,
      code: typeof code === 'string' && CODE_RE.test(code) ? code : null,
      commandIdPresent: id.present,
      commandIdFormat: id.format,
      hasClientId: Boolean(hasClientId),
      hasEpoch: Boolean(hasEpoch),
    }
    if (id.hash) entry.commandIdHash = id.hash
    if (typeof clientId === 'string' && clientId.length <= IDENTITY_MAX_LENGTH) entry.clientIdHash = fingerprint(clientId)
    if (typeof epoch === 'string' && epoch.length <= IDENTITY_MAX_LENGTH) entry.epochHash = fingerprint(epoch)

    let sizeBefore = null
    try {
      sizeBefore = sizeOf(LOG_FILE)
    } catch {
      // Stat failure is not fatal: append still runs, rollback simply cannot be
      // attempted. The failure is reported in the return value below.
      sizeBefore = null
    }
    if (sizeBefore !== null && !Number.isFinite(sizeBefore)) sizeBefore = null

    try {
      append(LOG_FILE, entry)
    } catch (error) {
      failed += 1
      // Roll back to the pre-append size. When the file did not exist before
      // (sizeBefore === null) rolling back to 0 is still attempted because a
      // partially written append may have created it; ENOENT means there is
      // nothing left to undo.
      const target = sizeBefore === null ? 0 : sizeBefore
      let rollback = 'not-attempted'
      try {
        truncateTo(LOG_FILE, target)
        rollback = 'ok'
      } catch (rollbackError) {
        rollback = rollbackError?.code === 'ENOENT' ? 'ok' : 'failed'
      }
      return {
        written: false,
        suppressed: false,
        failed: true,
        reason: 'append-failed',
        rollback,
        error: String(error?.message ?? error),
      }
    }
    written += 1
    return { written: true, suppressed: false, failed: false }
  }

  // Bounded snapshot. Fixed size regardless of how many refusals arrived:
  // `history` keeps only the `historyLimit` (20) most recent windows, so it is
  // NOT a complete ledger of `total` and cannot be used to reconstruct it.
  function stats() {
    const nowMs = finiteOrNull(now())
    const elapsed = windowStart === null || nowMs === null ? 0 : Math.max(0, nowMs - windowStart)
    return {
      windowMs,
      maxPerWindow,
      windowStart: isoOrNull(windowStart),
      windowElapsedMs: elapsed,
      clockValid: windowStart !== null,
      total,
      written,
      suppressed,
      failed,
      failedInCurrentWindow: failed,
      droppedInCurrentWindow: suppressed,
      lastSuppressedAt: isoOrNull(lastSuppressedAt),
      historyLimit,
      retainedWindows: history.length,
      history: history.map((item) => ({ ...item })),
      persisted: false,
    }
  }

  return { refuse, stats }
}

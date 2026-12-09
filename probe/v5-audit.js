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
import { createHash } from 'node:crypto'

export const AUDIT_WINDOW_MS = 60_000
export const AUDIT_MAX_PER_WINDOW = 30
export const AUDIT_WINDOW_HISTORY = 20
export const COMMAND_ID_MAX_LENGTH = 64
const COMMAND_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/
const CODE_RE = /^[A-Z][A-Z0-9_]{0,39}$/
const EVENT_RE = /^[a-z][a-z0-9-]{0,39}$/
const IDENTITY_MAX_LENGTH = 64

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

export function createRefusalAudit({
  append,
  now = Date.now,
  windowMs = AUDIT_WINDOW_MS,
  maxPerWindow = AUDIT_MAX_PER_WINDOW,
  historyLimit = AUDIT_WINDOW_HISTORY,
} = {}) {
  if (typeof append !== 'function') throw new Error('createRefusalAudit requires append')

  let windowStart = now()
  let written = 0
  let suppressed = 0
  let failed = 0
  let total = 0
  let lastSuppressedAt = null
  const history = []

  function rotate(at) {
    if (at - windowStart < windowMs) return
    history.push({ windowStart: new Date(windowStart).toISOString(), written, suppressed, failed })
    if (history.length > historyLimit) history.splice(0, history.length - historyLimit)
    windowStart = at
    written = 0
    suppressed = 0
    failed = 0
  }

  // Records one refusal. Returns whether it was written, suppressed or failed;
  // the three counters reconcile as total = written + suppressed + failed.
  //
  // V5.2-G3.1: the append is attempted before `written` moves. A storage error
  // is caught here (never thrown at the caller, so a refusal keeps its HTTP
  // status) and counted as `failed`; it must not consume one of the 30 write
  // slots, otherwise a single bad disk would silence the log for a minute.
  function refuse({ event = 'result-refused', code = null, commandId, hasClientId = false, hasEpoch = false, clientId = null, epoch = null } = {}) {
    const at = now()
    rotate(at)
    total += 1
    if (written >= maxPerWindow) {
      suppressed += 1
      lastSuppressedAt = at
      return { written: false, suppressed: true, failed: false }
    }
    const id = safeCommandId(commandId)
    const entry = {
      at: new Date(at).toISOString(),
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
    try {
      append('v5-commands.ndjson', entry)
    } catch (error) {
      failed += 1
      return { written: false, suppressed: false, failed: true, error: String(error?.message ?? error) }
    }
    written += 1
    return { written: true, suppressed: false, failed: false }
  }

  // Bounded snapshot: fixed size regardless of how many refusals arrived.
  function stats() {
    return {
      windowMs,
      maxPerWindow,
      windowStart: new Date(windowStart).toISOString(),
      windowElapsedMs: Math.max(0, now() - windowStart),
      total,
      written,
      suppressed,
      failed,
      failedInCurrentWindow: failed,
      droppedInCurrentWindow: suppressed,
      lastSuppressedAt: lastSuppressedAt === null ? null : new Date(lastSuppressedAt).toISOString(),
      historyLimit,
      retainedWindows: history.length,
      history: history.map((item) => ({ ...item })),
      persisted: false,
    }
  }

  return { refuse, stats }
}

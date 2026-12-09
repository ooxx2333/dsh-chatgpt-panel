// V5.2-G1: execution guard for the one-shot refusal-audit test.
// V5.2-G1.1 hardens per-line log validation and the post-POST phase.
//
// Pure functions only: the CLI gathers HTTP/file state and passes it here.
// Keeping this side-effect free is what lets the tests prove "zero POST when a
// precondition fails" without touching a real Host.
//
// Baseline values are the ones recorded by V5.2-G preparation
// (docs/probe/V5.2-G-REFUSAL-PREP.md, 2026-12-09, Host pid 1416).

export const BASELINE = Object.freeze({
  pid: 1416,
  version: '0.6.7',
  build: '0.6.7',
  queueSha: '5d7dd41f9a04e8fb6db828902fbf9b0e4a15179877d06865591bebbf1aeab581',
  commandsSha: '0905455c79f95e6c118c0af3702171d5dd1d9f00faa9e308860f0064d5bc5759',
  resultsSha: '43c360224438f52a7a4d1ac704cda7d3aeb5683c93175fa5d8ed6ffb61befd57',
  eventsSha: '8f9a61b16eb89b0440a419eff2f2444e3b044acfd3bd3af332d34c1447953781',
  verdictsSha: 'f5fbad579b980972f2b7c50d3d71b58c69e3d847035207f3b1e4976a3b8ddd33',
  commandsLines: 46,
  outcomeUnknown: 1,
  channel: Object.freeze({ locked: true, reason: 'host-restart' }),
})

export const ALLOWED_ENTRY_KEYS = Object.freeze([
  'at', 'event', 'authorized', 'code',
  'commandIdPresent', 'commandIdFormat', 'hasClientId', 'hasEpoch',
  'commandIdHash', 'clientIdHash', 'epochHash',
])

// Production values, taken from probe/v5-audit.js and probe/release-auth.js:
//   * release refusals can only carry one of the codes below;
//   * safeCommandId() returns 'absent' when no commandId was supplied, and the
//     release route never supplies one;
//   * fingerprint() emits 12 lowercase hex chars; a refusal without identity
//     never carries any hash field at all.
export const REFUSAL_CODES = Object.freeze(['RELEASE_DISABLED', 'RELEASE_TOKEN_REQUIRED', 'RELEASE_TOKEN_INVALID'])
export const COMMAND_ID_FORMATS = Object.freeze(['absent', 'invalid', 'valid'])
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const HASH_RE = /^[0-9a-f]{12}$/
const CODE_RE = /^[A-Z][A-Z0-9_]{0,39}$/
const EVENT_RE = /^[a-z][a-z0-9-]{0,39}$/

const fail = (id, detail) => ({ id, ok: false, detail })
const pass = (id, detail = '') => ({ id, ok: true, detail })

// Returns { ok, checks, failures } for the 13 preconditions in V5.2-G1 §1.
export function checkPreconditions({ status, state, files, baseline = BASELINE } = {}) {
  const checks = []
  const c = (id, ok, detail) => { checks.push(ok ? pass(id, detail) : fail(id, detail)); return ok }

  c('status-http-200', status?.http === 200, `http=${status?.http}`)
  const body = status?.body ?? {}
  c('host-loaded', body.hostLoaded === true, String(body.hostLoaded))
  c('version', body.version === baseline.version, String(body.version))
  c('build', body.build === baseline.build, String(body.build))
  c('pid', body.pid === baseline.pid, String(body.pid))

  c('state-http-200', state?.http === 200, `http=${state?.http}`)
  const release = state?.body?.release ?? {}
  c('release-disabled', release.enabled === false, String(release.enabled))

  const audit = body.audit ?? {}
  c('audit-total-zero', audit.total === 0, String(audit.total))
  c('audit-written-zero', audit.written === 0, String(audit.written))
  c('audit-suppressed-zero', audit.suppressed === 0, String(audit.suppressed))

  c('queue-sha', files?.['v51-queue.json']?.sha256 === baseline.queueSha, String(files?.['v51-queue.json']?.sha256).slice(0, 12))
  const commands = state?.body?.queue?.commands ?? []
  const unknown = commands.filter((cmd) => cmd?.status === 'outcome_unknown').length
  c('outcome-unknown-1', unknown === baseline.outcomeUnknown, String(unknown))

  const channel = state?.body?.queue?.channel ?? {}
  c('channel-locked', channel.locked === true, String(channel.locked))
  c('channel-reason', channel.reason === baseline.channel.reason, String(channel.reason))

  c('commands-sha', files?.['v5-commands.ndjson']?.sha256 === baseline.commandsSha, String(files?.['v5-commands.ndjson']?.sha256).slice(0, 12))
  c('results-sha', files?.['v5-results.ndjson']?.sha256 === baseline.resultsSha, String(files?.['v5-results.ndjson']?.sha256).slice(0, 12))
  c('events-sha', files?.['v5-events.ndjson']?.sha256 === baseline.eventsSha, String(files?.['v5-events.ndjson']?.sha256).slice(0, 12))
  c('verdicts-sha', files?.['v5-verdicts.ndjson']?.sha256 === baseline.verdictsSha, String(files?.['v5-verdicts.ndjson']?.sha256).slice(0, 12))

  const failures = checks.filter((x) => !x.ok).map((x) => ({ id: x.id, detail: x.detail }))
  return { ok: failures.length === 0, checks, failures }
}

export function expectedRefusal(release) {
  const disabled = release?.enabled === false
  return { httpStatus: disabled ? 403 : 401, code: disabled ? 'RELEASE_DISABLED' : 'UNAUTHORIZED' }
}

// Validates EVERY appended line, not only the first one. Aggregate ids are kept
// stable for the report, per-line detail is returned in `lines`.
export function checkNewCommands({ beforeCount = 0, afterLines = [], reason = '', expectedEvent = 'channel-release-refused' } = {}) {
  const added = afterLines.slice(beforeCount)
  const lines = added.map((raw, index) => {
    const line = { index, rawLength: raw.length, parseError: null, entry: null }
    try {
      line.entry = JSON.parse(raw)
    } catch (error) {
      line.parseError = String(error?.message ?? error)
    }
    const entry = line.entry && typeof line.entry === 'object' && !Array.isArray(line.entry) ? line.entry : null
    const keys = entry ? Object.keys(entry) : []
    line.extraKeys = keys.filter((k) => !ALLOWED_ENTRY_KEYS.includes(k))
    line.sensitive = /authorization|bearer/i.test(raw)
    line.leaksReason = reason !== '' && raw.includes(reason)

    const at = entry?.at
    const atMs = typeof at === 'string' ? Date.parse(at) : Number.NaN
    line.atOk = typeof at === 'string' && at.length === 24 && ISO_RE.test(at)
      && Number.isFinite(atMs) && new Date(atMs).toISOString() === at
    line.eventOk = Boolean(entry) && entry.event === expectedEvent
    line.authorizedOk = Boolean(entry) && entry.authorized === false
    line.codeOk = Boolean(entry) && typeof entry.code === 'string' && CODE_RE.test(entry.code) && REFUSAL_CODES.includes(entry.code)
    line.presentOk = Boolean(entry) && entry.commandIdPresent === false
    line.formatOk = Boolean(entry) && entry.commandIdFormat === 'absent'
    line.flagsOk = Boolean(entry) && entry.hasClientId === false && entry.hasEpoch === false
    line.hashesAbsent = Boolean(entry) && entry.commandIdHash === undefined && entry.clientIdHash === undefined && entry.epochHash === undefined
    line.hashesOk = line.hashesAbsent || (
      Boolean(entry) && typeof entry.commandIdHash === 'string' && HASH_RE.test(entry.commandIdHash)
    )
    line.typesOk = Boolean(entry)
      && typeof entry.at === 'string'
      && typeof entry.event === 'string' && EVENT_RE.test(entry.event) && entry.event.length <= 40
      && typeof entry.authorized === 'boolean'
      && (entry.code === null || (typeof entry.code === 'string' && entry.code.length <= 40))
      && typeof entry.commandIdPresent === 'boolean'
      && typeof entry.commandIdFormat === 'string' && COMMAND_ID_FORMATS.includes(entry.commandIdFormat)
      && typeof entry.hasClientId === 'boolean'
      && typeof entry.hasEpoch === 'boolean'
    line.ok = !line.parseError && line.extraKeys.length === 0 && !line.sensitive && !line.leaksReason
      && line.atOk && line.eventOk && line.authorizedOk && line.codeOk && line.presentOk
      && line.formatOk && line.flagsOk && line.hashesAbsent && line.typesOk
    return line
  })

  const checks = []
  const c = (id, ok, detail) => { checks.push(ok ? pass(id, detail) : fail(id, detail)) }
  c('commands-added-exactly-one', lines.length === 1, `added=${lines.length}`)
  c('commands-json-valid', added.length > 0 && lines.every((l) => !l.parseError), lines.filter((l) => l.parseError).map((l) => l.index).join(','))
  c('commands-key-whitelist', added.length > 0 && lines.every((l) => l.extraKeys.length === 0), lines.flatMap((l) => l.extraKeys).join(','))
  c('commands-at-iso8601', added.length > 0 && lines.every((l) => l.atOk), lines.filter((l) => !l.atOk).map((l) => l.index).join(','))
  c('commands-event', added.length > 0 && lines.every((l) => l.eventOk), lines.filter((l) => !l.eventOk).map((l) => l.index).join(','))
  c('commands-authorized-false', added.length > 0 && lines.every((l) => l.authorizedOk), lines.filter((l) => !l.authorizedOk).map((l) => l.index).join(','))
  c('commands-code-whitelist', added.length > 0 && lines.every((l) => l.codeOk), lines.filter((l) => !l.codeOk).map((l) => l.index).join(','))
  c('commands-command-id-present-false', added.length > 0 && lines.every((l) => l.presentOk), lines.filter((l) => !l.presentOk).map((l) => l.index).join(','))
  c('commands-command-id-format', added.length > 0 && lines.every((l) => l.formatOk), lines.filter((l) => !l.formatOk).map((l) => l.index).join(','))
  c('commands-identity-flags-false', added.length > 0 && lines.every((l) => l.flagsOk), lines.filter((l) => !l.flagsOk).map((l) => l.index).join(','))
  c('commands-no-identity-hashes', added.length > 0 && lines.every((l) => l.hashesAbsent), lines.filter((l) => !l.hashesAbsent).map((l) => l.index).join(','))
  c('commands-hash-format', added.length > 0 && lines.every((l) => l.hashesOk), lines.filter((l) => !l.hashesOk).map((l) => l.index).join(','))
  c('commands-field-types', added.length > 0 && lines.every((l) => l.typesOk), lines.filter((l) => !l.typesOk).map((l) => l.index).join(','))
  c('commands-no-test-reason', added.length > 0 && lines.every((l) => !l.leaksReason), reason === '' ? 'no reason supplied' : '')
  c('commands-no-auth-header', added.length > 0 && lines.every((l) => !l.sensitive), lines.filter((l) => l.sensitive).map((l) => l.index).join(','))
  c('commands-every-line-ok', added.length > 0 && lines.every((l) => l.ok), lines.filter((l) => !l.ok).map((l) => l.index).join(','))

  const failures = checks.filter((x) => !x.ok).map((x) => ({ id: x.id, detail: x.detail }))
  return { ok: failures.length === 0, checks, failures, lines, entries: lines.map((l) => l.entry).filter(Boolean), addedCount: lines.length }
}

// Post-run invariants derived from pre/post snapshots and audit stats.
export function checkPostInvariants({ pre, post, auditDelta, newCommands } = {}) {
  const checks = []
  const c = (id, ok, detail) => { checks.push(ok ? pass(id, detail) : fail(id, detail)) }

  c('audit-total-delta-1', auditDelta?.total === 1, String(auditDelta?.total))
  c('audit-written-delta-1', auditDelta?.written === 1, String(auditDelta?.written))
  c('audit-suppressed-delta-0', auditDelta?.suppressed === 0, String(auditDelta?.suppressed))
  c('audit-written-matches-disk', auditDelta?.written === newCommands?.addedCount, `${auditDelta?.written} vs ${newCommands?.addedCount}`)

  c('queue-unchanged', pre?.files?.['v51-queue.json']?.sha256 === post?.files?.['v51-queue.json']?.sha256, '')
  c('results-unchanged', pre?.files?.['v5-results.ndjson']?.sha256 === post?.files?.['v5-results.ndjson']?.sha256, '')
  c('events-unchanged', pre?.files?.['v5-events.ndjson']?.sha256 === post?.files?.['v5-events.ndjson']?.sha256, '')
  c('verdicts-unchanged', pre?.files?.['v5-verdicts.ndjson']?.sha256 === post?.files?.['v5-verdicts.ndjson']?.sha256, '')

  const preChannel = pre?.state?.body?.queue?.channel ?? {}
  const postChannel = post?.state?.body?.queue?.channel ?? {}
  c('channel-unchanged', preChannel.locked === postChannel.locked && preChannel.reason === postChannel.reason && preChannel.since === postChannel.since, JSON.stringify(postChannel))

  const preUnknown = (pre?.state?.body?.queue?.commands ?? []).filter((x) => x?.status === 'outcome_unknown').length
  const postUnknown = (post?.state?.body?.queue?.commands ?? []).filter((x) => x?.status === 'outcome_unknown').length
  c('outcome-unknown-unchanged', preUnknown === postUnknown, `${preUnknown} -> ${postUnknown}`)

  const failures = checks.filter((x) => !x.ok).map((x) => ({ id: x.id, detail: x.detail }))
  return { ok: failures.length === 0, checks, failures }
}

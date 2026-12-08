// Host-side command queue for the ChatGPT bridge probe.
//
// V5.1.1 adds three things on top of the V5.1 lifecycle:
//   1. every command is fenced to the executor that claimed it
//      (commandId + clientId + epoch must match on every later action);
//   2. a lease that expires while the command may still be executing does not
//      free the send lane -- it locks a "channel" that needs an explicit,
//      audited release, because a timed-out promise is not a cancelled
//      executeJavaScript;
//   3. unfinished commands are persisted, and on restart they recover to
//      outcome_unknown with the channel locked, never back to pending.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export const TERMINAL = new Set(['completed', 'failed', 'timeout', 'outcome_unknown'])
const ACTIVE = new Set(['pending', 'claimed', 'sending'])
const VALID_FINISH = new Set(['completed', 'failed', 'timeout'])

const clone = (value) => JSON.parse(JSON.stringify(value))

function historyEntry(type, extra = {}) {
  return { at: new Date().toISOString(), type, ...extra }
}

export function createQueue({ now = Date.now, leaseMs = 120_000, storePath = null } = {}) {
  let state = { version: 1, seq: 0, commands: [], channel: { locked: false, reason: null, since: null, commandId: null }, audit: [] }

  const find = (id) => state.commands.find((command) => command.id === id)
  const active = () => state.commands.find((command) => ACTIVE.has(command.status))

  function save() {
    if (!storePath) return
    mkdirSync(dirname(storePath), { recursive: true })
    const tmp = `${storePath}.tmp`
    writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8')
    renameSync(tmp, storePath)
  }

  function lockChannel(commandId, reason) {
    if (state.channel.locked) return
    state.channel = { locked: true, reason, since: new Date().toISOString(), commandId }
    state.audit.push(historyEntry('channel-locked', { commandId, reason }))
  }

  function recover() {
    let recovered = 0
    for (const command of state.commands) {
      if (!ACTIVE.has(command.status)) continue
      const from = command.status
      command.status = 'outcome_unknown'
      command.resend = false
      command.history.push(historyEntry('host-restart-recovery', { from, to: 'outcome_unknown', clientId: command.claimedBy?.clientId ?? null, epoch: command.claimedBy?.epoch ?? null }))
      recovered += 1
    }
    if (recovered > 0) lockChannel(null, 'host-restart')
    return recovered
  }

  if (storePath) {
    try {
      const raw = JSON.parse(readFileSync(storePath, 'utf8'))
      if (raw && raw.version === 1 && Array.isArray(raw.commands)) state = raw
    } catch (error) {
      if (error.code !== 'ENOENT') {
        lockChannel(null, 'store-unreadable')
        state.audit.push(historyEntry('store-unreadable', { message: String(error.message ?? error).slice(0, 200) }))
      }
    }
    recover()
    save()
  }

  function submit(command) {
    if (!command || typeof command.id !== 'string' || !command.id) return { ok: false, code: 'INVALID_COMMAND' }
    if (find(command.id)) return { ok: false, code: 'DUPLICATE_ID' }
    const busy = active()
    if (busy) return { ok: false, code: 'BUSY', activeId: busy.id }
    state.commands.push({
      id: command.id,
      conversationId: command.conversationId ?? null,
      text: String(command.text ?? ''),
      status: 'pending',
      submittedAt: new Date().toISOString(),
      claimedBy: null,
      claimedAt: null,
      startedAt: null,
      leaseExpiresAt: null,
      finishedAt: null,
      payload: null,
      failureMode: null,
      resend: false,
      history: [historyEntry('submitted')],
    })
    save()
    return { ok: true, id: command.id }
  }

  function claim({ clientId, epoch = 1 } = {}) {
    if (!clientId) return { ok: false, code: 'CLIENT_REQUIRED' }
    if (state.channel.locked) return { ok: false, code: 'CHANNEL_LOCKED', reason: state.channel.reason, commandId: state.channel.commandId }
    const command = state.commands.find((item) => item.status === 'pending')
    if (!command) {
      const busy = active()
      return busy ? { ok: false, code: 'BUSY', activeId: busy.id } : { ok: false, code: 'NO_COMMAND' }
    }
    command.status = 'claimed'
    command.claimedBy = { clientId, epoch }
    command.claimedAt = new Date().toISOString()
    command.leaseExpiresAt = now() + leaseMs
    command.history.push(historyEntry('claimed', { clientId, epoch, leaseExpiresAt: command.leaseExpiresAt }))
    save()
    return { ok: true, command: clone(command), leaseExpiresAt: command.leaseExpiresAt }
  }

  function start({ commandId, clientId, epoch } = {}) {
    const command = find(commandId)
    if (!command) return { ok: false, code: 'UNKNOWN_COMMAND' }
    if (!command.claimedBy) return { ok: false, code: 'NOT_CLAIMED' }
    if (command.claimedBy.clientId !== clientId) return { ok: false, code: 'STALE_EXECUTOR' }
    if (command.claimedBy.epoch !== epoch) return { ok: false, code: 'EPOCH_MISMATCH' }
    if (TERMINAL.has(command.status)) return { ok: false, code: 'ALREADY_TERMINAL' }
    if (now() > command.leaseExpiresAt) return { ok: false, code: 'LEASE_EXPIRED' }
    command.status = 'sending'
    command.startedAt = new Date().toISOString()
    command.history.push(historyEntry('sending', { clientId, epoch }))
    save()
    return { ok: true }
  }

  function renew({ commandId, clientId, epoch } = {}) {
    const command = find(commandId)
    if (!command) return { ok: false, code: 'UNKNOWN_COMMAND' }
    if (!command.claimedBy) return { ok: false, code: 'NOT_CLAIMED' }
    if (command.claimedBy.clientId !== clientId) return { ok: false, code: 'STALE_EXECUTOR' }
    if (command.claimedBy.epoch !== epoch) return { ok: false, code: 'EPOCH_MISMATCH' }
    if (TERMINAL.has(command.status)) return { ok: false, code: 'ALREADY_TERMINAL' }
    if (now() > command.leaseExpiresAt) return { ok: false, code: 'LEASE_EXPIRED' }
    command.leaseExpiresAt = now() + leaseMs
    command.history.push(historyEntry('lease-renewed', { clientId, epoch, leaseExpiresAt: command.leaseExpiresAt }))
    save()
    return { ok: true, leaseExpiresAt: command.leaseExpiresAt }
  }

  function finish({ commandId, clientId, epoch, status, payload = null, failureMode = null } = {}) {
    const command = find(commandId)
    if (!command) return { ok: false, code: 'UNKNOWN_COMMAND' }
    if (!command.claimedBy) return { ok: false, code: 'NOT_CLAIMED' }
    if (TERMINAL.has(command.status)) {
      const identical = command.status === status && JSON.stringify(command.payload) === JSON.stringify(payload)
      if (identical) return { ok: true, duplicate: true, status: command.status }
      return { ok: false, code: 'ALREADY_TERMINAL', status: command.status }
    }
    if (!VALID_FINISH.has(status)) return { ok: false, code: 'INVALID_STATUS' }
    if (command.claimedBy.clientId !== clientId) return { ok: false, code: 'STALE_EXECUTOR' }
    if (command.claimedBy.epoch !== epoch) return { ok: false, code: 'EPOCH_MISMATCH' }
    if (now() > command.leaseExpiresAt) return { ok: false, code: 'LEASE_EXPIRED' }

    // A "failed" report is only a definite failure when the client can prove the
    // send never happened (e.g. the request was rejected before insertion).
    // Anything else means the message may have gone out: that is outcome_unknown
    // and it locks the lane until a human audits it.
    const resolved = status === 'failed' && failureMode !== 'definite' ? 'outcome_unknown' : status
    command.status = resolved
    command.payload = payload
    command.failureMode = failureMode
    command.finishedAt = new Date().toISOString()
    command.history.push(historyEntry('finished', { status: resolved, requested: status, failureMode, clientId, epoch }))
    if (resolved === 'outcome_unknown') lockChannel(command.id, 'send-outcome-unknown')
    save()
    return { ok: true, status: resolved }
  }

  function markSendUnknown({ commandId, clientId, epoch, reason = 'unknown' } = {}) {
    const command = find(commandId)
    if (!command) return { ok: false, code: 'UNKNOWN_COMMAND' }
    if (!command.claimedBy) return { ok: false, code: 'NOT_CLAIMED' }
    if (command.claimedBy.clientId !== clientId) return { ok: false, code: 'STALE_EXECUTOR' }
    if (command.claimedBy.epoch !== epoch) return { ok: false, code: 'EPOCH_MISMATCH' }
    if (TERMINAL.has(command.status)) return { ok: false, code: 'ALREADY_TERMINAL' }
    command.status = 'outcome_unknown'
    command.resend = false
    command.finishedAt = new Date().toISOString()
    command.history.push(historyEntry('outcome-unknown', { reason, clientId, epoch }))
    lockChannel(command.id, reason)
    save()
    return { ok: true, status: 'outcome_unknown' }
  }

  function sweep() {
    const expired = []
    for (const command of state.commands) {
      if (command.status !== 'claimed' && command.status !== 'sending') continue
      if (command.leaseExpiresAt === null || now() <= command.leaseExpiresAt) continue
      command.status = 'outcome_unknown'
      command.resend = false
      command.history.push(historyEntry('lease-expired', { from: 'claimed-or-sending', clientId: command.claimedBy?.clientId ?? null, epoch: command.claimedBy?.epoch ?? null }))
      lockChannel(command.id, 'lease-expired')
      expired.push(command.id)
    }
    if (expired.length > 0) save()
    return { expired }
  }

  function releaseChannel({ reason } = {}) {
    if (typeof reason !== 'string' || reason.trim().length === 0) return { ok: false, code: 'RELEASE_REASON_REQUIRED' }
    if (!state.channel.locked) return { ok: false, code: 'NOT_LOCKED' }
    const released = { ...state.channel, releasedReason: reason.trim(), releasedAt: new Date().toISOString() }
    state.audit.push(historyEntry('channel-released', released))
    state.channel = { locked: false, reason: null, since: null, commandId: null }
    save()
    return { ok: true }
  }

  function stateView() {
    return clone({ commands: state.commands, channel: state.channel, audit: state.audit })
  }

  return { submit, claim, start, renew, finish, markSendUnknown, sweep, releaseChannel, state: stateView, save }
}

// Lifecycle of one probe command.
//
// The queue is the single authority on "which command may a client run, and is
// that claim still valid". Rules encoded here:
//
//   pending -> claimed -> running -> completed | failed | timeout | outcome_unknown
//
// - At most one command is non-terminal at any time (no concurrent execution).
// - A claim carries a lease; an expired lease converges to `outcome_unknown`,
//   never back to `pending` (we cannot know whether the client already acted).
// - Terminal states are immutable: late or duplicate reports are refused.
// - `outcome_unknown` is used for "the send may or may not have happened"; it is
//   never retried automatically.
const TERMINAL = new Set(['completed', 'failed', 'timeout', 'outcome_unknown'])
const CLAIMABLE = 'pending'

export function createQueue({ now = () => Date.now(), leaseMs = 180_000 } = {}) {
  const commands = []

  const byId = (id) => commands.find((command) => command.id === id)
  const active = () => commands.find((command) => !TERMINAL.has(command.status))

  function submit(command) {
    if (!command || !command.id) return { ok: false, code: 'INVALID_COMMAND' }
    if (active()) return { ok: false, code: 'BUSY', activeId: active().id }
    const item = {
      resend: false,
      ...command,
      status: 'pending',
      submittedAt: now(),
    }
    commands.push(item)
    return { ok: true, command: item }
  }

  function claim({ clientId = 'unknown', epoch = null } = {}) {
    const live = active()
    if (!live) return { ok: false, code: 'EMPTY' }
    if (live.status !== CLAIMABLE) return { ok: false, code: 'BUSY', activeId: live.id }
    live.status = 'claimed'
    live.claimedBy = clientId
    live.epoch = epoch
    live.claimedAt = now()
    live.leaseExpiresAt = now() + leaseMs
    return { ok: true, command: live }
  }

  function start(id) {
    const command = byId(id)
    if (!command) return { ok: false, code: 'UNKNOWN_COMMAND' }
    if (TERMINAL.has(command.status)) return { ok: false, code: 'ALREADY_TERMINAL' }
    if (command.status !== 'claimed') return { ok: false, code: 'NOT_CLAIMED' }
    command.status = 'running'
    command.startedAt = now()
    return { ok: true, command }
  }

  function finish(id, { status, payload = null } = {}) {
    const command = byId(id)
    if (!command) return { ok: false, code: 'UNKNOWN_COMMAND' }
    if (TERMINAL.has(command.status)) return { ok: false, code: 'ALREADY_TERMINAL', status: command.status }
    if (!TERMINAL.has(status)) return { ok: false, code: 'INVALID_STATUS', status }
    command.status = status
    command.finishedAt = now()
    if (payload) command.result = payload
    return { ok: true, command }
  }

  function markSendUnknown(id) {
    const command = byId(id)
    if (!command) return { ok: false, code: 'UNKNOWN_COMMAND' }
    if (TERMINAL.has(command.status)) return { ok: false, code: 'ALREADY_TERMINAL', status: command.status }
    command.status = 'outcome_unknown'
    command.resend = false
    command.finishedAt = now()
    return { ok: true, command }
  }

  // Called on a timer: a claim whose lease lapsed must not silently block the
  // lane forever, and must not be handed to a second client either.
  function sweep() {
    const at = now()
    const expired = []
    for (const command of commands) {
      if (TERMINAL.has(command.status)) continue
      if (command.status !== 'claimed' && command.status !== 'running') continue
      if (typeof command.leaseExpiresAt === 'number' && command.leaseExpiresAt > at) continue
      command.status = 'outcome_unknown'
      command.resend = false
      command.expiredAt = at
      expired.push(command)
    }
    return expired
  }

  function state() {
    return {
      commands: commands.slice(-20),
      active: active() ?? null,
      terminalCount: commands.filter((command) => TERMINAL.has(command.status)).length,
    }
  }

  return { submit, claim, start, finish, markSendUnknown, sweep, state }
}

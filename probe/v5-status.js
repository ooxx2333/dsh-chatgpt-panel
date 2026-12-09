// V5.2-G3.5: pure builder for GET /v5/status.
//
// Keeping the body construction out of index.js means the compatibility
// surface (`version`, `build`, the queue counters) can be asserted in a unit
// test without booting a Host. `identity` is additive: old clients that only
// read `version`/`build` see exactly what they saw before.
//
// The builder never mutates its inputs and never reads the filesystem; it only
// shapes values the caller already computed (a queue snapshot taken with
// queue.state(), the frozen build identity, the audit stats).
export const PROBE_NAME = 'chatgpt-bridge-probe'

export function buildStatusBody({
  version,
  pid,
  at,
  claimed = 0,
  audit = null,
  queueState = null,
  identity = null,
  release = null,
  instance = null,
  trust = null,
  disk = null,
  results = null,
} = {}) {
  const commands = Array.isArray(queueState?.commands) ? queueState.commands : []
  const byStatus = {}
  for (const command of commands) byStatus[command.status] = (byStatus[command.status] ?? 0) + 1
  const active = commands.find((command) => ['pending', 'claimed', 'sending'].includes(command.status)) ?? null

  return {
    ok: true,
    name: PROBE_NAME,
    // Unchanged semantics: the installed package version.
    version,
    // Unchanged semantics: mirrored version, kept for clients that read build.
    build: version,
    hostLoaded: true,
    pid,
    at,
    claimed,
    audit,
    commands: { total: commands.length, byStatus, activeId: active?.id ?? null },
    channel: queueState?.channel ?? null,
    results,
    // Additive: verifiable identity of the code this Host imported at start.
    identity,
    // Additive (T6): the release directory, this host instance and the trust
    // decision. `trusted:false` means every protected route answers 503.
    release,
    instance,
    trust,
    // Additive (T6): read-only recheck of the directory at request time.
    disk,
  }
}

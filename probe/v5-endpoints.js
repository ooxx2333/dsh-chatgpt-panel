// Host-side V5 endpoints as pure functions over queue.js (V5.1.2).
//
// index.js wires these to HTTP; tests call the same functions over a real HTTP
// server, so the integration tests exercise the production dispatch logic and
// the production client protocol instead of a mock of either side.
import { authorizeRelease, configuredToken } from './release-auth.js'

const IDENTITY_CODES = new Set(['CLIENT_ID_INVALID', 'EPOCH_INVALID'])

function identityFields(body) {
  return { clientId: body?.clientId, epoch: body?.epoch }
}

export function createEndpoints({ queue, version, env = {}, config = {} } = {}) {
  if (!queue) throw new Error('createEndpoints requires a queue')
  const tokenInfo = configuredToken({ configToken: config?.releaseToken, env })
  const operator = typeof config?.operator === 'string' && config.operator.trim() ? config.operator.trim() : null

  function next({ build, clientId, epoch } = {}) {
    if (build !== version) {
      return { status: 200, body: { ok: true, command: null, buildMismatch: { requested: build ?? '', expected: version } } }
    }
    const claim = queue.claim({ clientId, epoch })
    if (!claim.ok) {
      const status = IDENTITY_CODES.has(claim.code) ? 400 : 200
      return {
        status,
        body: { ok: true, command: null, code: claim.code, reason: claim.reason ?? null, commandId: claim.commandId ?? null },
      }
    }
    return { status: 200, body: { ok: true, command: claim.command }, evidence: { event: 'claimed', commandId: claim.command.id, claimedBy: claim.command.claimedBy } }
  }

  function start(body = {}) {
    const out = queue.start({ commandId: String(body.commandId ?? ''), ...identityFields(body) })
    return { status: out.ok ? 200 : 409, body: out }
  }

  function renew(body = {}) {
    const out = queue.renew({ commandId: String(body.commandId ?? ''), ...identityFields(body) })
    return { status: out.ok ? 200 : 409, body: out }
  }

  function finish(body = {}) {
    const status = body.status ?? (body.step === 'done' ? 'completed' : body.step === 'timeout' ? 'timeout' : undefined)
    if (!status) return { status: 400, body: { ok: false, code: 'STATUS_REQUIRED' } }
    const out = queue.finish({
      commandId: String(body.commandId ?? ''),
      ...identityFields(body),
      status,
      failureMode: body.failureMode ?? null,
      payload: body.payload ?? null,
    })
    return { status: out.ok ? 200 : 409, body: out }
  }

  function release({ authorization = null, body = {} } = {}) {
    // Authorisation comes before releaseChannel(): a bad credential can never
    // change the channel state, and a missing configuration keeps it locked.
    const auth = authorizeRelease({ authorization, token: tokenInfo.token, operator })
    if (!auth.ok) {
      return {
        status: auth.code === 'RELEASE_DISABLED' ? 403 : 401,
        body: { ok: false, code: auth.code, reason: body?.reason ?? null },
        audit: { event: 'channel-release-refused', authorized: false, code: auth.code, reason: body?.reason ?? null, operator },
      }
    }
    const out = queue.releaseChannel({ reason: body?.reason, operator, authorizedBy: 'bearer-token' })
    if (!out.ok) {
      return { status: 409, body: out, audit: { event: 'channel-release-refused', authorized: true, code: out.code, reason: body?.reason ?? null, operator } }
    }
    return { status: 200, body: out, audit: { event: 'channel-released', authorized: true, reason: body?.reason ?? null, operator, released: out.released ?? null } }
  }

  function state() {
    return { ok: true, queue: queue.state(), release: { enabled: tokenInfo.configured, code: tokenInfo.code, operator } }
  }

  // V5.2-B: read-only executor gate for the result route. It runs before the
  // route touches seenReplies / results / v5-results.ndjson, so a refused
  // caller cannot pollute dedupe state or persist a payload.
  function authorizeResult(body = {}) {
    const out = queue.authorizeExecutor({
      commandId: body.commandId ?? body.requestId ?? '',
      clientId: body.clientId,
      epoch: body.epoch,
    })
    return out.ok
      ? { ok: true, status: 200, body: { ok: true, commandId: out.commandId, commandStatus: out.status } }
      : { ok: false, status: 409, body: { ok: false, code: out.code } }
  }

  return { tokenInfo, operator, next, start, renew, finish, authorizeResult, release, state }
}

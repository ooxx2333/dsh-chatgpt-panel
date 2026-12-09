// Release route for the probe (V5.2-C1).
//
// V5.2-C gave every *unauthenticated* refusal path one bounded audit sink
// (v5-audit.js) but the release route kept appending unconditionally: an
// unauthenticated caller could write one line per request, with a raw `reason`
// of unbounded size. This module is the production handler; index.js and the
// tests both use it, so the tested path is the served path.
//
// Rules:
//   * unauthorised release refusal -> audit.refuse() (shared global limiter),
//     never the raw reason, never the raw Authorization header;
//   * authorised release (success or queue conflict) -> direct append, with a
//     bounded, control-character-free reason; this is operator traffic, not the
//     abuse surface, so it is not limiter-gated.
export const RELEASE_REASON_MAX_LENGTH = 200

// Reduces an untrusted reason to one bounded line-safe string. Length is
// counted in code points so a surrogate pair is never split.
export function safeReason(value) {
  if (typeof value !== 'string') return null
  const clean = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (!clean) return null
  return Array.from(clean).slice(0, RELEASE_REASON_MAX_LENGTH).join('')
}

export function createReleaseHandler({ endpoints, audit, append, now = Date.now }) {
  return async function releaseChannelHandler(req, res) {
    const sendJson = (res, code, payload) => {
      res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(JSON.stringify(payload))
    }
    try {
      const raw = await readBody(req)
      let body
      try {
        body = JSON.parse(raw || '{}')
      } catch {
        return sendJson(res, 400, { ok: false, error: 'BAD_JSON' })
      }
      // The reason is bounded before it reaches the endpoints on purpose: the
      // queue keeps the operator reason in its own audit, so an over-long body
      // must not be able to grow that state either. safeReason() is idempotent,
      // so applying it again to out.audit.reason on the append path is harmless.
      const requestedReason = safeReason(body?.reason)
      const out = endpoints.release({ authorization: req.headers?.authorization ?? null, body: { reason: requestedReason } })
      if (out.audit.authorized === false) {
        // Unauthenticated attempt: fixed event/code only. The reason, the
        // Authorization header and any other request field never reach the log.
        audit.refuse({ event: 'channel-release-refused', code: out.audit.code ?? null, hasClientId: false, hasEpoch: false })
      } else {
        append('v5-commands.ndjson', { at: new Date(now()).toISOString(), ...out.audit, reason: safeReason(out.audit.reason) })
      }
      return sendJson(res, out.status, out.body)
    } catch (error) {
      return sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
    }
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = ''
    req.on('data', (chunk) => {
      body += chunk
      if (body.length > 1_000_000) req.destroy()
    })
    req.on('end', () => resolve(body))
    req.on('error', reject)
  })
}


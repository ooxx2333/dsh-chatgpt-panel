// Operator authorisation for `POST /v5/release-channel` (V5.1.2, P1-3).
//
// The unlock credential is a high-entropy local secret supplied by the
// deployment, never by the request:
//   * probe config `releaseToken` (cordis config), or
//   * env `DSH_CHATGPT_BRIDGE_RELEASE_TOKEN`.
// When neither is present the endpoint stays closed ("default off"): a request
// cannot unlock anything, not even with an empty token.
//
// Comparison hashes both sides with SHA-256 and uses timingSafeEqual, so the
// comparison time does not leak the prefix of the real token. The token is
// never returned, logged, or written into queue state; only "authorised" and
// the configured operator label go into the audit trail.
import { createHash, timingSafeEqual } from 'node:crypto'

export const MIN_TOKEN_LENGTH = 24
export const ENV_NAME = 'DSH_CHATGPT_BRIDGE_RELEASE_TOKEN'

function digest(value) {
  return createHash('sha256').update(String(value), 'utf8').digest()
}

/** Constant-time string comparison (both sides hashed first). */
export function secretEquals(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length === 0 || b.length === 0) return false
  return timingSafeEqual(digest(a), digest(b))
}

/**
 * Resolve the configured token. Config wins over env; both are trimmed.
 * A token shorter than MIN_TOKEN_LENGTH is treated as not configured, so a
 * placeholder like `password` cannot accidentally open the lane.
 */
export function configuredToken({ configToken = null, env = {} } = {}) {
  const fromConfig = typeof configToken === 'string' ? configToken.trim() : ''
  const fromEnv = typeof env?.[ENV_NAME] === 'string' ? env[ENV_NAME].trim() : ''
  const token = fromConfig || fromEnv
  if (!token) return { configured: false, token: null, code: 'RELEASE_DISABLED' }
  if (token.length < MIN_TOKEN_LENGTH) return { configured: false, token: null, code: 'RELEASE_TOKEN_TOO_SHORT' }
  return { configured: true, token }
}

/** Extract the Bearer value from an Authorization header. */
export function bearerOf(header) {
  if (typeof header !== 'string') return null
  const match = /^Bearer\s+(.+)$/i.exec(header.trim())
  return match ? match[1].trim() : null
}

/**
 * Authorise one release request.
 * Returns { ok, code, operator } — never the expected token.
 */
export function authorizeRelease({ authorization, token, operator = null } = {}) {
  if (!token) return { ok: false, code: 'RELEASE_DISABLED' }
  const presented = bearerOf(authorization)
  if (!presented) return { ok: false, code: 'RELEASE_TOKEN_REQUIRED' }
  if (!secretEquals(presented, token)) return { ok: false, code: 'RELEASE_TOKEN_INVALID' }
  return { ok: true, code: 'AUTHORIZED', operator }
}

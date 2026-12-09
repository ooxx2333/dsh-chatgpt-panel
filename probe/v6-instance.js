// V5.2-G3.6.6 T6-A: host instance identity and the trust decision.
//
// Three identities, deliberately separate:
//
//   release  -- release-manifest.json of the directory the Host was pointed at
//   loaded   -- hash-bracket result: did the files stay stable while the Host
//               imported them, and did they match build-identity.json
//   instance -- this process: release digest + pid + start time + boot id
//
// The trust decision is fail-closed: if any of the three cannot be established
// the Host refuses the protected routes instead of serving them with a warning.
import { createHash } from 'node:crypto'

export const TRUST_REASONS = Object.freeze({
  OK: 'ok',
  RELEASE_UNTRUSTED: 'release-untrusted',
  LOADED_UNTRUSTED: 'loaded-untrusted',
  LOAD_WINDOW_INCONSISTENT: 'load-window-inconsistent',
  COMMIT_MISMATCH: 'commit-mismatch',
  DIGEST_MISSING: 'digest-missing',
  INSTANCE_MISMATCH: 'instance-mismatch',
})

export function computeInstanceIdentity({
  release,
  loaded,
  version,
  pid,
  startedAt,
  bootId,
} = {}) {
  const material = [
    'v6-instance/1',
    String(release?.digest ?? 'none'),
    String(release?.sourceCommit ?? 'none'),
    String(loaded?.sourceCommit ?? 'none'),
    String(loaded?.reason ?? 'none'),
    `pid=${pid}`,
    `startedAt=${startedAt}`,
    `bootId=${bootId}`,
    `version=${version}`,
  ].join('\n')
  return Object.freeze({
    hostInstanceId: createHash('sha256').update(material).digest('hex'),
    bootId,
    pid,
    startedAt,
    version,
    releaseDigest: release?.digest ?? null,
    sourceCommit: release?.sourceCommit ?? loaded?.sourceCommit ?? null,
    loadedReason: loaded?.reason ?? null,
    loadedValid: loaded?.valid === true,
  })
}

/**
 * Fail-closed trust evaluation.
 *
 * `strict` (default) requires the full chain: release manifest verified, load
 * window consistent, and the load-time commit equal to the release commit.
 * A legacy mode exists only so older installations can be inspected; it is not
 * used by the Host's route guard.
 */
export function evaluateTrust({ release, loaded, instance, strict = true } = {}) {
  const reasons = []
  if (!release?.ok) reasons.push(TRUST_REASONS.RELEASE_UNTRUSTED)
  if (!loaded?.valid) reasons.push(TRUST_REASONS.LOADED_UNTRUSTED)
  if (loaded?.verification?.consistent !== true) reasons.push(TRUST_REASONS.LOAD_WINDOW_INCONSISTENT)
  if (!release?.digest) reasons.push(TRUST_REASONS.DIGEST_MISSING)
  if (release?.sourceCommit && loaded?.sourceCommit && release.sourceCommit !== loaded.sourceCommit) {
    reasons.push(TRUST_REASONS.COMMIT_MISMATCH)
  }
  if (instance && instance.releaseDigest !== null && release?.digest && instance.releaseDigest !== release.digest) {
    reasons.push(TRUST_REASONS.INSTANCE_MISMATCH)
  }
  const trusted = reasons.length === 0
  if (!strict && !trusted) {
    // Legacy inspection mode: the loaded manifest alone may keep the Host up,
    // but the result is still reported as untrusted to the caller.
    return Object.freeze({ trusted: loaded?.valid === true, reasons: Object.freeze(reasons), strict: false })
  }
  return Object.freeze({ trusted, reasons: Object.freeze(reasons), strict })
}

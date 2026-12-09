// V5.2-G3.6.4: the post-deployment identity chain.
//
// Four different things are deliberately kept apart:
//   1. Git commit                  — what the release was built from
//   2. release manifest            — what bytes the build wrote
//   3. deployed directory hash     — what bytes are on disk now
//   4. /v5/status.identity         — what the *loaded* plugin says it is
//
// `hostLoaded: true` is not evidence of code identity: it only says the Host
// registered the plugin. Without an identity block the verdict is FAIL.
//
// Limitation kept on purpose: index.js is not covered by the in-process hash
// bracket (it is the module that is already being evaluated). The identity is a
// load-time *self-attestation*; it detects stale/mixed copies, not a process
// that deliberately lies.
export const CODES = Object.freeze({
  IDENTITY_MISSING: 'HOST_IDENTITY_MISSING',
  HOST_NOT_LOADED: 'HOST_NOT_LOADED',
  SOURCE_COMMIT_MISMATCH: 'SOURCE_COMMIT_MISMATCH',
  DIGEST_MISMATCH: 'DIGEST_MISMATCH',
  FILE_COUNT_MISMATCH: 'FILE_COUNT_MISMATCH',
  FILE_HASH_MISMATCH: 'FILE_HASH_MISMATCH',
  MANIFEST_INVALID: 'MANIFEST_INVALID',
})

export function evaluateHostIdentity({ status, manifest } = {}) {
  const reasons = []
  if (!manifest || typeof manifest.sourceCommit !== 'string' || typeof manifest.digest !== 'string') {
    return { ok: false, reasons: [{ code: CODES.MANIFEST_INVALID }], summary: 'release manifest missing or incomplete' }
  }
  if (!status || status.hostLoaded !== true) reasons.push({ code: CODES.HOST_NOT_LOADED })
  const identity = status ? status.identity : null
  if (!identity || typeof identity !== 'object') {
    reasons.push({ code: CODES.IDENTITY_MISSING })
    return { ok: false, reasons, summary: 'hostLoaded without identity cannot prove which code is loaded' }
  }
  if (identity.sourceCommit !== manifest.sourceCommit) reasons.push({ code: CODES.SOURCE_COMMIT_MISMATCH })
  if (identity.digest !== manifest.digest) reasons.push({ code: CODES.DIGEST_MISMATCH })
  if (typeof identity.fileCount === 'number' && identity.fileCount !== manifest.fileCount) {
    reasons.push({ code: CODES.FILE_COUNT_MISMATCH })
  }
  if (Array.isArray(identity.files)) {
    const byPath = new Map(identity.files.map((f) => [f.path, f]))
    for (const entry of manifest.files) {
      const found = byPath.get(entry.path)
      if (!found || found.sha256 !== entry.sha256) reasons.push({ code: CODES.FILE_HASH_MISMATCH, path: entry.path })
    }
  }
  return {
    ok: reasons.length === 0,
    reasons,
    summary: reasons.length === 0 ? 'loaded identity matches the release manifest' : 'loaded identity does not match',
  }
}

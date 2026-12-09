// V5.2-G3.6.4.1: strict Host identity verification.
//
// Strictness rules (all mandatory):
//   - manifest: valid schema, 40-hex sourceCommit, 64-hex digest, integer
//     fileCount equal to files.length, integer totalBytes equal to the file
//     sum, unique valid paths, per-file 64-hex hashes;
//   - identity: `valid === true` and `verification.consistent === true`
//     (missing is a failure, not a warning);
//   - identity.sourceCommit must be a 40-hex SHA equal to the manifest's;
//   - identity.files must be unique and map one-to-one onto manifest.files,
//     with matching bytes and sha256;
//   - recomputed aggregate digest must equal manifest.digest.
//
// Limitation kept on purpose: index.js, build-identity.js and load-probe.js are
// outside the in-process hash bracket, so this is a load-time self-attestation.
import { digestEntries, SCHEMA } from './g364-release.js'
import { checkRelativePath } from './g364-backup.js'

const SHA40 = /^[0-9a-f]{40}$/
const SHA64 = /^[0-9a-f]{64}$/

export const CODES = Object.freeze({
  IDENTITY_MISSING: 'HOST_IDENTITY_MISSING',
  HOST_NOT_LOADED: 'HOST_NOT_LOADED',
  IDENTITY_INVALID: 'IDENTITY_INVALID',
  IDENTITY_INCONSISTENT: 'LOAD_INCONSISTENT',
  SOURCE_COMMIT_MISMATCH: 'SOURCE_COMMIT_MISMATCH',
  SOURCE_COMMIT_FORMAT: 'SOURCE_COMMIT_FORMAT',
  DIGEST_MISMATCH: 'DIGEST_MISMATCH',
  FILE_COUNT_MISMATCH: 'FILE_COUNT_MISMATCH',
  FILE_HASH_MISMATCH: 'FILE_HASH_MISMATCH',
  BYTES_MISMATCH: 'BYTES_MISMATCH',
  PATH_DUPLICATE: 'PATH_DUPLICATE',
  FILE_EXTRA: 'FILE_EXTRA',
  FILE_MISSING: 'FILE_MISSING',
  MANIFEST_INVALID: 'MANIFEST_INVALID',
})

export function validateReleaseManifest(manifest) {
  const problems = []
  const bad = (code, path) => problems.push({ code, ...(path ? { path } : {}) })
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return { ok: false, problems: [{ code: CODES.MANIFEST_INVALID }] }
  if (manifest.schema !== SCHEMA) bad(CODES.MANIFEST_INVALID)
  if (typeof manifest.sourceCommit !== 'string' || !SHA40.test(manifest.sourceCommit)) bad(CODES.SOURCE_COMMIT_FORMAT)
  if (typeof manifest.digest !== 'string' || !SHA64.test(manifest.digest)) bad(CODES.MANIFEST_INVALID)
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    bad(CODES.MANIFEST_INVALID)
    return { ok: false, problems }
  }
  const seen = new Set()
  let sum = 0
  for (const entry of manifest.files) {
    if (!entry || typeof entry !== 'object') {
      bad(CODES.MANIFEST_INVALID)
      continue
    }
    if (typeof entry.path !== 'string' || entry.path.length === 0) bad(CODES.MANIFEST_INVALID, entry.path)
    for (const problem of checkRelativePath(entry.path, seen)) problems.push(problem)
    if (typeof entry.path === 'string') seen.add(entry.path)
    if (!Number.isInteger(entry.bytes) || entry.bytes < 0) bad(CODES.MANIFEST_INVALID, entry.path)
    else sum += entry.bytes
    if (typeof entry.sha256 !== 'string' || !SHA64.test(entry.sha256)) bad(CODES.FILE_HASH_MISMATCH, entry.path)
  }
  if (!Number.isInteger(manifest.fileCount) || manifest.fileCount !== manifest.files.length) bad(CODES.FILE_COUNT_MISMATCH)
  if (!Number.isInteger(manifest.totalBytes) || manifest.totalBytes !== sum) bad(CODES.MANIFEST_INVALID)
  if (problems.length === 0 && manifest.digest !== digestEntries(manifest.files)) bad(CODES.DIGEST_MISMATCH)
  return { ok: problems.length === 0, problems }
}

export function evaluateHostIdentity({ status, manifest } = {}) {
  const reasons = []
  const manifestCheck = validateReleaseManifest(manifest)
  if (!manifestCheck.ok) {
    return { ok: false, reasons: manifestCheck.problems, summary: 'release manifest invalid' }
  }
  if (!status || status.hostLoaded !== true) reasons.push({ code: CODES.HOST_NOT_LOADED })
  const identity = status ? status.identity : null
  if (!identity || typeof identity !== 'object') {
    reasons.push({ code: CODES.IDENTITY_MISSING })
    return { ok: false, reasons, summary: 'hostLoaded without identity cannot prove which code is loaded' }
  }
  if (identity.valid !== true) reasons.push({ code: CODES.IDENTITY_INVALID })
  if (!identity.verification || identity.verification.consistent !== true) reasons.push({ code: CODES.IDENTITY_INCONSISTENT })
  if (typeof identity.sourceCommit !== 'string' || !SHA40.test(identity.sourceCommit)) {
    reasons.push({ code: CODES.SOURCE_COMMIT_FORMAT })
  } else if (identity.sourceCommit !== manifest.sourceCommit) {
    reasons.push({ code: CODES.SOURCE_COMMIT_MISMATCH })
  }

  if (!Array.isArray(identity.files)) {
    reasons.push({ code: CODES.IDENTITY_INVALID })
    return { ok: false, reasons, summary: 'identity carries no file list' }
  }
  const seen = new Set()
  for (const file of identity.files) {
    if (!file || typeof file.path !== 'string') {
      reasons.push({ code: CODES.IDENTITY_INVALID })
      continue
    }
    // The identity's own paths are untrusted input too: a malicious path must
    // fail even when the manifest happens to contain the very same path.
    for (const problem of checkRelativePath(file.path, seen)) reasons.push(problem)
    seen.add(file.path)
    if (typeof file.sha256 !== 'string' || !SHA64.test(file.sha256)) {
      reasons.push({ code: CODES.FILE_HASH_MISMATCH, path: file.path })
    }
  }
  const manifestByPath = new Map(manifest.files.map((f) => [f.path, f]))
  const identityByPath = new Map(identity.files.map((f) => [f.path, f]))
  for (const entry of manifest.files) {
    const found = identityByPath.get(entry.path)
    if (!found) {
      reasons.push({ code: CODES.FILE_MISSING, path: entry.path })
      continue
    }
    if (found.sha256 !== entry.sha256) reasons.push({ code: CODES.FILE_HASH_MISMATCH, path: entry.path })
    const bytes = Number.isInteger(found.bytes) ? found.bytes : found.size
    if (bytes !== entry.bytes) reasons.push({ code: CODES.BYTES_MISMATCH, path: entry.path })
  }
  for (const file of identity.files) {
    if (!manifestByPath.has(file.path)) reasons.push({ code: CODES.FILE_EXTRA, path: file.path })
  }
  if (identity.files.length !== manifest.fileCount) reasons.push({ code: CODES.FILE_COUNT_MISMATCH })

  const identityEntries = identity.files
    .filter((f) => Number.isInteger(f.bytes ?? f.size) && typeof f.sha256 === 'string')
    .map((f) => ({ path: f.path, bytes: f.bytes ?? f.size, sha256: f.sha256 }))
  const digest = identityEntries.length === identity.files.length ? digestEntries(identityEntries) : null
  if (digest === null) reasons.push({ code: CODES.IDENTITY_INVALID })
  else if (identity.digest !== undefined && identity.digest !== digest) reasons.push({ code: CODES.DIGEST_MISMATCH })
  else if (digest !== manifest.digest) reasons.push({ code: CODES.DIGEST_MISMATCH })

  return {
    ok: reasons.length === 0,
    reasons,
    summary: reasons.length === 0 ? 'loaded identity matches the release manifest' : 'loaded identity does not match',
  }
}




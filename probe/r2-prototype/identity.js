// R2 identity: a build identity computed from the exact files that make up the
// prototype. It is deliberate about what it can and cannot prove:
//
//  - it binds a source commit to a set of file hashes and a digest;
//  - it detects "running files differ from the manifest";
//  - it is SELF-ATTESTED: the process that checks it is itself untrusted code,
//    so it cannot prove to a third party that the code was not modified before
//    the check. See ARCHITECTURE.md, limitation L1.
import { createHash } from 'node:crypto'

export const IDENTITY_VERSION = 'r2-identity-1'

export class IdentityError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'IdentityError'
    this.code = code
  }
}

export function sha256(value) {
  const hash = createHash('sha256')
  hash.update(Buffer.isBuffer(value) ? value : Buffer.from(String(value), 'utf8'))
  return hash.digest('hex')
}

export function isSafeRelativeName(name) {
  if (typeof name !== 'string' || name.length === 0 || name.length > 128) return false
  if (name.includes('\\') || name.includes('\0')) return false
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) return false
  const parts = name.split('/')
  return parts.every((part) => part !== '' && part !== '.' && part !== '..')
}

export function computeDigest(fileHashes) {
  const lines = Object.keys(fileHashes)
    .sort()
    .map((name) => `${name}\t${fileHashes[name]}\n`)
    .join('')
  return sha256(lines)
}

export function buildIdentity({ sourceCommit, files }) {
  if (typeof sourceCommit !== 'string' || !/^[0-9a-f]{40}$/.test(sourceCommit)) {
    throw new IdentityError('IDENTITY_SOURCE_INVALID', 'sourceCommit must be a full 40-hex commit id')
  }
  const names = Object.keys(files ?? {}).sort()
  if (names.length === 0) throw new IdentityError('IDENTITY_EMPTY', 'identity needs at least one file')
  const hashes = {}
  for (const name of names) {
    if (!isSafeRelativeName(name)) throw new IdentityError('IDENTITY_FILE_INVALID', `unsafe file name: ${name}`)
    hashes[name] = sha256(files[name])
  }
  return Object.freeze({
    version: IDENTITY_VERSION,
    sourceCommit,
    files: Object.freeze(hashes),
    digest: computeDigest(hashes),
  })
}

/**
 * Verify the running files against a manifest.
 *
 * @param {object} args
 * @param {object} args.manifest   identity produced by buildIdentity()
 * @param {string} [args.sourceCommit] commit the running build claims / is pinned to
 * @param {object} args.files      file name -> current content
 * @param {string} [args.expectedCommit] commit the caller expects
 * @param {boolean} [args.allowExtraFiles]
 * @returns {{ok: true, sourceCommit: string, digest: string, files: string[]}}
 */
export function verifyIdentity({ manifest, sourceCommit, files, expectedCommit, allowExtraFiles = false }) {
  if (!manifest || typeof manifest !== 'object') {
    throw new IdentityError('IDENTITY_MISSING', 'no identity manifest provided')
  }
  if (manifest.version !== IDENTITY_VERSION) {
    throw new IdentityError('IDENTITY_INVALID', `unsupported identity version: ${manifest.version}`)
  }
  if (expectedCommit && manifest.sourceCommit !== expectedCommit) {
    throw new IdentityError('IDENTITY_MISMATCH', `manifest commit ${manifest.sourceCommit} != expected ${expectedCommit}`)
  }
  if (sourceCommit && sourceCommit !== manifest.sourceCommit) {
    throw new IdentityError('IDENTITY_MISMATCH', `running build ${sourceCommit} != manifest ${manifest.sourceCommit}`)
  }
  const manifestNames = Object.keys(manifest.files ?? {}).sort()
  if (manifestNames.length === 0) throw new IdentityError('IDENTITY_INVALID', 'manifest has no files')
  const current = files ?? {}
  if (!allowExtraFiles) {
    for (const name of Object.keys(current)) {
      if (!manifestNames.includes(name)) {
        throw new IdentityError('IDENTITY_MISMATCH', `unlisted file present: ${name}`)
      }
    }
  }
  const verified = {}
  for (const name of manifestNames) {
    if (!(name in current)) throw new IdentityError('IDENTITY_MISMATCH', `missing file: ${name}`)
    verified[name] = sha256(current[name])
    if (verified[name] !== manifest.files[name]) {
      throw new IdentityError('IDENTITY_MISMATCH', `hash mismatch for ${name}`)
    }
  }
  const digest = computeDigest(verified)
  if (digest !== manifest.digest) throw new IdentityError('IDENTITY_MISMATCH', 'digest mismatch')
  return Object.freeze({ ok: true, sourceCommit: manifest.sourceCommit, digest, files: Object.freeze(manifestNames) })
}

// TEST ONLY — T7.1-A isolated prototype. Signed manifest (JCS) with strict schema.
import { canonicalize, strictParse } from './jcs.js';
import { sha256Hex, signText, verifyText } from './keys.js';

export const MANIFEST_KEYS = ['name', 'version', 'sourceCommit', 'files', 'createdAt'];
const FILE_KEYS = ['path', 'sha256', 'size'];
const SIG_KEYS = ['keyId', 'alg', 'c14n', 'value'];

export function validatePath(path) {
  if (typeof path !== 'string' || path.length === 0 || path.length > 512) throw new Error('E_PATH_SHAPE');
  if (/[\u0000-\u001f\u007f]/.test(path)) throw new Error('E_PATH_CONTROL');
  if (path.includes('\\')) throw new Error('E_PATH_BACKSLASH');
  if (path.startsWith('/')) throw new Error('E_PATH_ABSOLUTE');
  if (/^[A-Za-z]:/.test(path)) throw new Error('E_PATH_DRIVE');
  if (path.endsWith('/')) throw new Error('E_PATH_TRAILING_SLASH');
  const segments = path.split('/');
  for (const segment of segments) {
    if (segment === '' ) throw new Error('E_PATH_EMPTY_SEGMENT');
    if (segment === '.') throw new Error('E_PATH_DOT');
    if (segment === '..') throw new Error('E_PATH_TRAVERSAL');
  }
  return true;
}

function exactKeys(obj, allowed, label) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error(`E_SCHEMA ${label}`);
  const keys = Object.keys(obj).sort();
  if (JSON.stringify(keys) !== JSON.stringify([...allowed].sort())) throw new Error(`E_SCHEMA_KEYS ${label}`);
}

export function validateManifestBody(body) {
  exactKeys(body, MANIFEST_KEYS, 'manifest');
  if (typeof body.name !== 'string' || body.name.length === 0) throw new Error('E_MANIFEST_NAME');
  if (typeof body.version !== 'string' || !/^[0-9A-Za-z.+-]{1,32}$/.test(body.version)) throw new Error('E_MANIFEST_VERSION');
  if (typeof body.sourceCommit !== 'string' || !/^[0-9a-f]{40}$/.test(body.sourceCommit)) throw new Error('E_MANIFEST_COMMIT');
  if (typeof body.createdAt !== 'string' || Number.isNaN(Date.parse(body.createdAt))) throw new Error('E_MANIFEST_CREATED_AT');
  if (!Array.isArray(body.files) || body.files.length === 0) throw new Error('E_MANIFEST_FILES');
  let previous = null;
  const seen = new Set();
  for (const file of body.files) {
    exactKeys(file, FILE_KEYS, 'file');
    validatePath(file.path);
    if (seen.has(file.path)) throw new Error(`E_MANIFEST_DUPLICATE_PATH ${file.path}`);
    seen.add(file.path);
    if (previous !== null && !(previous < file.path)) throw new Error(`E_MANIFEST_UNSORTED ${file.path}`);
    previous = file.path;
    if (!Number.isInteger(file.size) || file.size < 0) throw new Error(`E_MANIFEST_SIZE ${file.path}`);
    if (typeof file.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(file.sha256)) throw new Error(`E_MANIFEST_SHA ${file.path}`);
  }
  return true;
}

export function releaseDigestOf(body) {
  validateManifestBody(body);
  return sha256Hex(Buffer.from(canonicalize(body), 'utf8'));
}

export function signManifest({ body, privateKey, keyId }) {
  validateManifestBody(body);
  return {
    body,
    sig: { keyId, alg: 'Ed25519', c14n: 'JCS', value: signText(privateKey, canonicalize(body)) },
  };
}

export function verifyManifest({ body, sig, publicKeyB64, expectedKeyId, expectedName }) {
  try {
    validateManifestBody(body);
    exactKeys(sig, SIG_KEYS, 'sig');
    if (sig.alg !== 'Ed25519') return { ok: false, errors: ['E_MANIFEST_SIG_ALG'] };
    if (sig.c14n !== 'JCS') return { ok: false, errors: ['E_MANIFEST_SIG_C14N'] };
    if (typeof sig.keyId !== 'string' || sig.keyId.length === 0) return { ok: false, errors: ['E_MANIFEST_SIG_KEYID'] };
    if (expectedKeyId && sig.keyId !== expectedKeyId) return { ok: false, errors: ['E_MANIFEST_SIG_KEYID_MISMATCH'] };
    if (expectedName && body.name !== expectedName) return { ok: false, errors: ['E_MANIFEST_NAME_MISMATCH'] };
    if (!verifyText(publicKeyB64, canonicalize(body), sig.value)) return { ok: false, errors: ['E_MANIFEST_SIG'] };
    return { ok: true, errors: [], releaseDigest: sha256Hex(Buffer.from(canonicalize(body), 'utf8')) };
  } catch (error) {
    return { ok: false, errors: [error.message] };
  }
}

export function parseManifestJson(text) {
  const value = strictParse(text);
  if (value && typeof value === 'object' && Object.keys(value).sort().join(',') === 'body,sig') {
    validateManifestBody(value.body);
    return value;
  }
  validateManifestBody(value);
  return { body: value };
}

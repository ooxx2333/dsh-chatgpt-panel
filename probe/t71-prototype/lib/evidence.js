// TEST ONLY — T7.1-A.1 isolated prototype. Creator evidence with independent issuer signatures.
// The auditor never trusts a self-reported "verificationResult": it verifies this object itself.
import crypto from 'node:crypto';
import { canonicalize } from './jcs.js';
import { generateEd25519, publicKeyB64, sha256Hex, signText, unb64, verifyText } from './keys.js';

// Strict SPKI/Ed25519 public-key validation. Returns false for null, numbers, bad Base64,
// non-DER bodies, wrong key types and any input that makes the runtime throw.
export function isPublicKeyB64(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096) return false;
  if (value.length % 4 !== 0) return false;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return false;
  try {
    const der = Buffer.from(value, 'base64');
    // Ed25519 SubjectPublicKeyInfo is a 44-byte short-form DER sequence.
    if (der.length !== 44 || der[0] !== 0x30 || der[1] !== der.length - 2) return false;
    const key = crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
    return key.asymmetricKeyType === 'ed25519';
  } catch {
    return false;
  }
}

export const EVIDENCE_KEYS = [
  'evidenceVersion', 'type', 'issuerKeyId', 'receiptPublicKeyHash', 'installId', 'buildCertSerial',
  'buildSha256', 'creationEventId', 'createdAt', 'nonce', 'signatureAlgorithm', 'signature',
];
const EVENT_RE = /^[A-Za-z0-9_-]{16,128}$/;
export const WEAK_TYPES = ['tpm-certify-creation'];
export const STRONG_TYPES = ['protected-install-transaction'];
// TPM2_ActivateCredential only binds EK/AK on the same TPM; it is not a creator-identity proof.
export const BINDING_ONLY_TYPES = ['tpm-activate-credential'];
const FRESH_PAST_MS = 15 * 60 * 1000;
const FRESH_FUTURE_MS = 5 * 60 * 1000;

function exactKeys(obj, allowed, label) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error(`E_SCHEMA ${label}`);
  const keys = Object.keys(obj).sort();
  if (JSON.stringify(keys) !== JSON.stringify([...allowed].sort())) throw new Error(`E_SCHEMA_KEYS ${label}`);
}

export function createEvidenceIssuer({ issuerKeyId, now = Date.now() } = {}) {
  const kp = generateEd25519();
  return { issuerKeyId, publicKey: publicKeyB64(kp.publicKey), privateKey: kp.privateKey, createdAt: new Date(now).toISOString() };
}

export function issueCreatorEvidence({
  issuer,
  type,
  receiptPublicKey,
  installId,
  buildCertSerial,
  buildSha256,
  creationEventId,
  nonce,
  createdAt,
  now = Date.now(),
}) {
  const body = {
    evidenceVersion: 1,
    type,
    issuerKeyId: issuer.issuerKeyId,
    receiptPublicKeyHash: sha256Hex(unb64(receiptPublicKey)),
    installId,
    buildCertSerial,
    buildSha256,
    creationEventId,
    createdAt: createdAt ?? new Date(now).toISOString(),
    nonce,
    signatureAlgorithm: 'Ed25519',
  };
  return { ...body, signature: signText(issuer.privateKey, canonicalize(body)) };
}

export function verifyCreatorEvidence({
  evidence,
  trustStore,
  receiptPublicKey,
  installId,
  buildCertSerial,
  buildSha256,
  nonce,
  trustedNow,
  state,
}) {
  const errors = [];
  const invalid = (code) => ({ ok: false, errors: [code], capability: { weak: false, strong: false } });
  if (!isPublicKeyB64(receiptPublicKey)) return invalid('E_EVIDENCE_RECEIPT_PUBKEY');
  if (typeof trustedNow !== 'number' || !Number.isFinite(trustedNow)) return invalid('E_EVIDENCE_TRUSTED_NOW');
  try {
  try {
    exactKeys(evidence, EVIDENCE_KEYS, 'creatorEvidence');
  } catch (error) {
    return { ok: false, errors: [error.message], capability: { weak: false, strong: false } };
  }
  if (evidence.evidenceVersion !== 1) errors.push('E_EVIDENCE_VERSION');
  if (evidence.signatureAlgorithm !== 'Ed25519') errors.push('E_EVIDENCE_ALG');
  if (![...WEAK_TYPES, ...STRONG_TYPES, ...BINDING_ONLY_TYPES].includes(evidence.type)) errors.push('E_EVIDENCE_TYPE');

  const issuerPublicKey = trustStore?.[evidence.issuerKeyId];
  if (typeof issuerPublicKey !== 'string') {
    errors.push('E_EVIDENCE_ISSUER_UNKNOWN');
  } else {
    const { signature, ...rest } = evidence;
    if (!verifyText(issuerPublicKey, canonicalize(rest), signature)) errors.push('E_EVIDENCE_SIG');
  }

  if (evidence.receiptPublicKeyHash !== sha256Hex(unb64(receiptPublicKey))) errors.push('E_EVIDENCE_RECEIPT_KEY_HASH');
  if (evidence.installId !== installId) errors.push('E_EVIDENCE_INSTALL_ID');
  if (evidence.buildCertSerial !== buildCertSerial) errors.push('E_EVIDENCE_BUILD_SERIAL');
  if (evidence.buildSha256 !== buildSha256) errors.push('E_EVIDENCE_BUILD_SHA');

  if (typeof evidence.creationEventId !== 'string' || !EVENT_RE.test(evidence.creationEventId)) errors.push('E_EVIDENCE_EVENT_ID');
  else if (state?.seenEvents?.has(evidence.creationEventId)) errors.push('E_EVIDENCE_REPLAY');

  if (evidence.nonce !== nonce) errors.push('E_EVIDENCE_NONCE');

  const createdAt = Date.parse(evidence.createdAt);
  if (Number.isNaN(createdAt)) errors.push('E_EVIDENCE_CREATED_AT');
  else if (createdAt > trustedNow + FRESH_FUTURE_MS) errors.push('E_EVIDENCE_FUTURE');
  else if (createdAt < trustedNow - FRESH_PAST_MS) errors.push('E_EVIDENCE_EXPIRED');

  const capability = {
    weak: WEAK_TYPES.includes(evidence.type),
    strong: STRONG_TYPES.includes(evidence.type),
    bindingOnly: BINDING_ONLY_TYPES.includes(evidence.type),
  };
  if (errors.length === 0 && state?.seenEvents) state.seenEvents.add(evidence.creationEventId);
    return { ok: errors.length === 0, errors, capability };
  } catch (error) {
    return { ok: false, errors: ['E_EVIDENCE_EXCEPTION', String(error?.message ?? error)], capability: { weak: false, strong: false } };
  }
}

// The audit decision: claimed levels are only honoured when the evidence verifies independently.
export function decideEvidenceLevels(levels, verification, { chainOk }) {
  const errors = [];
  try {
    exactKeys(levels, ['approvedEnrollmentKey', 'createdUnderApprovedBuildContext', 'createdByApprovedVerifier'], 'evidenceLevels');
  } catch (error) {
    return { ok: false, errors: [error.message], normalized: null };
  }
  const allowed = ['true', 'false', 'unknown'];
  for (const key of ['approvedEnrollmentKey', 'createdUnderApprovedBuildContext', 'createdByApprovedVerifier']) {
    if (!allowed.includes(levels[key])) return { ok: false, errors: [`E_EVIDENCE_VALUE ${key}`], normalized: null };
  }
  if (levels.approvedEnrollmentKey !== 'true' && chainOk) errors.push('E_EVIDENCE_ENROLLMENT_CLAIM');

  const capability = verification?.capability ?? { weak: false, strong: false };
  const verified = Boolean(verification?.ok);
  let weak = 'unknown';
  let strong = 'unknown';
  if (levels.createdUnderApprovedBuildContext === 'true') {
    if (!verified) errors.push('E_EVIDENCE_WEAK_UNVERIFIED');
    else if (!capability.weak) errors.push('E_EVIDENCE_WEAK_UNSUPPORTED');
    else weak = 'true';
  }
  if (levels.createdByApprovedVerifier === 'true') {
    if (!verified) errors.push('E_EVIDENCE_STRONG_UNVERIFIED');
    else if (!capability.strong) errors.push('E_EVIDENCE_STRONG_UNSUPPORTED');
    else strong = 'true';
  }
  if (strong === 'true' && levels.createdUnderApprovedBuildContext === 'false') errors.push('E_EVIDENCE_CONFLICT');
  return {
    ok: errors.length === 0,
    errors,
    normalized: {
      approvedEnrollmentKey: chainOk ? 'true' : 'unknown',
      createdUnderApprovedBuildContext: weak,
      createdByApprovedVerifier: strong,
    },
  };
}

// Legacy policy-only helper retained for the original T7.1-A unit tests. NOT used by the auditor.
export function normalizeEvidence(levels, creatorEvidence, { chainOk }) {
  const errors = [];
  try {
    exactKeys(levels, ['approvedEnrollmentKey', 'createdUnderApprovedBuildContext', 'createdByApprovedVerifier'], 'evidenceLevels');
  } catch (error) {
    return { ok: false, errors: [error.message], normalized: null };
  }
  const LEVELS = ['true', 'false', 'unknown'];
  for (const key of ['approvedEnrollmentKey', 'createdUnderApprovedBuildContext', 'createdByApprovedVerifier']) {
    if (!LEVELS.includes(levels[key])) return { ok: false, errors: [`E_EVIDENCE_VALUE ${key}`], normalized: null };
  }
  const proof = creatorEvidence;
  const proofPass = Boolean(proof && typeof proof === 'object' && proof.verificationResult === 'pass');
  if (levels.createdUnderApprovedBuildContext === 'true' && !(proofPass && WEAK_TYPES.includes(proof.type))) errors.push('E_EVIDENCE_WEAK_UNSUPPORTED');
  if (levels.createdByApprovedVerifier === 'true' && !(proofPass && STRONG_TYPES.includes(proof.type))) errors.push('E_EVIDENCE_STRONG_UNSUPPORTED');
  if (levels.createdByApprovedVerifier === 'true' && levels.createdUnderApprovedBuildContext === 'false') errors.push('E_EVIDENCE_CONFLICT');
  if (levels.approvedEnrollmentKey !== 'true' && chainOk) errors.push('E_EVIDENCE_ENROLLMENT_CLAIM');
  return {
    ok: errors.length === 0,
    errors,
    normalized: {
      approvedEnrollmentKey: chainOk ? 'true' : 'unknown',
      createdUnderApprovedBuildContext: levels.createdUnderApprovedBuildContext === 'true' && proofPass ? 'true' : 'unknown',
      createdByApprovedVerifier: levels.createdByApprovedVerifier === 'true' && proofPass ? 'true' : 'unknown',
    },
  };
}

// TEST ONLY — T7.1-A isolated prototype. External auditor: independent verification.
// Does not trust the verifier's own result field; recomputes chain, manifest, CRL and evidence.
import { canonicalize } from './jcs.js';
import { verifyManifest } from './manifest.js';
import { verifyChain } from './certs.js';
import { verifyCrl, isRevoked } from './crl.js';
import { verifyText } from './keys.js';

export const NONCE_RE = /^[A-Za-z0-9_-]{16,128}$/;
const TOP_KEYS = ['receiptVersion', 'nonce', 'epoch', 'releaseDigest', 'verifier', 'certs', 'receiptPublicKey', 'evidenceLevels', 'creatorEvidence', 'revocation', 'verdict', 'issuedAt'];
const LEVEL_KEYS = ['approvedEnrollmentKey', 'createdUnderApprovedBuildContext', 'createdByApprovedVerifier'];
const LEVELS = ['true', 'false', 'unknown'];
const WEAK_TYPES = ['tpm-certify-creation'];
const STRONG_TYPES = ['protected-install-transaction', 'tpm-activate-credential'];

function exactKeys(obj, allowed, label) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error(`E_SCHEMA ${label}`);
  const keys = Object.keys(obj).sort();
  if (JSON.stringify(keys) !== JSON.stringify([...allowed].sort())) throw new Error(`E_SCHEMA_KEYS ${label}`);
}

export function normalizeEvidence(levels, creatorEvidence, { chainOk }) {
  const errors = [];
  try {
    exactKeys(levels, LEVEL_KEYS, 'evidenceLevels');
  } catch (error) {
    return { ok: false, errors: [error.message], normalized: null };
  }
  for (const key of LEVEL_KEYS) {
    if (!LEVELS.includes(levels[key])) return { ok: false, errors: [`E_EVIDENCE_VALUE ${key}`], normalized: null };
  }
  const proof = creatorEvidence;
  const proofPass = Boolean(
    proof && typeof proof === 'object' && proof.verificationResult === 'pass'
      && typeof proof.type === 'string' && typeof proof.issuer === 'string' && typeof proof.verifier === 'string',
  );
  if (levels.createdUnderApprovedBuildContext === 'true' && !(proofPass && WEAK_TYPES.includes(proof.type))) {
    errors.push('E_EVIDENCE_WEAK_UNSUPPORTED');
  }
  if (levels.createdByApprovedVerifier === 'true' && !(proofPass && STRONG_TYPES.includes(proof.type))) {
    errors.push('E_EVIDENCE_STRONG_UNSUPPORTED');
  }
  if (levels.createdByApprovedVerifier === 'true' && levels.createdUnderApprovedBuildContext === 'false') {
    errors.push('E_EVIDENCE_CONFLICT');
  }
  if (levels.approvedEnrollmentKey !== 'true' && chainOk) {
    errors.push('E_EVIDENCE_ENROLLMENT_CLAIM');
  }
  return {
    ok: errors.length === 0,
    errors,
    normalized: {
      approvedEnrollmentKey: chainOk ? 'true' : 'unknown',
      createdUnderApprovedBuildContext: levels.createdUnderApprovedBuildContext,
      createdByApprovedVerifier: levels.createdByApprovedVerifier,
    },
  };
}

export function createAuditState() {
  return { seenNonces: new Set(), lastEpochByKey: new Map(), lastCrlEpoch: undefined };
}

// trustedNow MUST come from the auditor's own trusted clock, never from the receipt.
export function verifyReceipt({
  receipt,
  manifestBody,
  manifestSig,
  rootPublicKey,
  trustedNow,
  expected = {},
  state = createAuditState(),
}) {
  const errors = [];
  const notes = {};
  try {
    if (!receipt || typeof receipt !== 'object' || !receipt.body || typeof receipt.sig !== 'string') {
      return { ok: false, matchAllowed: false, verdict: 'UNKNOWN', errors: ['E_RECEIPT_SHAPE'], evidence: null };
    }
    const body = receipt.body;
    exactKeys(body, TOP_KEYS, 'receipt');
    if (body.receiptVersion !== 1) errors.push('E_RECEIPT_VERSION');
    if (typeof body.nonce !== 'string' || !NONCE_RE.test(body.nonce)) errors.push('E_RECEIPT_NONCE');
  if (expected.nonce && body.nonce !== expected.nonce) errors.push('E_NONCE_MISMATCH');
    if (!Number.isInteger(body.epoch) || body.epoch < 1) errors.push('E_RECEIPT_EPOCH');
    exactKeys(body.evidenceLevels, LEVEL_KEYS, 'evidenceLevels');
    exactKeys(body.revocation, ['crl'], 'revocation');
  } catch (error) {
    return { ok: false, matchAllowed: false, verdict: 'UNKNOWN', errors: [error.message], evidence: null };
  }
  const body = receipt.body;

  const chain = verifyChain({
    buildCert: body.certs.build,
    installCert: body.certs.install,
    rootPublicKey,
    trustedNow,
    expectedBuildSha256: expected.buildSha256,
    allowedVersions: expected.version ? [expected.version] : undefined,
  });
  if (!chain.ok) errors.push(...chain.errors);
  const installPub = chain.install?.subjectPublicKey;
  if (installPub !== body.receiptPublicKey) errors.push('E_RECEIPT_PUBKEY_MISMATCH');
  if (!verifyText(body.receiptPublicKey, canonicalize(body), receipt.sig)) errors.push('E_RECEIPT_SIG');

  const manifestCheck = verifyManifest({
    body: manifestBody,
    sig: manifestSig,
    publicKeyB64: chain.build?.subjectPublicKey,
    expectedKeyId: expected.keyId ?? 'build',
    expectedName: expected.name,
  });
  if (!manifestCheck.ok) errors.push(...manifestCheck.errors);
  if (manifestCheck.releaseDigest !== body.releaseDigest) errors.push('E_RELEASE_DIGEST_MISMATCH');
  if (manifestBody?.version !== body.verifier?.version) errors.push('E_MANIFEST_VERSION_MISMATCH');

  const evidence = normalizeEvidence(body.evidenceLevels, body.creatorEvidence, { chainOk: chain.ok });
  if (!evidence.ok) errors.push(...evidence.errors);

  const crlCheck = verifyCrl({
    crl: body.revocation.crl,
    rootPublicKey,
    trustedNow,
    lastEpoch: state.lastCrlEpoch,
  });
  let crlStatus = crlCheck.status;
  if (!crlCheck.ok) errors.push(...crlCheck.errors);
  if (crlCheck.ok) {
    if (isRevoked(body.revocation.crl.body, body.certs.install?.body?.serial)
      || isRevoked(body.revocation.crl.body, body.certs.build?.body?.serial)) {
      crlStatus = 'REVOKED';
      errors.push('E_CERT_REVOKED');
    }
  }
  notes.crlStatus = crlStatus;

  if (state.seenNonces.has(body.nonce)) errors.push('E_NONCE_REPLAY');
  const lastEpoch = state.lastEpochByKey.get(body.receiptPublicKey) ?? 0;
  if (body.epoch <= lastEpoch) errors.push('E_EPOCH_ROLLBACK');

  const issuedAt = Date.parse(body.issuedAt);
  if (Number.isNaN(issuedAt)) errors.push('E_RECEIPT_ISSUED_AT');
  else if (issuedAt > trustedNow + 5 * 60 * 1000) errors.push('E_RECEIPT_FUTURE');

  if (body.verdict === 'PASS' && crlStatus !== 'FRESH') errors.push('E_VERDICT_INCONSISTENT');

  const matchAllowed = errors.length === 0 && body.verdict === 'PASS' && crlStatus === 'FRESH';
  if (matchAllowed) {
    state.seenNonces.add(body.nonce);
    state.lastEpochByKey.set(body.receiptPublicKey, body.epoch);
    state.lastCrlEpoch = body.revocation.crl.body.epoch;
  }
  return {
    ok: errors.length === 0,
    matchAllowed,
    verdict: matchAllowed ? 'PASS' : 'UNKNOWN',
    revocation: { status: crlStatus, matchAllowed: crlStatus === 'FRESH' },
    evidence: evidence.normalized,
    errors,
    notes,
  };
}

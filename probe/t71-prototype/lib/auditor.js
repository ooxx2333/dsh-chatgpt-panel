// TEST ONLY — T7.1-A isolated prototype. External auditor: independent verification.
// Does not trust the verifier's own result field; recomputes chain, manifest, CRL and evidence.
import { canonicalize } from './jcs.js';
import { verifyManifest } from './manifest.js';
import { verifyChain } from './certs.js';
import { verifyCrl, isRevoked } from './crl.js';
import { verifyText } from './keys.js';
import { verifyCreatorEvidence, decideEvidenceLevels, normalizeEvidence, isPublicKeyB64 } from './evidence.js';

export { normalizeEvidence };

export const NONCE_RE = /^[A-Za-z0-9_-]{16,128}$/;
const TOP_KEYS = ['receiptVersion', 'nonce', 'epoch', 'releaseDigest', 'verifier', 'certs', 'receiptPublicKey', 'evidenceLevels', 'creatorEvidence', 'revocation', 'verdict', 'issuedAt'];
const LEVEL_KEYS = ['approvedEnrollmentKey', 'createdUnderApprovedBuildContext', 'createdByApprovedVerifier'];

function exactKeys(obj, allowed, label) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error(`E_SCHEMA ${label}`);
  const keys = Object.keys(obj).sort();
  if (JSON.stringify(keys) !== JSON.stringify([...allowed].sort())) throw new Error(`E_SCHEMA_KEYS ${label}`);
}

export function createAuditState() {
  return { seenNonces: new Set(), lastEpochByKey: new Map(), lastCrlEpoch: undefined, seenEvents: new Set() };
}

// trustedNow MUST come from the auditor's own trusted clock, never from the receipt.
export function verifyReceipt(args) {
  try {
    return verifyReceiptInner(args);
  } catch (error) {
    return {
      ok: false, matchAllowed: false, verdict: 'UNKNOWN',
      errors: ['E_AUDIT_EXCEPTION', String(error?.message ?? error)], evidence: null,
    };
  }
}

function verifyReceiptInner({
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

  // P1: the trusted clock must be a real finite number; never fall back to Date.now().
  if (typeof trustedNow !== 'number' || !Number.isFinite(trustedNow)) {
    return {
      ok: false, matchAllowed: false, verdict: 'UNKNOWN',
      errors: ['E_TRUSTED_NOW'], evidence: null, notes: { trustedNowValid: false },
    };
  }
  // P2: the receipt public key must be a structurally valid Ed25519 SPKI key.
  if (!isPublicKeyB64(body.receiptPublicKey)) errors.push('E_RECEIPT_PUBKEY');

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

  const claimsHigh = body.evidenceLevels.createdUnderApprovedBuildContext === 'true'
    || body.evidenceLevels.createdByApprovedVerifier === 'true';
  let verification = { ok: false, errors: ['E_EVIDENCE_MISSING'], capability: { weak: false, strong: false } };
  if (body.creatorEvidence !== null) {
    verification = verifyCreatorEvidence({
      evidence: body.creatorEvidence,
      trustStore: expected.creatorIssuers ?? {},
      receiptPublicKey: body.receiptPublicKey,
      installId: chain.install?.installId,
      buildCertSerial: chain.build?.serial,
      buildSha256: chain.build?.buildSha256,
      nonce: body.nonce,
      trustedNow,
      state,
    });
    if (!verification.ok && claimsHigh) errors.push(...verification.errors);
  } else if (claimsHigh) {
    errors.push('E_EVIDENCE_MISSING');
  }
  const evidence = decideEvidenceLevels(body.evidenceLevels, verification, { chainOk: chain.ok });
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

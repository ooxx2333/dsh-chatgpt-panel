// TEST ONLY — T7.1-A.1 isolated prototype. Independent creator-evidence verification tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  makeTestRoot, issueBuildCert, createCsr, TestCA,
} from '../lib/certs.js';
import { generateEd25519, publicKeyB64, sha256Hex, signText } from '../lib/keys.js';
import { signManifest } from '../lib/manifest.js';
import { issueCrl, DAY } from '../lib/crl.js';
import { TestVerifier } from '../lib/receipt.js';
import { verifyReceipt, createAuditState } from '../lib/auditor.js';
import { createEvidenceIssuer, issueCreatorEvidence } from '../lib/evidence.js';
import { canonicalize } from '../lib/jcs.js';

const NOW = Date.parse('2026-12-10T00:00:00.000Z');
const VERSION = '0.6.7';
const NAME = '@local/dsh-chatgpt-bridge-probe';
const NONCE = 'nonce-000000000001';

function setup() {
  const root = makeTestRoot({ now: NOW });
  const buildKeyPair = generateEd25519();
  const buildSha256 = sha256Hex('build-A');
  const buildCert = issueBuildCert({
    root, serial: 1001, subjectPublicKey: publicKeyB64(buildKeyPair.publicKey), buildSha256,
    version: VERSION, notBefore: NOW - DAY, notAfter: NOW + 30 * DAY, now: NOW,
  });
  const manifestBody = {
    name: NAME, version: VERSION, sourceCommit: 'a'.repeat(40),
    files: [{ path: 'index.js', sha256: sha256Hex('x'), size: 1 }],
    createdAt: new Date(NOW).toISOString(),
  };
  const manifest = signManifest({ body: manifestBody, privateKey: buildKeyPair.privateKey, keyId: 'build' });
  const installKeyPair = generateEd25519();
  const csr = createCsr({ installKeyPair, installId: 'install-1', buildSha256, version: VERSION, now: NOW });
  const ca = new TestCA({ root, allowedBuilds: [{ buildSha256, version: VERSION }], now: NOW });
  const enrolled = ca.enroll({ buildCert, csr, installSerial: 2001, installId: 'install-1', now: NOW });
  assert.equal(enrolled.ok, true);
  const crl = issueCrl({ root, epoch: 1, now: NOW });
  const issuer = createEvidenceIssuer({ issuerKeyId: 'issuer-1', now: NOW });
  const install = enrolled.installCert;
  const base = {
    rootPublicKey: root.publicKey,
    buildCert,
    installCert: install,
    installPrivateKey: installKeyPair.privateKey,
    manifest: manifestBody,
    manifestSig: manifest.sig,
    crl,
  };
  return { root, buildKeyPair, buildSha256, buildCert, manifest, manifestBody, installKeyPair, install, crl, base, issuer, enrolled };
}

function makeEvidence(f, overrides = {}) {
  return issueCreatorEvidence({
    issuer: overrides.issuer ?? f.issuer,
    type: overrides.type ?? 'protected-install-transaction',
    receiptPublicKey: overrides.receiptPublicKey ?? f.install.body.subjectPublicKey,
    installId: overrides.installId ?? f.install.body.installId,
    buildCertSerial: overrides.buildCertSerial ?? f.buildCert.body.serial,
    buildSha256: overrides.buildSha256 ?? f.buildSha256,
    creationEventId: overrides.creationEventId ?? 'evt-0000000000001',
    nonce: overrides.nonce ?? NONCE,
    createdAt: overrides.createdAt,
    now: overrides.now ?? NOW,
  });
}

function issue(f, { evidence = null, levels, nonce = NONCE } = {}) {
  const verifier = new TestVerifier({
    ...f.base,
    now: () => NOW,
    creatorEvidence: evidence,
    evidenceLevels: levels,
  });
  return verifier.issueReceipt({ nonce });
}

function audit(f, receipt, { trustedNow = NOW, issuers, state = createAuditState() } = {}) {
  return verifyReceipt({
    receipt,
    manifestBody: f.manifestBody,
    manifestSig: f.manifest.sig,
    rootPublicKey: f.root.publicKey,
    trustedNow,
    expected: {
      buildSha256: f.buildSha256,
      version: VERSION,
      keyId: 'build',
      creatorIssuers: issuers ?? { [f.issuer.issuerKeyId]: f.issuer.publicKey },
    },
    state,
  });
}

const STRONG_LEVELS = {
  approvedEnrollmentKey: 'true',
  createdUnderApprovedBuildContext: 'unknown',
  createdByApprovedVerifier: 'true',
};

test('A1-1 valid independently verified evidence binds L4b', () => {
  const f = setup();
  const evidence = makeEvidence(f);
  const receipt = issue(f, { evidence, levels: STRONG_LEVELS });
  const result = audit(f, receipt);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.matchAllowed, true);
  assert.equal(result.evidence.createdByApprovedVerifier, 'true');
  assert.equal(result.evidence.createdUnderApprovedBuildContext, 'unknown');
});

test('A1-2 unknown issuer rejected', () => {
  const f = setup();
  const receipt = issue(f, { evidence: makeEvidence(f), levels: STRONG_LEVELS });
  const result = audit(f, receipt, { issuers: {} });
  assert.equal(result.matchAllowed, false);
  assert.ok(result.errors.includes('E_EVIDENCE_ISSUER_UNKNOWN'));
});

test('A1-3 evidence signed by the wrong key rejected', () => {
  const f = setup();
  const rogue = createEvidenceIssuer({ issuerKeyId: 'issuer-1', now: NOW });
  const evidence = makeEvidence(f, { issuer: rogue });
  const receipt = issue(f, { evidence, levels: STRONG_LEVELS });
  const result = audit(f, receipt);
  assert.equal(result.matchAllowed, false);
  assert.ok(result.errors.includes('E_EVIDENCE_SIG'));
});

test('A1-4 receipt key hash mismatch rejected', () => {
  const f = setup();
  const other = generateEd25519();
  const evidence = makeEvidence(f, { receiptPublicKey: publicKeyB64(other.publicKey) });
  const receipt = issue(f, { evidence, levels: STRONG_LEVELS });
  const result = audit(f, receipt);
  assert.equal(result.matchAllowed, false);
  assert.ok(result.errors.includes('E_EVIDENCE_RECEIPT_KEY_HASH'));
});

test('A1-5 installId mismatch rejected', () => {
  const f = setup();
  const receipt = issue(f, { evidence: makeEvidence(f, { installId: 'install-evil' }), levels: STRONG_LEVELS });
  const result = audit(f, receipt);
  assert.equal(result.matchAllowed, false);
  assert.ok(result.errors.includes('E_EVIDENCE_INSTALL_ID'));
});

test('A1-6 build identity mismatch rejected', () => {
  const f = setup();
  const receipt = issue(f, { evidence: makeEvidence(f, { buildSha256: sha256Hex('evil-build') }), levels: STRONG_LEVELS });
  const result = audit(f, receipt);
  assert.equal(result.matchAllowed, false);
  assert.ok(result.errors.includes('E_EVIDENCE_BUILD_SHA'));
});

test('A1-7 creation event replay rejected', () => {
  const f = setup();
  const state = createAuditState();
  const first = issue(f, { evidence: makeEvidence(f, { nonce: 'nonce-000000000011' }), levels: STRONG_LEVELS, nonce: 'nonce-000000000011' });
  const second = issue(f, { evidence: makeEvidence(f, { nonce: 'nonce-000000000012' }), levels: STRONG_LEVELS, nonce: 'nonce-000000000012' });
  const ok = verifyReceipt({
    receipt: first, manifestBody: f.manifestBody, manifestSig: f.manifest.sig, rootPublicKey: f.root.publicKey,
    trustedNow: NOW, expected: { buildSha256: f.buildSha256, keyId: 'build', creatorIssuers: { [f.issuer.issuerKeyId]: f.issuer.publicKey } }, state,
  });
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
  const replay = verifyReceipt({
    receipt: second, manifestBody: f.manifestBody, manifestSig: f.manifest.sig, rootPublicKey: f.root.publicKey,
    trustedNow: NOW, expected: { buildSha256: f.buildSha256, keyId: 'build', creatorIssuers: { [f.issuer.issuerKeyId]: f.issuer.publicKey } }, state,
  });
  assert.equal(replay.matchAllowed, false);
  assert.ok(replay.errors.includes('E_EVIDENCE_REPLAY'));
});

test('A1-8 stale evidence rejected', () => {
  const f = setup();
  const evidence = makeEvidence(f, { createdAt: new Date(NOW - 60 * 60 * 1000).toISOString() });
  const receipt = issue(f, { evidence, levels: STRONG_LEVELS });
  const result = audit(f, receipt);
  assert.equal(result.matchAllowed, false);
  assert.ok(result.errors.includes('E_EVIDENCE_EXPIRED'));
});

test('A1-9 evidence nonce mismatch rejected', () => {
  const f = setup();
  const receipt = issue(f, { evidence: makeEvidence(f, { nonce: 'nonce-000000000999' }), levels: STRONG_LEVELS });
  const result = audit(f, receipt);
  assert.equal(result.matchAllowed, false);
  assert.ok(result.errors.includes('E_EVIDENCE_NONCE'));
});

test('A1-10 forged verificationResult field rejected by schema', () => {
  const f = setup();
  const evidence = { ...makeEvidence(f), verificationResult: 'pass' };
  const receipt = issue(f, { evidence, levels: STRONG_LEVELS });
  const result = audit(f, receipt);
  assert.equal(result.matchAllowed, false);
  assert.ok(result.errors.includes('E_SCHEMA_KEYS creatorEvidence'));
});

test('A1-11 TPM ActivateCredential cannot impersonate a creator proof', () => {
  const f = setup();
  const evidence = makeEvidence(f, { type: 'tpm-activate-credential' });
  const receipt = issue(f, { evidence, levels: STRONG_LEVELS });
  const result = audit(f, receipt);
  assert.equal(result.matchAllowed, false);
  assert.ok(result.errors.includes('E_EVIDENCE_STRONG_UNSUPPORTED'));
  assert.equal(result.evidence.createdByApprovedVerifier, 'unknown');
});

test('A1-12 strong claim without any evidence rejected', () => {
  const f = setup();
  const receipt = issue(f, { evidence: null, levels: STRONG_LEVELS });
  const result = audit(f, receipt);
  assert.equal(result.matchAllowed, false);
  assert.ok(result.errors.includes('E_EVIDENCE_MISSING'));
});

test('A1-13 tampering evidence and re-signing with the install key cannot forge it', () => {
  const f = setup();
  const receipt = issue(f, { evidence: makeEvidence(f), levels: STRONG_LEVELS });
  const rogue = createEvidenceIssuer({ issuerKeyId: 'issuer-1', now: NOW });
  const forged = makeEvidence(f, { issuer: rogue });
  receipt.body.creatorEvidence = forged;
  receipt.sig = signText(f.installKeyPair.privateKey, canonicalize(receipt.body));
  const result = audit(f, receipt);
  assert.equal(result.matchAllowed, false);
  assert.ok(result.errors.includes('E_EVIDENCE_SIG'));
});

test('A1-14 TPM creation proof supports L4b- only', () => {
  const f = setup();
  const evidence = makeEvidence(f, { type: 'tpm-certify-creation' });
  const weakLevels = {
    approvedEnrollmentKey: 'true',
    createdUnderApprovedBuildContext: 'true',
    createdByApprovedVerifier: 'unknown',
  };
  const receipt = issue(f, { evidence, levels: weakLevels });
  const result = audit(f, receipt);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.evidence.createdUnderApprovedBuildContext, 'true');
  assert.equal(result.evidence.createdByApprovedVerifier, 'unknown');
});

test('A1-15 strong + explicitly false weak is a conflict', () => {
  const f = setup();
  const levels = {
    approvedEnrollmentKey: 'true',
    createdUnderApprovedBuildContext: 'false',
    createdByApprovedVerifier: 'true',
  };
  const receipt = issue(f, { evidence: makeEvidence(f), levels });
  const result = audit(f, receipt);
  assert.equal(result.matchAllowed, false);
  assert.ok(result.errors.includes('E_EVIDENCE_CONFLICT'));
});

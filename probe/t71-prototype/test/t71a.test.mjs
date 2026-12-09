// TEST ONLY — T7.1-A isolated prototype. No network, no real keys, no real Host.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  makeTestRoot,
  issueBuildCert,
  createCsr,
  TestCA,
  verifyChain,
  verifyCert,
} from '../lib/certs.js';
import { generateEd25519, publicKeyB64, sha256Hex, signText } from '../lib/keys.js';
import { signManifest, validateManifestBody, verifyManifest, parseManifestJson } from '../lib/manifest.js';
import { issueCrl, verifyCrl, DAY } from '../lib/crl.js';
import { TestVerifier } from '../lib/receipt.js';
import { verifyReceipt, normalizeEvidence, createAuditState } from '../lib/auditor.js';
import { canonicalize, strictParse } from '../lib/jcs.js';

const NOW = Date.parse('2026-12-10T00:00:00.000Z');
const VERSION = '0.6.7';
const NONCE = 'nonce-000000000001';

function freshSetup() {
  const root = makeTestRoot({ now: NOW });
  const buildKeyPair = generateEd25519();
  const buildSha256 = sha256Hex('build-A');
  const buildCert = issueBuildCert({
    root,
    serial: 1001,
    subjectPublicKey: publicKeyB64(buildKeyPair.publicKey),
    buildSha256,
    version: VERSION,
    notBefore: NOW - DAY,
    notAfter: NOW + 30 * DAY,
    now: NOW,
  });
  const manifestBody = {
    name: '@local/dsh-chatgpt-bridge-probe',
    version: VERSION,
    sourceCommit: 'a'.repeat(40),
    files: [
      { path: 'index.js', sha256: sha256Hex('x'), size: 1 },
      { path: 'package.json', sha256: sha256Hex('y'), size: 2 },
    ],
    createdAt: new Date(NOW).toISOString(),
  };
  const manifest = signManifest({ body: manifestBody, privateKey: buildKeyPair.privateKey, keyId: 'build' });
  const installKeyPair = generateEd25519();
  const csr = createCsr({ installKeyPair, installId: 'install-1', buildSha256, version: VERSION, now: NOW });
  const ca = new TestCA({ root, allowedBuilds: [{ buildSha256, version: VERSION }], now: NOW });
  const enrolled = ca.enroll({ buildCert, csr, installSerial: 2001, installId: 'install-1', now: NOW });
  assert.equal(enrolled.ok, true, enrolled.error);
  const crl = issueCrl({ root, epoch: 1, now: NOW });
  const verifier = new TestVerifier({
    rootPublicKey: root.publicKey,
    buildCert,
    installCert: enrolled.installCert,
    installPrivateKey: installKeyPair.privateKey,
    manifest: manifestBody,
    manifestSig: manifest.sig,
    crl,
    now: () => NOW,
  });
  return { root, buildKeyPair, buildSha256, buildCert, manifest, installKeyPair, ca, enrolled, crl, verifier, manifestBody };
}

function audit(fixture, receipt, overrides = {}) {
  return verifyReceipt({
    receipt,
    manifestBody: fixture.manifestBody,
    manifestSig: fixture.manifest.sig,
    rootPublicKey: fixture.root.publicKey,
    trustedNow: NOW,
    expected: { buildSha256: fixture.buildSha256, version: VERSION, name: '@local/dsh-chatgpt-bridge-probe', keyId: 'build', ...overrides },
    state: overrides.state ?? createAuditState(),
  });
}

test('1 normal enrollment: chain valid, receipt MATCH, only enrollment evidence proven', () => {
  const f = freshSetup();
  const receipt = f.verifier.issueReceipt({ nonce: NONCE });
  const result = audit(f, receipt);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.matchAllowed, true);
  assert.equal(result.verdict, 'PASS');
  assert.equal(result.revocation.status, 'FRESH');
  assert.deepEqual(result.evidence, {
    approvedEnrollmentKey: 'true',
    createdUnderApprovedBuildContext: 'unknown',
    createdByApprovedVerifier: 'unknown',
  });
});

test('2 CA rejects enrollment for an unapproved build', () => {
  const f = freshSetup();
  const ca = new TestCA({ root: f.root, allowedBuilds: [{ buildSha256: sha256Hex('other'), version: VERSION }], now: NOW });
  const installKeyPair = generateEd25519();
  const csr = createCsr({ installKeyPair, installId: 'install-9', buildSha256: f.buildSha256, version: VERSION, now: NOW });
  const result = ca.enroll({ buildCert: f.buildCert, csr, installSerial: 3001, installId: 'install-9', now: NOW });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'E_ENROLL_BUILD_NOT_APPROVED');
});

test('3 CA rejects a CSR without proof of possession', () => {
  const f = freshSetup();
  const attackerKeyPair = generateEd25519();
  const honestKeyPair = generateEd25519();
  const body = {
    installId: 'install-1',
    installPublicKey: publicKeyB64(honestKeyPair.publicKey),
    buildSha256: f.buildSha256,
    version: VERSION,
    createdAt: new Date(NOW).toISOString(),
  };
  const forged = { body, sig: signText(attackerKeyPair.privateKey, canonicalize(body)) };
  const result = f.ca.enroll({ buildCert: f.buildCert, csr: forged, installSerial: 2002, installId: 'install-1', now: NOW });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'E_CSR_PROOF_OF_POSSESSION');
});

test('4 unknown root rejected by auditor', () => {
  const f = freshSetup();
  const receipt = f.verifier.issueReceipt({ nonce: NONCE });
  const otherRoot = makeTestRoot({ now: NOW });
  const result = verifyReceipt({
    receipt,
    manifestBody: f.manifestBody,
    manifestSig: f.manifest.sig,
    rootPublicKey: otherRoot.publicKey,
    trustedNow: NOW,
    expected: { buildSha256: f.buildSha256, version: VERSION, keyId: 'build' },
  });
  assert.equal(result.ok, false);
  assert.equal(result.matchAllowed, false);
  assert.ok(result.errors.some((error) => error.startsWith('E_CERT_SIG')));
});

test('5 tampered build certificate rejected', () => {
  const f = freshSetup();
  const receipt = f.verifier.issueReceipt({ nonce: NONCE });
  receipt.body.certs.build.body.buildSha256 = sha256Hex('evil-build');
  const result = audit(f, receipt);
  assert.equal(result.matchAllowed, false);
  assert.ok(result.errors.some((error) => error.startsWith('E_CERT_SIG')));
});

test('6 tampered install certificate rejected', () => {
  const f = freshSetup();
  const receipt = f.verifier.issueReceipt({ nonce: NONCE });
  receipt.body.certs.install.body.installId = 'install-evil';
  const result = audit(f, receipt);
  assert.equal(result.matchAllowed, false);
  assert.ok(result.errors.some((error) => error.startsWith('E_CERT_SIG')));
});

test('7 receipt signature tamper rejected', () => {
  const f = freshSetup();
  const receipt = f.verifier.issueReceipt({ nonce: NONCE });
  receipt.sig = Buffer.from('not-a-signature').toString('base64');
  const result = audit(f, receipt);
  assert.equal(result.matchAllowed, false);
  assert.ok(result.errors.includes('E_RECEIPT_SIG'));
});

test('8 nonce mismatch rejected', () => {
  const f = freshSetup();
  const receipt = f.verifier.issueReceipt({ nonce: NONCE });
  const result = audit(f, receipt, { nonce: 'nonce-000000000999' });
  assert.equal(result.matchAllowed, false);
  assert.ok(result.errors.includes('E_NONCE_MISMATCH'));
});

test('9 nonce replay rejected', () => {
  const f = freshSetup();
  const state = createAuditState();
  const receipt = f.verifier.issueReceipt({ nonce: NONCE });
  assert.equal(verifyReceipt({ receipt, manifestBody: f.manifestBody, manifestSig: f.manifest.sig, rootPublicKey: f.root.publicKey, trustedNow: NOW, expected: { buildSha256: f.buildSha256, keyId: 'build' }, state }).matchAllowed, true);
  const replay = verifyReceipt({ receipt, manifestBody: f.manifestBody, manifestSig: f.manifest.sig, rootPublicKey: f.root.publicKey, trustedNow: NOW, expected: { buildSha256: f.buildSha256, keyId: 'build' }, state });
  assert.equal(replay.matchAllowed, false);
  assert.ok(replay.errors.includes('E_NONCE_REPLAY'));
});

test('10 epoch rollback rejected', () => {
  const f = freshSetup();
  const state = createAuditState();
  const first = f.verifier.issueReceipt({ nonce: 'nonce-000000000011' });
  const second = f.verifier.issueReceipt({ nonce: 'nonce-000000000012' });
  assert.equal(verifyReceipt({ receipt: second, manifestBody: f.manifestBody, manifestSig: f.manifest.sig, rootPublicKey: f.root.publicKey, trustedNow: NOW, expected: { buildSha256: f.buildSha256, keyId: 'build' }, state }).matchAllowed, true);
  const older = verifyReceipt({ receipt: first, manifestBody: f.manifestBody, manifestSig: f.manifest.sig, rootPublicKey: f.root.publicKey, trustedNow: NOW, expected: { buildSha256: f.buildSha256, keyId: 'build' }, state });
  assert.equal(older.matchAllowed, false);
  assert.ok(older.errors.includes('E_EPOCH_ROLLBACK'));
});

test('11 manifest path traversal rejected', () => {
  const cases = ['../outside.js', 'a/../../outside.js', '/abs.js', 'C:/abs.js', 'a\\b.js', 'a//b.js', './a.js', 'a/./b.js'];
  for (const path of cases) {
    assert.throws(() => validateManifestBody({
      name: 'x',
      version: '1.0.0',
      sourceCommit: 'a'.repeat(40),
      createdAt: new Date(NOW).toISOString(),
      files: [{ path, sha256: sha256Hex('x'), size: 1 }],
    }), /E_PATH_/, path);
  }
});

test('12 manifest duplicate JSON keys rejected', () => {
  assert.throws(() => strictParse('{"a":1,"a":2}'), /E_JSON_DUPLICATE_KEY/);
  assert.throws(() => parseManifestJson('{"name":"x","name":"y"}'), /E_JSON_DUPLICATE_KEY/);
});

test('13 manifest duplicate / unsorted file paths rejected', () => {
  const base = {
    name: 'x',
    version: '1.0.0',
    sourceCommit: 'a'.repeat(40),
    createdAt: new Date(NOW).toISOString(),
  };
  assert.throws(() => validateManifestBody({ ...base, files: [{ path: 'a', sha256: sha256Hex('1'), size: 1 }, { path: 'a', sha256: sha256Hex('2'), size: 2 }] }), /E_MANIFEST_DUPLICATE_PATH/);
  assert.throws(() => validateManifestBody({ ...base, files: [{ path: 'b', sha256: sha256Hex('1'), size: 1 }, { path: 'a', sha256: sha256Hex('2'), size: 2 }] }), /E_MANIFEST_UNSORTED/);
});

test('14 tampered manifest rejected', () => {
  const f = freshSetup();
  const tampered = structuredClone(f.manifest);
  tampered.body.files[0].size = 999;
  const check = verifyManifest({ body: tampered.body, sig: tampered.sig, publicKeyB64: publicKeyB64(f.buildKeyPair.publicKey), expectedKeyId: 'build' });
  assert.equal(check.ok, false);
  assert.ok(check.errors.includes('E_MANIFEST_SIG'));
});

test('15 receipt releaseDigest tamper rejected', () => {
  const f = freshSetup();
  const receipt = f.verifier.issueReceipt({ nonce: NONCE });
  receipt.body.releaseDigest = sha256Hex('evil');
  const result = audit(f, receipt);
  assert.equal(result.matchAllowed, false);
  assert.ok(result.errors.includes('E_RECEIPT_SIG'));
});

test('16 verdict PASS while CRL is in GRACE rejected by auditor', () => {
  const f = freshSetup();
  const graceNow = NOW + 7 * DAY + 60 * 60 * 1000;
  const graceVerifier = new TestVerifier({
    rootPublicKey: f.root.publicKey,
    buildCert: f.buildCert,
    installCert: f.enrolled.installCert,
    installPrivateKey: f.installKeyPair.privateKey,
    manifest: f.manifestBody,
    manifestSig: f.manifest.sig,
    crl: f.crl,
    now: () => graceNow,
  });
  const receipt = graceVerifier.issueReceipt({ nonce: NONCE });
  assert.equal(receipt.body.verdict, 'UNKNOWN');
  const honest = verifyReceipt({ receipt, manifestBody: f.manifestBody, manifestSig: f.manifest.sig, rootPublicKey: f.root.publicKey, trustedNow: graceNow, expected: { buildSha256: f.buildSha256, keyId: 'build' }, state: createAuditState() });
  assert.equal(honest.revocation.status, 'GRACE');
  assert.equal(honest.matchAllowed, false);

  const forged = structuredClone(receipt);
  forged.body.verdict = 'PASS';
  forged.sig = signText(f.installKeyPair.privateKey, canonicalize(forged.body));
  const result = verifyReceipt({ receipt: forged, manifestBody: f.manifestBody, manifestSig: f.manifest.sig, rootPublicKey: f.root.publicKey, trustedNow: graceNow, expected: { buildSha256: f.buildSha256, keyId: 'build' }, state: createAuditState() });
  assert.equal(result.matchAllowed, false);
  assert.ok(result.errors.includes('E_VERDICT_INCONSISTENT'));
});

test('17 CRL signature error rejected', () => {
  const f = freshSetup();
  const receipt = f.verifier.issueReceipt({ nonce: NONCE });
  receipt.body.revocation.crl.sig = Buffer.from('bad').toString('base64');
  const result = audit(f, receipt);
  assert.equal(result.matchAllowed, false);
  assert.ok(result.errors.includes('E_CRL_SIG'));
});

test('18 revoked install certificate rejected', () => {
  const f = freshSetup();
  const crl2 = issueCrl({ root: f.root, epoch: 2, revoked: [2001], now: NOW });
  const verifier2 = new TestVerifier({
    rootPublicKey: f.root.publicKey,
    buildCert: f.buildCert,
    installCert: f.enrolled.installCert,
    installPrivateKey: f.installKeyPair.privateKey,
    manifest: f.manifestBody,
    manifestSig: f.manifest.sig,
    crl: crl2,
    now: () => NOW,
  });
  const receipt = verifier2.issueReceipt({ nonce: NONCE });
  const result = audit(f, receipt);
  assert.equal(result.matchAllowed, false);
  assert.equal(result.revocation.status, 'REVOKED');
  assert.ok(result.errors.includes('E_CERT_REVOKED'));
});

test('19 CRL future thisUpdate rejected', () => {
  const f = freshSetup();
  const future = issueCrl({ root: f.root, epoch: 2, now: NOW + 60 * 60 * 1000 });
  const check = verifyCrl({ crl: future, rootPublicKey: f.root.publicKey, trustedNow: NOW });
  assert.equal(check.status, 'INVALID_TIME');
  assert.equal(check.matchAllowed, false);
});

test('20 six freshness boundaries', () => {
  const f = freshSetup();
  const cases = [
    [NOW - 1000, 'INVALID_TIME', false],
    [NOW, 'FRESH', true],
    [NOW + 7 * DAY, 'FRESH', true],
    [NOW + 7 * DAY + 1000, 'GRACE', false],
    [NOW + 8 * DAY, 'GRACE', false],
    [NOW + 8 * DAY + 1000, 'STALE', false],
  ];
  for (const [now, status, allowed] of cases) {
    const check = verifyCrl({ crl: f.crl, rootPublicKey: f.root.publicKey, trustedNow: now });
    assert.equal(check.status, status, `at ${now - NOW}`);
    assert.equal(check.matchAllowed, allowed, `at ${now - NOW}`);
  }
});

test('21 CRL epoch rollback rejected', () => {
  const f = freshSetup();
  const check = verifyCrl({ crl: f.crl, rootPublicKey: f.root.publicKey, trustedNow: NOW, lastEpoch: 5 });
  assert.equal(check.status, 'EPOCH_ROLLBACK');
  assert.equal(check.matchAllowed, false);
});

test('22 L4b stays UNKNOWN without creator evidence', () => {
  const f = freshSetup();
  const receipt = f.verifier.issueReceipt({ nonce: NONCE });
  const result = audit(f, receipt);
  assert.equal(result.evidence.createdByApprovedVerifier, 'unknown');
  assert.equal(result.evidence.createdUnderApprovedBuildContext, 'unknown');
});

test('23 strong L4b claim without creator evidence rejected', () => {
  const levels = { approvedEnrollmentKey: 'true', createdUnderApprovedBuildContext: 'unknown', createdByApprovedVerifier: 'true' };
  const result = normalizeEvidence(levels, null, { chainOk: true });
  assert.equal(result.ok, false);
  assert.ok(result.errors.includes('E_EVIDENCE_STRONG_UNSUPPORTED'));
});

test('24 L4b does not imply L4b- (weak stays independent)', () => {
  const evidence = { type: 'protected-install-transaction', issuer: 'root', verifier: 'auditor-x', verificationResult: 'pass' };
  const strong = normalizeEvidence({ approvedEnrollmentKey: 'true', createdUnderApprovedBuildContext: 'unknown', createdByApprovedVerifier: 'true' }, evidence, { chainOk: true });
  assert.equal(strong.ok, true, JSON.stringify(strong.errors));
  assert.equal(strong.normalized.createdByApprovedVerifier, 'true');
  assert.equal(strong.normalized.createdUnderApprovedBuildContext, 'unknown');

  const wrongType = normalizeEvidence({ approvedEnrollmentKey: 'true', createdUnderApprovedBuildContext: 'true', createdByApprovedVerifier: 'unknown' }, evidence, { chainOk: true });
  assert.equal(wrongType.ok, false);
  assert.ok(wrongType.errors.includes('E_EVIDENCE_WEAK_UNSUPPORTED'));

  const weakViaTpm = normalizeEvidence(
    { approvedEnrollmentKey: 'true', createdUnderApprovedBuildContext: 'true', createdByApprovedVerifier: 'unknown' },
    { type: 'tpm-certify-creation', issuer: 'tpm', verifier: 'auditor-x', verificationResult: 'pass' },
    { chainOk: true },
  );
  assert.equal(weakViaTpm.ok, true);
  assert.equal(weakViaTpm.normalized.createdByApprovedVerifier, 'unknown');
});

test('25 issueReceipt accepts only a nonce', () => {
  const f = freshSetup();
  assert.equal(typeof f.verifier.sign, 'undefined');
  assert.equal(typeof f.verifier.signDigest, 'undefined');
  assert.throws(() => f.verifier.issueReceipt({ nonce: NONCE, verdict: 'PASS' }), /E_RECEIPT_ARGS/);
  assert.throws(() => f.verifier.issueReceipt({ nonce: 'short' }), /E_RECEIPT_NONCE/);
});

test('26 receipt digest mismatch against a different (validly signed) manifest rejected', () => {
  const f = freshSetup();
  const otherBody = { ...f.manifestBody, files: [{ path: 'index.js', sha256: sha256Hex('other'), size: 3 }] };
  const otherManifest = signManifest({ body: otherBody, privateKey: f.buildKeyPair.privateKey, keyId: 'build' });
  const receipt = f.verifier.issueReceipt({ nonce: NONCE });
  const result = verifyReceipt({
    receipt,
    manifestBody: otherBody,
    manifestSig: otherManifest.sig,
    rootPublicKey: f.root.publicKey,
    trustedNow: NOW,
    expected: { buildSha256: f.buildSha256, keyId: 'build' },
  });
  assert.equal(result.matchAllowed, false);
  assert.ok(result.errors.includes('E_RELEASE_DIGEST_MISMATCH'));
});

test('27 expired install certificate rejected at audit time', () => {
  const f = freshSetup();
  const receipt = f.verifier.issueReceipt({ nonce: NONCE });
  const later = NOW + 400 * DAY;
  const result = verifyReceipt({
    receipt,
    manifestBody: f.manifestBody,
    manifestSig: f.manifest.sig,
    rootPublicKey: f.root.publicKey,
    trustedNow: later,
    expected: { buildSha256: f.buildSha256, keyId: 'build' },
  });
  assert.equal(result.matchAllowed, false);
  assert.ok(result.errors.some((error) => error.startsWith('E_CERT_EXPIRED')));
});

test('28 unknown manifest fields rejected', () => {
  const base = {
    name: 'x',
    version: '1.0.0',
    sourceCommit: 'a'.repeat(40),
    createdAt: new Date(NOW).toISOString(),
    files: [{ path: 'a', sha256: sha256Hex('1'), size: 1 }],
    extra: true,
  };
  assert.throws(() => validateManifestBody(base), /E_SCHEMA_KEYS/);
});

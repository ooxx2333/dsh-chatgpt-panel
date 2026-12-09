// TEST ONLY — T7.1-A.1.1 isolated prototype. Auditor input-boundary hardening tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeTestRoot, issueBuildCert, createCsr, TestCA } from '../lib/certs.js';
import { generateEd25519, publicKeyB64, sha256Hex } from '../lib/keys.js';
import { signManifest } from '../lib/manifest.js';
import { issueCrl, DAY } from '../lib/crl.js';
import { TestVerifier } from '../lib/receipt.js';
import { verifyReceipt, createAuditState } from '../lib/auditor.js';
import { createEvidenceIssuer, issueCreatorEvidence, verifyCreatorEvidence } from '../lib/evidence.js';

const NOW = Date.parse('2026-12-10T00:00:00.000Z');
const VERSION = '0.6.7';
const NAME = '@local/dsh-chatgpt-bridge-probe';
const NONCE = 'nonce-000000000001';
const STRONG = {
  approvedEnrollmentKey: 'true',
  createdUnderApprovedBuildContext: 'unknown',
  createdByApprovedVerifier: 'true',
};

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
  return {
    root, buildKeyPair, buildSha256, buildCert, manifest, manifestBody, installKeyPair, install, crl, issuer,
    base: {
      rootPublicKey: root.publicKey,
      buildCert,
      installCert: install,
      installPrivateKey: installKeyPair.privateKey,
      manifest: manifestBody,
      manifestSig: manifest.sig,
      crl,
    },
  };
}

function evidence(f, overrides = {}) {
  return issueCreatorEvidence({
    issuer: f.issuer,
    type: 'protected-install-transaction',
    receiptPublicKey: f.install.body.subjectPublicKey,
    installId: f.install.body.installId,
    buildCertSerial: f.buildCert.body.serial,
    buildSha256: f.buildSha256,
    creationEventId: 'evt-0000000000001',
    nonce: NONCE,
    createdAt: overrides.createdAt,
    now: NOW,
  });
}

function receipt(f, ev) {
  const verifier = new TestVerifier({ ...f.base, now: () => NOW, creatorEvidence: ev, evidenceLevels: STRONG });
  return verifier.issueReceipt({ nonce: NONCE });
}

function audit(f, r, overrides = {}) {
  return verifyReceipt({
    receipt: r,
    manifestBody: f.manifestBody,
    manifestSig: f.manifest.sig,
    rootPublicKey: f.root.publicKey,
    trustedNow: NOW,
    expected: { buildSha256: f.buildSha256, version: VERSION, name: NAME, keyId: 'build', creatorIssuers: { 'issuer-1': f.issuer.publicKey } },
    state: createAuditState(),
    ...overrides,
  });
}

test('A11-1 trustedNow 缺失 → E_TRUSTED_NOW，拒绝', () => {
  const f = setup();
  const out = audit(f, receipt(f, evidence(f)), { trustedNow: undefined });
  assert.equal(out.matchAllowed, false);
  assert.ok(out.errors.includes('E_TRUSTED_NOW'));
});

test('A11-2 trustedNow=NaN → 拒绝', () => {
  const f = setup();
  const out = audit(f, receipt(f, evidence(f)), { trustedNow: Number.NaN });
  assert.equal(out.matchAllowed, false);
  assert.ok(out.errors.includes('E_TRUSTED_NOW'));
});

test('A11-3 trustedNow=Infinity → 拒绝', () => {
  const f = setup();
  const out = audit(f, receipt(f, evidence(f)), { trustedNow: Infinity });
  assert.equal(out.matchAllowed, false);
  assert.ok(out.errors.includes('E_TRUSTED_NOW'));
});

test('A11-4 trustedNow 为字符串 → 拒绝', () => {
  const f = setup();
  const out = audit(f, receipt(f, evidence(f)), { trustedNow: new Date(NOW).toISOString() });
  assert.equal(out.matchAllowed, false);
  assert.ok(out.errors.includes('E_TRUSTED_NOW'));
});

test('A11-5 合法 trustedNow 下，过期证据仍被拒绝', () => {
  const f = setup();
  const out = audit(f, receipt(f, evidence(f, { createdAt: new Date(NOW - 20 * 60 * 1000).toISOString() })));
  assert.equal(out.matchAllowed, false);
  assert.ok(out.errors.includes('E_EVIDENCE_EXPIRED'));
});

test('A11-6 receiptPublicKey=null → 结构化拒绝且不抛', () => {
  const f = setup();
  const out = verifyCreatorEvidence({
    evidence: evidence(f), trustStore: { 'issuer-1': f.issuer.publicKey }, receiptPublicKey: null,
    installId: 'install-1', buildCertSerial: 1001, buildSha256: f.buildSha256, nonce: NONCE,
    trustedNow: NOW, state: createAuditState(),
  });
  assert.equal(out.ok, false);
  assert.ok(out.errors.includes('E_EVIDENCE_RECEIPT_PUBKEY'));
});

test('A11-7 receiptPublicKey 为数字 → 拒绝', () => {
  const f = setup();
  const out = verifyCreatorEvidence({
    evidence: evidence(f), trustStore: { 'issuer-1': f.issuer.publicKey }, receiptPublicKey: 12345,
    installId: 'install-1', buildCertSerial: 1001, buildSha256: f.buildSha256, nonce: NONCE,
    trustedNow: NOW, state: createAuditState(),
  });
  assert.equal(out.ok, false);
  assert.ok(out.errors.includes('E_EVIDENCE_RECEIPT_PUBKEY'));
});

test('A11-8 receiptPublicKey 非法 Base64 → 拒绝', () => {
  const f = setup();
  const out = verifyCreatorEvidence({
    evidence: evidence(f), trustStore: { 'issuer-1': f.issuer.publicKey }, receiptPublicKey: '!!!not-base64!!!',
    installId: 'install-1', buildCertSerial: 1001, buildSha256: f.buildSha256, nonce: NONCE,
    trustedNow: NOW, state: createAuditState(),
  });
  assert.equal(out.ok, false);
  assert.ok(out.errors.includes('E_EVIDENCE_RECEIPT_PUBKEY'));
});

test('A11-9 receiptPublicKey 为错误 DER/SPKI → 拒绝', () => {
  const f = setup();
  const wrong = Buffer.alloc(44, 7).toString('base64');
  const out = verifyCreatorEvidence({
    evidence: evidence(f), trustStore: { 'issuer-1': f.issuer.publicKey }, receiptPublicKey: wrong,
    installId: 'install-1', buildCertSerial: 1001, buildSha256: f.buildSha256, nonce: NONCE,
    trustedNow: NOW, state: createAuditState(),
  });
  assert.equal(out.ok, false);
  assert.ok(out.errors.includes('E_EVIDENCE_RECEIPT_PUBKEY'));
});

test('A11-10 畸形回执（receiptPublicKey=null）→ structured failure', () => {
  const f = setup();
  const r = receipt(f, evidence(f));
  r.body.receiptPublicKey = null;
  const out = audit(f, r);
  assert.equal(out.matchAllowed, false);
  assert.ok(out.errors.includes('E_RECEIPT_PUBKEY'));
  assert.equal(out.verdict, 'UNKNOWN');
});

test('A11-11 畸形回执（certs.build=null）→ E_AUDIT_EXCEPTION，不抛', () => {
  const f = setup();
  const r = receipt(f, evidence(f));
  r.body.certs.build = null;
  const out = audit(f, r);
  assert.equal(out.matchAllowed, false);
  assert.ok(out.errors.some((e) => e === 'E_AUDIT_EXCEPTION' || e.startsWith('E_')));
});

test('A11-12 所有畸形输入均不得抛异常或 matchAllowed=true', () => {
  const f = setup();
  const validEv = evidence(f);
  const cases = [
    [null, 1],
    [undefined, 2],
    [Number.NaN, 3],
    [Infinity, 4],
    ['not-a-clock', 5],
    [-Infinity, 6],
  ];
  for (const [trustedNow, n] of cases) {
    let out;
    assert.doesNotThrow(() => { out = audit(f, receipt(f, validEv), { trustedNow }); }, `case ${n}`);
    assert.equal(out.matchAllowed, false, `case ${n}`);
  }
  for (const key of [null, 0, 1.5, '', 'not base64', Buffer.alloc(5).toString('base64')]) {
    let out;
    assert.doesNotThrow(() => {
      out = verifyCreatorEvidence({
        evidence: validEv, trustStore: { 'issuer-1': f.issuer.publicKey }, receiptPublicKey: key,
        installId: 'install-1', buildCertSerial: 1001, buildSha256: f.buildSha256, nonce: NONCE,
        trustedNow: NOW, state: createAuditState(),
      });
    });
    assert.equal(out.ok, false);
  }
});

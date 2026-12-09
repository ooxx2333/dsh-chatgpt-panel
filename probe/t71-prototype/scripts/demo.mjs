// TEST ONLY — T7.1-A isolated prototype demo. No network, no real Host, no persisted keys.
// Run: node probe/t71-prototype/scripts/demo.mjs
import {
  makeTestRoot, issueBuildCert, createCsr, TestCA,
} from '../lib/certs.js';
import { generateEd25519, publicKeyB64, sha256Hex, signText } from '../lib/keys.js';
import { signManifest } from '../lib/manifest.js';
import { issueCrl, verifyCrl, DAY } from '../lib/crl.js';
import { TestVerifier } from '../lib/receipt.js';
import { verifyReceipt, createAuditState } from '../lib/auditor.js';
import { canonicalize } from '../lib/jcs.js';

const NOW = Date.parse('2026-12-10T00:00:00.000Z');
const VERSION = '0.6.7';
const NAME = '@local/dsh-chatgpt-bridge-probe';
const out = [];
const emit = (label, value) => out.push(`${label} = ${typeof value === 'string' ? value : JSON.stringify(value)}`);

const root = makeTestRoot({ now: NOW });
const buildKeyPair = generateEd25519();
const buildSha256 = sha256Hex('demo-build-A');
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
  name: NAME,
  version: VERSION,
  sourceCommit: 'a'.repeat(40),
  files: [
    { path: 'index.js', sha256: sha256Hex('demo-index'), size: 120 },
    { path: 'package.json', sha256: sha256Hex('demo-package'), size: 400 },
  ],
  createdAt: new Date(NOW).toISOString(),
};
const manifest = signManifest({ body: manifestBody, privateKey: buildKeyPair.privateKey, keyId: 'build' });

const installKeyPair = generateEd25519();
const csr = createCsr({ installKeyPair, installId: 'demo-install-1', buildSha256, version: VERSION, now: NOW });
const ca = new TestCA({ root, allowedBuilds: [{ buildSha256, version: VERSION }], now: NOW });
const enrolled = ca.enroll({ buildCert, csr, installSerial: 2001, installId: 'demo-install-1', now: NOW });
emit('enrollment.ok', enrolled.ok);
emit('install.serial', enrolled.installCert.body.serial);
emit('install.buildSha256', enrolled.installCert.body.buildSha256);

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
const receipt = verifier.issueReceipt({ nonce: 'demo-nonce-000000000001' });
emit('receipt.verdict', receipt.body.verdict);
emit('receipt.evidenceLevels', receipt.body.evidenceLevels);
emit('receipt.releaseDigest', receipt.body.releaseDigest);

const result = verifyReceipt({
  receipt,
  manifestBody,
  manifestSig: manifest.sig,
  rootPublicKey: root.publicKey,
  trustedNow: NOW,
  expected: { buildSha256, version: VERSION, name: NAME, keyId: 'build' },
  state: createAuditState(),
});
emit('audit.matchAllowed', result.matchAllowed);
emit('audit.verdict', result.verdict);
emit('audit.crlStatus', result.revocation.status);
emit('audit.evidence', result.evidence);
emit('audit.errors', result.errors);

const grace = verifyCrl({ crl, rootPublicKey: root.publicKey, trustedNow: NOW + 7 * DAY + 60 * 60 * 1000 });
const stale = verifyCrl({ crl, rootPublicKey: root.publicKey, trustedNow: NOW + 8 * DAY + 1000 });
emit('crl.at(+7d+1h)', { status: grace.status, matchAllowed: grace.matchAllowed });
emit('crl.at(+8d+1s)', { status: stale.status, matchAllowed: stale.matchAllowed });

const tampered = structuredClone(receipt);
tampered.body.releaseDigest = sha256Hex('evil');
emit('audit.tamperedDigest.matchAllowed', verifyReceipt({ receipt: tampered, manifestBody, manifestSig: manifest.sig, rootPublicKey: root.publicKey, trustedNow: NOW, expected: { buildSha256, keyId: 'build' } }).matchAllowed);

const forgedVerdict = structuredClone(receipt);
forgedVerdict.body.verdict = 'PASS';
forgedVerdict.body.receiptPublicKey = receipt.body.receiptPublicKey;
forgedVerdict.sig = signText(installKeyPair.privateKey, canonicalize(forgedVerdict.body));
emit('audit.forgedVerdict.matchAllowed', verifyReceipt({ receipt: forgedVerdict, manifestBody, manifestSig: manifest.sig, rootPublicKey: root.publicKey, trustedNow: NOW + 7 * DAY + 60 * 60 * 1000, expected: { buildSha256, keyId: 'build' } }).matchAllowed);

console.log(out.join('\n'));

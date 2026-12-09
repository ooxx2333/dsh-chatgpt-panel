// TEST ONLY — T7.1-A isolated prototype. Verifier: fixed-schema receipt issuance.
// The caller can only supply a nonce; every other field is derived internally.
import { canonicalize } from './jcs.js';
import { verifyManifest } from './manifest.js';
import { verifyChain } from './certs.js';
import { verifyCrl } from './crl.js';
import { signText } from './keys.js';

export const NONCE_RE = /^[A-Za-z0-9_-]{16,128}$/;

export class TestVerifier {
  constructor({ rootPublicKey, buildCert, installCert, installPrivateKey, manifest, manifestSig, crl, now = () => Date.now(), creatorEvidence = null, evidenceLevels }) {
    this.rootPublicKey = rootPublicKey;
    this.buildCert = buildCert;
    this.installCert = installCert;
    this.installPrivateKey = installPrivateKey;
    this.crl = crl;
    this.now = now;
    this.creatorEvidence = creatorEvidence;
    this.evidenceLevels = evidenceLevels ?? {
      approvedEnrollmentKey: 'true',
      createdUnderApprovedBuildContext: 'unknown',
      createdByApprovedVerifier: 'unknown',
    };
    this.epoch = 0;
    const chain = verifyChain({
      buildCert,
      installCert,
      rootPublicKey,
      trustedNow: now(),
      expectedBuildSha256: buildCert.body.buildSha256,
      allowedVersions: [buildCert.body.version],
    });
    if (!chain.ok) throw new Error(`E_VERIFIER_CHAIN ${chain.errors.join(',')}`);
    const manifestCheck = verifyManifest({
      body: manifest,
      sig: manifestSig,
      publicKeyB64: buildCert.body.subjectPublicKey,
      expectedKeyId: 'build',
    });
    if (!manifestCheck.ok) throw new Error(`E_VERIFIER_MANIFEST ${manifestCheck.errors.join(',')}`);
    this.releaseDigest = manifestCheck.releaseDigest;
  }

  // The ONLY exposed signing interface: issueReceipt({ nonce }).
  issueReceipt(args) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('E_RECEIPT_ARGS');
    const keys = Object.keys(args);
    if (keys.length !== 1 || keys[0] !== 'nonce') throw new Error('E_RECEIPT_ARGS');
    const { nonce } = args;
    if (typeof nonce !== 'string' || !NONCE_RE.test(nonce)) throw new Error('E_RECEIPT_NONCE');
    this.epoch += 1;
    const crlCheck = verifyCrl({ crl: this.crl, rootPublicKey: this.rootPublicKey, trustedNow: this.now() });
    const verdict = crlCheck.ok && crlCheck.status === 'FRESH' ? 'PASS' : 'UNKNOWN';
    const body = {
      receiptVersion: 1,
      nonce,
      epoch: this.epoch,
      releaseDigest: this.releaseDigest,
      verifier: {
        buildSha256: this.buildCert.body.buildSha256,
        version: this.buildCert.body.version,
        buildSerial: this.buildCert.body.serial,
        installSerial: this.installCert.body.serial,
        installId: this.installCert.body.installId,
      },
      certs: { build: this.buildCert, install: this.installCert },
      receiptPublicKey: this.installCert.body.subjectPublicKey,
      evidenceLevels: { ...this.evidenceLevels },
      creatorEvidence: this.creatorEvidence,
      revocation: { crl: this.crl },
      verdict,
      issuedAt: new Date(this.now()).toISOString(),
    };
    return { body, sig: signText(this.installPrivateKey, canonicalize(body)) };
  }
}

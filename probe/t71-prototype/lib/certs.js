// TEST ONLY — T7.1-A isolated prototype. JSON certificates signed with Ed25519.
// This is NOT X.509: it is a deliberately small, auditable test format.
import { canonicalize } from './jcs.js';
import { generateEd25519, publicKeyB64, signText, verifyText } from './keys.js';

export const DAY = 24 * 60 * 60 * 1000;
export const iso = (ms) => new Date(ms).toISOString();
export const ts = (value) => Date.parse(value);

const BUILD_KEYS = ['kind', 'serial', 'issuer', 'subjectPublicKey', 'buildSha256', 'version', 'notBefore', 'notAfter', 'receiptKeyPolicy', 'issuedAt'];
const INSTALL_KEYS = ['kind', 'serial', 'issuer', 'subjectPublicKey', 'installId', 'buildSha256', 'version', 'notBefore', 'notAfter', 'policy', 'issuedAt'];
const CSR_KEYS = ['installId', 'installPublicKey', 'buildSha256', 'version', 'createdAt'];

function exactKeys(obj, allowed, label) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error(`E_SCHEMA ${label}`);
  const keys = Object.keys(obj).sort();
  if (JSON.stringify(keys) !== JSON.stringify([...allowed].sort())) throw new Error(`E_SCHEMA_KEYS ${label}`);
}

export function makeTestRoot({ rootId = 'test-root', now = Date.now() } = {}) {
  const kp = generateEd25519();
  return { rootId, publicKey: publicKeyB64(kp.publicKey), privateKey: kp.privateKey, createdAt: iso(now) };
}

function signBody(body, privateKey) {
  return { body, sig: signText(privateKey, canonicalize(body)) };
}

export function issueBuildCert({
  root,
  serial,
  subjectPublicKey,
  buildSha256,
  version,
  notBefore,
  notAfter,
  receiptKeyPolicy = { alg: 'Ed25519', nonExportable: true },
  now = Date.now(),
}) {
  const body = {
    kind: 'build',
    serial,
    issuer: 'root',
    subjectPublicKey,
    buildSha256,
    version,
    notBefore: iso(notBefore),
    notAfter: iso(notAfter),
    receiptKeyPolicy,
    issuedAt: iso(now),
  };
  return signBody(body, root.privateKey);
}

export function issueInstallCert({ root, serial, subjectPublicKey, installId, buildSha256, version, notBefore, notAfter, now = Date.now() }) {
  const body = {
    kind: 'install',
    serial,
    issuer: 'root',
    subjectPublicKey,
    installId,
    buildSha256,
    version,
    notBefore: iso(notBefore),
    notAfter: iso(notAfter),
    policy: { alg: 'Ed25519', usage: 'receipt-signing' },
    issuedAt: iso(now),
  };
  return signBody(body, root.privateKey);
}

export function verifyCert(cert, rootPublicKey, label = 'cert') {
  if (!cert || typeof cert !== 'object' || !cert.body || typeof cert.sig !== 'string') return { ok: false, error: `E_CERT_SHAPE ${label}` };
  const body = cert.body;
  if (body.issuer !== 'root') return { ok: false, error: `E_CERT_ISSUER ${label}` };
  if (body.kind === 'build') exactKeys(body, BUILD_KEYS, 'build');
  else if (body.kind === 'install') exactKeys(body, INSTALL_KEYS, 'install');
  else return { ok: false, error: `E_CERT_KIND ${label}` };
  if (body.serial !== undefined && (!Number.isInteger(body.serial) || body.serial < 1)) return { ok: false, error: `E_CERT_SERIAL ${label}` };
  if (!verifyText(rootPublicKey, canonicalize(body), cert.sig)) return { ok: false, error: `E_CERT_SIG ${label}` };
  return { ok: true, body };
}

export function verifyChain({
  buildCert,
  installCert,
  rootPublicKey,
  trustedNow,
  expectedBuildSha256,
  allowedVersions,
}) {
  const errors = [];
  const build = verifyCert(buildCert, rootPublicKey, 'build');
  if (!build.ok) return { ok: false, errors: [build.error] };
  const install = verifyCert(installCert, rootPublicKey, 'install');
  if (!install.ok) return { ok: false, errors: [install.error] };

  const b = build.body;
  const inst = install.body;
  if (inst.buildSha256 !== b.buildSha256) errors.push('E_CHAIN_BUILD_MISMATCH');
  if (inst.version !== b.version) errors.push('E_CHAIN_VERSION_MISMATCH');
  if (inst.subjectPublicKey === undefined) errors.push('E_CHAIN_NO_PUBKEY');
  if (b.receiptKeyPolicy?.alg !== 'Ed25519') errors.push('E_POLICY_ALG');
  if (inst.policy?.alg !== 'Ed25519') errors.push('E_POLICY_ALG_INSTALL');
  if (expectedBuildSha256 && b.buildSha256 !== expectedBuildSha256) errors.push('E_BUILD_SHA_MISMATCH');
  if (allowedVersions && !allowedVersions.includes(b.version)) errors.push('E_BUILD_VERSION_REJECTED');
  for (const [label, certBody] of [['build', b], ['install', inst]]) {
    if (!(trustedNow >= ts(certBody.notBefore))) errors.push(`E_CERT_NOT_YET_VALID ${label}`);
    if (!(trustedNow <= ts(certBody.notAfter))) errors.push(`E_CERT_EXPIRED ${label}`);
  }
  return { ok: errors.length === 0, errors, build: b, install: inst };
}

export function createCsr({ installKeyPair, installId, buildSha256, version, now = Date.now(), createdAt }) {
  const body = {
    installId,
    installPublicKey: publicKeyB64(installKeyPair.publicKey),
    buildSha256,
    version,
    createdAt: createdAt ?? iso(now),
  };
  return { body, sig: signText(installKeyPair.privateKey, canonicalize(body)) };
}

export function verifyCsr(csr) {
  if (!csr || !csr.body || typeof csr.sig !== 'string') return { ok: false, error: 'E_CSR_SHAPE' };
  try {
    exactKeys(csr.body, CSR_KEYS, 'csr');
  } catch (error) {
    return { ok: false, error: error.message };
  }
  if (!verifyText(csr.body.installPublicKey, canonicalize(csr.body), csr.sig)) return { ok: false, error: 'E_CSR_PROOF_OF_POSSESSION' };
  return { ok: true, body: csr.body };
}

export class TestCA {
  constructor({ root, allowedBuilds = [], now = Date.now() }) {
    this.root = root;
    this.allowedBuilds = allowedBuilds;
    this.now = now;
  }

  enroll({ buildCert, csr, installSerial, installId, validityMs = 30 * DAY, now = this.now }) {
    const build = verifyCert(buildCert, this.root.publicKey, 'build');
    if (!build.ok) return { ok: false, error: build.error };
    const b = build.body;
    const allowed = this.allowedBuilds.some((entry) => entry.buildSha256 === b.buildSha256 && entry.version === b.version);
    if (!allowed) return { ok: false, error: 'E_ENROLL_BUILD_NOT_APPROVED' };
    if (!(now >= ts(b.notBefore) && now <= ts(b.notAfter))) return { ok: false, error: 'E_ENROLL_BUILD_CERT_INVALID' };
    const proof = verifyCsr(csr);
    if (!proof.ok) return { ok: false, error: proof.error };
    const c = proof.body;
    if (c.buildSha256 !== b.buildSha256 || c.version !== b.version) return { ok: false, error: 'E_ENROLL_CSR_BUILD_MISMATCH' };
    if (c.installId !== installId) return { ok: false, error: 'E_ENROLL_INSTALL_ID_MISMATCH' };
    if (b.receiptKeyPolicy?.alg !== 'Ed25519') return { ok: false, error: 'E_ENROLL_POLICY_ALG' };
    const installCert = issueInstallCert({
      root: this.root,
      serial: installSerial,
      subjectPublicKey: c.installPublicKey,
      installId,
      buildSha256: b.buildSha256,
      version: b.version,
      notBefore: now,
      notAfter: now + validityMs,
      now,
    });
    return { ok: true, installCert, evidence: { approvedEnrollmentKey: 'true' } };
  }
}

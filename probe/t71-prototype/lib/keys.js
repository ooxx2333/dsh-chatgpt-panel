// TEST ONLY — T7.1-A isolated prototype. Ed25519 helpers. Keys never persisted.
import crypto from 'node:crypto';

export function generateEd25519() {
  return crypto.generateKeyPairSync('ed25519');
}
export function publicKeyB64(publicKey) {
  return publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
}
export function publicKeyFromB64(b64) {
  return crypto.createPublicKey({ key: Buffer.from(b64, 'base64'), format: 'der', type: 'spki' });
}
export function signText(privateKey, text) {
  return crypto.sign(null, Buffer.from(text, 'utf8'), privateKey).toString('base64');
}
export function verifyText(publicKeyB64Value, text, sigB64) {
  try {
    return crypto.verify(
      null,
      Buffer.from(text, 'utf8'),
      publicKeyFromB64(publicKeyB64Value),
      Buffer.from(sigB64, 'base64'),
    );
  } catch {
    return false;
  }
}
export function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}
export function b64(data) {
  return Buffer.from(data).toString('base64');
}
export function unb64(text) {
  return Buffer.from(text, 'base64');
}

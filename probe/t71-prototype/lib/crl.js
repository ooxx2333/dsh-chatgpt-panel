// TEST ONLY — T7.1-A isolated prototype. Root-signed CRL with freshness/grace rules.
// Final parameters (T7.0.8): maxAge = 7d, grace = 24h, nextUpdate = thisUpdate + 8d.
import { canonicalize } from './jcs.js';
import { signText, verifyText } from './keys.js';

export const DAY = 24 * 60 * 60 * 1000;
export const MAX_AGE_MS = 7 * DAY;
export const GRACE_MS = 24 * 60 * 60 * 1000;
export const NEXT_UPDATE_OFFSET_MS = 8 * DAY;

const CRL_KEYS = ['kind', 'issuer', 'epoch', 'thisUpdate', 'nextUpdate', 'entries'];
const ENTRY_KEYS = ['serial', 'reason'];

const iso = (ms) => new Date(ms).toISOString();
const ts = (value) => Date.parse(value);

function exactKeys(obj, allowed, label) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error(`E_SCHEMA ${label}`);
  const keys = Object.keys(obj).sort();
  if (JSON.stringify(keys) !== JSON.stringify([...allowed].sort())) throw new Error(`E_SCHEMA_KEYS ${label}`);
}

export function issueCrl({ root, epoch, revoked = [], now = Date.now(), thisUpdate = now }) {
  if (!Number.isInteger(epoch) || epoch < 1) throw new Error('E_CRL_EPOCH');
  const entries = revoked
    .map((entry) => (typeof entry === 'number' ? { serial: entry, reason: 'keyCompromise' } : entry))
    .sort((a, b) => a.serial - b.serial);
  const body = {
    kind: 'crl',
    issuer: 'root',
    epoch,
    thisUpdate: iso(thisUpdate),
    nextUpdate: iso(thisUpdate + NEXT_UPDATE_OFFSET_MS),
    entries,
  };
  return { body, sig: signText(root.privateKey, canonicalize(body)) };
}

export function verifyCrl({ crl, rootPublicKey, trustedNow, lastEpoch }) {
  if (!crl || typeof crl !== 'object' || !crl.body || typeof crl.sig !== 'string') return { ok: false, status: 'MALFORMED', matchAllowed: false, errors: ['E_CRL_SHAPE'] };
  const body = crl.body;
  try {
    exactKeys(body, CRL_KEYS, 'crl');
    if (body.kind !== 'crl' || body.issuer !== 'root') throw new Error('E_CRL_KIND');
    if (!Number.isInteger(body.epoch) || body.epoch < 1) throw new Error('E_CRL_EPOCH');
    const thisUpdate = ts(body.thisUpdate);
    const nextUpdate = ts(body.nextUpdate);
    if (Number.isNaN(thisUpdate) || Number.isNaN(nextUpdate)) throw new Error('E_CRL_TIME');
    if (!(nextUpdate > thisUpdate)) throw new Error('E_CRL_NEXT_UPDATE_ORDER');
    if (!Array.isArray(body.entries)) throw new Error('E_CRL_ENTRIES');
    for (const entry of body.entries) {
      exactKeys(entry, ENTRY_KEYS, 'entry');
      if (!Number.isInteger(entry.serial) || entry.serial < 1) throw new Error('E_CRL_ENTRY_SERIAL');
    }
    const serials = body.entries.map((entry) => entry.serial);
    for (let i = 1; i < serials.length; i += 1) if (!(serials[i - 1] < serials[i])) throw new Error('E_CRL_ENTRY_SORT');
  } catch (error) {
    return { ok: false, status: 'MALFORMED', matchAllowed: false, errors: [error.message] };
  }
  if (!verifyText(rootPublicKey, canonicalize(body), crl.sig)) {
    return { ok: false, status: 'SIG_ERROR', matchAllowed: false, errors: ['E_CRL_SIG'] };
  }
  if (lastEpoch !== undefined && Number.isInteger(lastEpoch) && body.epoch <= lastEpoch) {
    return { ok: false, status: 'EPOCH_ROLLBACK', matchAllowed: false, errors: ['E_CRL_EPOCH_ROLLBACK'] };
  }
  const thisUpdate = ts(body.thisUpdate);
  const nextUpdate = ts(body.nextUpdate);
  if (!(trustedNow >= thisUpdate)) {
    return { ok: false, status: 'INVALID_TIME', matchAllowed: false, errors: ['E_CRL_FUTURE_ISSUE'] };
  }
  if (trustedNow > nextUpdate) {
    return { ok: true, status: 'STALE', matchAllowed: false, errors: ['E_CRL_EXPIRED_NEXT_UPDATE'] };
  }
  const age = trustedNow - thisUpdate;
  let status;
  if (age <= MAX_AGE_MS) status = 'FRESH';
  else if (age <= MAX_AGE_MS + GRACE_MS) status = 'GRACE';
  else status = 'STALE';
  return { ok: true, status, matchAllowed: status === 'FRESH', errors: [], epoch: body.epoch, entries: body.entries };
}

export function isRevoked(crlBody, serial) {
  return (crlBody?.entries ?? []).some((entry) => entry.serial === serial);
}

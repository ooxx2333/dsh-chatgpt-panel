# T7.1-A 鈥?Isolated online-enrollment prototype

**TEST ONLY.** This directory is a self-contained cryptography prototype used to validate the
T7.0 architecture (scheme A: online enrollment). It is not wired into the production plugin
load path, it does not touch the real Host, profile, Junction, queue, locks or WebView, and it
makes no network calls.

## What it demonstrates

1. Test root CA and verifier **build certificate** (serial, build SHA-256, version, validity,
   receipt-key policy, signed by the test root).
2. **Enrollment CSR** with proof of possession, CA approval and issuance of an **install
   certificate**.
3. Signed **manifest** (JCS canonicalization, `manifest.json` + `manifest.sig`, strict schema,
   path safety, duplicate-key rejection, sorted file list).
4. Fixed-schema **receipt** issued through the only exposed interface `issueReceipt({ nonce })`;
   the caller cannot supply verdict, digest, certificate state or Host identity.
5. **External auditor** that independently re-verifies root, build cert, install cert, receipt
   signature, nonce, epoch, release digest, manifest signature, evidence levels, CRL and time
   boundaries.
6. **CRL** with `maxAge = 7d`, `grace = 24h`, `nextUpdate = thisUpdate + 8d`, epoch monotonicity,
   `FRESH / GRACE / STALE`, and 鈥淕RACE never yields MATCH鈥?
7. Evidence levels: `approvedEnrollmentKey` (path A), `createdUnderApprovedBuildContext`
   (L4b-), `createdByApprovedVerifier` (L4b). Without independent creator evidence L4b and
   L4b- stay `unknown`; L4b does not imply L4b-.

## Files

| file | purpose |
| --- | --- |
| `lib/jcs.js` | RFC 8785 canonicalization + strict JSON parser (duplicate keys rejected) |
| `lib/keys.js` | Ed25519 sign/verify helpers (keys live in memory only) |
| `lib/certs.js` | test root, build/install certificates, CSR, CA, chain verification |
| `lib/manifest.js` | manifest schema, path validation, sign/verify |
| `lib/crl.js` | CRL issue/verify, freshness and grace boundaries |
| `lib/receipt.js` | verifier with the single `issueReceipt({ nonce })` interface |
| `lib/auditor.js` | independent auditor + evidence normalization |
| `lib/evidence.js` | creator evidence (T7.1-A.1): issuer-signed, independently verified |
| `test/t71a.test.mjs` | 28 tests covering the 20 required groups |
| `test/t71a1.test.mjs` | 15 creator-evidence tests (A.1) |
| `scripts/demo.mjs` | end-to-end demo (enroll 鈫?receipt 鈫?audit 鈫?boundaries) |

## Run

```powershell
node --test "probe/t71-prototype/test/t71a.test.mjs"
node "probe/t71-prototype/scripts/demo.mjs"
```

## Keys and cleanup

- Keys are generated **in memory** by the tests and the demo (Ed25519). Nothing is written to
  disk, so there is nothing to delete; no private key is committed.
- If you extend the prototype to persist test keys, write them only under a temporary directory,
  mark them `TEST ONLY`, and delete them when done. Never add a test root to a production trust
  store.

## Creator evidence (T7.1-A.1)

`creatorEvidence` is a strict, issuer-signed object. The auditor verifies it against an
independently configured issuer trust store (`expected.creatorIssuers`), never against the
receipt itself. It checks schema, issuer key, signature, receipt-key hash, installId, build
cert serial, build SHA-256, creation-event uniqueness, `createdAt` freshness, nonce binding and
type capability. `tpm-activate-credential` binds EK/AK only and cannot prove a creator;
`protected-install-transaction` is the only strong type; `tpm-certify-creation` supports L4b-
only. A self-reported `verificationResult` field is rejected by the strict schema.

`normalizeEvidence` (policy-only helper) is retained for the original T7.1-A unit tests and is
not used by the auditor's decision path.

## Auditor input boundaries (T7.1-A.1.1)

- `trustedNow` must be a finite number. `undefined`, `null`, `NaN`, `±Infinity` and strings are
  rejected with `E_TRUSTED_NOW`; the auditor never substitutes the system clock.
- `receiptPublicKey` must be a structurally valid Ed25519 SPKI key (Base64, 44-byte DER sequence,
  `asymmetricKeyType === 'ed25519'`). Null, numbers, invalid Base64 and wrong DER are rejected with
  `E_EVIDENCE_RECEIPT_PUBKEY` / `E_RECEIPT_PUBKEY`.
- `verifyCreatorEvidence()` never throws on untrusted input; `verifyReceipt()` wraps malformed
  receipts and returns a structured `E_AUDIT_EXCEPTION` failure with `matchAllowed = false`.

- `seenEvents` is in-memory anti-replay state only: it is lost on process restart, so cross-restart replay protection is **not** implemented.

## Known limitations (deliberately not solved here)

- Certificates are a small JSON format signed with Ed25519, **not X.509**; there is no chain
  policy beyond the test root.
- JCS is exercised by a single implementation (this one); cross-implementation conformance is
  not tested.
- No TPM, no offline creation proof (scheme B), no real CA, no CRL publication/distribution,
  no persistence, no integration with `probe/` production modules.
- `createdUnderApprovedBuildContext` / `createdByApprovedVerifier` remain `unknown` in this
  path; the demo proves the negative rule (a claimed strong level without evidence is
  rejected), not a positive L4b.


# R2.1 — WebView adapter preparation

Status: **preparation only**. No real WebView was opened, no page JavaScript was
executed, no Host HTTP was called, and nothing here is evidence of real
communication. Everything below is either static reading of the V5 code or a
Mock-backed contract test.

## 1. Why an adapter layer

`probe/r2-prototype/channel.js` owns the parts that must never be wrong:
request identity, idempotency, persistence ordering, and the rule that an
unproven send is `unknown` and never auto-resent. What it cannot own is the
actual page interaction. That belongs to an adapter with a very small surface,
so a real WebView implementation can be swapped in later without touching the
channel state machine.

The contract lives in `adapters/contract.js` and is enforced at runtime by
`channel.js` (via `assertTransport` in `runtime.js`) and by the Mock in
`mock-webview.js`.

## 2. Interface

```js
adapter.send({ requestId, conversationId, text })
  // -> { kind: 'accepted' | 'rejected' | 'timeout' | 'unknown', code?: string }
  // A thrown exception is allowed; the channel classifies it as 'exception'
  // and records UNKNOWN. A thrown exception must never be read as "not sent".

adapter.listReplies({ conversationId })
  // -> [{ id, requestId, conversationId, text, at }]
  // Only replies already associated with a requestId are returned. The adapter
  // must not guess which request a page reply belongs to.
```

Guarantees the adapter must uphold:

1. `send` resolves only after the page accepted the submit action (composer
   cleared or user message visible), otherwise `timeout`/`unknown`.
2. `send` is not retried internally. Retrying is the channel's decision and the
   channel refuses to retry `unknown`.
3. `listReplies` is read-only and idempotent. Returning the same reply twice is
   tolerated (the channel deduplicates by `id`), losing a reply is not.
4. A reply that cannot be tied to a `requestId` is returned to no one.
5. All credentials/cookies are handled by the page context; the adapter never
   copies them out.

## 3. Reuse points in the existing V5 code

Static reading only; line numbers refer to `probe/client.js` and `probe/index.js`
at commit `5e56534`.

| Need | Existing code | Notes for the adapter |
| --- | --- | --- |
| Insert + submit | `client.js:1038 guestSend` | Two phases: insert then submit. Submit is a separate click/Enter; the window between them is where a send can be lost. |
| Full send/read flow | `client.js:1248 runV5` | Shows the intended sequence: insert → verify composer → submit → wait for user turn → wait for final assistant → extract. |
| Reply correlation | `client.js:417 pickReplyForRequest` | Baseline by `[data-message-author-role="assistant"]` count and `userTurnIndex`; also returns `ORDER_AMBIGUOUS`. |
| Claim command | `index.js:138 runHandler`, `client.js:770 V5_NEXT` | The host queue is a single-pending model; identity (`next?build&clientId&epoch`) is required per poll. |
| Report result | `index.js:226 resultHandler`, `client.js:877` | Result is deduplicated by `assistantMessageId` before persistence. |
| Completion signal | `client.js` completion basis | `data-final-response` is the only "completed" marker; stabilization without it is `stabilized-uncertain`. |

What the channel keeps from this: the ordering (persist `sending` before
`send`), the "never resend unknown" rule, and the request/reply separation.
What the adapter must not inherit: the old queue file, the old locks, or the
`host-restart` channel lock.

## 4. Contract tests present today

`test/r2-hardening.test.mjs` covers, with the Mock only:

- transport throw → `unknown` / `TRANSPORT_EXCEPTION`, one attempt only;
- transport rejection → `failed` / `TRANSPORT_REJECTED`, duplicate refused;
- persist failure before send → `STATE_PERSIST_FAILED`, zero external effect;
- persist failure after accept → `unknown` / `PERSIST_AFTER_ACCEPT` + recovery;
- audit failure does not change the outcome;
- recovery of `sending`/`sent`/corrupt/incomplete/inconsistent state;
- contract validation of transports and results.

`test/adapter-contract.test.mjs` additionally runs a **compliant** adapter and
a **broken** adapter (throws, returns garbage, loses requestId) through the
channel to show which failures the channel catches and which it cannot.

## 5. Unresolved obstacles before a real adapter can be attached

1. The page exposes no user-message id; correlation relies on assistant count +
   user turn index, which is weaker than a request token in the DOM.
2. Request identity must therefore be journaled by the adapter at submit time
   and matched at read time; a page refresh between the two loses the pairing.
3. Hidden-but-mounted WebViews execute JavaScript (V5 evidence), but a hidden
   WebView can still be destroyed by a renderer reload; the adapter must not
   hold a stale guest handle.
4. The single-pending queue and `channel lock` semantics of V5 must be mapped
   onto the channel's `unknown` state, otherwise a page that actually sent a
   message could be re-sent by a fresh queue.
5. Cloudflare/login state is a page concern; the adapter must report
   `rejected` (with a code) rather than silently timing out forever.

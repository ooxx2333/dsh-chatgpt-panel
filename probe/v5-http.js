// HTTP result route for the probe (V5.1.3).
//
// The route has two independent outcomes and the response must not conflate
// them:
//   * the request was processed        -> HTTP 200
//   * the queue accepted the terminal  -> `accepted: true` + `queue.ok: true`
// A refused finish (wrong clientId/epoch, expired lease, invalid status, or a
// different payload for an already-terminal command) is answered with HTTP 409
// and `ok: false`, so a client that only looks at the HTTP status or the outer
// `ok` cannot mistake refusal for acceptance.
//
// Extracted from index.js so the tests can drive the *same* function over a real
// HTTP server; index.js passes its live queue-side dependencies in.
export function createResultHandler({ endpoints, append, results, seenReplies, audit = null }) {
  return async function resultHandler(req, res) {
    const sendJson = (code, payload) => {
      res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(JSON.stringify(payload))
    }
    try {
      const raw = await readBody(req)
      let body
      try {
        body = JSON.parse(raw || '{}')
      } catch {
        return sendJson(400, { ok: false, error: 'BAD_JSON', accepted: false, queue: null })
      }
      const status = body.status ?? (body.step === 'done' ? 'completed' : body.step === 'timeout' ? 'timeout' : undefined)

      // V5.2-B: every report — terminal or not — must prove it still holds the
      // command before it may touch seenReplies, results or the ndjson log.
      // The gate is read-only; a refused caller changes no state and writes no
      // payload, only non-sensitive refusal metadata.
      const gate = endpoints.authorizeResult({ ...body, commandId: body.commandId ?? body.requestId ?? '' })
      if (!gate.ok) {
        // V5.2-C: the refusal audit is the only log an unauthenticated caller
        // can reach. It is rate-limited and sanitised by v5-audit.js; the raw
        // commandId / clientId / epoch never reach the file.
        if (audit) {
          audit.refuse({
            event: 'result-refused',
            code: gate.body.code ?? null,
            commandId: body.commandId ?? body.requestId,
            hasClientId: body.clientId !== undefined && body.clientId !== null,
            hasEpoch: body.epoch !== undefined && body.epoch !== null,
            clientId: body.clientId,
            epoch: body.epoch,
          })
        }
        return sendJson(409, { ok: false, error: 'QUEUE_REJECTED', accepted: false, duplicate: 'none', queue: gate.body })
      }

      const entry = { receivedAt: new Date().toISOString(), ...body }
      const assistantId = String(body.assistantMessageId ?? '')
      const requestId = String(body.requestId ?? body.commandId ?? '')
      let duplicate = 'none'
      if (assistantId) {
        const previous = seenReplies.get(assistantId)
        if (previous === undefined) {
          seenReplies.set(assistantId, requestId)
          duplicate = 'new'
        } else {
          duplicate = previous === requestId ? 'same-request' : 'duplicate-of-other-request'
          entry.previousRequestId = previous
        }
      }
      entry.duplicate = duplicate
      results.push(entry)
      append('v5-results.ndjson', entry)

      if (!status) {
        // Non-terminal report: recorded, nothing to settle, no identity change.
        return sendJson(200, { ok: true, accepted: false, recorded: true, duplicate, queue: null })
      }

      // finish() validates the executor identity before anything else, so a late
      // report from an older epoch (or another client) can neither complete nor
      // replay a terminal command. The stored payload excludes the receive
      // timestamp so a legitimate replay of the same terminal state compares
      // equal instead of tripping the payload-mismatch guard.
      const out = endpoints.finish({
        ...body,
        commandId: body.commandId ?? body.requestId ?? '',
        status,
        payload: stablePayload(entry),
      })
      const queue = out.body ?? { ok: false, code: 'NO_RESPONSE' }
      if (!queue.ok) {
        append('v5-commands.ndjson', {
          at: new Date().toISOString(),
          event: 'late-result',
          code: queue.code ?? null,
          commandId: body.commandId ?? body.requestId ?? null,
        })
        return sendJson(409, { ok: false, error: 'QUEUE_REJECTED', accepted: false, duplicate, queue })
      }
      return sendJson(200, { ok: true, accepted: true, duplicate, queue })
    } catch (error) {
      return sendJson(500, { ok: false, error: String(error?.message ?? error), accepted: false, queue: null })
    }
  }
}

function stablePayload(entry) {
  const { receivedAt, duplicate, previousRequestId, ...rest } = entry
  return rest
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = ''
    req.on('data', (chunk) => {
      body += chunk
      if (body.length > 1_000_000) req.destroy()
    })
    req.on('end', () => resolve(body))
    req.on('error', reject)
  })
}

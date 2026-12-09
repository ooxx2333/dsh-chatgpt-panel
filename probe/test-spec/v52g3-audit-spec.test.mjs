// V5.2-G3 spec assertions that the current implementation does NOT satisfy.
//
// Every test here encodes a requirement from the G3 brief, not current
// behaviour. A red test is evidence of a defect; the companion
// v52g3-audit-limiter.test.mjs documents what actually happens today.
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createRefusalAudit } from '../v5-audit.js'
import { createReleaseHandler } from '../v5-release.js'

const NOW = 1_700_000_000_000

function brokenAudit(onAppend) {
  return createRefusalAudit({ append: onAppend, now: () => NOW })
}

test('SPEC: a failed append must not increment written', () => {
  const audit = brokenAudit(() => { throw new Error('disk full') })
  assert.throws(() => audit.refuse({ event: 'channel-release-refused' }))
  // Requirement 7: written must track persisted records, so a failed write must
  // leave written at 0.
  assert.equal(audit.stats().written, 0)
})

test('SPEC: a failed append must not be reported as written:true', () => {
  const audit = brokenAudit(() => { throw new Error('disk full') })
  let result
  try {
    result = audit.refuse({ event: 'channel-release-refused' })
  } catch {
    result = null
  }
  assert.notEqual(result?.written, true)
})

test('SPEC: written must equal the number of lines actually persisted', () => {
  const lines = []
  const audit = brokenAudit((file, entry) => {
    if (lines.length === 1) throw new Error('disk full')
    lines.push(JSON.stringify(entry))
  })
  audit.refuse({ event: 'channel-release-refused' })
  assert.throws(() => audit.refuse({ event: 'channel-release-refused' }))
  assert.equal(audit.stats().written, lines.length)
})

test('SPEC: a partial write is not counted as persisted', () => {
  let persisted = ''
  const audit = brokenAudit((file, entry) => {
    const line = JSON.stringify(entry) + '\n'
    persisted += line.slice(0, 10)
    throw new Error('short write')
  })
  assert.throws(() => audit.refuse({ event: 'channel-release-refused' }))
  const completeLines = persisted.split('\n').filter((l) => l.trim() !== '' && l.trim().startsWith('{') && l.trim().endsWith('}'))
  assert.equal(audit.stats().written, completeLines.length)
})

test('SPEC: audit append failure must not turn a refusal into HTTP 500', async () => {
  const audit = createRefusalAudit({ append: () => { throw new Error('disk full') }, now: () => NOW })
  const endpoints = {
    release: () => ({
      status: 403,
      body: { ok: false, code: 'RELEASE_DISABLED' },
      audit: { event: 'channel-release-refused', authorized: false, code: 'RELEASE_DISABLED', reason: 'x', operator: null },
    }),
  }
  const handler = createReleaseHandler({ endpoints, audit, append: () => {} })
  const server = http.createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  try {
    const response = await fetch(`http://127.0.0.1:${port}/v5/release-channel`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'x' }),
    })
    // Requirement 6: a storage failure must not crash the Host; the refusal
    // decision itself (403) must still be answered.
    assert.equal(response.status, 403)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

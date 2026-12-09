// V5.2-G3.3.1: edge cases found by the independent review of G3.3.
//
// D3 — a non-ENOENT stat failure used to be swallowed, so the pre-append size
//      was unknown and a partially failed append could truncate an existing log
//      to 0. Now the write is refused instead.
// D4 — now() could throw (constructor, refuse, stats) and a finite number whose
//      Date is invalid could slip past finiteOrNull. Every read is funnelled
//      through safeNow(); clockValid describes the read, windowStart the window.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRefusalAudit, isoOrNull } from '../v5-audit.js'

const T0 = Date.UTC(2026, 0, 2, 3, 4, 5)

function memorySink(initial = '') {
  const state = { content: initial, appends: 0, truncates: [] }
  return {
    state,
    sizeOf: () => Buffer.byteLength(state.content),
    truncateTo: (_file, size) => {
      state.truncates.push(size)
      state.content = state.content.slice(0, size)
    },
    append: (_file, entry) => {
      state.appends += 1
      state.content += JSON.stringify(entry) + '\n'
    },
  }
}

function partialAppendSink(initial = '') {
  const sink = memorySink(initial)
  sink.append = () => {
    sink.state.appends += 1
    sink.state.content += '{"at":"partial"'
    throw new Error('disk full half way')
  }
  return sink
}

// ---------------------------------------------------------------------------
// D3: stat failures must not be mistaken for "empty file"
// ---------------------------------------------------------------------------

test('D3-a stat EBUSY aborts the refusal before append', () => {
  const sink = memorySink('{"existing":1}\n')
  const audit = createRefusalAudit({
    append: sink.append,
    now: () => T0,
    sizeOf: () => {
      const error = new Error('device busy')
      error.code = 'EBUSY'
      throw error
    },
    truncateTo: sink.truncateTo,
  })

  const result = audit.refuse({ commandId: 'CMD-1' })

  assert.equal(result.reason, 'stat-failed')
  assert.equal(result.written, false)
  assert.equal(result.failed, true)
  assert.equal(sink.state.appends, 0, 'append must not run when the size is unknown')
  assert.deepEqual(sink.state.truncates, [], 'must not truncate')
  assert.equal(sink.state.content, '{"existing":1}\n', 'existing log must be untouched')
  const stats = audit.stats()
  assert.equal(stats.written, 0)
  assert.equal(stats.failed, 1)
  assert.equal(stats.total, 1)
})

test('D3-b stat EACCES leaves the existing log intact', () => {
  const sink = memorySink('line-a\nline-b\n')
  const audit = createRefusalAudit({
    append: sink.append,
    now: () => T0,
    sizeOf: () => {
      const error = new Error('permission denied')
      error.code = 'EACCES'
      throw error
    },
    truncateTo: sink.truncateTo,
  })

  const result = audit.refuse({ event: 'channel-release-refused' })

  assert.equal(result.reason, 'stat-failed')
  assert.equal(sink.state.content, 'line-a\nline-b\n')
  assert.equal(sink.state.appends, 0)
  assert.equal(sink.state.truncates.length, 0)
})

test('D3-c an unknown size is never interpreted as 0', () => {
  const sink = memorySink('do-not-delete-me\n')
  const audit = createRefusalAudit({
    append: sink.append,
    now: () => T0,
    sizeOf: () => {
      throw new Error('stat blew up without a code')
    },
    truncateTo: sink.truncateTo,
  })

  audit.refuse({ commandId: 'CMD-2' })

  assert.deepEqual(sink.state.truncates, [])
  assert.equal(sink.state.content, 'do-not-delete-me\n')
})

test('D3-d a non-finite stat result is treated as a stat failure', () => {
  const sink = memorySink('keep\n')
  const audit = createRefusalAudit({
    append: sink.append,
    now: () => T0,
    sizeOf: () => Number.NaN,
    truncateTo: sink.truncateTo,
  })

  const result = audit.refuse({ commandId: 'CMD-3' })

  assert.equal(result.reason, 'stat-invalid')
  assert.equal(sink.state.appends, 0)
  assert.equal(sink.state.content, 'keep\n')
  assert.equal(audit.stats().failed, 1)
})

test('D3-e ENOENT still allows a normal append', () => {
  const sink = memorySink('')
  const audit = createRefusalAudit({
    append: sink.append,
    now: () => T0,
    sizeOf: () => {
      const error = new Error('missing')
      error.code = 'ENOENT'
      throw error
    },
    truncateTo: sink.truncateTo,
  })

  const result = audit.refuse({ commandId: 'CMD-4' })

  assert.equal(result.written, true)
  assert.equal(sink.state.appends, 1)
  assert.equal(sink.state.content.trim().split('\n').length, 1)
  assert.equal(audit.stats().written, 1)
})

test('D3-f ENOENT + partial write rolls back to 0', () => {
  const sink = partialAppendSink('')
  const audit = createRefusalAudit({
    append: sink.append,
    now: () => T0,
    sizeOf: () => {
      const error = new Error('missing')
      error.code = 'ENOENT'
      throw error
    },
    truncateTo: sink.truncateTo,
  })

  const result = audit.refuse({ commandId: 'CMD-5' })

  assert.equal(result.reason, 'append-failed')
  assert.equal(result.rollback, 'ok')
  assert.deepEqual(sink.state.truncates, [0])
  assert.equal(sink.state.content, '')
  assert.equal(audit.stats().failed, 1)
  assert.equal(audit.stats().written, 0)
})

test('D3-g stat failure + partial append failure cannot truncate to 0', () => {
  const sink = partialAppendSink('precious\n')
  const audit = createRefusalAudit({
    append: sink.append,
    now: () => T0,
    sizeOf: () => {
      const error = new Error('busy')
      error.code = 'EBUSY'
      throw error
    },
    truncateTo: sink.truncateTo,
  })

  const result = audit.refuse({ commandId: 'CMD-6' })

  assert.equal(result.reason, 'stat-failed')
  assert.deepEqual(sink.state.truncates, [])
  assert.equal(sink.state.content, 'precious\n')
  assert.equal(sink.state.appends, 0)
})

test('D3-h stat recovers and the next refusal writes normally', () => {
  const sink = memorySink('')
  let broken = true
  const audit = createRefusalAudit({
    append: sink.append,
    now: () => T0,
    sizeOf: () => {
      if (broken) {
        const error = new Error('busy')
        error.code = 'EBUSY'
        throw error
      }
      return Buffer.byteLength(sink.state.content)
    },
    truncateTo: sink.truncateTo,
  })

  assert.equal(audit.refuse({ commandId: 'CMD-7' }).reason, 'stat-failed')
  assert.equal(audit.stats().failed, 1)
  broken = false
  const second = audit.refuse({ commandId: 'CMD-8' })

  assert.equal(second.written, true)
  assert.equal(sink.state.appends, 1)
  assert.equal(audit.stats().written, 1)
  assert.equal(audit.stats().failed, 1, 'earlier failure stays counted')
})

// ---------------------------------------------------------------------------
// D4: throwing clocks and out-of-range finite timestamps
// ---------------------------------------------------------------------------

test('D4-a a throwing now() does not break construction', () => {
  const sink = memorySink('')
  const audit = createRefusalAudit({
    append: sink.append,
    now: () => {
      throw new Error('clock exploded')
    },
    sizeOf: sink.sizeOf,
    truncateTo: sink.truncateTo,
  })

  const stats = audit.stats()
  assert.equal(stats.clockValid, false)
  assert.equal(stats.windowStart, null)
  assert.equal(stats.windowElapsedMs, 0)
})

test('D4-b a throwing now() during refuse() never propagates', () => {
  const sink = memorySink('')
  const audit = createRefusalAudit({
    append: sink.append,
    now: () => {
      throw new Error('clock exploded')
    },
    sizeOf: sink.sizeOf,
    truncateTo: sink.truncateTo,
  })

  const result = audit.refuse({ commandId: 'CMD-9' })

  assert.equal(result.reason, 'clock-invalid')
  assert.equal(result.failed, true)
  assert.equal(result.written, false)
  assert.equal(sink.state.appends, 0)
  const stats = audit.stats()
  assert.equal(stats.total, 1)
  assert.equal(stats.failed, 1)
  assert.equal(stats.written, 0)
})

test('D4-c a throwing now() during stats() does not propagate', () => {
  const sink = memorySink('')
  let mode = 'ok'
  const audit = createRefusalAudit({
    append: sink.append,
    now: () => {
      if (mode === 'throw') throw new Error('clock exploded')
      return T0
    },
    sizeOf: sink.sizeOf,
    truncateTo: sink.truncateTo,
  })

  audit.refuse({ commandId: 'CMD-10' })
  mode = 'throw'
  const stats = audit.stats()

  assert.equal(stats.clockValid, false, 'clockValid describes this read')
  assert.notEqual(stats.windowStart, null, 'a valid window start still exists')
  assert.equal(stats.windowElapsedMs, 0)
  assert.equal(stats.written, 1)
})

test('D4-d finite timestamps outside the Date range are clock-invalid', () => {
  const sink = memorySink('')
  const audit = createRefusalAudit({
    append: sink.append,
    now: () => 1e20,
    sizeOf: sink.sizeOf,
    truncateTo: sink.truncateTo,
  })

  const result = audit.refuse({ commandId: 'CMD-11' })
  assert.equal(result.reason, 'clock-invalid')
  assert.equal(sink.state.appends, 0)
  assert.equal(audit.stats().clockValid, false)
})

test('D4-e isoOrNull never throws for hostile inputs', () => {
  assert.equal(isoOrNull(Number.NaN), null)
  assert.equal(isoOrNull(Number.POSITIVE_INFINITY), null)
  assert.equal(isoOrNull(Number.NEGATIVE_INFINITY), null)
  assert.equal(isoOrNull(1e20), null)
  assert.equal(isoOrNull(new Date(Number.NaN)), null)
  assert.equal(isoOrNull(Symbol('x')), null)
  assert.equal(isoOrNull({ valueOf: () => { throw new Error('nope') } }), null)
  assert.equal(isoOrNull(null), null)
  assert.equal(isoOrNull(undefined), null)
  assert.equal(isoOrNull(0), '1970-01-01T00:00:00.000Z')
  assert.equal(isoOrNull(T0), new Date(T0).toISOString())
})

test('D4-f repeated clock failures then recovery rebuilds the window', () => {
  const sink = memorySink('')
  let broken = true
  const audit = createRefusalAudit({
    append: sink.append,
    now: () => {
      if (broken) throw new Error('clock exploded')
      return T0
    },
    sizeOf: sink.sizeOf,
    truncateTo: sink.truncateTo,
  })

  assert.equal(audit.refuse({ commandId: 'CMD-12' }).reason, 'clock-invalid')
  assert.equal(audit.refuse({ commandId: 'CMD-13' }).reason, 'clock-invalid')
  assert.equal(audit.stats().failed, 2)
  assert.equal(audit.stats().windowStart, null)

  broken = false
  const recovered = audit.refuse({ commandId: 'CMD-14' })

  assert.equal(recovered.written, true)
  const stats = audit.stats()
  assert.notEqual(stats.windowStart, null)
  assert.equal(stats.written, 1)
  assert.equal(stats.failed, 2, 'failures accumulated while broken stay in this window')
  assert.equal(stats.total, 3)
})

test('D4-g an invalid-clock period does not open the rate limit', () => {
  const sink = memorySink('')
  let broken = false
  const audit = createRefusalAudit({
    append: sink.append,
    now: () => {
      if (broken) throw new Error('clock exploded')
      return T0
    },
    sizeOf: sink.sizeOf,
    truncateTo: sink.truncateTo,
  })

  for (let i = 0; i < 30; i += 1) {
    assert.equal(audit.refuse({ commandId: `CMD-FILL-${i}` }).written, true)
  }
  broken = true
  for (let i = 0; i < 5; i += 1) {
    assert.equal(audit.refuse({ commandId: `CMD-BROKEN-${i}` }).reason, 'clock-invalid')
  }
  broken = false
  const after = audit.refuse({ commandId: 'CMD-AFTER' })

  assert.equal(after.suppressed, true, 'window is still full; budget was not opened')
  const stats = audit.stats()
  assert.equal(stats.written, 30)
  assert.equal(stats.suppressed, 1)
  assert.equal(stats.failed, 5)
  assert.equal(stats.total, 36)
})

test('D4-h a NaN constructor clock recovers on the first valid tick', () => {
  const sink = memorySink('')
  let clock = Number.NaN
  const audit = createRefusalAudit({
    append: sink.append,
    now: () => clock,
    sizeOf: sink.sizeOf,
    truncateTo: sink.truncateTo,
  })

  const before = audit.stats()
  assert.equal(before.clockValid, false)
  assert.equal(before.windowStart, null)
  assert.equal(audit.refuse({ commandId: 'CMD-15' }).reason, 'clock-invalid')

  clock = T0
  const after = audit.refuse({ commandId: 'CMD-16' })

  assert.equal(after.written, true)
  const stats = audit.stats()
  assert.equal(stats.clockValid, true)
  assert.equal(stats.windowStart, new Date(T0).toISOString())
  assert.equal(stats.failed, 1)
  assert.equal(stats.written, 1)
})

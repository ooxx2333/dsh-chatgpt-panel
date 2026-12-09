// V5.2-G3.5.1 / T6-A: load the Host modules inside a hash bracket, verify the
// release directory on both sides of the bracket, and seal a host instance id.
//
// Why the bracket exists: ESM instantiates (reads + parses) every statically
// imported module before evaluating any of them, so hashing inside the entry
// module's body always happens *after* the loader has already read the files.
// Dynamic `import()` is evaluated at the call site, so this module can:
//   1. hash the tracked files and verify the release manifest,
//   2. import the Host modules (the loader reads them now),
//   3. hash/verify again and compare.
// A change that lands inside the window is reported as
// `source-changed-during-load` instead of a clean `ok`.
//
// Boundaries (see docs/probe/T6-IDENTITY-CLOSURE.md):
//   - `index.js`, `build-identity.js` and this file were read before step 1 and
//     are not bracketed; deployment must keep the directory immutable during
//     Host start.
//   - A change-and-revert inside the window is not detectable.
//   - This is a mismatch detector, not a signature.
import { randomUUID } from 'node:crypto'
import { inspectBuildIdentity, sealIdentity } from './build-identity.js'
import { inspectRelease } from './v6-release.js'
import { computeInstanceIdentity, evaluateTrust } from './v6-instance.js'

// Modules whose bytes are covered by the bracket. `client.js` is a separate
// bundle and is not imported here; `package.json` is read by index.js before
// the bracket starts.
export const BRACKETED_MODULES = Object.freeze([
  'queue.js',
  'v5-endpoints.js',
  'v5-http.js',
  'v5-audit.js',
  'v5-release.js',
  'v5-status.js',
])

export async function defaultLoad() {
  const [queue, endpoints, http, audit, release, status] = await Promise.all([
    import('./queue.js'),
    import('./v5-endpoints.js'),
    import('./v5-http.js'),
    import('./v5-audit.js'),
    import('./v5-release.js'),
    import('./v5-status.js'),
  ])
  return { queue, endpoints, http, audit, release, status }
}

/**
 * Hash -> import -> hash -> seal, plus release verification on both sides and a
 * host instance identity. `load` and `now` are injectable so tests can mutate
 * the tree exactly inside the window without a flaky filesystem race.
 */
export async function loadProbe({
  root,
  load = defaultLoad,
  version = null,
  pid = process.pid,
  now = () => new Date().toISOString(),
  bootId = randomUUID(),
} = {}) {
  const startedAt = now()
  const releaseBefore = inspectRelease({ root })
  const before = inspectBuildIdentity({ root })
  const mods = await load()
  const after = inspectBuildIdentity({ root })
  const releaseAfter = inspectRelease({ root })

  const identity = sealIdentity(before, after)
  const release = Object.freeze({
    ...releaseAfter,
    stable: releaseBefore.ok === releaseAfter.ok
      && releaseBefore.digest === releaseAfter.digest
      && releaseBefore.sourceCommit === releaseAfter.sourceCommit,
  })
  const instance = computeInstanceIdentity({
    release,
    loaded: identity,
    version,
    pid,
    startedAt,
    bootId,
  })
  const trust = evaluateTrust({ release, loaded: identity, instance })
  return { before, after, mods, identity, release: frozenRelease(release, releaseBefore), instance, trust }
}

function frozenRelease(releaseAfter, releaseBefore) {
  // Keep the after-snapshot as the authoritative payload, but record whether
  // the directory changed between the two inspections.
  return Object.freeze({
    ...releaseAfter,
    stable: releaseBefore.ok === releaseAfter.ok
      && releaseBefore.digest === releaseAfter.digest
      && releaseBefore.sourceCommit === releaseAfter.sourceCommit,
  })
}

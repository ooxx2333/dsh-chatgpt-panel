// V5.2-G3.5.1: load the Host modules inside a hash bracket.
//
// Why this file exists: ESM instantiates (reads + parses) every statically
// imported module before evaluating any of them, so hashing inside the entry
// module's body always happens *after* the loader has already read the files.
// A deploy directory that changes during Host start could hand the loader old
// bytes and the hasher new bytes, and `/v5/status` would report a match for
// bytes that were never loaded.
//
// Dynamic `import()` is evaluated at the call site, so this module can:
//   1. hash the tracked files,
//   2. import the Host modules (the loader reads them now),
//   3. hash again and compare.
// A change that lands inside the window is reported as
// `source-changed-during-load` instead of a clean `ok`.
//
// Boundaries (see docs/probe/BUILD-IDENTITY.md):
//   - `index.js`, `build-identity.js` and this file were read before step 1 and
//     are not bracketed; deployment must keep the directory immutable during
//     Host start.
//   - A change-and-revert inside the window is not detectable.
import { inspectBuildIdentity, sealIdentity } from './build-identity.js'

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
 * Hash -> import -> hash -> seal. `load` is injectable so tests can mutate the
 * tree exactly inside the window without a flaky filesystem race.
 */
export async function loadProbe({ root, load = defaultLoad } = {}) {
  const before = inspectBuildIdentity({ root })
  const mods = await load()
  const after = inspectBuildIdentity({ root })
  return { before, after, mods, identity: sealIdentity(before, after) }
}

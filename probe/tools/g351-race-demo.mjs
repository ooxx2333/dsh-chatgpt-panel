// Isolated demonstration of the G3.5.1 bracket against a real filesystem race.
//
// Copies the probe's tracked files into a temp directory, writes a manifest for
// them, then loads them while a "deploy" swaps a file *inside* the import
// window. Expected: the sealed identity refuses with
// `source-changed-during-load` instead of reporting a clean match.
//
// This is a real-file race (a timer, not an injected callback), but it is still
// isolated: nothing outside the temp directory is touched.
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { TRACKED_FILES, buildManifest } from '../build-identity.js'
import { loadProbe } from '../load-probe.js'

const source = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = mkdtempSync(join(tmpdir(), 'g351-demo-'))

function prepare() {
  for (const name of TRACKED_FILES) cpSync(join(source, name), join(dir, name), { force: true })
  writeFileSync(
    join(dir, 'build-identity.json'),
    JSON.stringify(buildManifest({ root: dir, sourceCommit: '0'.repeat(40), generatedAt: new Date().toISOString() }), null, 2),
  )
}

async function loadLikeHost({ mutate }) {
  return loadProbe({
    root: dir,
    load: async () => {
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 20))
      if (mutate) writeFileSync(join(dir, 'queue.js'), '// swapped by a deploy while the Host was starting\n')
      await import(pathToFileURL(join(dir, 'queue.js')).href + '?demo=' + Date.now())
      return {}
    },
  })
}

try {
  prepare()
  const stable = await loadLikeHost({ mutate: false })
  console.log('stable  ' + JSON.stringify({
    beforeValid: stable.before.valid,
    afterValid: stable.after.valid,
    valid: stable.identity.valid,
    reason: stable.identity.reason,
    consistent: stable.identity.verification.consistent,
  }))

  prepare()
  const raced = await loadLikeHost({ mutate: true })
  console.log('raced   ' + JSON.stringify({
    beforeValid: raced.before.valid,
    afterReason: raced.after.reason,
    valid: raced.identity.valid,
    reason: raced.identity.reason,
    changed: raced.identity.mismatch,
    consistent: raced.identity.verification.consistent,
  }))

  if (stable.identity.valid !== true) throw new Error('stable window was not valid')
  if (raced.identity.valid !== false || raced.identity.reason !== 'source-changed-during-load') {
    throw new Error('raced window was not refused')
  }
  console.log('RESULT ok: stable window accepted, raced window refused')
} finally {
  rmSync(dir, { recursive: true, force: true })
}

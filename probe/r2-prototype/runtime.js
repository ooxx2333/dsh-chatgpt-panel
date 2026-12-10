// Compose the R2 runtime: verify identity, open an isolated generation, then
// expose the channel. Nothing here talks to a real Host or browser.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { verifyIdentity } from './identity.js'
import { assertIsolated, createGeneration, loadGeneration } from './state.js'
import { createChannel } from './channel.js'

export const PROTOTYPE_FILES = ['identity.js', 'state.js', 'channel.js', 'mock-webview.js', 'runtime.js']

export function readPrototypeFiles(root, names = PROTOTYPE_FILES) {
  const files = {}
  for (const name of names) files[name] = readFileSync(join(root, name))
  return files
}

export function createRuntime({
  generationRoot,
  legacyPaths = [],
  manifest,
  sourceCommit,
  files,
  expectedCommit,
  transport,
  now,
  audit = true,
  fresh = false,
  generationId,
  sleep,
}) {
  const identity = verifyIdentity({ manifest, sourceCommit, files, expectedCommit })
  const generation = fresh
    ? createGeneration({ root: generationRoot, generationId })
    : loadGeneration(generationRoot)
  assertIsolated({ root: generationRoot, legacyPaths })
  const channel = createChannel({ stateDir: generationRoot, transport, now, audit, sleep })
  return Object.freeze({ identity, generation, channel })
}

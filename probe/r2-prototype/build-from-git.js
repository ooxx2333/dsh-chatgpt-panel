// Read prototype files from a git commit (never from the working tree) so a
// build identity is a property of the commit under review, not of whatever
// happens to be checked out.
import { execFileSync } from 'node:child_process'
import { buildIdentity } from './identity.js'

export const PROTOTYPE_FILE_NAMES = ['identity.js', 'state.js', 'channel.js', 'mock-webview.js', 'runtime.js']

export function readFilesAtCommit({ repo, commit, prefix = 'probe/r2-prototype', names = PROTOTYPE_FILE_NAMES }) {
  const files = {}
  for (const name of names) {
    files[name] = execFileSync('git', ['-C', repo, 'show', `${commit}:${prefix}/${name}`], {
      encoding: 'buffer',
      maxBuffer: 8 * 1024 * 1024,
    })
  }
  return files
}

export function buildIdentityFromCommit({ repo, commit, prefix = 'probe/r2-prototype', names = PROTOTYPE_FILE_NAMES }) {
  const files = readFilesAtCommit({ repo, commit, prefix, names })
  return { manifest: buildIdentity({ sourceCommit: commit, files }), files }
}

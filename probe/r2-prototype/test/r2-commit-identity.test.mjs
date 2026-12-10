import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildIdentityFromCommit } from '../build-from-git.js'
import { verifyIdentity } from '../identity.js'

function git(repo, ...args) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }).trim()
}

function makeRepo() {
  const repo = mkdtempSync(join(tmpdir(), 'r2-gitrepo-'))
  git(repo, 'init', '-q')
  git(repo, '-c', 'user.email=r2@example.invalid', '-c', 'user.name=r2', 'config', 'user.email', 'r2@example.invalid')
  git(repo, 'config', 'user.name', 'r2')
  mkdirSync(join(repo, 'probe', 'r2-prototype'), { recursive: true })
  return repo
}

test('identity: the target commit, not the worktree, decides the file bytes', () => {
  const repo = makeRepo()
  try {
    const files = { 'a.js': '// A1\n', 'b.js': '// B1\n' }
    for (const [name, content] of Object.entries(files)) writeFileSync(join(repo, 'probe/r2-prototype', name), content)
    git(repo, 'add', '-A')
    git(repo, 'commit', '-q', '-m', 'A')
    const commitA = git(repo, 'rev-parse', 'HEAD')

    writeFileSync(join(repo, 'probe/r2-prototype', 'b.js'), '// B2\n')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-q', '-m', 'B')
    const commitB = git(repo, 'rev-parse', 'HEAD')

    // The worktree is at B; build identity for A and for B.
    const fromA = buildIdentityFromCommit({ repo, commit: commitA, names: ['a.js', 'b.js'] })
    const fromB = buildIdentityFromCommit({ repo, commit: commitB, names: ['a.js', 'b.js'] })

    assert.equal(fromA.files['b.js'].toString(), '// B1\n')
    assert.equal(fromB.files['b.js'].toString(), '// B2\n')
    assert.notEqual(fromA.manifest.digest, fromB.manifest.digest)

    // Running files taken from A verify against A's manifest.
    assert.equal(verifyIdentity({ manifest: fromA.manifest, sourceCommit: commitA, files: fromA.files }).ok, true)

    // Verifying A's files against B's manifest fails.
    assert.throws(
      () => verifyIdentity({ manifest: fromB.manifest, sourceCommit: commitB, files: fromA.files }),
      (error) => error.code === 'IDENTITY_MISMATCH',
    )

    // Checking out A and rebuilding yields the same digest (worktree-independent).
    git(repo, 'checkout', '-q', commitA)
    const rebuilt = buildIdentityFromCommit({ repo, commit: commitA, names: ['a.js', 'b.js'] })
    assert.equal(rebuilt.manifest.digest, fromA.manifest.digest)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('identity: a commit with a missing file is refused', () => {
  const repo = makeRepo()
  try {
    writeFileSync(join(repo, 'probe/r2-prototype/a.js'), '// A\n')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-q', '-m', 'A')
    const commitA = git(repo, 'rev-parse', 'HEAD')
    assert.throws(() => buildIdentityFromCommit({ repo, commit: commitA, names: ['a.js', 'missing.js'] }))
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

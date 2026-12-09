// V5.2-G3.6.6 T4: isolated deploy drill.
// Every scenario gets its own fresh %TEMP% case directory with:
//   releases/A  (current), releases/B (target = deterministic release of <commit>),
//   backup/      (fresh), current/ (junction -> A)
// No real Host, junction, profile, state file, queue or lock is touched.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildRelease, digestEntries } from './g364-release.js'
import { junctionTarget, runDeploy, TERMINAL } from './g366t4-runner.js'
import { TRACKED_FILES } from '../build-identity.js'

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

/**
 * T6: the release set no longer ships a committed build-identity.json (it is
 * generated per release, because the commit cannot contain a hash of itself).
 * The T4 drill builds its staging directory with the g364 builder, so it has to
 * seal the identity the same way the T6 builder does: write build-identity.json
 * for the commit being drilled and append it to the manifest.
 */
function sealIdentity(dir, commit) {
  const files = {}
  for (const name of TRACKED_FILES) {
    files[name] = sha256(readFileSync(join(dir, name)))
  }
  const identity = {
    schema: 1,
    sourceCommit: commit,
    generatedAt: '2026-12-09T00:00:00.000Z',
    files,
  }
  const identityBytes = Buffer.from(JSON.stringify(identity, null, 2) + '\n')
  writeFileSync(join(dir, 'build-identity.json'), identityBytes)
  const manifestPath = join(dir, 'release-manifest.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  manifest.files = [
    ...manifest.files.filter((entry) => entry.path !== 'build-identity.json'),
    { path: 'build-identity.json', bytes: identityBytes.length, sha256: sha256(identityBytes) },
  ]
  manifest.fileCount = manifest.files.length
  manifest.digest = digestEntries(manifest.files)
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
}

function junction(link, target) {
  execFileSync('cmd', ['/c', 'mklink', '/J', link, target], { stdio: 'pipe' })
}

function removeJunction(link) {
  execFileSync('cmd', ['/c', 'rmdir', link], { stdio: 'pipe' })
}

function treeHash(root) {
  const hash = createHash('sha256')
  const walk = (dir, prefix) => {
    for (const name of readdirSync(dir).sort()) {
      const abs = join(dir, name)
      const rel = prefix ? `${prefix}/${name}` : name
      const stat = lstatSync(abs)
      if (stat.isDirectory()) walk(abs, rel)
      else hash.update(`${rel}:${createHash('sha256').update(readFileSync(abs)).digest('hex')}\n`)
    }
  }
  walk(root, '')
  return hash.digest('hex')
}

function makeCase(root, staged) {
  const caseDir = mkdtempSync(join(root, 'case-'))
  const a = join(caseDir, 'releases', 'A')
  const b = join(caseDir, 'releases', 'B')
  cpSync(staged, a, { recursive: true })
  cpSync(staged, b, { recursive: true })
  const backup = join(caseDir, 'backup')
  mkdirSync(backup, { recursive: true })
  const current = join(caseDir, 'current')
  junction(current, a)
  return { caseDir, a, b, backup, current, root, staged }
}

const scenarios = [
  {
    id: 'S01-normal',
    expect: TERMINAL.SUCCESS,
    check: (f) => f.junctionSwitched === true && f.identityAccepted === true && f.backupVerified === true && f.releaseVerified === true,
  },
  {
    id: 'S02-identity-source-mismatch',
    expect: TERMINAL.IDENTITY_INVALID,
    opts: { expectCommit: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef' },
    check: (f) => f.releaseVerified === true && f.identityAccepted === false,
  },
  {
    id: 'S03-release-file-modified',
    expect: TERMINAL.RELEASE_INVALID,
    mutate: ({ b }) => writeFileSync(join(b, 'client.js'), '// tampered after build\n', { flag: 'a' }),
    check: (f) => f.releaseVerified === false && f.junctionSwitched === false,
  },
  {
    id: 'S04-backup-verify-fails',
    expect: TERMINAL.BACKUP_INVALID,
    opts: {
      hooks: {
        corruptBackup: (backup) => writeFileSync(join(backup, 'client.js'), '// corrupted backup\n', { flag: 'a' }),
      },
    },
    check: (f) => f.backupVerified === false && f.junctionSwitched === false,
  },
  {
    id: 'S05-expectedCurrent-mismatch',
    expect: TERMINAL.EXPECTED_CURRENT_MISMATCH,
    opts: (c) => ({ expectedCurrent: c.b }),
    check: (f) => f.expectedCurrentAccepted === false && f.junctionSwitched === false,
  },
  {
    id: 'S06-fail-before-switch',
    expect: TERMINAL.SWITCH_FAILED,
    opts: {
      hooks: {
        beforeSwitch: () => {
          throw new Error('injected prepare failure')
        },
      },
    },
    check: (f) => f.junctionSwitched === false && f.rollbackAttempted === false,
  },
  {
    id: 'S07-fail-between-renames',
    expect: TERMINAL.SWITCH_FAILED_RECOVERED,
    opts: { hooks: { betweenRenames: true } },
    check: (f, e) => f.junctionSwitched === false && e.switch?.recovered === true,
  },
  {
    id: 'S08-stop-after-swap-rollback-ok',
    expect: TERMINAL.ROLLED_BACK,
    opts: { hooks: { stopAfterSwap: true } },
    check: (f) => f.junctionSwitched === true && f.rollbackAttempted === true && f.rollbackSuccess === true,
  },
  {
    id: 'S09-post-identity-fails-rollback-ok',
    expect: TERMINAL.ROLLED_BACK,
    opts: { hooks: { postIdentity: () => false } },
    check: (f) => f.junctionSwitched === true && f.identityAccepted === false && f.rollbackSuccess === true,
  },
  {
    id: 'S10-rollback-fails-blocked',
    expect: TERMINAL.BLOCKED,
    opts: (c) => ({
      hooks: {
        postIdentity: () => {
          rmSync(c.a, { recursive: true, force: true })
          return false
        },
      },
    }),
    check: (f, e) => f.rollbackAttempted === true && f.rollbackSuccess === false && f.junctionSwitched === true && e.facts.currentPointsTo !== null,
  },
  {
    id: 'S11-repeat-deploy-stale-expectation',
    expect: TERMINAL.EXPECTED_CURRENT_MISMATCH,
    second: true,
    check: (f) => f.expectedCurrentAccepted === false,
  },
  {
    id: 'S12-current-missing',
    expect: TERMINAL.EXPECTED_CURRENT_MISMATCH,
    mutate: ({ current }) => rmSync(current, { recursive: true, force: true }),
    check: (f) => f.currentPointsTo === null,
  },
  {
    id: 'S13-target-outside-allowed-root',
    expect: TERMINAL.INPUT_REJECTED,
    opts: { targetOverride: tmpdir() },
    check: (f) => f.releaseVerified === false && f.junctionSwitched === false,
  },
  {
    id: 'S14-current-outside-allowed-root',
    expect: TERMINAL.INPUT_REJECTED,
    opts: () => ({ currentOverride: tmpdir() }),
    check: (f) => f.releaseVerified === false,
  },
  {
    id: 'S15-blocked-scene-retained',
    expect: TERMINAL.BLOCKED,
    opts: (c) => ({
      hooks: {
        postIdentity: () => {
          rmSync(c.a, { recursive: true, force: true })
          return false
        },
      },
    }),
    check: (f, e, c) => {
      const backupFiles = existsSync(c.backup) ? readdirSync(c.backup).length : 0
      return backupFiles > 0 && existsSync(c.b) && f.terminalState === TERMINAL.BLOCKED
    },
  },
  {
    id: 'S16-rollback-guarded-expected-current',
    expect: TERMINAL.BLOCKED,
    mutate: (c) => {
      c.c = join(c.caseDir, 'releases', 'C')
      cpSync(c.staged, c.c, { recursive: true })
      c.cHash = treeHash(c.c)
    },
    opts: (c) => ({
      hooks: {
        postIdentity: () => {
          removeJunction(c.current)
          junction(c.current, c.c)
          return false
        },
      },
    }),
    check: (f, e, c) =>
      f.rollbackAttempted === true &&
      f.rollbackSuccess === false &&
      f.terminalState === TERMINAL.BLOCKED &&
      e.rollback?.error === 'UNEXPECTED_CURRENT' &&
      treeHash(c.c) === c.cHash &&
      existsSync(c.backup),
  },
  {
    id: 'S17-external-junction-pointing-inside',
    expect: TERMINAL.INPUT_REJECTED,
    mutate: (c) => {
      const outside = join(c.root, 'outside-junction')
      mkdirSync(outside, { recursive: true })
      c.externalLink = join(outside, 'current-link')
      junction(c.externalLink, c.a)
      c.linkBefore = readlinkSync(c.externalLink)
      c.aHash = treeHash(c.a)
    },
    opts: (c) => ({ currentOverride: c.externalLink }),
    check: (f, e, c) =>
      f.terminalState === TERMINAL.INPUT_REJECTED &&
      e.linkBoundary?.code === 'LINK_ITEM_OUTSIDE_ROOT' &&
      lstatSync(c.externalLink).isSymbolicLink() &&
      readlinkSync(c.externalLink) === c.linkBefore &&
      treeHash(c.a) === c.aHash,
  },
  {
    id: 'S18-current-junction-pointing-outside',
    expect: TERMINAL.INPUT_REJECTED,
    mutate: (c) => {
      c.outsideTarget = join(c.root, 'outside-target')
      mkdirSync(c.outsideTarget, { recursive: true })
      writeFileSync(join(c.outsideTarget, 'marker.txt'), 'outside\n')
      c.currentOutside = join(c.caseDir, 'current-outside')
      junction(c.currentOutside, c.outsideTarget)
      c.outsideHash = treeHash(c.outsideTarget)
    },
    opts: (c) => ({ currentOverride: c.currentOutside }),
    check: (f, e, c) =>
      f.terminalState === TERMINAL.INPUT_REJECTED &&
      e.linkBoundary?.code === 'LINK_TARGET_OUTSIDE_ROOT' &&
      treeHash(c.outsideTarget) === c.outsideHash,
  },
]

export function runDrill({ repo, commit }) {
  const root = mkdtempSync(join(tmpdir(), 'g366t4-'))
  const staged = join(root, 'staged')
  buildRelease({ repo, commit, outDir: staged })
  sealIdentity(staged, commit)

  const results = []
  for (const scenario of scenarios) {
    const c = makeCase(root, staged)
    if (typeof scenario.mutate === 'function') scenario.mutate(c)
    const opts = typeof scenario.opts === 'function' ? scenario.opts(c) : scenario.opts ?? {}
    const target = opts.targetOverride ?? c.b
    const current = opts.currentOverride ?? c.current
    const call = () =>
      runDeploy({
        current,
        target,
        expectedCurrent: opts.expectedCurrent ?? c.a,
        allowedRoot: c.caseDir,
        backupDir: c.backup,
        expectCommit: opts.expectCommit ?? null,
        hooks: opts.hooks ?? {},
      })

    if (scenario.second) {
      const first = call()
      if (first.facts.terminalState !== TERMINAL.SUCCESS) {
        results.push({ id: scenario.id, pass: false, note: `seed deploy failed: ${first.facts.terminalState}` })
        continue
      }
    }
    const { facts, evidence } = call()
    const pass = facts.terminalState === scenario.expect && scenario.check(facts, evidence, c) === true
    results.push({
      id: scenario.id,
      pass,
      expect: scenario.expect,
      terminal: facts.terminalState,
      currentPointsTo: facts.currentPointsTo === null ? null : junctionTarget(current),
      facts,
      evidence,
      caseDir: c.caseDir,
    })
  }
  return { root, staged, results }
}

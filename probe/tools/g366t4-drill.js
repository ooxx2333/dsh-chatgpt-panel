// V5.2-G3.6.6 T4: isolated deploy drill.
// Every scenario gets its own fresh %TEMP% case directory with:
//   releases/A  (current), releases/B (target = deterministic release of <commit>),
//   backup/      (fresh), current/ (junction -> A)
// No real Host, junction, profile, state file, queue or lock is touched.
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildRelease } from './g364-release.js'
import { junctionTarget, runDeploy, TERMINAL } from './g366t4-runner.js'

function junction(link, target) {
  execFileSync('cmd', ['/c', 'mklink', '/J', link, target], { stdio: 'pipe' })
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
  return { caseDir, a, b, backup, current }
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
]

export function runDrill({ repo, commit }) {
  const root = mkdtempSync(join(tmpdir(), 'g366t4-'))
  const staged = join(root, 'staged')
  buildRelease({ repo, commit, outDir: staged })

  const results = []
  for (const scenario of scenarios) {
    const c = makeCase(root, staged)
    const opts = typeof scenario.opts === 'function' ? scenario.opts(c) : scenario.opts ?? {}
    if (typeof scenario.mutate === 'function') scenario.mutate(c)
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

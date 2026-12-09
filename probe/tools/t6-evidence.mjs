// V5.2-G3.6.6 T6-C: generate reproducible evidence for the T6 report.
//
//   node probe/tools/t6-evidence.mjs [outDir]
//
// Everything happens in a fresh %TEMP% directory and a child process; this tool
// never touches the real Host, profile, state directory, junction or queue. It
// writes JSON evidence plus the suite output so a reviewer can compare the
// report against machine-produced facts.
import { mkdirSync, writeFileSync, readFileSync, appendFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  NODE,
  PROBE_DIR,
  REPO_ROOT,
  buildReleaseFromCommit,
  copyRelease,
  resealCopy,
  removeDir,
  bootProbe,
  headCommit,
  git,
} from '../test/t6-helpers.mjs'
import { inspectRelease } from '../v6-release.js'

const outDir = resolve(process.argv[2] ?? join(REPO_ROOT, 'docs', 'probe', 'evidence', 't6'))
mkdirSync(outDir, { recursive: true })

function save(name, value) {
  writeFileSync(join(outDir, name), JSON.stringify(value, null, 2) + '\n')
  console.log('wrote', name)
}

const commit = headCommit()
const work = join(process.env.TEMP ?? '/tmp', 't6-evidence-' + Math.random().toString(16).slice(2))
const release = join(work, 'release')
mkdirSync(work, { recursive: true })

const built = buildReleaseFromCommit(commit, release)
const verified = inspectRelease({ root: release })
save('build.json', {
  commit,
  worktreeHead: commit,
  generatedAt: built.generatedAt ?? null,
  digest: built.digest,
  fileCount: built.files,
  verify: {
    ok: verified.ok,
    reason: verified.reason,
    sourceCommit: verified.sourceCommit,
    digest: verified.digest,
    files: Object.keys(verified.files).length,
    mismatch: verified.mismatch,
    extras: verified.extras,
  },
})

const probe = await bootProbe(release)
const status = await probe.status()
const next = await probe.next()
probe.kill()
save('boot-status.json', {
  pid: status.instance?.pid,
  bootPid: probe.pid,
  name: status.name,
  version: status.version,
  trust: status.trust,
  identity: { valid: status.identity?.valid, reason: status.identity?.reason, consistent: status.identity?.verification?.consistent, sourceCommit: status.identity?.sourceCommit },
  release: { ok: status.release?.ok, stable: status.release?.stable, sourceCommit: status.release?.sourceCommit, digest: status.release?.digest },
  instance: { hostInstanceId: status.instance?.hostInstanceId, releaseDigest: status.instance?.releaseDigest, releaseCommit: status.instance?.releaseCommit },
  next: { status: next.status, body: next.body },
})

const tampered = join(work, 'tampered')
copyRelease(release, tampered)
appendFileSync(join(tampered, 'queue.js'), '\n// tampered for evidence\n')
const tamperedProbe = await bootProbe(tampered)
const tamperedStatus = await tamperedProbe.status()
const tamperedNext = await tamperedProbe.next()
const tamperedReport = await tamperedProbe.report()
tamperedProbe.kill()
save('tampered.json', {
  disk: { ok: tamperedStatus.disk?.release?.ok, mismatch: tamperedStatus.disk?.release?.mismatch },
  trust: tamperedStatus.trust,
  next: { status: tamperedNext.status, body: tamperedNext.body },
  report: { status: tamperedReport.status, body: tamperedReport.body },
})

const resigned = join(work, 'resigned')
copyRelease(release, resigned)
const statusSource = join(resigned, 'v5-status.js')
writeFileSync(statusSource, readFileSync(statusSource, 'utf8').replace("PROBE_NAME = 'chatgpt-bridge-probe'", "PROBE_NAME = 'chatgpt-bridge-probe-t6x'"))
resealCopy(resigned, commit)
const resignedProbe = await bootProbe(resigned)
const resignedStatus = await resignedProbe.status()
resignedProbe.kill()
save('executed.json', {
  resealedDigest: inspectRelease({ root: resigned }).digest,
  verified: inspectRelease({ root: resigned }).ok,
  observedName: resignedStatus.name,
  trust: resignedStatus.trust,
})

const liveProbe = await bootProbe(release)
const before = await liveProbe.status()
appendFileSync(join(release, 'queue.js'), '\n// changed while running\n')
const after = await liveProbe.status()
liveProbe.kill()
save('disk-change.json', {
  before: { identityValid: before.identity?.valid, diskOk: before.disk?.release?.ok },
  after: { identityValid: after.identity?.valid, diskOk: after.disk?.release?.ok, mismatch: after.disk?.release?.mismatch },
  sameInstance: before.instance?.hostInstanceId === after.instance?.hostInstanceId,
})

const suite = spawnSync(NODE, ['--test', 'test/*.test.mjs'], { cwd: PROBE_DIR, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
writeFileSync(join(outDir, 'suite.txt'), `${suite.stdout ?? ''}\n${suite.stderr ?? ''}`)
save('suite.json', {
  exitCode: suite.status,
  tail: (suite.stdout ?? '').split('\n').filter((line) => /^ℹ (tests|pass|fail)/.test(line)),
})

save('git.json', {
  branch: String(git(['rev-parse', '--abbrev-ref', 'HEAD']).stdout).trim(),
  head: commit,
  status: String(git(['status', '--porcelain']).stdout).trim(),
})

removeDir(work)

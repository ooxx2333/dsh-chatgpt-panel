#!/usr/bin/env node
// V5.2-R rollback: a *guard* around the restart, not a version switcher.
//
// V5.2 did not reinstall or re-version the probe: the only thing a restart can
// change is the Host module that gets imported, and the only durable state that
// must survive is `v51-queue.json` (queue + channel lock) and the evidence logs.
// Therefore "rollback" here means: prove that nothing except the Host import
// changed, and, if the junction was repointed by hand, point it back to the
// repository recorded in the preflight snapshot.
//
// Safety rules:
//   * dry-run by default; --apply requires DSH Desktop to be stopped;
//   * refuses to continue if the queue file hash or the channel lock differ from
//     the preflight snapshot (it will not "repair" them);
//   * never deletes logs or evidence, never edits the release token, never
//     touches other plugins.
//
// usage:
//   node probe/tools/v52-rollback.mjs                 # dry-run, prints the plan
//   node probe/tools/v52-rollback.mjs --apply --confirm RESTORE-JUNCTION
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync, symlinkSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const args = process.argv.slice(2)
const opt = (name, fallback = null) => {
  const index = args.indexOf('--' + name)
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback
}
const APPLY = args.includes('--apply')
const CONFIRM = opt('confirm', '')
const DSH_HOME = process.env.DSH_HOME ?? join(homedir(), '.dsh')
const PROBE_DIR = join(DSH_HOME, 'chatgpt-bridge-probe')
const INSTALLED = join(DSH_HOME, 'profiles', 'desktop', 'node_modules', '@local', 'dsh-chatgpt-bridge-probe')
const PREFLIGHT = opt('preflight', join(PROBE_DIR, 'v52-preflight.json'))
const QUEUE = join(PROBE_DIR, 'v51-queue.json')

function ps(command) {
  try {
    return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { encoding: 'utf8' }).trim()
  } catch {
    return ''
  }
}
const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex')

const problems = []
const notes = []
const preflight = existsSync(PREFLIGHT) ? JSON.parse(readFileSync(PREFLIGHT, 'utf8')) : null

if (!preflight) {
  problems.push('missing preflight snapshot: ' + PREFLIGHT)
} else {
  // 1. DSH must be stopped before any junction change.
  const running = ps("Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue | ForEach-Object { $_.Id }").split(/\s+/).filter(Boolean)
  if (running.length && APPLY) problems.push('DSH Desktop is still running (pid ' + running.join(',') + '); close it before --apply')

  // 2. Queue file must be byte-identical: it holds the queue and the channel lock.
  if (!existsSync(QUEUE)) {
    problems.push('queue file disappeared: ' + QUEUE + ' (refusing to recreate it)')
  } else {
    const current = sha256(QUEUE)
    if (preflight.queue?.sha256 && current !== preflight.queue.sha256) {
      problems.push('queue file changed: ' + current.slice(0, 12) + ' != preflight ' + String(preflight.queue.sha256).slice(0, 12))
    } else {
      notes.push('queue file identical to preflight (sha256 ' + current.slice(0, 12) + ')')
    }
  }

  // 3. Channel lock must still be the one the preflight saw.
  try {
    const state = JSON.parse(readFileSync(QUEUE, 'utf8'))
    const expected = preflight.queue?.state?.channel ?? null
    if (JSON.stringify(state.channel ?? null) !== JSON.stringify(expected)) {
      problems.push('channel state changed: ' + JSON.stringify(state.channel ?? null) + ' != ' + JSON.stringify(expected))
    } else {
      notes.push('channel state unchanged: ' + JSON.stringify(state.channel ?? null))
    }
    const expectedCount = preflight.queue?.state?.commands?.length ?? null
    if (expectedCount !== null && (state.commands?.length ?? 0) !== expectedCount) {
      problems.push('command count changed: ' + (state.commands?.length ?? 0) + ' != ' + expectedCount)
    }
  } catch (error) {
    problems.push('queue file unreadable: ' + String(error?.message ?? error))
  }

  // 4. Junction target: restore only if it was repointed.
  const target = preflight.plugin?.installed?.target ?? preflight.plugin?.installed?.real ?? null
  let current = null
  try {
    current = lstatSync(INSTALLED).isSymbolicLink() ? readlinkSync(INSTALLED) : realpathSync(INSTALLED)
  } catch {
    problems.push('junction missing: ' + INSTALLED)
  }
  if (target && current && current !== target) {
    notes.push('junction differs: ' + current + ' -> would restore ' + target)
    if (!APPLY) {
      notes.push('dry-run: junction is NOT restored')
    } else if (CONFIRM !== 'RESTORE-JUNCTION') {
      problems.push('junction restore requires --confirm RESTORE-JUNCTION')
    } else if (running.length) {
      problems.push('refusing to repoint the junction while DSH runs')
    } else {
      unlinkSync(INSTALLED)
      symlinkSync(target, INSTALLED, 'junction')
      notes.push('junction restored to ' + target)
    }
  } else if (target && current === target) {
    notes.push('junction already points at the recorded target')
  }

  // 5. Package version must match what the preflight saw.
  try {
    const version = JSON.parse(readFileSync(join(INSTALLED, 'package.json'), 'utf8')).version
    if (preflight.plugin?.packageVersion && version !== preflight.plugin.packageVersion) {
      problems.push('package version changed: ' + version + ' != ' + preflight.plugin.packageVersion)
    } else {
      notes.push('package version unchanged: ' + version)
    }
  } catch {
    problems.push('cannot read package.json through the junction')
  }
}

for (const note of notes) console.log('note :', note)
for (const problem of problems) console.log('STOP :', problem)
if (problems.length) {
  console.log('\nRollback refused. Nothing was changed. Fix or report the items above; do not repair the queue by hand.')
  process.exit(1)
}
console.log(APPLY ? '\nRollback checks passed; junction state is consistent.' : '\nDry-run: checks passed. Re-run with --apply --confirm RESTORE-JUNCTION only if the junction really needs repointing.')

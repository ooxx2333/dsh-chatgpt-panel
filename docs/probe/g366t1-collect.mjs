#!/usr/bin/env node
// V5.2-G3.6.6-T1 read-only snapshot collector.
// Reads only: no writes outside the docs/probe output directory, no network,
// no process control, no state mutation. Hashes are computed twice (pre/post)
// to prove the protected state did not change during collection.

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, statSync, lstatSync, realpathSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'

const DSH_HOME = process.env.DSH_HOME || 'C:\\Users\\123\\.dsh'
const DEPLOY = join(DSH_HOME, 'profiles', 'desktop', 'node_modules', '@local', 'dsh-chatgpt-bridge-probe')
const STATE = join(DSH_HOME, 'chatgpt-bridge-probe')
const OUT = join(import.meta.dirname, 'V5.2-G3.6.6-T1-SNAPSHOT.json')

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const now = () => new Date().toISOString()

function walk(root) {
  const out = []
  const stack = [root]
  while (stack.length) {
    const dir = stack.pop()
    for (const name of readdirSync(dir)) {
      const abs = join(dir, name)
      const st = lstatSync(abs)
      if (st.isDirectory()) stack.push(abs)
      else out.push({ abs, size: st.size, mtime: st.mtime.toISOString(), link: st.isSymbolicLink() })
    }
  }
  return out.sort((a, b) => a.abs.localeCompare(b.abs))
}

function hashAll(entries) {
  return entries.map((e) => ({ ...e, sha256: sha256(readFileSync(e.abs)) }))
}

function stateSummary() {
  const files = []
  if (exists(STATE)) {
    for (const name of readdirSync(STATE).sort()) {
      const abs = join(STATE, name)
      const st = lstatSync(abs)
      if (!st.isFile()) continue
      files.push({ name, size: st.size, mtime: st.mtime.toISOString(), sha256: sha256(readFileSync(abs)) })
    }
  }
  return files
}

function exists(p) {
  try { lstatSync(p); return true } catch { return false }
}

function git(cwd, ...args) {
  try {
    return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()
  } catch (error) {
    return `ERROR: ${String(error.stderr || error.message).trim()}`
  }
}

function countLines(file) {
  const text = readFileSync(file, 'utf8')
  return text.split(/\r?\n/).filter((line) => line.length > 0).length
}

const startedAt = now()
const deployReal = realpathSync.native(DEPLOY)
const deployRoot = realpathSync.native(join(deployReal, '..')) // worktree root = parent of probe/
const deployFilesPre = hashAll(walk(deployReal))
const statePre = stateSummary()

// Queue/lock details (read-only parse; never claim/retry/release).
let queue = null
let channel = null
let counts = null
try {
  const q = JSON.parse(readFileSync(join(STATE, 'v51-queue.json'), 'utf8'))
  queue = {
    activeId: q.activeId ?? null,
    channel: q.channel ?? null,
    commands: (q.commands ?? []).map((c) => ({
      id: c.id,
      conversationId: c.conversationId,
      status: c.status,
      claimedBy: c.claimedBy ?? null,
      epoch: c.epoch ?? null,
      textLength: (c.text ?? '').length,
      claimedAt: c.claimedAt ?? null,
      startedAt: c.startedAt ?? null,
      finishedAt: c.finishedAt ?? null,
      reason: c.reason ?? null,
      recovery: c.recovery ?? null,
    })),
  }
  channel = q.channel ?? null
} catch (error) {
  queue = { error: String(error.message) }
}
try {
  const cmds = readFileSync(join(STATE, 'v5-commands.ndjson'), 'utf8').split(/\r?\n/).filter(Boolean).length
  const results = readFileSync(join(STATE, 'v5-results.ndjson'), 'utf8').split(/\r?\n/).filter(Boolean).length
  const events = readFileSync(join(STATE, 'v5-events.ndjson'), 'utf8').split(/\r?\n/).filter(Boolean).length
  const verdicts = exists(join(STATE, 'v5-verdicts.ndjson'))
    ? readFileSync(join(STATE, 'v5-verdicts.ndjson'), 'utf8').split(/\r?\n/).filter(Boolean).length
    : null
  counts = { commands: cmds, results, events, verdicts }
} catch (error) {
  counts = { error: String(error.message) }
}

// Git identity of the deployed worktree (the junction target), not of the auditor's worktree.
const deployGit = {
  worktreeRoot: deployRoot,
  branch: git(deployRoot, 'branch', '--show-current'),
  head: git(deployRoot, 'rev-parse', 'HEAD'),
  headTime: git(deployRoot, 'log', '-1', '--format=%cI'),
  status: git(deployRoot, 'status', '--porcelain'),
  worktrees: git(deployRoot, 'worktree', 'list', '--porcelain'),
}

const statePost = stateSummary()
const deployFilesPost = hashAll(walk(deployReal))

function diff(before, after, key) {
  const map = new Map(before.map((x) => [x[key], x]))
  const changed = []
  for (const item of after) {
    const old = map.get(item[key])
    if (!old || old.sha256 !== item.sha256 || old.size !== item.size) changed.push(item[key])
    map.delete(item[key])
  }
  return { changed, removed: [...map.keys()] }
}

const stateDiff = diff(statePre, statePost, 'name')
const deployDiff = diff(deployFilesPre, deployFilesPost, 'abs')

const report = {
  collectedAt: now(),
  startedAt,
  operator: 'dsh-agent (read-only)',
  dshHome: DSH_HOME,
  deploy: {
    junctionPath: DEPLOY,
    lstatIsLink: lstatSync(DEPLOY).isSymbolicLink(),
    linkType: 'Junction',
    linkTarget: realpathSync.native(DEPLOY),
    realpath: deployReal,
    isInsideGitWorktree: true,
    fileCount: deployFilesPost.length,
    totalBytes: deployFilesPost.reduce((sum, f) => sum + f.size, 0),
    files: deployFilesPost.map((f) => ({ path: relative(deployReal, f.abs), size: f.size, mtime: f.mtime, sha256: f.sha256 })),
    filesDigest: sha256(Buffer.from(deployFilesPost.map((f) => `${f.sha256} ${f.size} ${relative(deployReal, f.abs)}`).join('\n') + '\n', 'utf8')),
    git: deployGit,
  },
  state: {
    dir: STATE,
    fileCount: statePost.length,
    files: statePost,
    queue,
    channel,
    counts,
  },
  integrity: {
    stateBeforeCount: statePre.length,
    stateAfterCount: statePost.length,
    stateChanged: stateDiff.changed,
    stateRemoved: stateDiff.removed,
    deployChanged: deployDiff.changed,
    deployRemoved: deployDiff.removed,
    unchanged: stateDiff.changed.length === 0 && stateDiff.removed.length === 0 && deployDiff.changed.length === 0 && deployDiff.removed.length === 0,
  },
  notes: [
    'Read-only: no POST/PUT/PATCH/DELETE, no process start/stop, no file writes outside this snapshot JSON.',
    'File reads cannot prove the absence of all side effects; they only show the observable bytes were unchanged between the two hash passes.',
    'The runtime identity is NOT proven by disk HEAD; /v5/status is the only runtime self-report and it must be compared with the manifest separately.',
  ],
}

writeFileSync(OUT, JSON.stringify(report, null, 2) + '\n')
console.log(`wrote ${OUT}`)
console.log(`deploy files=${report.deploy.fileCount} bytes=${report.deploy.totalBytes} digest=${report.deploy.filesDigest.slice(0, 16)}`)
console.log(`deploy branch=${deployGit.branch} head=${deployGit.head}`)
console.log(`state files=${report.state.fileCount} unchanged=${report.integrity.unchanged}`)
console.log(`stateChanged=${JSON.stringify(stateDiff.changed)} deployChanged=${JSON.stringify(deployDiff.changed)}`)

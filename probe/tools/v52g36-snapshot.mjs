#!/usr/bin/env node
// V5.2-G3.6 read-only pre-deployment snapshot.
//
// Records, without writing anything outside --out:
//  - how the deployed probe directory is reached (junction/symlink + realpath),
//  - sha256/size/mtime of every file in the deployed probe tree,
//  - sha256/size of every state file under the probe state directory,
//  - the current /v5/status body.
//
// usage:
//   node tools/v52g36-snapshot.mjs --out <file>
//   node tools/v52g36-snapshot.mjs --probe <dir> --state <dir> --status-url <url> --out <file>
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, value, index, all) => {
    if (value.startsWith('--')) acc.push([value.slice(2), all[index + 1]?.startsWith('--') ? '1' : all[index + 1]])
    return acc
  }, []),
)

const probePath = resolve(args.probe ?? join(process.env.USERPROFILE ?? homedir(), '.dsh', 'profiles', 'desktop', 'node_modules', '@local', 'dsh-chatgpt-bridge-probe'))
const statePath = resolve(args.state ?? join(process.env.USERPROFILE ?? homedir(), '.dsh', 'chatgpt-bridge-probe'))
const statusUrl = args['status-url'] ?? 'http://127.0.0.1:50266/plugins/dsh-chatgpt-bridge-probe/v5/status'
const out = args.out
if (!out) {
  console.error('usage: node tools/v52g36-snapshot.mjs --out <file> [--probe <dir>] [--state <dir>] [--status-url <url>]')
  process.exit(2)
}

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex')
const describeDir = (dir) => {
  const info = lstatSync(dir)
  const link = info.isSymbolicLink() || info.isDirectory() ? info : null
  let realpath = null
  try {
    realpath = realpathSync(dir)
  } catch {
    realpath = null
  }
  return {
    requestedPath: dir,
    isSymbolicLink: link ? info.isSymbolicLink() : false,
    isDirectory: info.isDirectory(),
    isReparsePoint: link ? (info.attributes & 0x400) !== 0 : false,
    realpath,
    realpathDiffers: realpath !== null && realpath !== dir,
  }
}

const walk = (dir) => {
  const files = []
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name)
    const info = statSync(full)
    if (info.isDirectory()) files.push(...walk(full).map((entry) => ({ ...entry, path: join(name, entry.path) })))
    else files.push({ path: name, size: info.size, mtime: info.mtime.toISOString(), sha256: sha256(full) })
  }
  return files
}

const readQueue = (dir) => {
  const file = join(dir, 'v51-queue.json')
  if (!existsSync(file)) return null
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

const readState = (dir) => {
  if (!existsSync(dir)) return { path: dir, exists: false, files: [], queue: null }
  return {
    path: dir,
    exists: true,
    queue: readQueue(dir),
    files: readdirSync(dir).sort().map((name) => {
      const full = join(dir, name)
      const info = statSync(full)
      return { name, size: info.size, mtime: info.mtime.toISOString(), sha256: sha256(full) }
    }),
  }
}

const fetchStatus = async () => {
  try {
    const response = await fetch(statusUrl, { headers: { accept: 'application/json' } })
    return { url: statusUrl, httpStatus: response.status, body: await response.json() }
  } catch (error) {
    return { url: statusUrl, error: String(error?.message ?? error) }
  }
}

if (!existsSync(probePath)) {
  console.error(`probe directory not found: ${probePath}`)
  process.exit(3)
}

const snapshot = {
  takenAt: new Date().toISOString(),
  probe: describeDir(probePath),
  files: walk(probePath),
  state: readState(statePath),
  status: await fetchStatus(),
}

// V5.2-G3.6.1: the Windows probe is part of the pre-deployment snapshot so the
// post-restart check can compare process start time, port ownership, junction
// metadata and the deployed directory hash against a recorded baseline.
let host = null
if (args['host-facts']) {
  host = JSON.parse(readFileSync(args['host-facts'], 'utf8'))
} else if (process.platform === 'win32' && args['skip-host-probe'] !== '1') {
  const factsOut = join(dirname(resolve(out)), `v52g36-host-facts-${Date.now()}.json`)
  const pid = Number(args.pid ?? snapshot.status?.body?.pid ?? 0)
  const result = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(HERE, 'v52g36-host-probe.ps1'), '-Out', factsOut, '-ProbePath', probePath, '-HostPid', String(pid)], { encoding: 'utf8' })
  if (result.status === 0 && existsSync(factsOut)) host = JSON.parse(readFileSync(factsOut, 'utf8'))
  else console.error(`host probe failed: ${result.stderr || result.stdout}`)
}
snapshot.host = host
snapshot.logOffset = args.log && existsSync(args.log) ? statSync(args.log).size : null
snapshot.logPath = args.log ?? null

writeFileSync(out, JSON.stringify(snapshot, null, 2) + '\n')
const top = snapshot.files.filter((entry) => !entry.path.includes('/') && !entry.path.includes('\\'))
console.log(`snapshot written: ${out}`)
console.log(`probe realpath: ${snapshot.probe.realpath}`)
console.log(`files: ${snapshot.files.length} (top-level ${top.length})`)
console.log(`state files: ${snapshot.state.files.length}`)
console.log(`status: ${snapshot.status.error ?? `HTTP ${snapshot.status.httpStatus} version=${snapshot.status.body?.version} identity=${snapshot.status.body?.identity ? 'present' : 'absent'}`}`)


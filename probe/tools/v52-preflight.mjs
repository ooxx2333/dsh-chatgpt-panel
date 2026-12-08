#!/usr/bin/env node
// V5.2-R preflight: a strictly read-only snapshot taken *before* a DSH Desktop
// restart, so the post-restart check can prove that only the Host build changed
// and the queue / channel lock / evidence survived untouched.
//
// It never restarts anything, never claims or releases a command, never touches
// the ChatGPT pages, and never reads or prints the release token.
//
// usage:
//   node probe/tools/v52-preflight.mjs [--base http://127.0.0.1:PORT] [--out file]
//
// Defaults: base = $DSH_WEB_BASE or http://127.0.0.1:60315
//           out  = %DSH_HOME%\chatgpt-bridge-probe\v52-preflight.json
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const args = process.argv.slice(2)
const opt = (name, fallback = null) => {
  const index = args.indexOf('--' + name)
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback
}

const DSH_HOME = process.env.DSH_HOME ?? join(homedir(), '.dsh')
const PROBE_DIR = join(DSH_HOME, 'chatgpt-bridge-probe')
const BASE = (opt('base', process.env.DSH_WEB_BASE ?? 'http://127.0.0.1:60315')).replace(/\/$/, '')
const OUT = opt('out', join(PROBE_DIR, 'v52-preflight.json'))
const REPO = resolve(new URL('../..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
const PROFILE = join(DSH_HOME, 'profiles', 'desktop')
const INSTALLED = join(PROFILE, 'node_modules', '@local', 'dsh-chatgpt-bridge-probe')

function ps(command) {
  try {
    return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { encoding: 'utf8' }).trim()
  } catch (error) {
    return 'ERROR: ' + String(error?.message ?? error)
  }
}

async function get(path) {
  const response = await fetch(BASE + path, { headers: { accept: 'application/json' } })
  const text = await response.text()
  let json = null
  try {
    json = JSON.parse(text)
  } catch {
    json = null
  }
  return { status: response.status, json, text: text.slice(0, 400) }
}

function sha256(file) {
  try {
    return createHash('sha256').update(readFileSync(file)).digest('hex')
  } catch {
    return null
  }
}

// clientId / epoch are high-entropy but still identifiers, not secrets; the
// snapshot keeps only whether they were present so the file can be shared.
function sanitizeState(state) {
  const queue = state?.queue ?? {}
  const commands = Array.isArray(queue.commands) ? queue.commands : []
  return {
    channel: queue.channel ?? null,
    auditCount: Array.isArray(queue.audit) ? queue.audit.length : 0,
    commands: commands.map((command) => ({
      id: command.id,
      status: command.status,
      hasClaimedBy: Boolean(command.claimedBy),
      leaseExpiresAt: command.leaseExpiresAt ?? null,
      historyTypes: Array.isArray(command.history) ? command.history.map((entry) => entry.type) : [],
    })),
    release: state?.release ? { enabled: Boolean(state.release.enabled), code: state.release.code ?? null } : null,
  }
}

function releaseTokenPresence() {
  const fromEnv = typeof process.env.DSH_CHATGPT_BRIDGE_RELEASE_TOKEN === 'string' && process.env.DSH_CHATGPT_BRIDGE_RELEASE_TOKEN.trim().length > 0
  const patch = join(PROFILE, 'cordis.patch.yml')
  let fromConfig = false
  if (existsSync(patch)) {
    try {
      fromConfig = /^\s*releaseToken\s*:/m.test(readFileSync(patch, 'utf8'))
    } catch {
      fromConfig = false
    }
  }
  return { env: fromEnv, config: fromConfig, any: fromEnv || fromConfig }
}

function linkInfo(path) {
  try {
    const stat = lstatSync(path)
    const item = { exists: true, isLink: stat.isSymbolicLink(), target: stat.isSymbolicLink() ? readlinkSync(path) : null, real: realpathSync(path) }
    return item
  } catch {
    return { exists: false }
  }
}

function git(name) {
  try {
    return execFileSync('git', ['-C', REPO, ...name.split(' ')], { encoding: 'utf8' }).trim()
  } catch (error) {
    return 'ERROR: ' + String(error?.message ?? error)
  }
}

const processes = ps("Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue | ForEach-Object { '{0}|{1}|{2}|{3}' -f $_.Id, $_.StartTime.ToUniversalTime().ToString('o'), $_.Path, $_.MainWindowTitle }")
const packageVersion = (() => {
  try {
    return JSON.parse(readFileSync(join(INSTALLED, 'package.json'), 'utf8')).version
  } catch {
    return null
  }
})()

const status = await get('/plugins/dsh-chatgpt-bridge-probe/v5/status')
const state = await get('/plugins/dsh-chatgpt-bridge-probe/v5/state')
const queueFile = join(PROBE_DIR, 'v51-queue.json')

const snapshot = {
  kind: 'v52-preflight',
  at: new Date().toISOString(),
  base: BASE,
  dsh: {
    processes: processes.split(/\r?\n/).filter(Boolean),
  },
  plugin: {
    installed: linkInfo(INSTALLED),
    packageVersion,
    repo: REPO,
    packageVersionInRepo: (() => {
      try {
        return JSON.parse(readFileSync(join(REPO, 'probe', 'package.json'), 'utf8')).version
      } catch {
        return null
      }
    })(),
    host: status.json
      ? { httpStatus: status.status, version: status.json.version, build: status.json.build, hostLoaded: status.json.hostLoaded, pid: status.json.pid, claimed: status.json.claimed }
      : { httpStatus: status.status, text: status.text },
  },
  queue: {
    file: queueFile,
    sha256: sha256(queueFile),
    state: state.json ? sanitizeState(state.json) : { httpStatus: state.status, text: state.text },
  },
  releaseToken: releaseTokenPresence(),
  git: {
    branch: git('branch --show-current'),
    head: git('rev-parse HEAD'),
    statusPorcelain: git('status --porcelain'),
  },
}

mkdirSync(dirname(OUT), { recursive: true })
writeFileSync(OUT, JSON.stringify(snapshot, null, 2), 'utf8')
console.log('preflight written:', OUT)
console.log('host version :', snapshot.plugin.host.version ?? snapshot.plugin.host.text)
console.log('package      :', snapshot.plugin.packageVersion)
console.log('queue sha256 :', snapshot.queue.sha256)
console.log('channel      :', JSON.stringify(snapshot.queue.state.channel))
console.log('git          :', snapshot.git.branch, snapshot.git.head)

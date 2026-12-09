// V5.2-G3.6.6 T6-C test helpers: build releases from commits, re-seal a copy,
// and boot a release directory in a child process.
import { spawn, spawnSync } from 'node:child_process'
import { cpSync, chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inspectRelease, releaseDigest, RELEASE_MANIFEST_NAME } from '../v6-release.js'
import { TRACKED_FILES } from '../build-identity.js'

export const PROBE_DIR = dirname(dirname(fileURLToPath(import.meta.url)))
export const REPO_ROOT = resolve(PROBE_DIR, '..')
export const NODE = process.execPath
export const BOOT_SCRIPT = join(PROBE_DIR, 'tools', 't6-boot.mjs')

export function git(args, cwd = REPO_ROOT) {
  const out = spawnSync('git', ['-C', cwd, ...args], { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 })
  return { code: out.status ?? 1, stdout: out.stdout ?? Buffer.alloc(0), stderr: String(out.stderr ?? '') }
}

export function gitAvailable() {
  return git(['rev-parse', '--is-inside-work-tree']).code === 0
}

export function headCommit() {
  const out = git(['rev-parse', 'HEAD'])
  if (out.code !== 0) throw new Error('git rev-parse HEAD failed: ' + out.stderr)
  return String(out.stdout).trim()
}

function run(args) {
  const out = spawnSync(args[0], args.slice(1), { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 })
  return { code: out.status ?? 1, stdout: out.stdout ?? Buffer.alloc(0), stderr: String(out.stderr ?? '') }
}

export function buildReleaseFromCommit(commit, outDir) {
  const script = join(PROBE_DIR, 'tools', 't6-release.mjs')
  const out = run([NODE, script, 'build', '--repo', REPO_ROOT, '--commit', commit, '--out', outDir])
  if (out.code !== 0) throw new Error('build failed: ' + String(out.stderr) + String(out.stdout))
  return JSON.parse(String(out.stdout))
}

export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

/**
 * Re-seal a copied release: rewrite build-identity.json and the manifest so the
 * copy is a *consistent* release for its own bytes. Used to prove that the
 * loaded/executed code follows the manifest, not the original commit.
 */
export function resealCopy(dir, sourceCommit) {
  const manifestPath = join(dir, RELEASE_MANIFEST_NAME)
  const existing = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const names = Object.keys(existing.files)
  const identityFiles = {}
  for (const name of TRACKED_FILES) {
    identityFiles[name] = sha256(readFileSync(join(dir, ...name.split('/'))))
  }
  const identity = {
    schema: 1,
    sourceCommit,
    generatedAt: '2026-12-09T00:00:00.000Z',
    files: identityFiles,
  }
  writeFileSync(join(dir, 'build-identity.json'), JSON.stringify(identity, null, 2) + '\n')
  const records = {}
  for (const name of names) {
    const bytes = readFileSync(join(dir, ...name.split('/')))
    records[name] = { size: bytes.length, sha256: sha256(bytes) }
  }
  const manifest = {
    schema: 1,
    sourceCommit,
    generatedAt: '2026-12-09T00:00:00.000Z',
    digest: releaseDigest(records),
    files: records,
  }
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
  return manifest
}

/** Copy a release directory and make everything writable again. */
export function copyRelease(from, to) {
  cpSync(from, to, { recursive: true })
  chmodSync(to, 0o755)
  return to
}

export function removeDir(dir) {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    // best effort in temp fixtures
  }
}

export function makeJunction(link, target) {
  return spawnSync('cmd', ['/c', 'mklink', '/J', link, target], { encoding: 'utf8' })
}

/**
 * Boot a release directory in a child process, wait for T6_BOOT, and query the
 * status route plus (optionally) the next route. Resolves to handles so a test
 * can mutate the directory and query again before killing it.
 */
export async function bootProbe(releaseDir, { stateHome } = {}) {
  const home = stateHome ?? join(dirname(releaseDir), 'home-' + Math.random().toString(16).slice(2))
  mkdirSync(home, { recursive: true })
  const child = spawn(NODE, [BOOT_SCRIPT, releaseDir], {
    env: { ...process.env, DSH_HOME: home },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stderr.on('data', (chunk) => { stderr += chunk })
  const info = await new Promise((resolveInfo, reject) => {
    const timer = setTimeout(() => reject(new Error('boot timeout: ' + stderr)), 25000)
    child.stdout.on('data', (chunk) => {
      stdout += chunk
      const line = stdout.split('\n').find((row) => row.startsWith('T6_BOOT '))
      if (!line) return
      clearTimeout(timer)
      resolveInfo(JSON.parse(line.slice('T6_BOOT '.length)))
    })
    child.on('exit', (code) => reject(new Error(`boot exited ${code}: ${stderr}`)))
  })
  const base = `http://127.0.0.1:${info.port}/plugins/dsh-chatgpt-bridge-probe`
  return {
    pid: info.pid,
    port: info.port,
    async status() {
      return (await fetch(`${base}/v5/status`)).json()
    },
    async next(query = 'build=0.6.7&clientId=c-test&epoch=e-test') {
      const response = await fetch(`${base}/v5/next?${query}`)
      return { status: response.status, body: await response.json() }
    },
    async report() {
      const response = await fetch(`${base}/report`, { method: 'POST', body: JSON.stringify({ phase: 'T6' }) })
      return { status: response.status, body: await response.json() }
    },
    kill() {
      child.kill('SIGKILL')
    },
  }
}

export function inspect(dir) {
  return inspectRelease({ root: dir })
}

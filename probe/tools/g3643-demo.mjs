// V5.2-G3.6.4.3 demo: ancestor junction rejection, manifest link rejection and
// platform fd semantics. Runs entirely in %TEMP%; prints a JSON report.
import { execFileSync } from 'node:child_process'
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { buildRelease, verifyRelease, readFileThroughHandle } from './g364-release.js'
import {
  BACKUP_SCHEMA,
  buildBackupManifest,
  copyBackup,
  fdReadSafety,
  restoreBackup,
} from './g364-backup.js'

const temp = (name) => mkdtempSync(join(tmpdir(), `g3643-demo-${name}-`))
const junction = (link, target) => {
  try {
    execFileSync('cmd', ['/c', 'mklink', '/J', link, target], { windowsHide: true, stdio: 'pipe' })
    return true
  } catch {
    return false
  }
}

function backup() {
  const source = temp('src')
  writeFileSync(join(source, 'a.txt'), 'a\n')
  const manifest = buildBackupManifest({ root: source, kind: 'plugin-tree', schema: BACKUP_SCHEMA })
  const dir = temp('bak')
  copyBackup({ root: source, outDir: dir, manifest })
  return { manifest, dir }
}

const report = { fdReadSafety: fdReadSafety() }

// 1. Parent junction.
{
  const { manifest, dir } = backup()
  const outside = temp('outside')
  mkdirSync(join(outside, 'child'))
  const link = join(temp('holder'), 'jn')
  const made = junction(link, outside)
  if (!made) {
    report.parentJunction = { skipped: 'junction creation failed' }
  } else {
    const result = restoreBackup({ backupDir: dir, toDir: join(link, 'child'), manifest })
    report.parentJunction = {
      ok: result.ok,
      codes: result.problems.map((p) => p.code),
      outsideAfter: readdirSync(join(outside, 'child')),
    }
  }
}

// 2. Manifest replaced by a link.
{
  const out = temp('release')
  buildRelease({ repo: process.argv[2], commit: 'HEAD', outDir: out })
  const manifestPath = join(out, 'release-manifest.json')
  rmSync(manifestPath)
  const made = junction(manifestPath, temp('manifest-target'))
  if (!made) {
    report.manifestLink = { skipped: 'junction creation failed' }
  } else {
    const check = verifyRelease({ dir: out })
    report.manifestLink = { ok: check.ok, codes: check.reasons.map((r) => r.code) }
  }
}

// 3. Replace race (same path, new inode).
{
  const dir = temp('replace')
  const file = join(dir, 'data.bin')
  writeFileSync(file, 'AAAA')
  const before = lstatSync(file)
  rmSync(file)
  writeFileSync(file, 'BBBB')
  const read = readFileThroughHandle(file, before)
  report.replaceRace = {
    ino: `${before.ino} -> ${lstatSync(file).ino}`,
    code: read.code ?? 'read',
    compared: Number.isFinite(before.ino) && before.ino !== 0,
  }
}

console.log(JSON.stringify(report, null, 2))

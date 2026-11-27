/**
 * Undoes whatever __pac-serve.mjs left in the Windows proxy setting, straight from
 * the panel's saved backup (used when the serving process is killed hard).
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

const REG_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'
const STATE_PATH = join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'chatgpt-panel', 'state.json')
const state = JSON.parse(readFileSync(STATE_PATH, 'utf8'))
const backup = state.backup ?? {}

function reg(args) {
  try { return { ok: true, out: execFileSync('reg.exe', args, { encoding: 'utf8', windowsHide: true }) } }
  catch (error) { return { ok: false, error: String(error?.stderr ?? error?.message ?? error) } }
}

if (typeof backup.autoConfigUrl === 'string' && backup.autoConfigUrl !== '') {
  const result = reg(['add', REG_KEY, '/v', 'AutoConfigURL', '/t', 'REG_SZ', '/d', backup.autoConfigUrl, '/f'])
  console.log('RESTORED ' + backup.autoConfigUrl + ' ' + JSON.stringify(result))
} else {
  const result = reg(['delete', REG_KEY, '/v', 'AutoConfigURL', '/f'])
  console.log('DELETED ' + JSON.stringify(result))
}
writeFileSync(STATE_PATH, JSON.stringify({ ...state, enabled: false }, null, 2))
console.log('CURRENT ' + JSON.stringify(reg(['query', REG_KEY, '/v', 'AutoConfigURL'])))

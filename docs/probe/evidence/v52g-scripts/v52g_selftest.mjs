import { spawn } from 'node:child_process'
import { cpSync, mkdirSync, readdirSync, rmSync, copyFileSync } from 'node:fs'
import { join } from 'node:path'

const WS = 'C:\\Users\\123\\Documents\\deepseek-harness\\default-workspace'
const REAL = 'C:\\Users\\123\\.dsh\\chatgpt-bridge-probe'
const ROOT = join(WS, 'v52g-selftest')
const STATE = join(ROOT, 'state')
const OUT = join(ROOT, 'out')
rmSync(ROOT, { recursive: true, force: true })
mkdirSync(STATE, { recursive: true })
mkdirSync(OUT, { recursive: true })
for (const f of ['v51-queue.json', 'v5-commands.ndjson', 'v5-results.ndjson', 'v5-events.ndjson', 'v5-verdicts.ndjson', 'events.ndjson', 'result.json']) {
  copyFileSync(join(REAL, f), join(STATE, f))
}

const node = process.execPath
const mock = spawn(node, [join(WS, 'gptprobe', 'v52g_mock_host.mjs'), STATE, OUT], { stdio: ['ignore', 'pipe', 'pipe'] })
const base = await new Promise((resolve, reject) => {
  let buf = ''
  mock.stdout.on('data', (chunk) => {
    buf += chunk.toString()
    const nl = buf.indexOf('\n')
    if (nl >= 0) {
      try { resolve(JSON.parse(buf.slice(0, nl)).base) } catch (e) { reject(e) }
    }
  })
  mock.stderr.on('data', (d) => process.stderr.write(d))
  setTimeout(() => reject(new Error('mock start timeout')), 8000)
})
console.log('mock base =', base)

const run = spawn(node, [join(WS, 'gptprobe', 'v52g_refusal_test.mjs'), '--execute', '--base', base, '--state', STATE, '--out', OUT], { stdio: ['ignore', 'pipe', 'pipe'] })
let out = ''
run.stdout.on('data', (d) => { out += d.toString() })
run.stderr.on('data', (d) => { out += d.toString() })
const code = await new Promise((resolve) => run.on('exit', resolve))
mock.kill()
console.log(out)
console.log('selftest exit =', code)

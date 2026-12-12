// Guard against a truncated first byte in client.js. The DSH web client loader
// only registers a plugin when the bundle starts with the loader banner; if the
// leading "w" is lost the plugin disappears from the sidebar with no error.
//
//   node tools/check-bundle.js
import { readFileSync } from 'node:fs'

const file = new URL('../client.js', import.meta.url)
const text = readFileSync(file, 'utf8')
const head = text.slice(0, 40)
if (!head.startsWith('window.__ModuleLoader__.load({')) {
  console.error(`client.js does not start with the loader banner: ${JSON.stringify(head)}`)
  process.exit(1)
}
const build = text.match(/const BUILD = '([^']+)'/)
const ledger = text.includes('gpt-bridge-stale-reloaded')
console.log(`client.js ok  build=${build ? build[1] : '?'}  selfHeal=${ledger}`)

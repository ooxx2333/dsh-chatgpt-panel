// CLI: node g366t31-run.mjs <releaseDir> <identityPath> <outJson> <repoRoot>
import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { runSwitchDrill } from './g366t31-switch-drill.js'

const [releaseDir, identityPath, outPath, repoRoot] = process.argv.slice(2)
if (!releaseDir || !identityPath || !outPath) {
  console.error('usage: node g366t31-run.mjs <releaseDir> <identityPath> <outJson> <repoRoot>')
  process.exit(2)
}
const { report } = runSwitchDrill({
  releaseDir: resolve(releaseDir),
  identityPath: resolve(identityPath),
  repoRoot: resolve(repoRoot || '.'),
})
writeFileSync(resolve(outPath), `${JSON.stringify(report, null, 2)}\n`)
process.stdout.write(`${report.scenarios.map((s) => `${s.pass ? 'PASS' : 'FAIL'} ${s.id} ${s.scenario}`).join('\n')}\n\n${report.passed} passed, ${report.failed} failed\n`)
process.exitCode = report.failed === 0 ? 0 : 1

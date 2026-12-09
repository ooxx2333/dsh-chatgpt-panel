// CLI wrapper for the T3 isolated drill: node g366t3-run.mjs <releaseDir> <identityPath> <outJson> [repoRoot]
import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { runDrill } from './g366t3-drill.js'

const [releaseDir, identityPath, outPath, repoRoot] = process.argv.slice(2)
if (!releaseDir || !identityPath || !outPath) {
  console.error('usage: node g366t3-run.mjs <releaseDir> <identityPath> <outJson> [repoRoot]')
  process.exit(2)
}
const { report } = runDrill({
  releaseDir: resolve(releaseDir),
  identityPath: resolve(identityPath),
  repoRoot: repoRoot ? resolve(repoRoot) : resolve(releaseDir, '..'),
})
writeFileSync(resolve(outPath), `${JSON.stringify(report, null, 2)}\n`)
const summary = report.scenarios.map((s) => `${s.pass ? 'PASS' : 'FAIL'} ${s.id} ${s.scenario}`)
process.stdout.write(`${summary.join('\n')}\n\n${report.passed} passed, ${report.failed} failed\n`)
process.exitCode = report.failed === 0 ? 0 : 1

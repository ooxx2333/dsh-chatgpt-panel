#!/usr/bin/env node
// V5.2-G3.6.6 T4 drill CLI (isolated temp only).
//
//   node probe/tools/g366t4-cli.mjs --repo . --commit <sha> --out <dir>
//
// Writes: <out>/t4-drill.json (all scenarios, facts and evidence) and prints a
// one-line-per-scenario summary. Never touches the real Host or Junction.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { runDrill } from './g366t4-drill.js'

function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`)
  return i === -1 ? fallback : process.argv[i + 1]
}

const repo = arg('repo', process.cwd())
const commit = arg('commit')
const out = arg('out', join(process.cwd(), 'artifacts', 't4'))
if (!commit) {
  console.error('usage: g366t4-cli.mjs --repo <dir> --commit <sha> [--out <dir>]')
  process.exit(2)
}

const { root, results } = runDrill({ repo, commit })
const summary = results.map((r) => ({
  id: r.id,
  pass: r.pass,
  expect: r.expect,
  terminal: r.terminal,
  note: r.note ?? null,
  facts: r.facts,
  switch: r.evidence?.switch ?? null,
  rollback: r.evidence?.rollback ?? null,
}))

mkdirSync(out, { recursive: true })
const file = join(out, 't4-drill.json')
writeFileSync(
  file,
  JSON.stringify(
    {
      schema: 'g366t4-drill/1',
      runAt: new Date().toISOString(),
      repo,
      commit,
      tempRoot: root,
      passed: results.filter((r) => r.pass).length,
      total: results.length,
      scenarios: summary,
    },
    null,
    2,
  ) + '\n',
  'utf8',
)

for (const r of summary) {
  console.log(`${r.pass ? 'PASS' : 'FAIL'} ${r.id} -> ${r.terminal} (expect ${r.expect})`)
}
console.log(`\n${summary.filter((r) => r.pass).length}/${summary.length} scenarios passed`)
console.log(`evidence: ${file}`)

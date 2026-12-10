// A tiny `node:test` reporter that writes ONE valid JSON document (not NDJSON).
//
// Node has no built-in JSON reporter (`--test-reporter=json` tries to import a
// package named "json"), and the R5.1 evidence shipped an error log under a
// `.json` name. This reporter keeps the artifact honest: `JSON.parse` on the
// file must succeed, and the document carries the per-test outcomes.
//
// Usage: node --test --test-reporter=./tools/json-reporter.mjs \
//          --test-reporter-destination=<file.json> <test files>
import { writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

export default async function* jsonReporter(source, options) {
  const tests = []
  for await (const event of source) {
    if (event.type !== 'test:pass' && event.type !== 'test:fail') continue
    const data = event.data ?? {}
    tests.push({
      name: data.name ?? '',
      ok: event.type === 'test:pass',
      durationMs: data.details?.duration_ms ?? null,
      failure: data.details?.error?.message ?? null,
    })
  }
  const top = tests.filter((entry) => entry.durationMs !== null || true)
  const summary = {
    tests: top.length,
    pass: top.filter((entry) => entry.ok).length,
    fail: top.filter((entry) => !entry.ok).length,
  }
  const document = {
    format: 'dsh-chatgpt-panel/node-test-json@1',
    generatedAt: new Date().toISOString(),
    node: process.version,
    summary,
    tests,
  }
  const text = JSON.stringify(document, null, 2) + '\n'
  const destination = options?.dest
  if (destination && destination !== process.stdout) {
    // The runner already passes a file; write eagerly so the consumer can parse
    // even when the generator is closed early.
    if (typeof destination === 'string') writeFileSync(destination, text)
  }
  yield text
}

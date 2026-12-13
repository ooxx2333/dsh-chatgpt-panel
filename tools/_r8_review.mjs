import { readFileSync } from 'node:fs'

const BASE = 'http://127.0.0.1:65115/plugins/dsh-chatgpt-panel/bridge'
const text = readFileSync(new URL('./_r8_review_text.txt', import.meta.url), 'utf8')
const requestId = 'r8-gpt-review-' + new Date().toISOString().slice(11, 19).replace(/:/g, '')
const body = {
  text,
  conversationId: '6b1e18db-33b0-83ec-924c-ec28d2d94e2c',
  timeoutMs: 300000,
  claimPolicy: 'window-bound',
  requestId,
}
const askRes = await fetch(`${BASE}/ask`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})
const ask = await askRes.json()
console.log('ask', JSON.stringify(ask))
if (!ask.ok) process.exit(1)
let job = null
const deadline = Date.now() + 330000
while (Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 2500))
  const res = await fetch(`${BASE}/jobs?id=${ask.id}`)
  job = await res.json()
  if (job.state === 'done' || job.state === 'failed') break
}
console.log('state', job?.state, 'error', job?.error ?? '')
console.log('reply', job?.reply ?? '')
if (job?.state === 'done') {
  const { writeFileSync } = await import('node:fs')
  writeFileSync(new URL('./_r8_review_reply.txt', import.meta.url), String(job.reply ?? ''), 'utf8')
}

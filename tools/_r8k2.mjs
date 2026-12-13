import { writeFileSync } from 'node:fs'

const BASE = 'http://127.0.0.1:65115/plugins/dsh-chatgpt-panel/bridge'
const stamp = new Date().toISOString().slice(11, 19).replace(/:/g, '')
const prompt = (tag) =>
  `[[force]] R8 kill-view run ${tag}. Write a 300-word English essay explaining why a browser bridge should lease execution per webview instead of per client, with three concrete failure modes when the lease is per client. Finish with the exact line R8K2-${tag}-${stamp}.`

async function ask(tag) {
  const res = await fetch(`${BASE}/ask`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      text: prompt(tag),
      url: 'https://chatgpt.com/',
      timeoutMs: 180000,
      claimPolicy: 'headless',
      requestId: `r8k2-${stamp}-${tag}`,
    }),
  })
  return res.json()
}

const a = await ask('A')
const b = await ask('B')
console.log('A', JSON.stringify(a))
console.log('B', JSON.stringify(b))
writeFileSync(new URL('./_r8k2_ids.json', import.meta.url), JSON.stringify({ stamp, a, b }, null, 2))

const ids = [a.id, b.id].filter(Boolean)
const started = Date.now()
while (Date.now() - started < 300000) {
  await new Promise((r) => setTimeout(r, 3000))
  const line = []
  let allTerminal = true
  for (const id of ids) {
    const job = await (await fetch(`${BASE}/jobs?id=${id}`)).json()
    line.push(`${id.slice(-6)}:${job.state}${job.error ? '/' + job.error : ''}@${job.view ?? ''}`)
    if (!['done', 'failed', 'canceled'].includes(job.state)) allTerminal = false
  }
  console.log(line.join('  '))
  if (allTerminal) break
}

const out = { stamp }
for (const id of ids) {
  const job = await (await fetch(`${BASE}/jobs?id=${id}`)).json()
  out[id] = {
    state: job.state,
    error: job.error ?? null,
    view: job.view ?? null,
    clientId: job.clientId ?? null,
    createdAt: job.createdAt ?? null,
    startedAt: job.startedAt ?? null,
    finishedAt: job.finishedAt ?? null,
    reply: (job.reply ?? '').slice(-160),
  }
}
const state = await (await fetch(`${BASE}/state`)).json()
out._active = state.active
out._clients = state.client.clients.map((c) => ({ id: c.id, code: c.code, wv: c.webviews, view: c.view }))
writeFileSync(new URL('./_r8k2_result.json', import.meta.url), JSON.stringify(out, null, 2))
console.log(JSON.stringify(out, null, 2))

import { writeFileSync } from 'node:fs'

const BASE = 'http://127.0.0.1:65115/plugins/dsh-chatgpt-panel/bridge'
const stamp = new Date().toISOString().slice(11, 19).replace(/:/g, '')
const A_CONV = '6b1e1acb-7334-83ee-a220-8e1336cd8614'
const B_CONV = '6b1e1c3d-e21c-83ee-ae01-448795086168'
const askText = (tag) =>
  `[[force]] R8 kill-view check ${tag}: write about 180 English words on why per-webview leases beat per-client leases in a browser automation bridge. End with the exact line R8K-${tag}-${stamp}.`

async function ask(conv, tag) {
  const res = await fetch(`${BASE}/ask`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      text: askText(tag),
      conversationId: conv,
      url: `https://chatgpt.com/c/${conv}`,
      timeoutMs: 180000,
      claimPolicy: 'headless',
      requestId: `r8k-${stamp}-${tag}`,
    }),
  })
  const body = await res.json()
  return body
}

const a = await ask(A_CONV, 'A')
const b = await ask(B_CONV, 'B')
console.log('A', JSON.stringify(a))
console.log('B', JSON.stringify(b))
const ids = [a.id, b.id].filter(Boolean)

const started = Date.now()
const seen = new Map()
while (Date.now() - started < 240000) {
  await new Promise((r) => setTimeout(r, 3000))
  const line = []
  let allTerminal = true
  for (const id of ids) {
    const res = await fetch(`${BASE}/jobs?id=${id}`)
    const job = await res.json()
    line.push(`${id.slice(-6)}:${job.state}${job.error ? '/' + job.error : ''}@${job.view ?? ''}`)
    if (job.state !== 'done' && job.state !== 'failed' && job.state !== 'canceled') allTerminal = false
    if (job.state === 'done' || job.state === 'failed' || job.state === 'canceled') {
      if (!seen.has(id)) seen.set(id, job)
    }
  }
  console.log(line.join('  '))
  if (allTerminal) break
}

const out = {}
for (const id of ids) {
  const res = await fetch(`${BASE}/jobs?id=${id}`)
  const job = await res.json()
  out[id] = {
    state: job.state,
    error: job.error ?? null,
    view: job.view ?? null,
    clientId: job.clientId ?? null,
    startedAt: job.startedAt ?? null,
    finishedAt: job.finishedAt ?? null,
    reply: (job.reply ?? '').slice(0, 400),
  }
}
const stateRes = await fetch(`${BASE}/state`)
const state = await stateRes.json()
const asksAfter = (state.recent ?? []).filter((item) => String(item.requestId ?? '').includes(`r8k-${stamp}`))
out['_asks_for_this_run'] = asksAfter.length
out['_state_inflight'] = state.active
out['_clients'] = (state.client.clients ?? []).map((c) => ({ id: c.id, code: c.code, view: c.view, pages: c.pages }))
writeFileSync(new URL('./_r8_kill_result.json', import.meta.url), JSON.stringify(out, null, 2), 'utf8')
console.log(JSON.stringify(out, null, 2))

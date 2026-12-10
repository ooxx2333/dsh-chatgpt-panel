import { appendFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const dir = process.argv[2]
const arch = join(dir, 'ARCHITECTURE.md')
const run = join(dir, 'RUN.md')

const archSection = `

## 7. R2.1：通道加固（transport 异常与中断恢复）

- transport 结果分类：\`accepted\` / \`rejected\` / \`timeout\` / \`exception\` / \`unknown\`（\`classifyTransportResult\`）。
- 发送前持久化失败 → \`STATE_PERSIST_FAILED\`，不产生任何外部效果。
- 接受后持久化失败 → status \`unknown\`（reason \`PERSIST_AFTER_ACCEPT\`），磁盘上的 \`sending\` 保留为证据。
- 重启恢复：\`sending\` → \`unknown\`（\`RECOVERED_SENDING_ON_RESTART\`），永不自动重发；\`replied\` 缺 reply → \`STATE_INCONSISTENT\`；JSON 损坏或缺字段 → \`STATE_CORRUPT\`，拒绝启动而不是当空队列。
- 审计写入失败单独计数（\`auditFailures\`），不影响发送结果。
- transport 明确拒绝 → status \`failed\`（\`TRANSPORT_REJECTED\`）；新尝试需要新 requestId + \`attemptOf\`。
- adapter 契约见 \`adapters/contract.js\`，WebView 适配准备见 \`adapters/WEBVIEW-ADAPTER.md\`。
`

const runSection = `

## R2.1 补充

- 全套测试现在是 40 条（R2 的 22 条 + 加固 13 条 + adapter 契约 5 条）。
- adapter 契约与真实 WebView 接入前未解决项见 \`adapters/WEBVIEW-ADAPTER.md\`；本轮仍未连接真实 WebView、未调用 Host HTTP。
`

appendFileSync(arch, archSection, 'utf8')
appendFileSync(run, runSection, 'utf8')

const archText = readFileSync(arch, 'utf8')
if (archText.includes('\uFFFD')) throw new Error('ARCHITECTURE.md has replacement characters')
if (!archText.includes('R2.1：通道加固')) throw new Error('appendix missing')
const runText = readFileSync(run, 'utf8')
if (runText.includes('\uFFFD')) throw new Error('RUN.md has replacement characters')
if (!runText.includes('40 条')) throw new Error('run appendix missing')
console.log('appended OK')

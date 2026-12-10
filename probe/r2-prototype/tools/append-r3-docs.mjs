import { appendFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const dir = process.argv[2]
const doc = join(dir, 'adapters', 'WEBVIEW-ADAPTER.md')

const section = `

## 6. R3 隔离实现（Fake Guest / Fake DOM）

实现文件：

| 文件 | 作用 |
| --- | --- |
| \`adapters/fake-page.js\` | Fake DOM：epoch、会话 id、登录/CF 状态、composer、用户轮次、助手轮次（含 final 标记与可选 requestId 标签） |
| \`adapters/fake-guest.js\` | Fake Guest：模拟 V5 \`callInGuest\` 的边界，句柄失效抛 \`GUEST_INVALIDATED\` |
| \`adapters/webview-adapter.js\` | \`send\` / \`listReplies\`，复用 R2.1 的 requestId、UNKNOWN、去重与持久化语义 |
| \`test/r3-adapter.test.mjs\` | 15 条场景测试（见 §7） |

\`\`\`
channel (state machine)          WebViewAdapter                    FakeGuest
  send ──persist sending──► send ──snapshot/insert/submit──► call()
    ◄──accepted/rejected/timeout/unknown──┘                    │
  awaitReply ──poll──► listReplies ──snapshot──► call()         │
    ◄──[{id,requestId,conversationId,text}]──┘  (epoch 绑定)    │
                                                    handle 失效 ┘
\`\`\`

### 6.1 复用 V5 的部分

- 发送顺序：insert → 校验 composer → submit → 确认用户轮次出现（对应 \`client.js\` \`guestSend\` → \`runV5\` 的顺序）。
- 回复关联：以 assistant 基线 id + 用户轮次为锚（对应 \`pickReplyForRequest\` 的基线思路），不依赖页面提供 requestId。
- 结果边界：只有 \`final\` 助手消息才算回复；非 final 一律不返回。
- 契约：\`adapters/contract.js\` 的 \`assertReplyShape\` 在返回前运行。

### 6.2 本轮新实现

- \`epoch\` 绑定：页面 reload 后（epoch 变化）旧 requestId 关联一律作废，返回 \`PAGE_RELOADED_ASSOCIATION_LOST\` 且不猜回复。
- 句柄失效：insert 前失效 → \`rejected GUEST_INVALIDATED\`；submit 期间失效 → \`unknown\`（无法证明是否已提交）。
- 明确分类：\`LOGIN_REQUIRED\` / \`CLOUDFLARE_CHALLENGE\` / \`PAGE_NOT_READY\` / \`WRONG_CONVERSATION\` / \`INSERT_FAILED\` / \`SUBMIT_FAILED\` / \`USER_MESSAGE_NOT_VISIBLE\`。
- 重复投递按 \`assistant id\` 去重；同一请求出现多条不同 id 的 final 回复 → \`AMBIGUOUS_REPLIES\`（不猜）；带其他 requestId 标签的回复 → \`REPLY_REQUEST_ID_MISMATCH\`（不认领）。

### 6.3 仍然存在的真实接入障碍

1. 页面没有 user message id，关联仍靠“基线 + 轮次”；真实页面在流式渲染/滚动中可能出现临时重复节点，需要真实 DOM 证据才能确定去重规则。
2. \`GUEST_INVALIDATED\` 在真实环境中的触发点（renderer reload、webview detach、DSH 窗口 reload）比 Fake Guest 多，必须在真实 Guest 上重新验证。
3. 本 adapter 的 journal 在内存中；真实接入要么把 journal 持久化到 channel state，要么接受“DSH 重启后无法恢复页面关联”（应显式报告 UNKNOWN）。
4. 登录/CF 判定目前依赖 FakePage 的快照字段；真实实现必须是页面 DOM 判定，不能用 URL 猜测。
5. 本轮全部为 Fake Guest 测试，**不是真实 WebView 通信成功的证据**。
`

appendFileSync(doc, section, 'utf8')
const text = readFileSync(doc, 'utf8')
if (text.includes('\uFFFD')) throw new Error('WEBVIEW-ADAPTER.md has replacement characters')
if (!text.includes('R3 隔离实现')) throw new Error('R3 section missing')
console.log('appended OK')

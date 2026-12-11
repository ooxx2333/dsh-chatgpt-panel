# 对话桥接（Agent ↔ 侧栏 ChatGPT）

让 DSH 里的 Agent 直接和侧栏里的 ChatGPT 对话，省掉「复制问题 → 粘进去 → 复制回答」这套手工动作。
它不是一个独立工具，也不是原生 tool：**宿主半在 `index.js`/`bridge-host.js`，驱动半在 `client.js`**，和面板同一个 bundle、同一个侧栏入口，装面板就有。

## 怎么用

最简单：装好后让 Agent 直接说「问 ChatGPT……」——它可以用 `bridge` 路由或 `tools/ask.ps1`。

```powershell
# 一句话问答（不传会话就沿用上一次的）
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\tools\ask.ps1 -Text "帮我写个正则匹配订单号"

# 指定会话；-Force 允许覆盖输入框里残留的草稿
.\tools\ask.ps1 -Text "继续" -ConversationId 6b1ad9b7-e570-83ec-8229-082f53debb03 -Force
```

直接走 HTTP（端口每次重启会变，先看 GUI 地址或 `-BaseUrl`）：

```powershell
$base = 'http://127.0.0.1:64089/plugins/dsh-chatgpt-panel/bridge'
$body = @{ text = '你好' } | ConvertTo-Json
# 中文必须给 UTF-8 字节，别直接传字符串（PS 5.1 会按 ASCII 发成问号）
Invoke-RestMethod -Method Post "$base/ask" -ContentType 'application/json; charset=utf-8' `
  -Body ([System.Text.Encoding]::UTF8.GetBytes($body))
Invoke-RestMethod "$base/wait?id=<上一步返回的 id>&timeoutMs=30000"
```

## 路由

| 路由 | 作用 |
| --- | --- |
| `POST /ask` | 入队一句话。可带 `conversationId` / `url` / `requestId` / `timeoutMs`，返回 `{ id }`；忙时 `409 { error: 'BUSY', activeId }` |
| `GET /job` | 驱动半轮询取活：`?client=&webviews=&conv=`；取到的那一条标 `claimed` |
| `POST /done` | 驱动半回填结果：`{ id, ok, reply, error, meta }` |
| `GET /wait` | 等结果：`?id=&timeoutMs=`，未完成返回 `{ pending: true }` |
| `GET /state` | 看队列/心跳/会话记忆/最近一次任务；`?full=1` 给完整列表 |
| `POST /ping` | 驱动半心跳：`{ clientId, webviews, conv, code }`，不占任务槽（b153 起） |

日志按行追加在 `$DSH_HOME/chatgpt-panel/bridge/jobs.ndjson`。

**卡死自愈（b153 起）**：驱动半每 3 秒打一次 `/ping`，跟任务槽无关。宿主每 5 秒巡检：某个 `claimed` 任务超过 45 秒没有任何心跳 → 直接标 `failed`、`error: CLIENT_STALLED`（`meta.idleMs` 给出静默时长）。驱动半自己也有兜底：一个任务超过 `timeoutMs + 45s` 还没结束，会报 `CLIENT_TIMEOUT` 并释放槽位，不用再重启 DSH。

## 幂等（重要）

重复发送的代价是让 ChatGPT 把同一段话算两遍，所以四道闸：

1. **`requestId`** —— 同键再请求直接返回原 job（`duplicate: true`），不会入队；
2. **同文合并** —— 正在跑的 job 文本相同 → 返回它；8 秒内刚发过同样的话 → 返回它；
3. **发送前检查** —— composer 里已经是这段文本（`already: true`）就跳过写入，只补提交；
4. **单槽队列** —— 同时只允许一个在飞任务，多窗口/多 Agent 抢同一个浏览器时不会互相踩。

## 上下文到顶怎么续

ChatGPT 会话超过上下文会提示「对话过长 / 继续新对话」，页面顶部给一个续接按钮。桥接的处理：

1. 每轮等待回复时检查页面有没有这条提示（中英文各一套正则，见 `LIMIT_DETECT`）；
2. 有就点续接入口（`CONTINUE`），等 URL 换成新的会话 id（最多 90 秒）；
3. 在**新会话**里重建基线（`waitForComposer` + `settle`）后，把原问题重发；
4. 最多续接 2 次；仍然到顶就报 `CONTEXT_LIMIT`。

成功时 `meta.contextLimit = { detected, oldConversationId, newConversationId, rollovers }`，宿主把记忆里的会话切到新的那个 —— 所以**下一句追问会自动落在新对话里**，面板上还有一行黄字提示。

## 失败码

| 码 | 含义 |
| --- | --- |
| `NO_WEBVIEW` | 侧栏没有 ChatGPT 的 webview（浏览器 tab 没开） |
| `COMPOSER_TIMEOUT` | 输入框一直没出现（页面没加载完/没登录） |
| `NOT_LOGGED_IN` | 看到登录页 |
| `CHALLENGE` | 人机验证/Cloudflare 质询 |
| `DRAFT_PRESENT` | 输入框里有别人写的草稿，且没用 `[[force]]` |
| `SEND_FAILED` / `SEND_NOT_OBSERVED` | 写入或提交没成功（`meta.stage` 区分 `send` / `submit`） |
| `REPLY_TIMEOUT` | 等回复超时（长思考就调大 `timeoutMs`） |
| `CONTEXT_LIMIT` | 上下文到顶且续接失败（`meta.stage` = `rollover` / `rollover-nav` / `rollover-limit`） |
| `EXCEPTION` | 驱动半自己出错，详见 `meta` |
| `CLIENT_STALLED` | 宿主判定驱动半静默超 45 秒（渲染端崩了/面板被 reload）；重启 DSH 或重开面板后重发 |
| `CLIENT_TIMEOUT` | 驱动半自己的总预算兜底（`timeoutMs + 45s`），任务已被释放 |

## 文本协议

正文以这些前缀开头时走特殊分支：

| 前缀 | 作用 |
| --- | --- |
| `[[force]] ` | 允许覆盖输入框里已有的草稿（被覆盖的内容记进 `meta.draftCleared`） |
| `[[scan]] ` | 不发送，只回页面结构 JSON（调试选择器） |
| `[[peek]] ` | 不发送，只回当前所有 assistant 节点的 turnKey/长度/是否 final |

## 设计要点

- **只驱动、不注入**：不往 ChatGPT 页面塞脚本文件，全部走 `executeJavaScript` 的一次性片段；不用 CDP、不改页面。
- **只认显式会话**：不指定会话就用上一次的；从不去猜「哪个 tab 看起来像」。
- **回复靠身份不靠字数**：用 `data-turn-key` / messageId 比较基线，避免把历史消息当成新回复（首版就栽在这，见下文）。
- **可回滚**：桥接只读页面状态 + 写输入框，不碰 cookie、不发原子操作；面板关掉就不干活。

## 验证记录（1.5.0）

| 场景 | 结果 |
| --- | --- |
| 一问一答 | 11.0 秒收到「桥接正常」 |
| 三问三答 | 107 字，三组配置建议逐条对上 |
| 首版「超时」误报 | 用 `[[peek]]` 查出其实已答（第 4 条 assistant），是固定 120s 上限太短 → 改为按 turnKey 判定 + 上限 600s |
| 上下文续接 | 宿主/驱动两侧用假页面与单测覆盖（`__test-bridge-host.mjs` 14 项全 PASS）；真实触发待遇到再说 |

## 会话上下文（R7.1，b155 / 1.5.4）

- **归属登记**：`/state` 的 `conversations[]` 每条新增 `lastTurnKey` / `lastMessageId` / `lastAssistantCount` / `lastDoneAt` / `lastError`；驱动半 `/done` 的 `meta` 新增 `assistantCount`，宿主只在收到页面回报后才写进账本，不猜。
- **账本落盘**：`<DSH_HOME>\chatgpt-panel\bridge\conversations.json`（默认 `%USERPROFILE%\.dsh\...`），DSH 重启后仍在；最多保留 40 个会话。
- **单会话单任务栅栏**：同一会话已有在飞任务 → `409 BUSY`；任务指向**另一个**会话 → `409 CONVERSATION_BUSY`（带 `activeConversationId` / `requestedConversationId`），不会把消息打进正在跑的那条对话。
- **偏差标记**：请求里显式给了 `conversationId`、页面实际回报的会话不同 → `meta.conversationMismatch = { requested, actual }`，账本 `lastError=CONVERSATION_MISMATCH`，日志记 `conversation-mismatch`。
- **查单条任务**：`GET /bridge/jobs?id=<jobId>` 返回完整任务（含 `reply`、`meta`、`elapsedMs`），轮询不需要再拉 `/state?full=1`。

# ChatGPT Bridge 探针（V1–V4 只读 + V5 受控双向验证）

用于在不写正式功能代码的前提下，验证插件方案依赖的现场事实。

| 阶段 | 问题 | 状态 |
|---|---|---|
| V1 | 客户端插件能否在运行中的渲染进程里拿到侧栏 `<webview>`？ | 已过（V1/V2） |
| V2 | 能否对目标 webview 执行 `executeJavaScript`？ | 已过：`1+1=2` |
| V3 | 能否读出页面状态：URL / 标题 / 会话 ID / 加载 / 登录 / CF / 生成中？ | 已过 |
| V4 | 能否把"最后一条已完成的 assistant 回复"完整读成 Markdown？ | 已过 |
| R | 多 webview 时能否正确识别目标（不允许默认取第一个）？ | 已过 |
| V5 | 能否在**明确指定的一个会话**里受控发送、归属回复、检测生成、读回完整回复？ | 本阶段 |

## V5 的边界（重要）

V5 是全项目里唯一会改页面的阶段，因此有三道闸：

1. **只认显式命令**：客户端只轮询本地 Host 路由 `GET /plugins/dsh-chatgpt-bridge-probe/v5/next`；没有命令就永远不碰页面。
2. **只认显式会话**：命令必须带 `conversationId`；按 URL 解析后要求**恰好一个** webview 匹配。0 个 → `TARGET_NOT_FOUND`，多个 → `AMBIGUOUS_TAB`，绝不默认取第一个。
3. **只认显式回复**：回复必须满足（a）`messageId` 不在发送前的基线里，（b）与本次新出现的用户消息在同一个 `[data-turn-key]` 轮次。历史回复不会被当成本次回复；候选多于一条 → `AMBIGUOUS_REPLY`。

完成态只认页面自己的 `[data-final-response]`。文字"看起来不动了"只会得到 `stabilized-uncertain`，**不会**被判成 completed。

## 它做什么

- 客户端半截（`client.js`）：
  - **V3**：对每个 `https://chatgpt.com/...` webview 注入只读脚本，采集 URL、标题、会话 ID、`readyState`、登录要素、CF 特征、stop/streaming/final 三依据，每一字段都带依据说明。
  - **V4**：取最后一条 `[data-chatgpt-assistant-response]`，要求 `data-final-response`；取 `data-chatgpt-selection-message-id` 作唯一标识；把正文转成 Markdown 并与页面 `innerText` 逐行核对（缺失行数 + 抽样）。
  - **R**：8 个识别用例（single / two / none / non-chatgpt-only / not-ready / destroyed / live / 普通+自定义 GPT 并存）。
  - **V5**：见上。发送 = 往 composer 写文字 + 点 `[data-testid="send-button"]`；轮询每 700ms 一次，记录生成中/完成/超时的原始依据。
- Host 半截（`index.js`）：`POST /report` 落证据；V5 另有 `POST /v5/run`（入队）、`GET /v5/next`（客户端领取）、`POST /v5/result`（回执 + 跨请求去重）、`GET /v5/state`（人工查看）。所有命令与结果追加到 `$DSH_HOME/chatgpt-bridge-probe/`。

## 它不做什么

- 不自动建会话、不删除会话、不切换 Tab、不导航、不改 DSH 核心或 `app.asar`。
- 没有 V5 命令时不输入、不点击、不发送。
- 命令里的 `conversationId` 不是用户当前正在用的会话时，什么都不会发生（因为匹配不上）。真正的"别碰这个会话"由调用方指定 ID 来保证。

## 通过标准

| 阶段 | 通过 |
|---|---|
| `client-loaded` | 有上报，说明客户端 bundle 被真实加载（`immediately:true`） |
| V1 | `ok:true` 且 `target` 非空 |
| V2 | `ok:true` 且 `value === 2` |
| V3 | `loggedIn/readyState/cf/generating` 均有依据，且区分普通会话与自定义 GPT 会话 |
| V4 | `messageId` 非空、`final:true`、`compare.missingLines === 0`、围栏带语言、表格/标题/加粗/列表保留 |
| R | 8 个用例与期望一致，`two`/`live` 返回 `AMBIGUOUS_TAB` 且列出候选 |
| V5 | 指定会话里发出 → 关联到本轮 assistant → `data-final-response` 判定完成 → Markdown 与页面逐行核对无缺失；重复请求不复读同一条；超时/不存在/歧义都有明确错误码 |

现场结果与原始证据见 [`docs/probe/V3V4-RESULT.md`](../docs/probe/V3V4-RESULT.md)、[`docs/probe/V1V2-RESULT.md`](../docs/probe/V1V2-RESULT.md) 与 V5 报告。

## 证据位置

```powershell
Get-Content "$env:USERPROFILE\.dsh\chatgpt-bridge-probe\result.json"
Get-Content "$env:USERPROFILE\.dsh\chatgpt-bridge-probe\events.ndjson" -Tail 20
Get-Content "$env:USERPROFILE\.dsh\chatgpt-bridge-probe\v5-events.ndjson" -Tail 20
Get-Content "$env:USERPROFILE\.dsh\chatgpt-bridge-probe\v5-results.ndjson" -Tail 10
```

## 结果路由契约（V5.1.3）

`POST /plugins/dsh-chatgpt-bridge-probe/v5/result` 区分两件事：HTTP 请求处理成功、队列接受终态。

| 情况 | HTTP | body |
|---|---|---|
| 接受终态 | 200 | `{ ok: true, accepted: true, duplicate, queue: { ok: true, status } }` |
| 幂等重放 | 200 | `{ ok: true, accepted: true, duplicate: 'same-request', queue: { ok: true, duplicate: true } }` |
| 队列拒绝 | 409 | `{ ok: false, error: 'QUEUE_REJECTED', accepted: false, queue: { ok: false, code } }` |
| 非终态报告 | 200 | `{ ok: true, accepted: false, recorded: true, queue: null }` |

客户端 `postFinish()` 只在 `accepted && queue.ok` 时清除 `(commandId, clientId, epoch)`；409、网络错误、超时、坏响应一律保留身份。

## 测试

```powershell
node --test test/*.test.mjs
```

139 条：V3/V4 纯函数、Host 队列/身份/租约/通道锁、V5.1.3 真实 HTTP 路由（`createResultHandler` 经真实 server）、
真实客户端身份清理分支与端到端回归。历史分阶段结果见 `docs/probe/V5.1.x-RESULT.md`。

## 卸载

```powershell
# 插件管理里移除 @local/dsh-chatgpt-bridge-probe 后重启 DSH；
# 该包不写任何 DSH 设置，唯一产物是上面三个证据文件。
```

# V5 双向通信验证结果

日期：2026-12-09（本地 UTC+8）
分支：`probe/v5-bidirectional`
基线：`23e2b92`（V3/V4 证据提交）

## 说明

- 探针仍是客户端插件，通过 DSH 右侧面板里已登录的 ChatGPT webview 执行
  `executeJavaScript`；Host 只提供受控队列（`/v5/run|next|result|state`）。
- 本轮只向用户指定的测试会话 `6b182e40-3f88-83ec-bd17-ebba2ff9f25b`
  发送了一条消息，其它两个会话（`6b1813aa…`、自定义 GPT `6b16c804…`）
  前后计数未变。
- 证据原始文件：`%USERPROFILE%\.dsh\chatgpt-bridge-probe\`
  （`v5-commands.ndjson`、`v5-events.ndjson`、`v5-results.ndjson`、`events.ndjson`）。

## 1. 端到端发送（T1 + T2 + T5）

用户在面板里新建并刷新了测试会话，探针随后一次发送成功：

| 时间（UTC） | 步骤 | 证据 |
|---|---|---|
| 16:23:25.754 | 插入 | `composerTextLength: 20`，`composerTextHead` 与指令一致，`sendButtonCount: 0` |
| 16:23:26.552 | 提交 | `clicked: true`，`method: "enter"`（React 尚未渲染发送键，走回车） |
| 16:23:28.172 | 用户消息落页 | `elapsed: 2430ms`，`userIndex: 1`，`userTurnIndex: 1` |
| 16:23:28.888 | 回复完成 | `assistantMessageId: 0a148498-585d-4e36-80b6-7618227a7742`，`completionBasis: data-final-response`，`markdown: "收到"`，`durationMs: 3144`，`duplicate: new` |

`requestId` 与指令 id 一致（`v5-18d14faa-b208-4f3e-ace8-db59e239d009`），
`assistantMessageId`、`turnKey`（`4c4c1c9c-425d-4bad-a49a-3172157840cd`）
一并落盘；页面不暴露 user message id，`userMessageId: null`。

## 2. 历史回复排除（T6）

发送前的 baseline 记录到 4 条既有 assistant 消息（含旧的
`4f3eb583…`、`fa66c42a…`）。发送后只认领 `userTurnIndex` 之后、且
`data-final-response` 的新消息；旧消息没有被当作本次回复。

## 3. 去重（T7）

Host 侧 `seenReplies` 把 `0a148498…` 记为 `new`；同一 requestId 的重复
上报会得到 `same-request`，其它 request 复用同一 id 会得到
`duplicate-of-other-request`（`probe/index.js` 的 `resultHandler`）。
本轮没有制造重复上报，去重路径由单测覆盖。

## 4. 多 Tab 不串线（T9）

发送前 / 发送后各做一次全量 snapshot：

| 会话 | 发送前 | 发送后 |
|---|---|---|
| `6b1813aa…`（隐藏） | 3 user / 3 assistant | 3 / 3（未变） |
| `6b182e40…`（目标，可见） | 1 / 1 | 2 / 2（+1） |
| `6b16c804…`（自定义 GPT，隐藏） | 4 / 4 | 4 / 4（未变） |

另外 `hiddenPingOk: 2`：两个隐藏但未卸载的 webview 都能执行 JS
（`ping: 2`），与"隐藏不等于销毁"一致。

## 5. 身份校验的一次真实拦截（未发送）

第一次发送在 baseline 阶段被 `CONVERSATION_MISMATCH` 拦下：
目标 tab 的 URL 是 `c/6b182e40…`，但页面
`[data-chatgpt-selection-conversation-id]` 仍是旧会话
`6b1827dd…`，页面内容也还是旧会话的消息（stale DOM）。
探针在插入前就终止，**没有发出任何消息**。用户刷新该 tab 后，
DOM 属性与 URL 一致，重试一次即通过。

结论：这条门禁按设计工作；刷新后身份同步，重试不需要改代码。

## 6. 超时与异常（T8）

- 单测新增：`callInGuest` 对"永不结算"的 guest 在 8 秒内
  reject，错误携带 `host` / `stage` / `elapsedMs` / `timeoutMs`，
  不包含 Cookie、Token 或完整会话 URL；`finally` 清理定时器。
- 真实断网、请求超时未在当前会话实测（`status: timeout` 分支由代码
  与单测覆盖），此处不宣称已实测。

## 7. 生成中读取（T3）

本轮回复约 3 秒完成，轮询没有落在 streaming 状态，
`sawGenerating: false`；"生成中不得返回 completed"
由单测（`completionOf` 的 generating / stabilized-uncertain 分支）覆盖，
不作为实测通过。

## 8. 已知未覆盖项

- 用户手动操作交叉（T10）未做真实手操测试；归属依赖
  `userTurnIndex`，手操插入消息的场景仍需专门验证。
- 响应很慢/长回答的流式读取（T3）未实测。
- 页面刷新会重置 `data-chatgpt-selection-conversation-id` 的滞后问题
  出现过一次，已用"刷新后重试"绕过，未在代码层加自动同步。

## 9. 单测

`node probe/test/core.test.mjs`：42/42 通过（含 V5 归属/去重/超时用例）。

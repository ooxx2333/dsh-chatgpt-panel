# R7.2.4 恢复路径（b168 / 1.5.18）

## 1. 上下文窗口上限 → 自动续接

ChatGPT 在窗口满了以后不再接受本线程的新消息，横幅文案是：

> 上下文窗口已达上限
> 开启新聊天，并带入自动生成的当前对话摘要；或升级套餐……

横幅里可点的是 `新聊天` 按钮（`button`，无 href）。触发条件：
`SNAPSHOT.contextLimit.hit === true`，其中候选按钮从 `button, a, [role="button"]`
里按 `/继续|接续|新对话|新会话|新聊天|开启新聊天|continue|new chat/i` 过滤。

b166 之前该正则缺少 `新聊天`，于是 `CONTINUE` 返回
`{clicked:false, reason:'no-continue-control'}`，任务以 `CONTEXT_LIMIT` 失败
（证据：`ask-f1dd809f` 的 `meta.stage=rollover`）。

### 两个续接点

| 时机 | 代码位置 | 行为 |
|---|---|---|
| 发送后等待回答时看到横幅 | `runJob` 的 `lastWait.contextLimit` 分支 | 点「新聊天」→ 等 URL 变成新会话 → 重发 |
| 发送时被满窗口吞掉（回车无效） | b168 新增 `!observed` 分支 | 先点「新聊天」，在新会话里重新 `SEND`，`rollovers++` |

两处都会记录：

```js
contextInfo = { ...stuck, oldConversationId, newConversationId, newUrl }
```

`rollovers` 上限 2 次；第 3 次直接 `CONTEXT_LIMIT` 失败，避免无限续接。
续接后的新会话会自动带上 ChatGPT 生成的摘要，所以不需要重放历史。

## 2. 认领丢失（CLAIM_LOST）

`bridge-host.js` 的 `withSweep()` 包住全部 bridge 路由，每个请求进入时先
`finishStaleClaims()`：认领超过 `max(job.timeoutMs, 30s)` 没有进展的任务置为
`failed / CLAIM_LOST`，写 `meta.claimLost = { clientId, idleMs }`。
`/jobs` 因此不会再返回「已经死掉但仍挂着 claimed」的任务。

## 3. 渲染端失联（CLIENT_STALLED）

`/ask` 认领后，宿主观察 `client.lastSeenAt`；超过阈值没有心跳则置
`failed / CLIENT_STALLED`，`meta={idleMs, lastSeenAt, claimedAt, hint}`。
「渲染端不再心跳：重开面板或重启 DSH；这一单不会自己恢复」。

## 4. 「窗口最小化 → 面板停摆」的诊断（b169）

2026-12-12 00:54–01:05 连续三次续接验收都失败在 `CLIENT_STALLED`，不是续接逻辑的错：

- `/state.client.hidden`（b169 新增，页面每 3s 心跳带上 `document.visibilityState`）
  在 01:00 时为 `true`：DSH 主窗口被最小化/切到后台。
- 页面不可见后 Chromium 把计时器节流到约 **1 次/分钟**：`/state.client.lastSeenAt`
  恰好每 60s 跳一次（16:58:44 → 16:59:44 → 17:00:43）。
- 旧阈值 `STALL_MS=45s` 于是把每个认领中的任务判成 `CLIENT_STALLED`；b169 把阈值放宽到
  **90s**，并在 `meta.clientHidden` 里带上页面是否可见，`/state` 也暴露 `hidden`，
  下次一眼能分辨「渲染端真的死了」还是「窗口被最小化了」。
- 结论：真机验收必须让 DSH 窗口保持前台；协议层测试（不依赖页面）不受影响。

## 5. 已知未闭环

- b168 的续接代码只过了语法检查与协议层测试，**尚未在真实满窗口会话上跑通**
  （2026-12-12 00:54 起 DSH 面板 webview 在轮询约 10 秒后失联，b164/b168 交替，
  无法稳定发单）。待面板恢复后重跑：
  `POST /ask {conversationId:'6b1bfcf5-c2cc-83ee-be1b-2c4938b24c6d', text:'R7.2.4 续接验收', claimPolicy:'headless'}`
  期望：auto 新建会话 + `meta.rollovers >= 1` + `meta.contextLimit.newConversationId`。
- 旧 bundle 页面（b157/b160/b164…）仍可能残留在 webview 里轮询，`/state.client.code`
  会跳变；处理办法是关掉多余面板标签或重启 DSH。

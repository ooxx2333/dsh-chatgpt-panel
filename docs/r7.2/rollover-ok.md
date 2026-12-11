# R7.2.4 真机续接证据（2026-12-12 01:08）

- 请求：`POST /bridge/ask`
  ```json
  {"conversationId":"6b1bfcf5-c2cc-83ee-be1b-2c4938b24c6d",
   "text":"[[force]]R7.2.4 续接验收：新会话里请只回复 OK",
   "claimPolicy":"headless","timeoutMs":600000}
  ```
- 任务：`ask-95e20b77-a4e7-42bf-9bb3-ed6cae31dfd4`
- 结果：`state=done`，`reply=OK`（2 字）
- 续接：`meta.rollovers=1`，
  `meta.contextLimit.oldConversationId=6b1bfcf5-c2cc-83ee-be1b-2c4938b24c6d`，
  `meta.conversationId=6b1c2ca3-c868-83e8-bb65-caa8d19ae509`（自动新建的会话）
- 含义：满窗口会话里的发送被拦下后，客户端点「新聊天」→ 等 URL 换到新会话 →
  在新会话里重发 → 收到 `OK`。两次续接上限之内，未出现重复发送。
- 备注：这台机器当时 DSH 窗口在后台（`/state.client.hidden=true`，Electron 把轮询
  节流到约 1 分钟/次），任务因此跑得慢但没有被判失联（`STALL_MS` 已放宽到 90s）。

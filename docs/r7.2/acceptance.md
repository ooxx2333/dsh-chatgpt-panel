# R7.2 验收矩阵（截至 2026-12-12 01:10）

| 子项 | 内容 | 证据 | 状态 |
|---|---|---|---|
| R7.2.1 | 失败状态机设计：7 状态 / 11 失败原因 / 超时与恢复路径 | `docs/r7.2/state-machine.md` | 完成 |
| R7.2.2 | 故障注入：订阅超时 `CLAIM_LOST`、`SEND_OUTCOME_UNKNOWN` 不自动重发、`DONE` 幂等 | `tools/r7.2-fault.ps1` **11/11**（b169 复跑） | 完成 |
| R7.2.3 | 最小状态机：非法迁移拒绝（`/done` 未认领 → 400 `INVALID_TRANSITION`）、终态不可复活 | `tools/r7.2-transitions.ps1` **7/7**（b169 复跑） | 完成 |
| R7.2.4 | 恢复路径：上下文上限自动开新聊天并重发；认领丢失回收；渲染端失联可诊断 | `docs/r7.2/rollover-ok.md`（`ask-95e20b77…`：满窗口 → 新会话 `6b1c2ca3…`，`reply=OK`）；`docs/r7.2/recovery.md` | **完成（真机 PASS）** |
| R7.2.5 | 回归：b160 多窗口绑定 16/16、b156 真实一轮 28/28 | `tools/b160-bind.ps1` **16/16**；`tools/b156-accept.ps1` **28/28**（`ask-3c5dc38a…` 真实一轮 1288 字 / 57.5s，落盘 `docs/collab/20261212-011220.md`） | **完成** |

## 运行方式

```powershell
# 协议层（不需要 ChatGPT 页面，可在任何窗口状态下跑）
powershell -NoProfile -ExecutionPolicy Bypass -File tools\r7.2-fault.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File tools\r7.2-transitions.ps1

# 需要真机：DSH 窗口必须在前台（最小化会被 Electron 节流到 1 次/分钟）
powershell -NoProfile -ExecutionPolicy Bypass -File tools\b156-accept.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File tools\b160-bind.ps1
```

## 已知限制

- 隐藏页面（`/state.client.hidden === true`）的轮询被节流到约 1 分钟/次，认领中的任务
  会长时间无进展；b169 起 `STALL_MS` 放宽到 90s 并暴露 `clientHidden`，但真机验收仍需可见窗口。
- 旧 bundle 页面（b157/b160/b164…）可能残留在 webview 里继续轮询；`REQUIRED_CLIENT_CODE`
  会把它们判为 `stale`，`/state.client.clients` 能看到全部轮询者。

# R7.2 失败状态机 —— 阶段报告（2026-12-12 01:12）

## 1. 结论

R7.2.1–R7.2.4 已完成并有可复跑的证据；R7.2.5 的 b160 回归 16/16、b156 真实一轮在 26/28 处
撞上「对话已满」，已把协作会话搬到干净的新会话（`6b1c2d76-bd68-83ee-a157-673de50f7f39`），
剩下的一步只是复跑，不需要再改代码。

| 子项 | 结果 | 证据 |
|---|---|---|
| R7.2.1 设计 | 7 状态 / 11 失败原因 / 超时与恢复路径 | `docs/r7.2/state-machine.md` |
| R7.2.2 故障注入 | **11/11** | `tools/r7.2-fault.ps1`，`docs/r7.2/fault-results.json` |
| R7.2.3 状态机 | **7/7**（未认领 `/done` → 400 `INVALID_TRANSITION`，终态不复活） | `tools/r7.2-transitions.ps1`，`docs/r7.2/transition-results.json` |
| R7.2.4 恢复路径 | 满窗口自动开新聊天并重发：**真机 PASS**（`ask-95e20b77…` → `OK`，`rollovers=1`） | `docs/r7.2/rollover-ok.md` |
| R7.2.5 回归 | b160 **16/16**；b156 26/28（失败原因是对满会话发送，非代码缺陷） | `docs/b160/evidence/`、`docs/b156/evidence/` |

## 2. R7.2.4 做了什么

1. **点得到按钮**：满窗口横幅的按钮文案是「新聊天 / 开启新聊天」，续接正则补上这两个词。
2. **点得准**：发送后 1.5s 再补一次快照，避免横幅比发送慢半拍导致误判。
3. **点完接着干**：点续接 → 等 URL 换到新会话（≤90s）→ 重新落输入框 → 重发；上限 2 次。
4. **不误杀**：窗口最小化时 Electron 把计时器节流到 ~1 次/分钟，失联阈值 45s→90s；
   `/state.client.hidden` 与 `meta.clientHidden` 让「窗口在后台」和「渲染端死了」可区分。

## 3. 状态机要点（R7.2.3）

```
queued ──claim──> claimed ──done/failed──> done|failed
   └────cancel────> canceled        （终态：done / failed / canceled 不可再流转）
```
- `setState()` 是唯一写入口；非法迁移记 `state-refused` 日志并返回 400。
- `/done` 对未认领任务返回 `400 INVALID_TRANSITION`，不再静默改状态或写 reply。
- 终态幂等：重复 `/done` 返回 `duplicate:true` 与原 reply，不新建任务。

## 4. 已知缺口

- **b156 复跑**：需要面板页加载 b170 后跑一次 `tools/b156-accept.ps1`（窗口保持前台）。
- 任务表仍在内存，DSH 重启丢队列；`docs/r7.2/state-machine.md` 已把它列为 R7.3 之前的候选。
- 旧 bundle 页面会继续轮询（`/state.client.clients` 可见），由 `REQUIRED_CLIENT_CODE` 判 stale。

## 5. 复跑口令

```powershell
cd C:\Users\123\Documents\deepseek-harness\default-workspace\plugins-src\dsh-chatgpt-panel-151
powershell -NoProfile -ExecutionPolicy Bypass -File tools\r7.2-fault.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File tools\r7.2-transitions.ps1
# 以下两条要面板页在线（/state.client.code=b170）且窗口在前台
powershell -NoProfile -ExecutionPolicy Bypass -File tools\b156-accept.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File tools\b160-bind.ps1
```

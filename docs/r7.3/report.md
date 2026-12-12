# R7.3 最小原型验收报告（宿主持久化与崩溃恢复）

日期：2026-12-12　基线：1.5.24 / 客户端 b170 / REQUIRED b169
设计：[architecture.md](architecture.md)　故障模型：[failure-model.md](failure-model.md)

## 做了什么

1. 任务表落盘：`%USERPROFILE%\.dsh\chatgpt-panel\bridge\jobs-state.json`，每次状态迁移 + 每个响应结束原子写（tmp→rename），保留最近 200 条与 `byRequest` 幂等索引。
2. 启动恢复：`loadJobs()` 在路由注册前执行；`claimed` 一律转 `failed/HOST_RESTART_UNKNOWN` 并记 `meta.restart`；`queued` 保持排队；终态原样保留。
3. `executionId`：每次认领追加 `attempts[{executionId, clientId, at, takeover}]`，`/jobs` 可查。
4. 新策略 `claimPolicy=refuse`：只排队、永不派发（测试占位/人工接管前占位）。
5. 脚本 `tools/r7.3-recovery.ps1` 三阶段（造态 → 重载 → 验证 → 重载 → 全验）。

## 验收结果：14/14 PASS

| 阶段 | 检查 | 结果 |
| --- | --- | --- |
| 1 | s1-claimed-by-owner（认领成功，持久化文件生成） | PASS |
| 2 | v1-claimed-becomes-unknown | PASS |
| 2 | v1-claimed-restart-meta（clientId=c-r73-crash） | PASS |
| 2 | v1-claimed-not-requeued | PASS |
| 2 | s2-idem-canceled / s2-done-claimed / s2-done-recorded / s2-queued-recorded | PASS |
| 3 | v2-file-exists | PASS |
| 3 | v2-queued-survives | PASS |
| 3 | v2-done-survives（reply=OK） | PASS |
| 3 | v2-canceled-survives | PASS |
| 3 | v2-claimed-still-failed | PASS |
| 3 | v2-idempotency-across-restart（asks 4→4，同一 taskId） | PASS |

证据：`docs/r7.3/recovery-results.json`、`docs/r7.3/ids.json`、`jobs.ndjson` 中 `host-restart-unknown` / `jobs-restored` 事件。

## 关键日志片段

```
{"event":"state","id":"ask-2149d2fe…","from":"claimed","to":"failed"}
{"event":"host-restart-unknown","id":"ask-2149d2fe…","clientId":"c-r73-crash"}
{"event":"jobs-restored","count":3,"recovered":1}
```

## 边界

- 重启验证用「插件重载」等价宿主重新加载（同一进程内模块级重载）；真正强杀 DSH 进程的验证需要在会话外执行（可选后续）。
- 不承诺 exactly-once；`HOST_RESTART_UNKNOWN` / `SEND_OUTCOME_UNKNOWN` 一律人工确认。
- 浏览器进程整体崩溃、休眠唤醒不在本阶段覆盖。

## 待办

- 把设计与结果发 GPT 复核（P1 要求的审查）。
- 复核通过后并入 R7 收口文档。

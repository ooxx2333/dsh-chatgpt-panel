# R7 整体验收报告（ChatGPT 面板 × DSH 协作）

日期：2026-12-12　分支：`prototype/v5.2g366-t71r51-b153` → `main`
范围：R7.1 会话上下文管理 / R7.2 失败状态机 / R7.3 宿主持久化与崩溃恢复

---

## 1. 阶段总览

| 阶段 | 目标 | 验收重点 | 最终提交 |
|---|---|---|---|
| R7.1 | 会话上下文管理 | 会话隔离、任务绑定、上下文正确 | `959ebbd` |
| R7.2 | 失败状态机 | 状态迁移、失败分类、超时恢复、幂等 | `b3650e7`（含 5d6d521 / a0582c3 / eb54c1e） |
| R7.3 | 宿主持久化与崩溃恢复 | 持久化、重启恢复、UNKNOWN 处理 | `282bb27` + 本报告所在提交 |

---

## 2. 职责边界

- **DSH 宿主**：任务的创建、认领、状态迁移、结果与状态的最终记录（`jobs-state.json` 为唯一真相）。
- **ChatGPT 插件（页面内 client）**：只负责执行——定位标签页、插入文本、提交、读回复，然后如实上报 `sent / sendButton / snapshot / userCount` 等事实。
- **taskId** = `ask-<uuid>`，从创建到终态不变，是幂等键的锚点。
- **executionId** = `taskId#n`，每次认领生成，用于区分同一任务的多轮执行（重试/接管）。
- **clientId**：每个面板页面一个，用于软绑定（`window-bound`）与 owner 归属。
- **持久化生命周期**：每次状态迁移与每个响应结束落盘；保留最近 200 条任务，索引同步截断。

---

## 3. 统一状态机

```
queued ──claim──> claimed ──done──> done
   │                 │
   │                 ├──failed──> failed (11 类原因)
   │                 └──restart──> failed/HOST_RESTART_UNKNOWN
   └──cancel──> canceled
```

- 允许：queued→claimed、claimed→done/failed/canceled（cancel 仅限 queued/claimed）
- 禁止：任何终态被重新打开（400 `invalid transition`）
- 11 类失败原因：`SEND_FAILED`、`SEND_NOT_OBSERVED`、`SEND_INCOMPLETE`、`SEND_OUTCOME_UNKNOWN`、`DRAFT_PRESENT`、`COMPOSER_TIMEOUT`、`REPLY_TIMEOUT`、`CONTEXT_LIMIT`、`NOT_LOGGED_IN`、`CLAIM_LOST`、`HOST_RESTART_UNKNOWN`
- 重启路径：queued 保留；claimed→`HOST_RESTART_UNKNOWN`（永不自动重发）；终态原样；`byRequest` 跨重启有效
- 人工确认路径：任何 UNKNOWN 必须由人显式重试，并换新 `requestId`

---

## 4. 测试与证据汇总

| 类别 | 验收内容 | 结果 | 证据 |
|---|---|---|---|
| 会话隔离 | 同会话并发 409、跨会话独立、绑定窗口 | PASS | `docs/r7.1/report.md`（13/13） |
| 幂等 | 同 requestId 重放返回原任务 | PASS | R7.1 13/13；R7.3 阶段 3 `v2-idempotency-across-restart` |
| 状态机 | 非法迁移 400、终态不复活 | PASS | `docs/r7.2/transition-results.json`（7/7） |
| 故障注入 | 11 类失败各自可复现、可恢复 | PASS | `docs/r7.2/fault-results.json`（11/11） |
| 持久化 | 每次迁移落盘、原子写 | PASS（模块级） | `docs/r7.3/report.md`（14/14） |
| 崩溃恢复 | 重启后 claimed→UNKNOWN、不重发 | PASS（模块级重载） | `docs/r7.3/recovery-results.json` |
| 损坏与索引 | 坏 JSON 不崩、有备份；索引无悬空 | PASS | `docs/r7.3/corruption-results.md` |
| 并发 | 双窗口两会话、同 request 并发 | PASS | `docs/b160/report.md`、`docs/b156/report.md` |
| 回归 | b156 28/28、b160 16/16 | PASS | `docs/b156/report.md`、`docs/b160/report.md` |

运行环境：Windows 10 / Node（Electron） / DSH `dsh web` / 插件 `include:chatgpt-panel`。

---

## 5. 已知限制与安全边界

1. **不承诺 exactly-once**。外部副作用（消息真的发出去了）无法与本地落盘原子化。
2. **UNKNOWN 不自动重发**。宁可人工确认，也不重复打扰对方。
3. **模块重载 ≠ 真实进程崩溃**。R7.3 的重启验证是插件 `disable→enable`（模块级重载），不是 `TerminateProcess`。
4. **F9（发送成功但落盘前崩溃）未执行**，设计见 `docs/r7.3/f9-design.md`；需要真实接收端 + 真实强杀。
5. **上下文满 ⇒ 自动续接**：满窗口会新建会话并重发一次，若再次失败即 `CONTEXT_LIMIT`，不无限重试。
6. **页面级草稿损坏**（本次实测遇到 `[object Object]` 草稿导致 ChatGPT 拒绝打开对话）：新增 `[[reset]]` 命令清草稿，属于人工兜底，未做自动检测。
7. 未做断电级持久化验证（只做了 fsync + rename 的进程内路径）。

---

## 6. 最终结论

| 项 | 判定 |
|---|---|
| R7.1 会话上下文管理 | **已验证**（13/13，随 R7.2 回归 28/28） |
| R7.2 失败状态机 | **已验证**（11/11 + 7/7 + 回归 28/28、16/16），GPT 评审 ACCEPTED |
| R7.3 宿主持久化（最小原型） | **有条件通过**（14/14 + 损坏/索引 PASS；真实进程强杀与 F9 未验证） |
| R7.1+R7.2+R7.3 跨阶段集成 | **未单独执行**（各阶段回归已覆盖主要交叉点） |
| R7 整体 | **主体收口，边界显式冻结**：不存在「已验证 exactly-once」这类夸大结论 |

可靠性不变量（写入本报告并建议长期保留）：

> 系统无法证明任务没有执行时，就不能假定任务没有执行。
> —— 所有 UNKNOWN 一律停、记录、交给人。

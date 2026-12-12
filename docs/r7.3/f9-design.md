# R7.3-F9 设计：发送成功但结果落盘前崩溃

状态：**设计已定，未执行**（需要真实接收端 + 真实进程强杀，当前环境无法在不中断工作会话的前提下完成）。

## 为什么单列

`claimed` 在发送前落盘、`done` 在回复后落盘。两者之间有一段窗口：消息已经出现在 ChatGPT 页面上，但宿主还不知道结果。此时崩溃，宿主只能看到 `claimed`——「可能已发送」。

处理原则（与 `SEND_OUTCOME_UNKNOWN` 一致）：重启后标记 `failed/HOST_RESTART_UNKNOWN`，`meta.restart` 记录 `clientId/claimedAt`，**绝不自动重发**，由人确认。

## 测试设计

需要三样东西：一个真实的外部接收端、一个可被强杀的 DSH 进程、一个能证明「副作用发生了」的旁证。

| 步骤 | 操作 | 预期 |
|---|---|---|
| 1 | 接收端启动，记录 `requestId → 收到时间` | — |
| 2 | `/ask` 创建任务（claimPolicy=headless） | queued → claimed 落盘 |
| 3 | 插件真正发出请求，接收端收到并回 200 | 接收端有 1 条记录 |
| 4 | 在 `done` 落盘前**强杀** DSH 进程（TerminateProcess） | 进程真正退出 |
| 5 | 重启 DSH | `loadJobs` 运行 |
| 6 | 查任务 | `failed / HOST_RESTART_UNKNOWN`，`meta.restart` 完整 |
| 7 | 查接收端 | 仍只有 1 条记录（没有重发） |
| 8 | 用同一 `requestId` 再 `/ask` | 返回原 taskId（byRequest 命中），不新建 |
| 9 | 人工确认后显式重试 | 允许，但必须换新 requestId |

## 相邻边界

| 编号 | 崩溃位置 | 预期 |
|---|---|---|
| F9-A | 发送之前 | 可按「未发送」恢复（queued 保留 / claimed→UNKNOWN） |
| F9-B | 发送成功、落盘前 | UNKNOWN，禁止自动重发（本设计主场景） |
| F9-C | `done` 落盘后 | 重启仍 done，不重发 |

## 当前能证明什么、不能证明什么

能：claimed 落盘 → 重启 → `HOST_RESTART_UNKNOWN` + 不重发（`tools/r7.3-recovery.ps1` 阶段 2/3）。
不能：真实外部副作用发生的那一刻崩溃——这需要接收端旁证，模块级重载证明不了。

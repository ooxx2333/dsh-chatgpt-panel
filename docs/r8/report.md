# R8.1 多会话并行调度：实现与结果

日期：2026-12-12
基线：b172 / 1.5.26 → **b173 / 1.5.27**
设计：[`architecture.md`](architecture.md)

## 1. 改了什么（宿主）

| 位置 | 变化 |
|---|---|
| `bridge-host.js` `activeJobs()` / `claimedJobs()` / `slotKey()` / `MAX_INFLIGHT` | 调度从「全局单飞」改为「每会话一个槽位，全局最多 2 个 in-flight」 |
| `POST /ask` | 409 只针对**同一会话**；不同会话返回 `{ queued, position }`，不再 409 BUSY |
| `GET /job` 认领 | 跳过已有 in-flight 的会话；同一客户端同时只持有 1 个 turn；超过 `MAX_INFLIGHT` 返回 `busy: in-flight-limit` |
| `GET /state` | `active` 变为 in-flight 数，新增 `inFlight[]`、`maxInflight` |
| `sweepStalls()` / `cancelHandler` | 从「第一个任务」改为遍历所有 claimed，取消不再只作用于队首 |
| `POST /exec` | 只与其它 exec 互斥（`[[exec]]` 不占会话槽位） |

环境变量 `DSH_CHATGPT_MAX_INFLIGHT`（1..4，默认 2）仅用于测试。

## 2. 认领规则（顺序）

1. `claimPolicy` 允许且 owner 空闲；
2. 该客户端本刻没有 in-flight；
3. 该会话没有 in-flight（`slotKey` 去重）；
4. 全局 in-flight < `MAX_INFLIGHT`；
5. 客户端 `pages` 能服务该任务（空 pages 仍可认领并自行导航）。

## 3. 验证

### 3.1 宿主调度（`tools/r8-parallel.ps1`，模拟客户端）

**12/12 PASS**，原始结果 `docs/r8/host-results.json`：

- 三会话同时入队，两个客户端并行认领两个不同会话；
- 第三个客户端被 `in-flight-limit` 挡住；
- 同一客户端不能持有两个 turn（`busy: client`）；
- 同会话第二条 → `409 CONVERSATION_BUSY`，其他会话不受影响；
- 完成后名额释放，排队任务顺位认领；同会话 FIFO `position=1`。

### 3.2 真机并行（未通过，暴露一个真问题）

用两个真实会话（`6b1cbab3` / `6b1cba36`）并发发两条：

- A 被 `c-u74syvz9`（b173）认领并输入；
- B 被 `c-wx07nt61`（b172，仍在跑的旧渲染端）认领，**在同一个 webview 里看到 A 的草稿**，报 `SEND_FAILED / composer-not-empty`。

结论：**客户端 ID ≠ 窗口 ID**。同一窗口里存在两个渲染端（旧 bundle 未卸载 + 新 bundle）时，宿主会以为它们是两个独立窗口，把两个会话的 turn 分给同一张页面，A 的草稿会串到 B。

## 4. 结论与边界

- R8.1 的**调度语义**（每会话串行、跨会话并行、名额上限、FIFO）已在宿主层验证通过；
- **真机并行暂不成立**：必须先解决「谁是同一个 webview」的身份问题，否则并行会串页面；
- 现有使用方式（单窗口、多会话顺序）不受影响：B 的失败是保护，不是丢消息。

## 5. R8.2 待办（按优先级）

1. 渲染端上报 `view` 标识（同一 Browser 标签页的 webview 一致），宿主按 `view` 而不是 `client` 去重；
2. 旧 bundle 的渲染端在检测到自身版本落后时主动停止认领（或宿主在检测到 b<当前版本时拒绝）；
3. 完成后重跑 P1（两会话两窗口）与 P4（杀一个窗口）；
4. 面板 UI：显示 `并行 n/2` 与每会话队列位置。

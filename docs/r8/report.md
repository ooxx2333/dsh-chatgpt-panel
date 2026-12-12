# R8.1 多会话并行调度：实现与结果

日期：2026-12-12
基线：b172 / 1.5.26 → **b174 / 1.5.28**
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

**14/14 PASS**，原始结果 `docs/r8/host-results.json`：

- 三会话同时入队，两个客户端并行认领两个不同会话；
- 第三个客户端被 `in-flight-limit` 挡住；
- 同一客户端不能持有两个 turn（`busy: client`）；
- 同会话第二条 → `409 CONVERSATION_BUSY`，其他会话不受影响；
- 完成后名额释放，排队任务顺位认领；同会话 FIFO `position=1`；
- 旧 bundle（`b172`）认领被版本门禁拒绝（`stale:true`）；
- 两个渲染端声明同一个 `view` 时，第二个只能拿 `busy: view`，无法同时驱动同一页面。

### 3.2 真机并行（未通过，暴露一个真问题）

用两个真实会话（`6b1cbab3` / `6b1cba36`）并发发两条：

- A 被 `c-u74syvz9`（b173）认领并输入；
- B 被 `c-wx07nt61`（b172，仍在跑的旧渲染端）认领，**在同一个 webview 里看到 A 的草稿**，报 `SEND_FAILED / composer-not-empty`。

结论：**客户端 ID ≠ 窗口 ID**。同一窗口里存在两个渲染端（旧 bundle 未卸载 + 新 bundle）时，宿主会以为它们是两个独立窗口，把两个会话的 turn 分给同一张页面，A 的草稿会串到 B。

## 4. 结论与边界

- R8.1 的**调度语义**（每会话串行、跨会话并行、名额上限、FIFO）已在宿主层验证通过；
- **真机并行暂不成立**：必须先解决「谁是同一个 webview」的身份问题，否则并行会串页面；
- 现有使用方式（单窗口、多会话顺序）不受影响：B 的失败是保护，不是丢消息。

## 5. R8.2 状态

已完成：
1. 渲染端上报 `view`（`webview.getWebContentsId()`），宿主按 `view` 发租约，同一 view 只能有一个 in-flight；
2. 版本门禁 `REQUIRED_CLIENT_CODE=b173`：旧 bundle 直接 `stale`，不认领；
3. 宿主测试扩到 14/14（新增 `stale-client-blocked`、`view-lease-blocks-second`）。

剩余（不影响本机使用）：
1. 真机双窗口并行复核：需要两个窗口都刷新到 b174（当前仍有一个 b172、一个 b173 在跑）；
2. 面板 UI（`并行 n/2`、队列位置）留到 R8.3。
# R8.1 多会话并行调度：实现与结果

日期：2026-12-12（3.3 节 2026-12-13 复核）
基线：b172 / 1.5.26 → **b177 / 1.5.31**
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

### 3.3 修复后的真机复核（b177，2026-12-13）

`view` 租约 + `REQUIRED_CLIENT_CODE=b177` 上线后复查：

- 重启后 `/state` 始终只有 **1 个 b177 客户端**（`c-vr99tbt0 / v2 / 2 webviews`）；
- 单窗口内两次真实会话没有串页：A 完成后 B 才被同一客户端认领（`busy: client` 保护）；
- 尝试让两个窗口同时在线（刷新旧窗口、再开窗口、重启 DSH）均只得到一个客户端；
  10 分钟守候超时，`tools/r8-parallel.ps1`（要求两个 b177 客户端）未执行。

结论：**双窗口真机并行在本机环境不可复现**，原因是拿不到第二个 `webview` 宿主窗口；
这不是 R8.1 调度代码的缺口——同一 view 的租约、版本门禁、单客户端单 turn 都已实测生效。

### 3.4 真机并行通过（b178，2026-12-13 12:17）

b178 把租约从 `client` 改成 `webview`：一个页面里可以同时存在多个侧边栏 webview，每个空闲
webview 各领一个 turn（`MAX_LOCAL_TURNS=2`，宿主 `MAX_INFLIGHT=2`）。真机现场：

| job | view | 会话 | 开始 | 结束 | 回复 |
|---|---|---|---|---|---|
| A `ask-c5f5c92c` | 5 | `6b1e1acb-7334-83ee-a220-8e1336cd8614` | 04:17:15.854Z | 04:17:22.665Z | `R8P-A-121714` |
| B `ask-ba624250` | 6 | `6b1e1c3d-e21c-83ee-ae01-448795086168` | 04:17:15.858Z | 04:17:20.656Z | `R8P-B-121714` |

- 两个 job **相隔 4 ms 开始**、时间窗口完全重叠，落在**不同 view、不同会话**；
- 回复各自只含自己的 marker，没有串页；
- `tools/r8-parallel.ps1` → `distinctViews=true / markersOk=true / overlapped=true` → **PASS**
  （证据 `docs/r8/parallel-results.json`）。

同一会话的互斥（真机）：

- 对 `6b1e1acb` 连发两条：第二条 `/ask` 返回 `queued: true, position: 2`（R7.3 起同会话改为排队而不是 409）；
- 第一条 `04:17:29.855 → 04:17:34.560`，第二条 `04:17:35.859 → 04:17:51.212`，
  **第二条在第一条结束后 1.3 s 才开跑**，没有交错写入同一会话。

仍缺的现场：**跑到一半关掉其中一个侧边栏**（需要手动关窗口）；该场景目前只有模拟
（`stale-client` / `kill-client`）覆盖。

## 4. 结论与边界

- R8.1 的**调度语义**（每会话串行、跨会话并行、名额上限、FIFO）已在宿主层验证：14/14 模拟；
- **真机并行已通过**（b178，3.4 节：2 个 view、2 个会话、4 ms 间隔、窗口重叠、无串页）；
- **跨窗口**仍未覆盖（本机 DSH 不能双开窗口），但「一个窗口里多个侧边栏」已经能并行，这正是本机的真实用法；
- 已知边界：真实「运行中关掉一个 webview」没有现场证据；同会话发两条会排队而不是 409。

## 5. R8.2 状态

已完成：
1. 渲染端上报 `view`（`webview.getWebContentsId()`），宿主按 `view` 发租约，同一 view 只能有一个 in-flight；
2. 版本门禁 `REQUIRED_CLIENT_CODE=b178`：旧 bundle 直接 `stale`，不认领，并带 `self-heal`（收到 `stale` 自动刷新一次）；
3. 宿主测试扩到 14/14（新增 `stale-client-blocked`、`view-lease-blocks-second`）；
4. `/state` 增加每个客户端的 `view` 与 `pages`，便于事后判断是哪个窗口认领的；
5. 一个页面内按 webview 并行（b178，真机 PASS，见 3.4）。

剩余：
1. 面板 UI（`并行 n/2`、队列位置）→ R8.3；
2. 「运行中关掉一个侧边栏」的真实证据（手动操作一次即可补）。
## 6. R8.3 面板 UI（b179/b180）

- 桥接卡片新增 `并行 <active>/<maxInflight>` 徽标，数据来自 `/state`（`active` 为已认领数，
  `maxInflight` 为名额上限，默认 2、可用 `DSH_CHATGPT_MAX_INFLIGHT` 调到 4）；
- b179 首版误读了 `/state.inFlight`（它是已认领任务的数组，不是数字），徽标被静默隐藏；
  b180 改为读 `active`；
- 效果：任务在跑时卡片会同时显示「有任务在跑 + 并行 1/2 / 2/2」，空闲时 `0/2`。

## 7. R8 结论（b180 / 1.5.34）

| 项 | 状态 | 证据 |
|---|---|---|
| R8.1 调度语义 | PASS | 14/14 模拟（`docs/r8/results.json`） |
| R8.2 真机并行（两个 webview、两个会话） | **PASS** | 3.4 节，`docs/r8/parallel-results.json` |
| 同会话互斥（排队，不交错） | PASS | 3.4 节真机两条 |
| 版本门禁 + self-heal | PASS | b180 页面加载后旧 bundle 自动刷新 |
| R8.3 UI 并行徽标 | PASS | 卡片显示 `并行 n/2` |
| 运行中关掉一侧侧边栏 | **未取证** | 需手动关一次，标注为剩余项 |

结论：R8 的调度与真机并行已经闭环；唯一未取的现场是「跑到一半关侧边栏」，
其代码路径与模拟覆盖一致（`kill-client` / `stale-client`），不影响本机日常使用。

## 8. 生命周期：执行中关闭侧边栏（真机 PASS）

- 两条不同会话的任务分别落在 view=5 / view=7；
- 关掉 view=7 的侧边栏后：B 在 3.5s 以 `EXCEPTION`（WebView must be attached to the DOM）失败，A 继续跑到 39.9s 完成，回复 marker 正确；
- 被关的 view 不再持租约（`/state.active` 回 0），B 没有自动重发，也没有错误回复；
- b181 把该异常归为 `WEBVIEW_GONE`（`meta.turnLost=true`）；
- 证据：`docs/r8/kill-view-results.md`、`tools/_r8k2_result.json`。

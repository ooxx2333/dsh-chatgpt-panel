# R7.3 架构：宿主级任务持久化与崩溃恢复

状态：设计 v1（2026-12-12），对应插件 1.5.24 / 客户端 b170。
范围：插件与 DSH 宿主之间的跨进程任务协作；不扩展 R7.2 的页面侧状态机。

## 1. 职责边界

| 角色 | 职责 | 不做什么 |
| --- | --- | --- |
| 页面执行器（client.js） | 报事实：已发送、页面已接收、执行中、执行完成、结果未知 | 不决定宿主侧最终状态，不自动重发 UNKNOWN |
| 宿主（bridge-host.js） | 定状态：queued → claimed → done/failed/canceled；持久化；恢复 | 不猜页面是否执行，不静默重试 |
| 调用方（面板「启动」/脚本） | 提交任务、轮询结果、决定是否人工重试 | 不在失败后自动重发同一任务 |

原则沿用 D-R73 系列：**插件报事实，宿主定状态**；UNKNOWN ≠ FAILED；不宣称 exactly-once。

## 2. ID 模型

- `taskId`：`ask-<uuid>`，一次用户意图一个 ID，跨重启不变。
- `executionId`：`<taskId>#<n>`，每次认领生成一条执行记录；同一任务被接管/重试会产生 `#2`、`#3`。
- `job.attempts[]`：`{ executionId, clientId, at, takeover }`，按时间追加。
- 事件日志 `jobs.ndjson`：`ask / claim / state / claim-lost / host-restart-unknown / jobs-restored / done` 等，全部带时间戳与 taskId。

## 3. 持久化

文件：`%USERPROFILE%\.dsh\chatgpt-panel\bridge\jobs-state.json`

- 内容：`{ at, seq, jobs: [...最近 200 条], byRequest: [...最近 200 条 requestId→taskId] }`
- 写入时机：任何状态迁移（`setState`）、任何路由响应结束（`res.on('finish')`）、恢复完成后回写一次。
- 原子性：先写 `jobs-state.json.tmp`，再 `rename` 覆盖；失败只记 `persist-failed`，不阻断请求。
- 幂等索引同样落盘，重启后同一 `requestId` 仍返回原 taskId（不产生第二次发送）。

## 4. 恢复规则（宿主启动时）

| 持久化状态 | 恢复动作 | 理由 |
| --- | --- | --- |
| `queued` | 保持 `queued`，可被在线窗口认领 | 尚未派发，无重复执行风险 |
| `claimed` | → `failed`，`error=HOST_RESTART_UNKNOWN`，`meta.restart={clientId,claimedAt,at}` | 崩溃时是否已发送不可判定；自动重发会重复执行 |
| `done` / `failed` / `canceled` | 原样保留（含 reply） | 终态不复活，避免重复副作用 |
| `byRequest` | 重建索引 | 跨重启幂等 |

恢复是**单向**的：不会把 `claimed` 重新排队，也不会把 `failed` 改成 `queued`。

## 5. 一致性边界（明确不保证）

- 发送动作与状态落盘不是原子的：页面已点发送、`/done` 未到 → `SEND_OUTCOME_UNKNOWN` / `HOST_RESTART_UNKNOWN`，人工决定是否重试。
- 回复已产生、`done` 未落盘 → 客户端可重复 `/done`，宿主幂等（一次副作用）。
- 因此：**不承诺 exactly-once**，只承诺「不静默重复发送」与「可审计」。

## 6. 接口变更

- `POST /ask` 新增 `claimPolicy: refuse`：任务只排队、永不派发（测试占位/人工接管前占位）。
- `GET /jobs?id=` 返回 `executionId`、`attempts[]`、`meta.restart`。
- 其余路由不变；`REQUIRED_CLIENT_CODE` 仍为 `b169`（旧 bundle 不会认领）。

## 7. 恢复序列

```
宿主启动
  → loadJobs() 读 jobs-state.json（不存在则空表）
  → claimed 批量转 failed/HOST_RESTART_UNKNOWN（记录事件）
  → 注册路由 / 启动 CLAIM_LOST 清扫
  → 在线窗口继续认领 queued 任务
调用方再次 POST /ask 相同 requestId
  → byRequest 命中 → 返回原 taskId（duplicate=true）
```

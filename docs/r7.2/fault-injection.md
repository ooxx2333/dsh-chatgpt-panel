# R7.2.2 故障注入（第一版）

日期：2026-12-12。目标：GPT 指定的三个必测场景，先用 bridge 现有能力验证，不依赖真实网络和真实崩溃。

## 注入方式

`tools/r7.2-fault.ps1` 只用 HTTP 调用模拟故障：

| 场景 | 模拟手段 | 不变量 |
| --- | --- | --- |
| f1 CLAIMED 后窗口崩溃 | 认领后不 `/done`，等过宽限期 | 超时判 `CLAIM_LOST`，`/state active=0`，下一个任务可认领 |
| f2 SEND_OUTCOME_UNKNOWN | 认领后 `/done ok=false error=SEND_OUTCOME_UNKNOWN`，再用同一 requestId 重放 `/ask` | 失败即停、不自动重发；重放返回同一任务，`askSeq` 不增 |
| f3 DONE 前崩溃 | 同一请求连发两次 `/done` | `duplicate:true`，reply 只记第一次，任务数不增 |

## 实现要点

- `bridge-host.js`：`finishStaleClaims()`，`CLAIM_GRACE_MS = 30_000`，`limit = max(job.timeoutMs, 30s)`；
  超时置 `failed/CLAIM_LOST`，`meta.claimLost`，日志 `claim-lost`。
- 所有 8 条 bridge 路由统一用 `withSweep(handler)` 包一层：任何请求进来先结算过期认领，
  避免 `/jobs` 读到“已经丢了却还挂着”的认领。
- `/jobs` 投影补 `clientId`，便于审计是谁占着任务。

## 结果（2026-12-12 00:5x）

`tools/r7.2-fault.ps1`：**11/11 PASS**（`docs/r7.2/fault-results.json`），其中 f1-claim-lost 需要真实等 34 秒。

## 已知边界

- 这是“协议层”故障注入：没有真的杀进程/断网；真崩溃的验证放到 R7.2.5 回归时用进程级手段做。
- 宽限期最少 30 秒：比真实 SEND 慢，但对“窗口被关”这个场景是安全的取舍。
- 下一步（R7.2.3）把状态转换收敛成单一函数，禁止各 handler 直接改 `job.state`。
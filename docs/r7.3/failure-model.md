# R7.3 故障模型：宿主崩溃点 → 预期状态 → 恢复动作

每个场景都要能回答：崩溃发生在哪一步、重起后状态是什么、会不会重复执行、证据在哪。

| # | 崩溃/故障点 | 注入方式 | 重起后状态 | 恢复动作 | 是否重发 | 证据 |
| --- | --- | --- | --- | --- | --- | --- |
| F1 | 任务已创建（queued），未认领 | `/ask` 后立刻 reload 插件（claimPolicy=refuse 保持排队） | `queued` | 在线窗口可认领 | 否（本就没发） | `r7.3-recovery.ps1` v2-queued-survives |
| F2 | 已认领（claimed），未点发送 | 认领后 reload | `failed` + `HOST_RESTART_UNKNOWN`，`meta.restart.clientId` 有值 | 人工判断后重新发起 | 否 | v1-claimed-becomes-unknown / v1-claimed-restart-meta |
| F3 | 已点发送，结果未知 | 认领后不 `/done`，等 CLAIM_LOST（≥30s） | `failed` + `CLAIM_LOST` | 桥释放，可接新任务 | 否 | r7.2-fault f1 |
| F4 | 页面执行中，宿主崩溃 | 同 F2（从页面视角） | `failed` + `HOST_RESTART_UNKNOWN` | 人工核对页面是否已答 | 否 | 同 F2 |
| F5 | 回复已收，`done` 未落盘 | 认领后重复 `/done` | `done`（只记一次 reply） | 幂等，副作用一次 | 否 | r7.2-fault f3 |
| F6 | 宿主重启后重复派发 | 重启后检查 claimed 任务 | `failed`，不再 `queued` | 不重新排队 | 否 | v1-claimed-not-requeued |
| F7 | 重复 requestId（跨重启） | 重启后同 requestId 再 `/ask` | 返回原 taskId，`asks` 不涨 | 命中 `byRequest` | 否 | v2-idempotency-across-restart |
| F8 | 已取消任务 | `/cancel` queued 任务后 reload | `canceled` | 终态保持 | 否 | v2-canceled-survives |

## 不覆盖（已知限制，不假装解决）

- 浏览器进程整体崩溃（webview 消失）：只能靠 CLAIM_LOST 超时释放，页面侧副作用不可知。
- 发送与落盘的物理原子性：靠 UNKNOWN + 人工确认，不靠自动重试。
- 系统休眠/长时间隐藏：靠 90s 阈值 + `hidden` 标记区分，不当作失败重发。

## 判据

- 任一场景重起后 taskId 不变、状态单向、`jobs.ndjson` 有对应事件。
- `claims` 不因重启而重复派发；`asks` 不因 replay 增加。
- 所有场景都有脚本阶段与结果 JSON，绑定 Git SHA。

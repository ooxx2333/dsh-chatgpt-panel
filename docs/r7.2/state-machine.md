# R7.2.1 失败状态机（设计稿，先不写代码）

目标：把「一次交接任务」的生命周期钉死成有限状态，让失败可分类、可统计、可重放，而不是靠一句 `COMPOSER_TIMEOUT` 猜。

## 1. 状态集合（单值，一次只处于一个）

| 状态 | 含义 | 谁写入 |
| --- | --- | --- |
| `queued` | 已受理，等某个能干的窗口来领 | 宿主 `/ask` |
| `claimed` | 某窗口领走，正在导航/输入，尚未点发送 | 宿主 `/job`（认领） |
| `submitted` | 已点发送，但还没观察到用户回合出现 | 渲染器（SEND 成功、turns 未增） |
| `observing` | 已观察到用户回合，等助手完成 | 渲染器（轮询 turns） |
| `done` | 助手已完成，回复已抓取 | 渲染器 |
| `failed` | 失败，带 `reason`（见 §3） | 渲染器 / 宿主 sweep |
| `canceled` | 人主动取消 | 宿主 `/cancel` |

终态：`done` / `failed` / `canceled`。终态不可再迁移；重试 = 新 job（新 `requestId` + `retryOf`）。

## 2. 合法迁移

```
queued ──claim──▶ claimed ──click──▶ submitted ──user turn──▶ observing ──assistant final──▶ done
  │                 │                   │                        │
  │                 └──stall(45s)──▶ failed(STALLED)             └──budget──▶ failed(REPLY_TIMEOUT)
  ├──cancel──▶ canceled
  ├──queue budget(120s)──▶ failed(NO_WINDOW)
  └──no qualifying window + page error──▶ failed(PAGE_LOAD_FAILED)

claimed ──composer never appears──▶ failed(COMPOSER_TIMEOUT)
submitted ──composer not cleared──▶ failed(SEND_OUTCOME_UNKNOWN)
claimed ──draft present without force──▶ failed(DRAFT_PRESENT)
any non-terminal ──cancel──▶ canceled
```

约束：

- 同一时刻只有一个 active job（`BUSY` 409）；同一会话只允许一个 active（`CONVERSATION_BUSY` 409）。
- `requestId` 幂等：重复 `POST /ask` 返回同一 job，不新建。
- `done` 必须同时满足：新用户回合 key ≠ 旧、助手 final key ≠ 旧、助手不再 streaming。
- `failed` 必须带 `reason` + `stage`（fail 在哪一步）+ 当时的 `meta.snapshot`。

## 3. 失败分类（reason）

| reason | 触发 | 可自动恢复？ |
| --- | --- | --- |
| `NO_WINDOW` | 120s 没有窗口认领 | 否（需人开面板/登录） |
| `PAGE_LOAD_FAILED` | 页面是 `chrome-error`/登录页/挑战页 | 否（网络/登录） |
| `LOGIN_REQUIRED` / `CHALLENGE` | 检测到登录按钮/人机挑战 | 否 |
| `COMPOSER_TIMEOUT` | 45s 没找到输入框 | 否 |
| `DRAFT_PRESENT` | 输入框有非本次内容且没开 `[[force]]` | 否（除非显式 force） |
| `SEND_INCOMPLETE` | 插入后正文被截断，重试仍不完整 | 否 |
| `SEND_OUTCOME_UNKNOWN` | 已点发送，但输入框没清空/没观察到新回合 | **不自动重试**（可能已发出） |
| `REPLY_TIMEOUT` | 助手在 budget 内没完成 | 否（可人看后重发） |
| `CONTEXT_LIMIT` | 命中上下文上限 | 否（换会话/新开） |
| `STALLED` | 认领后窗口 45s 无心跳（窗口被关） | 是（重新排队） |
| `CANCELED_BY_USER` | 人点取消 | 否 |

## 4. 超时 / 取消 / 重试 / 恢复的归属

- **超时**：不是独立状态，是迁移到 `failed` 的触发器；每个阶段一个 budget（queue 120s、composer 45s、reply 由 `/ask.timeoutMs` 决定、stall 45s）。
- **取消**：`queued`/`claimed`/`observing` 都可 `canceled`；重复 cancel 幂等，返回同一终态。
- **重试**：只允许人工发起；新 `requestId` + `retryOf=<旧 id>`，旧 job 保持 `failed`，不覆盖。
- **恢复**：宿主重启后，内存里的 active job 一律判 `failed(STALE_AFTER_RESTART)`，不自动重跑；`conversations.json` 的 `lastTurnKey/lastAssistantCount` 只用来对账，不驱动重试。

## 5. 验收口径（R7.2 实现时按这个测）

1. 每个 reason 至少一个故障注入用例（可用 hook 强制触发，不依赖真网络）。
2. 迁移表逐条测：非法迁移必须报错或拒绝，不能静默改状态。
3. 并发：同会话两任务 → 第二个 409；不同会话两任务 → 各走各的。
4. 恢复：kill 窗口 → 45s 后 `STALLED`；重启宿主 → 旧 job `STALE_AFTER_RESTART`。
5. 幂等：同 `requestId` 重放 `N` 次只有 1 个 job、1 次外部副作用。
6. 审计：每个 job 的 `reason/stage/elapsedMs/meta` 落 `jobs.ndjson`，可离线复算。
## 实现状态（2026-12-12）

R7.2.2 已入库：`bridge-host.js` 的 `finishStaleClaims()` + `withSweep()`，11/11 故障注入（见 `fault-injection.md`）。

R7.2.3 已实现最小状态机：

- `TRANSITIONS` 表：`queued -> claimed|canceled|failed`；`claimed -> claimed(接管)|done|failed|canceled`；终态不可再变。
- 所有状态变更只走 `setState(job, next, patch)`；非法迁移记 `state-refused` 日志并返回 `false`。
- `POST /done` 从未认领的任务（`queued`）返回 **400 INVALID_TRANSITION**，不写 reply、不落账本。
- 终态再 `/done` 仍按幂等处理（`duplicate:true`），取消后的任务保持 `canceled`、reply 为空。
- 验收：`tools/r7.2-transitions.ps1` 7/7；`tools/r7.2-fault.ps1` 11/11；`tools/b156-accept.ps1` 28/28（干净工作区）。
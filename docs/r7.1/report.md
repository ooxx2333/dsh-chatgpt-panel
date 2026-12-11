# R7.1 会话上下文管理验收报告

生成时间：2026-12-11 21:28:29
桥接：端口 64384，client code=b155
会话：6b1bfa1f-ca00-83ee-9956-0ca9dff8cfd6

## 1. 顺序两轮

| 轮 | state | turnKey | messageId | elapsedMs |
|---|---|---|---|---|
| A | done | 041abf76-a9dd-4357-a532-9ac75d49ff82 | 5c1350b4-583c-4144-b633-81d709ba1ad9 | 3565 |
| B | done | 3eaa4784-88bf-4063-973e-4f8a2a30c674 | 655a9aa2-5f57-4e5d-b556-ea3e2e708e22 | 4923 |

## 2. 单会话栅栏

| 请求 | HTTP | error | 说明 |
|---|---|---|---|
| 同会话并发 Y | 409 | BUSY | 应 BUSY |
| 跨会话并发 Z | 409 | CONVERSATION_BUSY | 应 CONVERSATION_BUSY |

## 3. 幂等重放

- 首次 id=ask-5509251e-4efa-413a-b16d-a2f07a8373c2，重放 duplicate=True，asks 10 -> 10

## 4. 验收项

| 验收 | 结果 |
|---|---|
| seq_both_done | True |
| seq_turnkeys_distinct | True |
| ledger_jobs_delta | True |
| ledger_last_turnkey | True |
| ledger_has_assistant_count | True |
| busy_same_conversation | True |
| conversation_busy_other | True |
| conversation_busy_reports_target | True |
| idempotent_replay | True |
| ledger_file_persisted | True |
| ledger_file_has_conv | True |
| code_b155 | True |

## 5. 结论

判定：**PASS**

## 6. 复现

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File tools\r7.1-test.ps1
```

## 7. 备注（本轮环境）

- 原项目会话 `6b1ad9b7-e570-83ec-8229-082f53debb03` 已满（ChatGPT 不再接受新消息）：首次运行在 submit 阶段报 `SEND_NOT_OBSERVED`，残留草稿又让后续任务报 `DRAFT_PRESENT`。本轮改用新建会话 `6b1bfa1f-ca00-83ee-9956-0ca9dff8cfd6` 完成验收，脚本 `-ConvId` 默认值已同步。
- 脚本 requestId 已改为每轮带时间戳（`$run-seq-a` 等）：宿主对 requestId 的幂等记忆是进程内的，固定 id 重跑会直接取回上一轮（可能已 failed）的旧任务——第二次重跑就栽在这。
- 已知缺陷（留给 R7.2）：`LIMIT_DETECT` 扫整页 `document.body.innerText`，会命中我们自己消息里的同义措辞，把普通长提示误判成续接信号（本轮评审请求因此被误报 `CONTEXT_LIMIT` 并点了侧栏按钮）。修法：只扫消息气泡/横幅区域，或排除 `[data-user-message-bubble]` 内文本。



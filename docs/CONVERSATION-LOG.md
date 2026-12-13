# 跟 ChatGPT 的交流记录（对话桥接的“外脑存档”）

这份文件是**跟侧栏 ChatGPT 来回的正式记录**，按时间倒序或正序追加都行，但每条要能在 git 里查到。目的有三个：

1. 以后换机器/换 Agent，`git log -- docs/CONVERSATION-LOG.md` 就能回忆“当时问过什么、它答了什么、我们据此做了什么决定”；
2. 桥接的每次真机验证（往返回复、失败码、耗时）都在这里有出处，不靠记忆；
3. ChatGPT 那侧是软记忆，这边是硬记录：**结论以这里 + 代码 + `jobs.ndjson` 为准**。

> 约定：新增一次交流就追加一节，提交信息写 `docs(dialogue): ...`。回复原文太长时可截断，但必须留“结论句”和 `turnKey`/`elapsedMs` 这类可复核的字段。

## 怎么补记一次交流

1. `POST /plugins/dsh-chatgpt-panel/bridge/ask` 发出去，记下返回的 `id`；
2. `GET /plugins/dsh-chatgpt-panel/bridge/wait?id=<id>&timeoutMs=1000` 取 `reply` / `meta`（`turnKey`、`elapsedMs`、`submitAttempts` 都在 `meta` 里）；
3. 在本文件顶部日期段追加一节：发出原文、回复结论句、证据字段；
4. `git add docs/CONVERSATION-LOG.md && git commit -m "docs(dialogue): <一句话>"` —— 这样 `git log -- docs/CONVERSATION-LOG.md` 就是完整的对话史。

## 会话身份

| 项 | 值 |
| --- | --- |
| 站点 | `https://chatgpt.com` |
| 项目（project） | `g-p-6b195c3a003c81919d1930101a377982-dshdui-hua-cha-jian`（规划DSH对话插件） |
| 当前会话 | `6b1ad9b7-e570-83ec-8229-082f53debb03`（页面标题：规划DSH对话插件 (19)） |
| 桥接驱动 | `POST /plugins/dsh-chatgpt-panel/bridge/ask` → 面板渲染半自动写入/发送/取回复 |
| 事件流水 | `%USERPROFILE%\.dsh\chatgpt-panel\bridge\jobs.ndjson` |

## 2026-12-11（b152/b153 真机验证日）

### 20:35 桥接自检（第一次成功往返）

- **发出**：`桥接自检：请只回复「面板桥接 OK」这五个字，不要别的。`（带 `[[force]]`，覆盖上一次卡住残留的同文草稿）
- **回复**：`面板桥接 OK`
- **证据**：`state=done`，`meta.elapsedMs=6211`，`submitAttempts=[{clicked:true, method:'button', label:'发送'}]`，`turnKey=ddee65d3-80f5-4c77-8f75-036ddf3eedb4`
- **意义**：证明「宿主队列 → 渲染半写 composer → 点真实发送按钮 → 盯回复 → 回填」整条链路在本机可用；也确认按钮点击比合成 Enter 可靠。

### 20:36 R6 第 1 轮：当前结论是什么

- **发出**：`回到 R6：真实 WebView 接入验证。用一段话说清你现在的结论，以及还缺哪条证据。`
- **回复（结论句）**：R6.1 的结论仍是 **BLOCKED** —— 没有读到 DSH 内置 ChatGPT WebView 的真实 DOM，不能确认 `data-turn-key` 是否存在、用户与助手是否共享同一 `turnKey`、跨轮是否唯一、节点重挂载后是否稳定；历史 V5 记录不足以替代当前验证。最缺的证据是**对专用测试会话做两次真实 DOM 扫描**并留下 `turnKey` 存在性/关联/稳定性记录。
- **证据**：`elapsedMs≈6359`

### 20:36 R6 第 2 轮：下一步最小验证

- **发出**：`如果 data-turn-key 可用，下一步最小验证步骤是什么？只列 3 步，每步一句。`
- **回复（3 步）**：
  1. 在专用 ChatGPT 测试会话里发一条测试消息，记录 `requestId`、`turnKey`、`assistantMessageId`；
  2. 通过只读观察入口确认新助手回复与该 `turnKey` 唯一关联，并成功读取 `data-final-response`；
  3. 再发第二条测试消息，验证不同轮次正确区分、结果不串线且无重复发送。
- **证据**：`elapsedMs≈7080`

### 20:36 R6 第 3 轮：压成验收标准

- **发出**：`把你刚才那 3 步压成一句可执行的验收标准。`
- **回复**：`在专用测试会话连续完成两次真实发送，验证每条消息均通过 requestId 唯一关联正确 turnKey、assistantMessageId 和完整回复，轮次不串线、无重复发送。`
- **证据**：`elapsedMs≈4948`

### 20:38 只读 DOM 扫描 ×2（R6.2 的证据落盘）

- **发出**：`[[scan]]`（两次，间隔约 40 秒，同一会话）
- **结果（两次一致）**：`turns=4, userCount=4, assistantCount=4, finalCount=4`，`pickedComposer=ProseMirror`，URL/标题稳定。
- **意义**：页面的用户轮与助手回复是一一对应的，且两次扫描结果一致 → 关联与稳定性这两条至少有了可复核的计数证据。
- **缺口**：scan 输出目前只有计数，没有把 `turnKey` 列表吐出来；`turnKey` 只在每条 job 的 `meta` 里。R6.3 要把 `turnKey`/`assistantMessageId` 并入 scan 输出，才算满足上面的验收标准。
- **原始数据**：`plugins-src/dsh-chatgpt-panel-r7/probe/pilot/bridge-scan.json`（不在本仓库）

### 20:43 重启后自检（b153 首次上线）

- **背景**：b153（1.5.2）加了独立心跳与卡死自愈，重启 DSH 后第一次真机验证。
- **心跳**：`client.lastSeenAt` 两次取值 `2026-12-11T12:43:31.941Z` → `2026-12-11T12:43:36.940Z`（4 秒后仍在变），`code=b153`，`webviews=1`，宿主 `pid=26208`。
- **发出**：`[[force]] 桥接自检：请只回复「面板桥接 OK」这五个字，不要别的。`
- **回复**：`面板桥接 OK`，`meta.elapsedMs=4731`，`turnKey=428d1e61-244e-4dbb-9908-494ebb2ff921`。
- **意义**：b153 的两处新机制（`/ping` 心跳、总预算兜底）没有破坏原有往返；端口 `49237`。

### 页面侧上下文（二手，来自 20:35 的草稿与扫描，未经本仓库复核）

- 仓库 `ooxx2333/dsh-chatgpt-panel`，分支 `prototype/v5.2g366-t71r51-host-route-turnkey`，基线 SHA `d3b02ff75c348bd8e37e11dc7812b5b2f3a439c8`，当时版本 `0.7.1`；
- R6 计划：跳过 R5.2.1，直接做“真实 WebView DOM 只读探测”，确认 `data-turn-key` 的存在与可用性；
- R6.1 报告给出的三条“读不到 DOM”的硬证据：没有 CDP 入口（进程命令行无 `--remote-debugging-port`）、唯一的 DOM 通道会写状态、以及当时没有可用的只读注入路径。

## 规律与结论（给下一次用）

1. **发中文必须走 UTF-8 字节**：`Invoke-RestMethod` 会把中文按 ASCII 发成问号；用 `curl.exe --data-binary @file`（文件 UTF-8 无 BOM）。
2. **`[[force]]` 是草稿闸的钥匙**：输入框里残留同文时它会识别成“已输入”只补提交；残留不同文时它会覆盖并记录 `draftReplaced`。
3. **桥接是单槽**：同一时刻只允许一个任务，忙时返回 `409 BUSY`；验证脚本串行发，别并行。
4. **结果永远以 `jobs.ndjson` 的 `event` 序列为准**：`ask → claim → done` 缺一环就是没走完；卡死时先看有没有 `stalled`（b153 起宿主会自动判）。

## 2026-12-11 21:33 R7.1 会话上下文管理（b155 / 1.5.4 验收）

- **做了什么**：跑 `tools/r7.1-test.ps1` 验四件事——顺序两轮 turnKey 不重复、账本 lastTurnKey 跟到最后一轮；单会话栅栏；requestId 幂等重放；`conversations.json` 落盘。
- **三个坑**：① 原项目会话 `6b1ad9b7-e570-83ec-8229-082f53debb03` 已满，submit 报 `SEND_NOT_OBSERVED`，残留草稿把后两个任务带成 `DRAFT_PRESENT`；② 脚本用固定 requestId，而宿主的幂等记忆在进程内，重跑直接取回上一轮 failed 任务 → 已改成每轮带时间戳；③ `LIMIT_DETECT` 扫整页 `body.innerText`，把评审请求自己的措辞当成续接信号，两次误报 `CONTEXT_LIMIT`（其中一次 GPT 已答完，结果被丢弃）。
- **验收结果**：换新会话 `6b1bfa1f-ca00-83ee-9956-0ca9dff8cfd6` 后 13 项全 True，**PASS**。turnKey：A `041abf76-a9dd-4357-a532-9ac75d49ff82`、B `3eaa4784-88bf-4063-973e-4f8a2a30c674`；栅栏 `409 BUSY` + `409 CONVERSATION_BUSY`（带 activeConversationId / requestedConversationId）；幂等重放 `duplicate=true`、asks 10→10；账本 `%USERPROFILE%\.dsh\chatgpt-panel\bridge\conversations.json` 含本轮 lastTurnKey / lastAssistantCount。
- **GPT 结论**：R7.1 可以收口（PASS）；未发现已证实的串会话/幂等漏洞，但“进程重启后的幂等”和“异常退出/并发重试”仍是验证盲区；R7.2 顺序 = 冻结状态集合/合法转换/终态 → 原子状态转换与失败分类 → 超时/取消/重试/恢复 → 故障注入+并发+持久化验收。
- **证据**：`docs/r7.1/report.md`、`docs/r7.1/summary.json`、`docs/r7.1/gpt-review.txt`（评审会话 `6b1bfba3-9968-83ee-9ce2-e89f1ba215f2`）。


## 2026-12-11 22:06 「启动」按钮（1.5.5 / b156）

- 需求：在面板上做一个「启动」，一键把当前工作打包发给项目会话的 GPT，拿回指导，并把这轮协作落到仓库里。
- 实现：宿主新增 `/plugins/dsh-chatgpt-panel/collab`：GET `?action=brief` 生成交接包（仓库/分支/HEAD/未提交改动/最近 5 次提交/待办），GET `?action=latest` 读最近一轮指导，POST 记录到 `docs/collab/<时间戳>.md`；客户端在 ChatGPT 卡片里加「协同启动」块：启动 → brief → bridge/ask → 轮询 jobs → 显示指导。
- 已验证：`collab?action=brief` 返回 200 与完整交接包（repo/branch/HEAD/dirty/conversationId 正确，UTF-8 正常）；`tools/collab-run.ps1` 走同一条链路。
- 未通过：真实发送。ChatGPT 侧栏页面当前发不出消息——正文停在输入框、send 按钮不出现；强制重发与重新导航均失败（REPLY_TIMEOUT / COMPOSER_TIMEOUT），说明是页面/桥接的发送闸问题，不是交接包数据问题。

## 2026-12-12 00:30 b156 收口 + b160 多窗口绑定 + R7.2.1 状态机

- b166（1.5.15）：任务归属改按本次请求的 \code\ 判，旧窗口不再借全局 code 混进来；空 \pages\ 的窗口仍可领任务（认领后自己导航）。
- b156 验收 28/28 PASS（b164/b165 客户端，真实一轮 17–18s / 908–940 字）；阻塞项 SEND 截断与残留草稿已修。
- b160 多窗口绑定回归 11/11（\	ools/b160-bind.ps1\）：发起窗口优先、孤儿任务 15s 接管、旧 bundle 拒绝、无目标会话窗口拒绝、重复轮询不重发。
- 「COM 超时」= webview 不走进程环境代理导致的 chrome-error；b165 \ensureSystemProxy\ 修复，证据见 \docs/b156/report.md\。
- 新增 \docs/b160/diff-review.md\（b161–b166 逐文件审查）、\docs/r7.2/state-machine.md\（R7.2.1 设计稿）。

## 2026-12-12 00:38 b160 claimPolicy 收口（1.5.15 / b166）

- 按 GPT 意见补最后一块：`owner=null` 不再等于 `owner=any`。`/ask` 新增 `claimPolicy`：`window-bound`（只认发起窗口，面板「启动」用）、`headless`（外部脚本，任意在线窗口可领）；无 `clientId` 且不声明 → `400 CLAIM_POLICY_REQUIRED`。
- `/job` 只下发策略合法任务，接管记录 `takenOverFrom`；`/jobs` 回传 `claimPolicy/owner/takenOverFrom` 供审计。
- 工具脚本统一显式声明（`b156-accept`/`r7.1`/`r6.3`/`collab-run` 用 headless，`b160-bind` 按 owner 自动选）。
- 回归：`b160-bind` 16/16（新增 s5 拒绝未声明、s6 headless 任意窗口可领、s7 window-bound 落库）；`b156-accept` 在干净工作区 28/28 PASS（真实一轮 1546 字，落盘/取消/幂等全过）。
- 提交 `47252a3`；b160 由此可以冻结，下一步按 GPT 顺序进 R7.2.2 故障注入。
## 2026-12-12 01:00 R7.2.2 故障注入（11/11）

- 新增 `tools/r7.2-fault.ps1`：f1 认领后崩溃 / f2 SEND_OUTCOME_UNKNOWN 不重发 / f3 DONE 前崩溃幂等，11 项全过。
- `bridge-host.js` 加 `finishStaleClaims()` 与 `withSweep()`：任何 bridge 请求先结算过期认领，丢认领判 `CLAIM_LOST` 并释放桥。
- 说明见 `docs/r7.2/fault-injection.md`，原始结果 `docs/r7.2/fault-results.json`。
- 版本 1.5.17（仅 host 侧改动，client 仍 b166）。
## 2026-12-12 01:05 R7.2.3 最小状态机

- `bridge-host.js` 引入 `TRANSITIONS` + `setState()`：queued/claimed 才能流转，done/failed/canceled 为终态；非法迁移记 `state-refused`。
- `/done` 对未认领任务返回 400 `INVALID_TRANSITION`，不再静默改状态、不再写 reply。
- `tools/r7.2-transitions.ps1`：7/7（未认领 /done 被拒、终态幂等、终态不可再认领、取消后不复活）。
- 回归：`r7.2-fault` 11/11、`b156-accept` 28/28（干净树）。
## 2026-12-12 01:08 R7.2.4 恢复路径：上下文上限自动续接（真机 PASS）

- **根因**：满窗口横幅按钮文案是「新聊天 / 开启新聊天」，客户端续接正则只认「继续/接续/新对话/新会话」，点不到按钮，任务以 `CONTEXT_LIMIT` 失败。
- **修法**（`client.js` b168–b170）：正则补词；`runJob` 在「发送未被观察到」时先等 1.5s 补一次快照（横幅常晚半拍），发现 `contextLimit` 就点续接 → 等 URL 换到新会话 → 重新落输入框发送；发送后路径同样保留续接，上限 2 次。
- **真机验证**：任务 `ask-95e20b77-a4e7-42bf-9bb3-ed6cae31dfd4` 对满窗口会话 `6b1bfcf5…` 发送 → `done`，`reply=OK`，`rollovers=1`，自动落到新会话 `6b1c2ca3…`。证据见 `docs/r7.2/rollover-ok.md`。
- **附带修复**：窗口最小化时 Electron 把页面计时器节流到约 1 次/分钟，45s 的失联阈值会把正常任务误判 `CLIENT_STALLED`；b169 起 `/ping` 上报 `hidden`、`/state.client.hidden` 可见、阈值放宽到 90s。
- **协作会话搬迁**：`6b1bfcf5…` 已满，b156 验收先 26/28（`SEND_NOT_OBSERVED`），换到续接产生的新会话后又 24/28（`CONTEXT_LIMIT`，继承摘要仍太满）；最终新建干净会话 `6b1c2d76-bd68-83ee-a157-673de50f7f39`（`ask-a49b4134…` → `done` `OK`），`DEFAULTS.collabConversationId` 已指向它。
- **协议层回归**：`r7.2-transitions` 7/7、`r7.2-fault` 11/11（b170 复跑）。
- 提交 `03f1238`、`550f604`、`701437c`（1.5.18–1.5.20），已推 main。
- **待办**：面板页当前只有 b156–b167 的旧 bundle 在轮询（窗口最小化，新页面没加载 b170），b156 28/28 与 b160 16/16 需用户把面板标签重开一次再复跑。

## 2026-12-12 01:13 R7.2.5 回归收口（b156 28/28、b160 16/16）

- `tools/b156-accept.ps1`：加「面板在线」预检（等隐藏页面最多 80s 投票），本轮 `28/28 PASS`：真实一轮 1288 字 / 57.5s（`ask-3c5dc38a…`，会话 `6b1c2d76…`，落盘 `docs/collab/20261212-011220.md`），取消/幂等/工作区全部通过。
- `tools/b160-bind.ps1`：`16/16 PASS`（s1 窗口独占、s2 超时接管、s3 旧 bundle 拒绝、s4 会话错位拒绝、s5 未声明策略拒绝、s6 headless、s7 window-bound 落库）。
- 桥接门禁改成「接受 ≥b169 的 bundle」：面板页没重载到 b170 时 b169 仍可跑，旧页面继续被拒。
- 协议层：`r7.2-transitions` 7/7、`r7.2-fault` 11/11。版本 1.5.21，提交 `5d6d521`、`a0582c3`。

## 2026-12-12 01:16 R7.2 收口（GPT 评审 APPROVED）

- 把 R7.2.1–2.5 的证据汇总发给 GPT（会话 `6b1c2d76…`，任务 `ask-bd08b505…`，回复 2073 字），结论：**R7.2 可以正式收口，不再追加功能**。
- 决策记录：D-R72-01/02 收口并冻结；D-R73-01/02/03 归 R7.3（宿主持久化与崩溃恢复、插件报事实宿主定状态）。原文 `docs/r7.2/gpt-review.txt`，摘要 `docs/r7.2/closure.md`。
- 收口时明确三个已知边界：浏览器进程整体崩溃、发送与落盘之间的原子性（保持 UNKNOWN 不重发）、长时间隐藏/休眠误判。
- R7.3 验收范围（GPT 给的 7 个宿主崩溃场景）已写入 `docs/r7.2/closure.md`，动手前需要你点头。

## 2026-12-12 10:55 R7.3 宿主持久化与崩溃恢复（最小原型）

- 任务表落盘 `jobs-state.json`（tmp→rename 原子写，最近 200 条 + byRequest 幂等索引），每次状态迁移与响应结束落盘。
- 启动恢复：queued 保持、claimed → failed/HOST_RESTART_UNKNOWN（不重发）、终态保留；`executionId = taskId#n` + attempts 记录。
- 新增 `claimPolicy=refuse`（只排队不派发，测试占位）。
- 脚本 `tools/r7.3-recovery.ps1` 三阶段，**14/14 PASS**；证据 `docs/r7.3/recovery-results.json`。
- 设计 `docs/r7.3/architecture.md`、故障模型 `docs/r7.3/failure-model.md`、报告 `docs/r7.3/report.md`、路线 `docs/COLLAB-NEXT.md`。
- 版本 1.5.24；下一步：送 GPT 复核后写 R7 收口报告。

## 2026-12-12 10:55–11:05 R7.3 复盘与 R7 总报告

- GPT 复核（回复 3702 字，`docs/r7.3/gpt-review.txt`）结论：**R7.3 可过最小原型验收，不建议宣布完整收口**；缺 P0「真实进程强杀」与 P0「发送成功但落盘前崩溃（F9）」；要求 R7 总报告区分「已验证/有条件通过/未验证/不支持」。
- 据此补了两处代码：损坏的 `jobs-state.json` 现在备份成 `.corrupt-<ts>` 并记 `jobs-state-corrupt`（不再静默当空队列）；`byRequest` 索引随 200 条保留策略一起裁掉悬空指针；写入改 `openSync→writeSync→fsyncSync→rename`。
- 实测第五阶段：写 17 字节坏 JSON → 重载 → `/state` 正常、备份生成、事件落日志 → 还原后正常（`docs/r7.3/corruption-results.md`）；另做一次 refuse+cancel 触发落盘，文件合法、无 `.tmp` 残留。
- 新增 `docs/r7.3/f9-design.md`（F9-A/B/C 设计，真实接收端 + 强杀，未执行）与 `docs/r7/final-acceptance-report.md`（六段式：总览/职责/状态机/矩阵/边界/结论）。
- 页面上还遇到一次「草稿损坏」：某对话被 `[object Object]` 草稿卡住，ChatGPT 拒绝打开。加 `[[reset]]` 兜底命令（点「清空草稿」再 reload），b171 / 1.5.25。

## 2026-12-13 12:00–12:20 R8 多会话并行：从 client 租约改到 webview 租约

- 背景：R8.1 的 `busy: client` 在多侧边栏场景下过粗——一个页面文档里可以同时有多个 webview，全被当成一个 client 串起来。
- b178：`/job?view=<webContentsId>`，宿主按 view 去重（`busy: view`），渲染端每个空闲 webview 各领一个 turn（`MAX_LOCAL_TURNS=2`）。
- 真机并行 PASS：同一窗口两个 webview、两个会话（`6b1e1acb` / `6b1e1c3d`），相隔 4 ms 开始、窗口重叠、回复各自 marker 正确。
- 同会话真机：第二条排队（position 2），第一条结束后 1.3 s 才开跑，无交错。
- R8.3：桥接卡片显示「并行 n/2」；b179 误读 `inFlight` 数组 → b180 改读 `active`。
- 事故：`Set-Content -Encoding UTF8` 给 `client.js` 加 BOM（并再次吞掉首字节）→ 侧边栏消失；已加 `tools/check-bundle.js` 在发布前校验 `window.__ModuleLoader__.load({` 首行 + BUILD，并约定本仓库写文件不用 PowerShell。
- 提交：`4561236`(b178)、`8fc2766`(b179)、`05f08ca`(b180)；证据 `docs/r8/parallel-results.json`、`docs/r8/report.md` §3.4/§7。
- 剩余：真机「跑到一半关一个侧边栏」未取证（代码路径已有 kill-client/stale-client 模拟）。

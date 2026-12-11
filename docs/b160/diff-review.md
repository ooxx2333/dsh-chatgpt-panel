# b161–b166 改动审查（GPT 要求：逐文件目的 / 影响范围 / 证据）

范围：`97561d3`（b160，1.5.9）→ `5459bdd`（b166，1.5.15）。只列改动过的生产文件与脚本；纯文档/证据提交不重复列。

## 1. bridge-host.js（宿主侧路由 + 任务归属）

| 提交 | 目的 | 影响范围 | 证据 |
| --- | --- | --- | --- |
| `97561d3` b160 | `/ask` 记 `owner=clientId`；`/job` 只有 owner 或 owner 15s 无心跳才交给别人 | 多窗口：发起窗口优先领自己的任务；窗口被关/卡死时任务 15s 后被接管，不会永久 queued | `tools/b160-bind.ps1` s1（别的窗口 409 式拿不到）、s2（16s 后接管） |
| `3706cdc` b158 → `98bea03` b159 | `REQUIRED_CLIENT_CODE` + `pages` 匹配：只把任务交给开着目标会话的窗口；旧 bundle 不领 | 打开着的旧窗口不再抢任务后空等 5 分钟；新窗口接管 | b156 验收 `client-code-b160`、`webviews-open`；`docs/b156/evidence/bridge-state-before.json` |
| `acb94a0` b165 | `ensureSystemProxy()`：`/ask` 前把 Windows 系统代理指向 `127.0.0.1:7891` 并 `InternetSetOption` 刷新，60s 缓存 | **有系统副作用**：会把用户 HKCU 代理改成 7891。只在值不同才写；`/ask` 响应回 `proxy` 字段（`applied`/`already`/`skipped`）便于审计 | `jobs.ndjson` 的 `ensure-proxy` 记录；`docs/collab/20261211-235423.md` 那轮代理后首跑通 |
| `05d6d7f`→`5459bdd` b166 | stale 门改用**本次请求**的 `code`（原来用全局 `lastClientCode`，旧窗口会借别人的 code 混进来）；空 `pages` 的窗口仍可领任务（认领后自己导航） | 旧窗口彻底拿不到任务；一个 ChatGPT 标签都没开的面板仍能接活 | `tools/b160-bind.ps1` s3（b150 被拒、b165 领取）；11/11 PASS |

残余风险：`ensureSystemProxy` 会覆盖用户自设的系统代理；若用户用别的代理端口（如 Clash 7890），启动一次就被改成 7891。当前按“面板必须能连 ChatGPT”取舍，未做“用完恢复”。

## 2. client.js（渲染器：发消息 / 选标签 / 启动按钮）

| 提交 | 目的 | 影响范围 | 证据 |
| --- | --- | --- | --- |
| `bcec078` b158 | 长文本不再依赖 `execCommand('insertText')` 静默截断：插入后比对正文，截断则用 paste 事件重试；发送后要求输入框清空，否则报 `SEND_NOT_OBSERVED`；正文长度进 meta | 真实一轮不再出现“文字塞进输入框但没发出去、干等 5 分钟”；失败快速返回 | 首轮 26/28 的 `composerTextLength=601 < 664`、`sendButton=false`；修复后 28/28 |
| `e05ab12`/`b162` | `pickWebview` 加可见性过滤 + `job.url` 前缀匹配 + `matched` 字段；失败 meta 带 `guestError/lastFail/webviews` | 多 webview 时不再随机打到一个错误页；排障能直接看到 -118 之类错误 | b164 那轮 `lastFail={"code":-118,"desc":"ERR_CONNECTION_TIMED_OUT"}` |
| `b163`/`b164` | 页面落在 `chrome-error://`/`about:blank` 时先 `reload()`，仍死则 `openConsole(url)` 开新标签，并监听 `did-fail-load` | 网络恢复后不用用户手动救面板；错误页有明确终态 `PAGE_LOAD_FAILED` | 同上 |
| `acb94a0` b165 | `startCollab` 正文前加 `[[force]]`，覆盖上次失败留下的草稿 | **有破坏性**：会顶掉用户在输入框里手写的内容。只在点「启动」时发生；`meta.draftReplaced` 记录被替换的原文长度与内容 | 实测替换了 21:58 的 728 字残留交接包；`draftReplaced.beforeLength=25`（另一轮） |

残余风险：`SEND_OUTCOME_UNKNOWN`（点了发送但观察不到新消息）按 GPT 规则**不自动重试**，交给人判断；`[[force]]` 顶草稿不可撤销。

## 3. package.json

仅版本号跟着 b158→b166 递增（1.5.7→1.5.15），无依赖变化。

## 4. tools/

| 文件 | 目的 |
| --- | --- |
| `tools/b156-accept.ps1` | 28 项端到端验收：桥接在线、交接包完整、真实一轮、落盘、cancel、幂等重放、工作区干净。真实轮次与「启动」一致（`[[force]]`，`c88fc9f`）；落盘比对用 `EndsWith`（`26239a1`）。当前 28/28 |
| `tools/b160-bind.ps1` | 16 项多窗口绑定回归：发起窗口优先、孤儿任务 15s 接管、旧 bundle 拒绝、无目标会话窗口拒绝、重复轮询不重发、`owner=null` 必须显式 `claimPolicy`（s5 拒绝 400、s6 headless 任意窗口可领、s7 window-bound 策略落库）。当前 16/16 |
| `tools/ask.ps1` | 手工发一轮用；`-Force` 覆盖草稿，默认不清 |

## 结论

- b160 的多窗口绑定：由 owner + 15s 心跳 + per-request code 三重约束，回归 16/16。
- b156 的收口阻塞项（长文截断、残留草稿、真实一轮）已修，验收 28/28。
- 两个已知副作用需要用户知情：系统代理被改成 7891；`[[force]]` 顶掉草稿。

## 追加（2026-12-12 00:30）：claimPolicy 显式策略

按 GPT 评审意见补的最后一处：「`owner=null` 不能被解释成 `owner=any`」。

- `/ask` 新增 `claimPolicy`：
  - `window-bound`：只认发起窗口（`clientId` + 15s 孤儿接管），面板「启动」走这条；
  - `headless`：外部脚本任务，任意在线窗口可领；
  - 不声明且无 `clientId` → `400 CLAIM_POLICY_REQUIRED`；未知值 → `400 CLAIM_POLICY_UNKNOWN`。
- `/job` 只下发策略合法的任务；接管会记 `takenOverFrom`，`/jobs` 返回 `claimPolicy`/`owner`/`takenOverFrom` 供审计。
- 工具脚本（`ask.ps1`、`b156-accept.ps1`、`r7.1-test.ps1`、`r6.3-test.ps1`、`collab-run.ps1`）统一显式传 `claimPolicy='headless'`；`b160-bind.ps1` 按 owner 自动选。
- 回归：`b160-bind.ps1` 16/16；`b156-accept.ps1` 复跑见 `docs/b156/report.md`。
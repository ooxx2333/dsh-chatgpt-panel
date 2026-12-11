# b156「启动」按钮端到端验收报告

- 验收对象：面板「启动」按钮 = 交接包(`GET /collab?action=brief`) → GPT 一轮(`/bridge/ask`) → 落盘(`POST /collab`) → 面板展示指导。
- 验收脚本：`tools/b156-accept.ps1`（28 项检查，脚本自带真实一轮，不是 mock）。
- 最终结果：**28/28 PASS**（`5ed4559` 提交的证据；b166/1.5.15）。
- 复跑命令：`powershell -NoProfile -ExecutionPolicy Bypass -File tools\b156-accept.ps1 -Base http://127.0.0.1:59830`

## 验收矩阵

| # | 检查 | 结果 |
| --- | --- | --- |
| 1 | 工作区基线干净 | PASS |
| 2 | 在线客户端是新 bundle（`^b1(6\|7)`） | PASS（b164/b165） |
| 3 | webview 数 ≥1 | PASS（4） |
| 4 | 桥空闲（active=0） | PASS |
| 5–12 | 交接包：repo/branch/HEAD/最近提交/dirty 标志/正文>200 字/无 token 形字符串 | PASS |
| 13 | `/ask` 受理 | PASS |
| 14 | 真实一轮 done（非 failed） | PASS（17.2s / 18.5s） |
| 15 | 回复 >200 字 | PASS（908/940 字） |
| 16 | 记录带 conversationId | PASS |
| 17–21 | 落盘：文件存在、三段标题、交接包正文保留、GPT 段完整（EndsWith 比对） | PASS |
| 22–25 | cancel：受理、applied、释放桥、幂等 | PASS |
| 26–27 | 幂等重放：duplicate=true、不新增 job | PASS |
| 28 | 工作区只多出 docs 证据 | PASS |

## 曾经的 2 项阻塞（已修）

1. **SEND 截断**：`execCommand('insertText')` 把 664 字交接包截成 601 字，`sendButton=false`，任务干等 300s。
   修法（`bcec078` b158）：插入后比对正文，不等则 paste 重试；发送后必须观察到输入框清空，否则立即 `SEND_NOT_OBSERVED`。
2. **残留草稿**：上一轮失败把 728 字交接包留在输入框，新任务直接 `DRAFT_PRESENT`。
   修法（`acb94a0` b165）：启动正文加 `[[force]]`，`meta.draftReplaced` 留痕。

## 「COM 超时」单列证据（GPT 要求）

现象：b164 那一轮 `COMPOSER_TIMEOUT elapsed=46059 chars=0`，`snapshot.url = chrome-error://chromewebdata/`，`composerPresent=false`。

根因链：
- `curl` 直连 chatgpt.com → 200；`curl -x 127.0.0.1:7891` → 200（curl 读 `HTTP_PROXY`）。
- Windows `ProxyEnable=0`；Electron `<webview>` 不读进程环境变量、只走系统代理 → 直连被墙 → 错误页。
- `lastFail={"code":-118,"desc":"ERR_CONNECTION_TIMED_OUT"}` 是同一根因的旁证。

修复：`ensureSystemProxy()`（b165）在 `/ask` 前把系统代理指到 7891 并刷新 Chromium；`/ask` 返回值带 `proxy.applied`。修复后同一脚本的真实一轮 17–18s 完成，`composerPresent=true`。

残留：`ensureSystemProxy` 会覆盖用户自设代理；未做自动恢复。

## 证据清单

- `docs/b156/evidence/results.txt` / `results.json`：28 项逐条结果。
- `docs/b156/evidence/brief.json`、`job-round.json`、`job-cancel.json`、`bridge-state-before.json`：原始响应。
- `docs/collab/20261212-002601.md`：本轮真实交接记录（GPT 段完整）。
- `docs/b160/diff-review.md`：b161–b166 逐文件改动审查。

## 复跑（2026-12-12 00:36，1.5.15 / b166 + claimPolicy）

干净工作区复跑 28/28 PASS：真实一轮 1546 字、`record-reply-whole` 通过、cancel/幂等通过、工作区复核通过。工具脚本自此显式带 `claimPolicy='headless'`，判定逻辑未变。

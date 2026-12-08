# V3/V4 现场验证结果（2026-12-08 23:45 CST）

探针：`probe/`（`@local/dsh-chatgpt-bridge-probe` 0.3.0，只读）
环境：DSH 桌面版，profile=desktop，GUI `http://127.0.0.1:60315`；侧栏开着 2 个 ChatGPT 标签页
证据落盘：`%USERPROFILE%\.dsh\chatgpt-bridge-probe\events.ndjson`（本轮最新写入 2026-12-08T15:45:44Z）与 `result.json`

> 本文只转录脱敏后的关键字段；完整 URL、消息 ID 与逐条事件只在本机 `events.ndjson` 里，不入库。
> 本阶段对 ChatGPT 页面只做 `executeJavaScript` 读取，没有任何点击、输入、发送、导航或新会话动作。

## 0. 结论

- **V3 通过**：URL、标题、会话 ID、加载状态、登录状态、Cloudflare 状态、是否正在生成回答都能读到，且每项都写明检测依据（下表）。
- **V4 通过（带边界）**：最后一条已完成的 assistant 消息能完整读成 Markdown；消息唯一标识取页面实际提供的 `data-chatgpt-selection-message-id`；完成态取 `data-final-response`。结构核对保留代码围栏及语言、表格、标题、加粗、列表，逐行差异为 0。
- **Tab Resolver 通过（只验证识别，不实现切换）**：`single → ok`、`two → AMBIGUOUS_TAB`、`none → TARGET_NOT_FOUND`、`not-ready → not-ready`、`destroyed → TARGET_DISCONNECTED`、`live（两页并存）→ AMBIGUOUS_TAB`，不默认取第一个 WebView。
- 本阶段限定的"不授权"动作全部未做：自动发送、点发送按钮、建新会话、导航、改页面内容、改 DSH 核心/asar、完整 Bridge 插件开发。

## 1. 每个字段的检测依据

| 字段 | 依据（页面实测） |
| --- | --- |
| 当前 URL | `webview` 元素 `src` / `webview.getURL()`，另与 `executeJavaScript('location.href')` 交叉核对 |
| 页面标题 | `executeJavaScript('document.title')` |
| 会话 ID | 从 URL 路径中取 `/c/<uuid>` 或 `/g/<gpt-id>/c/<uuid>` 的最后一段；路径不含 `/c/` 时为 `null`（不猜） |
| 加载状态 | `document.readyState`（`complete` / `interactive` / `loading`） |
| 登录状态 | `composer-present(n)` 为主依据：页面内 `#prompt-textarea`、`[contenteditable="true"][role="textbox"]`、`[data-testid="composer"]` 等输入要素是否可见；`login-button-absent(n)` 为辅助依据（`Log in` / `登录` / `注册` / `Get started` 按钮不存在）。两者同时成立才判 `loggedIn:true` |
| Cloudflare 状态 | 页面存在 `#challenge-form` / `.cf-browser-verification` / `[data-testid="cf-challenge"]` 或标题含"请稍候/Just a moment" → `cf:{}` 记录命中项；未命中为 `null`。**不把"页面能打开"当成"已过 CF"** |
| 是否生成中 | 三重依据：①存在 stop 按钮（`[data-testid="stop-button"]`、`button[aria-label*="Stop"]`）；②存在 streaming 标记（`[data-message-streaming]`、`.result-streaming`）；③所有 assistant 消息均带 `data-final-response`。任一命中"生成中"，则 `generating:true` |

## 2. V3 实测（两页同帧）

标签页 A（普通会话，`https://chatgpt.com/c/<redacted>`，标题「规划DSH对话插件」）：
```json
{ "url": "https://chatgpt.com/c/<redacted>", "title": "规划DSH对话插件",
  "conversationId": "<redacted>", "readyState": "complete",
  "loggedIn": true, "loggedInBasis": "composer-present(n) && login-button-absent(n)",
  "cf": null, "generating": false,
  "generatingBasis": "no-stop-button && no-streaming-marker && all-assistant-final",
  "composerCount": 2, "assistantCount": 2, "finalAssistantCount": 2 }
```

标签页 B（自定义 GPT 会话，`https://chatgpt.com/g/g-p-<id>-momobit/c/<redacted>`，标题「生成像素兔娘头像 (14)」）：
```json
{ "url": "https://chatgpt.com/g/g-p-<id>-momobit/c/<redacted>", "title": "生成像素兔娘头像 (14)",
  "conversationId": "<redacted>", "readyState": "complete",
  "loggedIn": true, "loggedInBasis": "composer-present(n) && login-button-absent(n)",
  "cf": null, "generating": false,
  "generatingBasis": "no-stop-button && no-streaming-marker && all-assistant-final",
  "composerCount": 4, "assistantCount": 4, "finalAssistantCount": 4 }
```

说明：`composerCount` 是页面内匹配到的输入要素数量（同页可能有隐藏副本），判断登录只要求 ≥1 且可见；自定义 GPT 页（`/g/...`）的标题、会话 ID 提取与普通页一致。

## 3. V4 实测：最后一条已完成 assistant 回复

| 标签页 | messageId（前缀） | final | 正文长度 | Markdown 长度 | 代码块数 | 页面可见行 | 缺失行 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| A | `716d8bb1` | true | 3175 | 3575 | 2 | 135 | 0 |
| B | `96fbca86` | true | 6386 | 7416 | 1 | 194 | 0 |

读取时间 2026-12-08T15:45:44Z；`messageId` 来自 `data-chatgpt-selection-message-id`，两页取值不同，证明读到的是各自"最后一条"而不是同一份缓存。

结构核对（A 页，对页面实际显示内容比对）：
- 代码围栏带语言标识：` ```javascript `（页面代码块头部显示 "JavaScript"），围栏内正文不再混入头部标签；
- 表格：`| 状态 | 含义 |` + `| --- | --- |` 分隔行；
- 标题：`##` / `###`；
- 加粗：`**...**`；列表：`- ` 与 `1. `（有序列表前缀由 innerText 的 `1.` 归一）。

完整性算法（不靠"看起来差不多"）：
1. `markdown` 过 `plainFromMarkdown`（去围栏行、表格分隔行、标题/列表/引用标记、`[t](u)`→`t`、`**`/`__`/反引号/`|`），再压掉所有空白得到 `markdownCompact`；
2. 页面 `innerText` 逐行取 trim 后长度 ≥8 的行（去 `1.`/`•` 前缀），逐行检查是否出现在 `markdownCompact` 里；
3. 缺失行数 = 上述检查失败的行数；本轮两页均为 0。

已知边界（如实记录，不猜测）：
- B 页 `codeBlockCount=1`，但对应的是画布/artifact 卡片里的非文本代码容器，页面没有可读 `<pre>` 正文，因此 Markdown 里不生成围栏；
- 该页面的"代码块"语义依赖页面 DOM（`[data-code-block]` 容器 + 头部语言标签文本），不是标准 Markdown 语法；若页面改版，探针会以 `V4 ok:false` + `reason` 报错，而不是静默降级；
- 内联代码样式、脚注等非块级结构未纳入逐行比对口径（会被压空，但不影响"缺失行=0"的结论）。

## 4. 不把历史误当新回复

- `pickCompletedAssistant` 只取"最后一条 assistant"；该条必须是最终态（`data-final-response` 存在、且无 stop/streaming 标记）。
- 若最后一条正在生成：返回 `NOT_COMPLETE`（不返回上一条历史），V4 报 `ok:false`。
- 实测：A 页最后一条 `final:true` 且 messageId `716d8bb1…`，与页面当前展示的最后一条一致；B 页 `96fbca86…` 同理。
- 空回复（最终态但正文为空）与"读取失败"分别映射为 `EMPTY_REPLY` 与 `reason`，互不冒充。

## 5. Tab Resolver 识别矩阵（只读，不切换）

探针内置 8 个用例，结果写入 `phase:"R"` 事件（2026-12-08T15:39:46Z，两页并存时执行）：

| 用例 | 期望 | 实测 |
| --- | --- | --- |
| `single`（只注入一个 A 页 webview） | `TARGET_FOUND` | `ok`，`name: 4580541d-…`，`connected:true` |
| `two`（A + B 同时存在） | `AMBIGUOUS_TAB`，两个候选都列出 | `ambiguous`，candidates = [A, B] |
| `none`（没有 chatgpt.com webview） | `TARGET_NOT_FOUND` | `none` |
| `non-chatgpt-only`（只有别的站点） | `TARGET_NOT_FOUND` | `none` |
| `not-ready`（`readyState` 非 complete） | `TARGET_UNAVAILABLE`/not-ready | `not-ready` |
| `destroyed`（目标 webview 已销毁） | `TARGET_DISCONNECTED` | `disconnected` |
| `live`（当前真实环境，两页并存，非强制会话） | `AMBIGUOUS_TAB` | `ambiguous` |
| 普通会话 vs 自定义 GPT 同时存在（`two` 的实际形态） | 两个都作为候选、不默认取第一个 | 两个候选都列出，`selected:null` |

设计约束（已写进代码，不在本阶段实现切换）：
- 只按 `https://chatgpt.com/...` 与 `data-sidebar-browser-frame="webview"` 识别；
- 多候选一律 `AMBIGUOUS_TAB`，不允许"取第一个"；
- 目标被销毁时给 `TARGET_DISCONNECTED`，不自动换目标。

## 6. 不确定项 / 风险

- 生成中读取存在竞态：本轮两条消息都是完成态，未在"正在生成"时强制读取（按授权本阶段不做主动触发发送）。
- 页面 A/B 实验分叉：不同账号可能见到不同 DOM；探针的选择器是"多兜底"，失效时报错不猜。
- `executeJavaScript` 的注入脚本若含模板字符串转义错误，会以 `extract-failed` 报出；本轮已修过一次同类问题（见 7.2），并加了单测防回归。

## 7. 复现与测试

### 7.1 复现
```text
1) plugin_manager install_bundle 指向 probe/（link 到 profile）
2) 客户端 bundle immediately:true，无需刷新页面；探针在侧栏有 chatgpt.com webview 时约 1.5s 后自动运行
3) 结果读 %USERPROFILE%\.dsh\chatgpt-bridge-probe\events.ndjson（逐条）与 result.json（汇总）
```

### 7.2 本轮修过的两个真问题（记录原因，避免复现）
- **围栏混入页头**：早先代码块正文取容器 `innerText`，把代码块头部标签 "JavaScript" 也写进了围栏；改为取 `pre code`/`pre` 的 innerText，语言从头部文本启发得到。
- **注入脚本语法错误**：模板字符串里写 `split('\n')` 会被求值成真实换行，导致页面侧 SyntaxError（`Script failed to execute`）；改为 `split('\\n')`，并新增单测：把 `client.js` 里每个 `executeJavaScript(\`...\`)` 模板字面量求值后交给 `vm.Script` 解析，防止同类回归。

### 7.3 单测
`node --test test/core.test.mjs`：26 条全过（含 `plainFromMarkdown`、`normalizeForCompare`、`pickCompletedAssistant`、注入脚本可解析性）。

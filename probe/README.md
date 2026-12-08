# ChatGPT Bridge 只读探针（V1–V4 + Tab Resolver）

用于在不写功能代码的前提下，验证插件方案依赖的四个现场事实：

| 阶段 | 问题 |
|---|---|
| V1 | 客户端插件能否在运行中的渲染进程里拿到侧栏 `<webview>`？（V1/V2 已过） |
| V2 | 能否对目标 webview 执行 `executeJavaScript`？（已过：`1+1=2`） |
| V3 | 能否读出页面状态：URL / 标题 / 会话 ID / 加载 / 登录 / CF / 生成中？ |
| V4 | 能否把"最后一条已完成的 assistant 回复"完整读成 Markdown？ |
| R | 多 webview 时能否正确识别目标（不允许默认取第一个）？ |

## 它做什么

- 客户端半截（`client.js`）：页面加载后 2s 开始，用 `webview[data-sidebar-browser-frame]` 查找侧栏 webview，最多等 90s。
  - **V3**：对每个 `https://chatgpt.com/...` webview 注入一段只读脚本，采集 URL、标题、会话 ID、`readyState`、登录要素、CF 特征、stop/streaming/final 三依据，每一字段都带 `*Basis` 说明。
  - **V4**：取最后一条 `[data-chatgpt-assistant-response]`，要求 `data-final-response` 存在；取 `data-chatgpt-selection-message-id` 作唯一标识；把正文同时转成 Markdown（标题/列表/表格/代码围栏/加粗/链接）与纯文本，并与页面 `innerText` 逐行做差异核对（缺失行数 + 抽样）。
  - **R**：内置 8 个识别用例（single / two / none / non-chatgpt-only / not-ready / destroyed / live / 普通+自定义 GPT 并存），输出 `TARGET_FOUND` / `AMBIGUOUS_TAB` / `TARGET_NOT_FOUND` / `TARGET_DISCONNECTED`。
- Host 半截（`index.js`）：只开一个本地路由 `POST /plugins/dsh-chatgpt-bridge-probe/report`，把结果写到 `$DSH_HOME/chatgpt-bridge-probe/result.json` 与 `events.ndjson`。

## 它不做什么

- 不点击、不输入、不发送、不导航、不建新会话、不读"用户消息当回复"、不改页面内容。
- 不修改 DSH 核心、不改 `app.asar`、不碰现有 ChatGPT 会话的输入状态。
- 不实现 Tab 自动切换，只验证识别逻辑。

## 通过标准

| 阶段 | 通过 |
|---|---|
| `client-loaded` | 有上报，说明客户端 bundle 被真实加载（`immediately:true`，无需刷新） |
| V1 | `ok:true` 且 `target` 非空 |
| V2 | `ok:true` 且 `value === 2` |
| V3 | `loggedIn/readyState/cf/generating` 各字段均有依据，且能区分普通会话与自定义 GPT 会话 |
| V4 | `messageId` 非空、`final:true`、`compare.missingLines === 0`、围栏带语言、表格/标题/加粗/列表保留 |
| R | 8 个用例结果与期望一致，`two`/`live` 返回 `AMBIGUOUS_TAB` 且列出两个候选 |

现场结果与原始证据见 [`docs/probe/V3V4-RESULT.md`](../docs/probe/V3V4-RESULT.md)（V1/V2 见 `docs/probe/V1V2-RESULT.md`）。

## 证据位置

```powershell
Get-Content "$env:USERPROFILE\.dsh\chatgpt-bridge-probe\result.json"
Get-Content "$env:USERPROFILE\.dsh\chatgpt-bridge-probe\events.ndjson" -Tail 20
```

## 测试

```powershell
node --test test/core.test.mjs
```

26 条单测：纯函数（`markdownOf`、`plainFromMarkdown`、`normalizeForCompare`、`pickCompletedAssistant`、`resolveTab` 等）+ 一条防护：把 `client.js` 中每个 `executeJavaScript(\`...\`)` 模板字面量求值后交给 `vm.Script` 解析，防止注入脚本出现语法错误（本轮修过 `split('\n')` 被模板字符串吞成真实换行的问题）。

## 卸载

```powershell
# 插件管理里移除 @local/dsh-chatgpt-bridge-probe 后重启 DSH；
# 该包不写任何 DSH 设置，唯一产物是上面两个证据文件。
```

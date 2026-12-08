# ChatGPT Bridge 技术调查报告（第一阶段，只读）

- 调查对象：DeepSeek Harness 桌面版 0.2.2-rc.5（内置 DSH 44.7.0），profile = desktop
- 调查日期：2026-12-08
- 范围：只读；未修改任何插件、DSH 核心或生产代码，未部署任何新插件
- 本文件是唯一交付物（docs-only）

---

## 一、结论摘要

1. **DSH 的 Host 插件跑在一个 Node 模式的子进程里**，不是 Electron 主进程。它拿不到 `electron`、`webContents`、`session`、`debugger`，因此**不能**直接操作右侧侧栏里的 ChatGPT 页面。证据见第五节。
2. 侧栏浏览器是 Electron `<webview>`，由**客户端（渲染进程）**创建并挂到主文档的 light DOM 里；主窗口 `webviewTag` 是开着的。**客户端插件与它同进程同文档**，能拿到 `<webview>` 元素并调 `executeJavaScript()`。这是"复用当前页面、不起第二个浏览器"的唯一不魔改路径。证据见第六节。
3. 主进程**没有任何远程调试端口**，也没有 `commandLine.appendSwitch`；想从外部 CDP 接管，只能在启动 DSH 时自己加 `--remote-debugging-port`（对外暴露整个应用，不建议作为产品方案）。
4. 结论：**方案 A（复用侧栏）可行**，形态是"Host 插件出工具 + 客户端半截做页面操作 + 两者用同源 HTTP 长轮询桥接"。完全不需要改 `app.asar`。
5. 方案 B（OpenAI API）真实、干净、快，但它**不是**"当前 ChatGPT 网页会话"：没有网页侧的临时聊天、会员模型、自定义 GPT、网页插件与历史上下文共享。两者不能互相伪装，详见第八节对比。

一句话：**A 能做，但要接受"客户端半截 + 页面 DOM 自动化"两个代价；B 更省事，但语义不同。**

---

## 二、现场与环境

| 项 | 值 | 来源 |
|---|---|---|
| 桌面壳 | `@deepseek-ai/dsh-desktop` 0.2.2-rc.5 | `resources/app.asar` 内 `package.json` |
| DSH 核心 | 44.7.0 | 现有 `docs/DETAIL.md` 记录 |
| 主进程 | pid 15648，`DeepSeek Harness.exe`（无 `--type`） | `Get-CimInstance Win32_Process` |
| Host 子进程 | pid 16204，`DeepSeek Harness.exe --expose-internals …\dsh-desktop-host\lib\index.js …` | 同上（父进程 = 15648） |
| 渲染进程 | 15988 / 7180 / 16764 / 7888，均 `--type=renderer --user-data-dir=…\@deepseek-ai/dsh-desktop` | 同上 |
| 应用页面 | `dsh-app://app/…` | `lib/main.js:20356`、`:20798` |
| Host Web 服务 | `127.0.0.1:60315`（owner = pid 16204） | `Get-NetTCPConnection` |
| 侧栏浏览器分区 | `persist:dsh-sidebar-browser-df282126` | `lib/main.js:18109`（本项目 asar 补丁） |
| 现有插件 | `dsh-chatgpt-panel`、`dsh-proxy-router`、`dsh-webai-view`、`dsh-open-market`、`dsh-kimi-*`、`dsh-whale-widget`、`dsh-webcode-bridge`（已卸载） | `~\.dsh\profiles\desktop` |

---

## 三、DSH 插件系统：两半一 Bundle

### 3.1 Bundle 形态

- 一个包只要 `package.json` 里有 `dsh.bundle.patch` 就是 bundle；`cordis.patch.yml` 用 `insert: [{ id, name, config }]` 把插件插进 Loader 树（`references/host-plugin.md:3-27`）。
- 安装走 `plugin_manager install_bundle`，安装后包被 link 进 `~\.dsh\profiles\desktop\node_modules`（本仓库的 `安装说明.md` 与 `DETAIL.md` 均已踩过）。

### 3.2 Host 半截

```js
export function apply(ctx, config) {}          // host-plugin.md:62
export const inject = ['tools']                 // 需要工具时
```
- 资源（路由、定时器、监听）一律在 `apply` 内用 `ctx.effect` / `ctx.on` 注册并返回清理函数（`host-plugin.md:65`）。
- 注册 HTTP 路由（本项目已用）：
  ```js
  ctx.inject(['webServer'], (webCtx) => {
    const dispose = webCtx.webServer.register({ kind: 'exact', path: ROUTE, async handler(req, res) {…} })
  })
  ```
  证据：`index.js:740-794`。
- **运行位置**：见第五节——Host 是 Node 子进程。

### 3.3 Client 半截

- 产物是浏览器模块，由 `window.__ModuleLoader__.load({ id, factory(require) })` 注册（`client.js:1-4`）。
- `package.json` 里声明：
  ```json
  "dsh": { "client": { "platform": "web", "immediately": true, "inject": ["@deepseek-ai/dsh-client-locale", …] } }
  ```
  （本仓库 `package.json:23-35`）
- `immediately: true` 表示模块启动即加载，不依赖用户点开某个 slot。
- Client 半截可用 `ctx.slots`、`ctx.locale`、`ctx.get(service)`、`ctx.effect`；对 Host 的调用靠**同源 HTTP**（`fetch('/plugins/<bundle-id>/…')`，`client.js:302`），因为 `dsh-app://app/` 会把非静态请求转发给 Host（`lib/main.js:20798-20805`）。

### 3.4 生命周期

- 安装新 bundle 可经 HMR 直接激活；**替换已安装包的同名代码需要重启**才能换掉旧模块代际（`host-plugin.md:75`）。
- Client 半截随页面刷新重新加载。

---

## 四、侧栏浏览器到底是怎么实现的

### 4.1 结构

- 主窗口 `webPreferences.webviewTag = primary`（`lib/main.js:20281`）——只有主窗口允许 `<webview>`。
- 侧栏 Browser tab 的 DOM 适配层：
  ```ts
  createElement(reservation) {
    const element = document.createElement('webview')
    element.dataset.sidebarBrowserFrame = 'webview'
    element.setAttribute('partition', reservation.partition)
    …
  }
  present(element) { this.host.append(element) }
  ```
  证据：`src/client/electron/ElectronWebviewPresentation.ts:52-73`。**元素直接 append 到主文档里的容器**（light DOM，无 shadow root）。
- 分区由主进程 `acquire()` 分配并写死为 `persist:dsh-sidebar-browser-…`（`lib/main.js:18105-18113`，本项目补丁后全机一份），所以登录态跨对话、跨重启保留。

### 4.2 安全边界（guest 的 webPreferences）

`lib/main.js:18162-18176`：
```
nodeIntegration: false, nodeIntegrationInWorker: false, nodeIntegrationInSubFrames: false,
contextIsolation: true, sandbox: true, webviewTag: false, devTools: !app.isPackaged
```
即打包版里 guest **没有 Node、没有 DevTools 面板**，但它是真正的顶层页面（`X-Frame-Options` 不生效）。

### 4.3 生命周期（对自动化很关键）

- 关闭/卸载 Browser tab → `ElectronWebViewImpl.detach()` → `dropGuest()` → 主进程 `release(lease)` → `guest.close()`（`ElectronWebViewImpl.ts:65-70`、`:112-120`；`lib/main.js:18129-18143`）。**页面和正在生成的回复一起没了。**
- 主窗口 reload / 导航 → `releaseAll()`（`lib/main.js:18234-18238`）。**所有侧栏页面一起销毁。**
- 侧栏只是隐藏（未卸载 DOM）时不会 detach（`ElectronWebViewImpl.ts:52` 注释：*A physical mount may recreate a lost guest; ordinary Sidebar hiding never calls this*）。
- 结论：自动化期间必须保证 ChatGPT tab 处于挂载状态；桥要能检测"页面没了"并提示用户重新打开。

### 4.4 没有 CDP

- `lib/main.js` 中 `remote-debugging` 0 命中，`debugger` 0 命中；Host 子进程命令行只有 `--expose-internals`。
- 想从外部接管只能重启应用并自带 `--remote-debugging-port=9222`，这会把整个应用的渲染进程暴露给本机任意进程，且插件无法自行控制启动参数。**不推荐**。

---

## 五、为什么 Host 插件够不到页面（决定性证据）

`lib/main.js` 启动 Host 的代码：

```js
const entry = join(this.runtimeDir, "node_modules", "@deepseek-ai", "dsh-desktop-host", "lib", "index.js")
const child = spawn(this.node, ["--expose-internals", entry, …], {
  env: desktopNodeEnvironment(this.node, void 0, this.environment),   // 内含 ELECTRON_RUN_AS_NODE: "1"
  stdio: ["ignore", "pipe", "pipe", "ipc"],
})
```
`lib/main.js:11784-11802`；`desktopNodeEnvironment` 在 `:11550-11559` 显式设置 `ELECTRON_RUN_AS_NODE: "1"`。

- 这解释了进程树：pid 16204 没有 `--type`、没有 `--user-data-dir`，子进程只有 Node 进程（billion-context、mihomo、subprocess runner），**没有任何 renderer/GPU 子进程**。
- 因此 Host 插件里 `import { webContents } from 'electron'` 会在运行时 `MODULE_NOT_FOUND`；`session`、`BrowserWindow`、`debugger` 同样不可用。
- 反证：本项目 Host 半截的 PAC 服务（`127.0.0.1:17891`）owner 正是 pid 16204——Host 插件确实跑在这个 Node 子进程里，且能用 `node:http`、`node:child_process`、`node:fs`（`index.js:19-24`）。

**推论**：任何"Host 插件直接驱动侧栏页面"的设计都不成立；能驱动页面的只有渲染进程里的客户端半截。

---

## 六、客户端半截能拿到的页面能力

### 6.1 元素可达

- 元素由客户端自己创建并 append 到主文档（4.1），因此 `document.querySelector('webview[data-sidebar-browser-frame="webview"]')` 可达；`getURL()/getTitle()` 可用来挑出 `https://chatgpt.com/…` 那一个。
- 多个 Browser tab 时：按 `getURL()` 前缀匹配；同一时刻只允许一个 ChatGPT tab 参与桥接（否则报 `AMBIGUOUS_TAB`）。

### 6.2 执行 JS

- `<webview>` 的 `executeJavaScript(code)` 是 **embedder API**，不需要 guest 的 Node 或 DevTools；guest 的 `sandbox: true` / `contextIsolation: true` 不影响它。
- 它在页面**主世界**执行（不是 isolated world），所以既能读 DOM，也能在页面加载后 hook `window.fetch` 抓 `/backend-api/conversation` 的 SSE 流。
- 页面 CSP 不拦 `executeJavaScript`（等同 DevTools 注入）。

### 6.3 可做的页面操作

| 需求 | 做法 | 备注 |
|---|---|---|
| 写输入框 | `focus()` + `document.execCommand('insertText', false, chunk)` 分块写；或派发 `InputEvent` | ProseMirror 对直接改 `textContent` 不认 |
| 回读校验 | `textContent` 与原文比对 | 复用 webcode 的 `composerEchoVerdict` 语义 |
| 发送 | 合成 `KeyboardEvent('keydown', {key:'Enter'})`；有发送按钮时 `el.click()` | 现网未输入时没有发送按钮 |
| 读回复 | `[data-message-author-role="assistant"]` 取最后一条；先记旧节点再取新节点 | 避免把历史回复当本轮 |
| 判流式中 | `[data-testid="stop-button"]` 存在，或发送按钮处于停止态 | **待第二阶段现场复核** |
| 判完成 | 停止按钮消失 + 文本 N 毫秒不增长；或 fetch hook 收到完成帧 | 两条路可互为校验 |
| 精确流式解析 | hook `fetch` 攒 `/backend-api/conversation` 分片，页面内解码或回传客户端解码 | 复用 `ChatGptDecoder` |

### 6.4 不能做的

- 不能读 guest 的 cookie（那是主进程 session 的东西），也不应该读。
- 不能在 tab 未挂载时操作页面（4.3）。
- 不能可靠地跨页面导航后继续抓流（导航会重置 hook，需重新注入）。

---

## 七、ChatGPT 页面结构（当前已知）

### 7.1 输入框

- 实测（2026-11-25，`chatgpt.com` 已登录、新版 UI）：
  - 唯一可编辑元素：`div.ProseMirror[contenteditable="true"][role="textbox"][aria-label="询问 ChatGPT"]`
  - 页面里**没有** `#prompt-textarea`，`textarea` 计数为 0
- 现有 webcode 声明已按此修正：`input: 'div.ProseMirror[contenteditable="true"], div[contenteditable="true"][role="textbox"], #prompt-textarea, textarea[data-id], textarea'`（`lib/providers.js:358`）。

### 7.2 消息

- webcode 驱动默认助手选择器为 `[data-message-author-role="assistant"]`（`lib/browser-driver.js:286`），ChatGPT 恰好落在其中，但**未给 ChatGPT 单独声明 `answerSelector`**（`:315`）。
- 用户消息一般是 `[data-message-author-role="user"]`；每轮容器是 `article[data-testid^="conversation-turn"]`。
- **以上两条（user / article）本阶段未能现场取证**，列为第二阶段第一项实测。

### 7.3 状态

- ChatGPT 的流式完成信号在 webcode 里是从 SSE 帧里读的（`ChatGptDecoder`，见 9.1），不是 DOM。
- DOM 侧只有"停止按钮/发送按钮"这类弱信号；**没有** `data-is-streaming` 之类的稳定标记（待复核）。

---

## 八、方案 A 与方案 B

### 方案 A：复用侧栏当前会话

```
DSH Agent ──tool──► Host 插件（Node 子进程）
                      │  命令队列 / 长轮询（同源 HTTP）
                      ▼
                 客户端半截（渲染进程）
                      │  webview.executeJavaScript
                      ▼
                 <webview> chatgpt.com（已登录、当前会话）
```

- **能拿到**：当前账号、当前对话、会员模型、网页侧一切上下文。
- **要接受**：页面 DOM 自动化（会随 ChatGPT 改版坏）、tab 必须挂着、不能并行多轮、需要人机冲突处理。
- **不需要**：改 `app.asar`、第二个浏览器、API key。

### 方案 B：OpenAI API

- 真实、稳、可并发、可流式；代价是另一套账号/计费/模型可见性，**不是**用户在网页里看到的那个会话，也没有网页会员权益与自定义 GPT。

### 对比

| 维度 | A 复用侧栏 | B OpenAI API |
|---|---|---|
| 身份 | 当前网页登录态 | API key / 平台账号 |
| 上下文 | 当前对话原样 | 由调用方拼 messages |
| 会员模型 | 有 | 取决于 API 套餐 |
| 稳定性 | 依赖 ChatGPT DOM | 协议稳定 |
| 并发 | 单页面串行 | 天然并发 |
| 延迟 | 慢（几十秒级） | 快 |
| 失效模式 | 改版 / Cloudflare / 登录过期 | 限流 / 计费 |
| 与"当前会话"一致 | **是** | **否** |

**不要把 B 包装成 A**：两者在报告、UI 文案、错误码里必须分开命名（`chatgpt_web` / `openai_api`）。

---

## 九、可复用的 webcode-bridge 模块

参考实现：`~\.dsh\profiles\desktop\…` 已卸载的 `dsh-webcode-bridge@0.22.3`（现存副本在被测工作区 `gptprobe\plugin`）。它是"自建 Playwright 浏览器"的完整实现，**浏览器层不能复用**，但纯逻辑层可以。

### 9.1 直接复用（零/低风险）

| 模块 | 位置 | 说明 |
|---|---|---|
| `SseDecoder` / `ChatGptDecoder` | `lib/decoder.js:32-56`、`:433-510` | 纯字符串→对象，零 DOM；认 JSON-patch、结构帧、`message_stream_complete`、`finished_successfully` |
| 解码器注册表 | `lib/decoder.js:1150-1162` | `new Function` 页内装配，可原样搬 |
| `captureInit(paths)` | `lib/browser-driver.js:107-240` | 生成页内 fetch/XHR hook 脚本；改注入方式即可 |
| `composerEchoVerdict` | `lib/browser-driver.js:525-539` | 纯字符串比对（exact / newline-normalized / echo-unavailable / mismatch） |
| `readComposer` / `writeFieldNative` / `writeFieldChunked` | `:2961`、`:2876`、`:2900` | 函数体可搬，外壳从 `locator.evaluate` 换成 `executeJavaScript` |
| `metrics.js` 收束判据 | `lib/metrics.js:144-164`、`:202-214` | `shouldSettleWip` / `shouldSettleStalledThinking`，纯函数 |
| `idle-window.js` | 整文件 | 看门狗窗口 |
| `error-codes.js` | `:96`、`:196`、`:231` | 码表与重试策略；建议保留码名便于对照旧日志 |
| `providers.js` 的 CHATGPT 声明 | `:351-369` | 选择器/完成路径，补 `answerSelector` / `stopButton` / `sendButton` |

### 9.2 必须重写

| 能力 | 原因 | 替代 |
|---|---|---|
| `launch*` / `ensure` / `installPage` / profile | 新插件不拥有浏览器进程 | 发现/校验已存在的 `<webview>` |
| `exposeBinding` + `addInitScript` | Playwright 专属 | `executeJavaScript` 注入 hook，页面内 `window.__dshCapture` 缓冲，客户端轮询取走 |
| `locator.click/fill`、`keyboard` | Playwright 专属 | 页面内 DOM 操作 |
| `bringToFront` | 会抢用户焦点 | 不抢；必要时 `showInactive()`（本方案根本不需要） |
| CDP 段 | Playwright CDP session | 本方案不需要 |
| `browser-runtime.js` | 只为下载 Chromium | 丢弃 |
| 多账号 / cookie 导入 | 自建浏览器专用 | 丢弃（登录态在 sidewebview 分区里） |

### 9.3 一个坑（务必带走）

`ChatGptDecoder` **不产出 `rate_limited`**：限流在网页上表现为弹窗，不在 SSE 里带 hint（`lib/decoder.js:73-83` 只被别的解码器调用）。新插件必须自己加"限流弹窗"检测。

---

## 十、插件目录设计

按用户要求合并进本仓库（`dsh-chatgpt-panel`），新增一个子包而不是改现有面板：

```
dsh-chatgpt-panel/
  bridge/
    package.json          # @local/dsh-chatgpt-bridge，含 dsh.bundle.patch + dsh.client
    cordis.patch.yml      # insert: [{ id: chatgpt-bridge, name: '@local/dsh-chatgpt-bridge' }]
    index.js              # Host：工具 + 路由 + 队列 + 锁 + 落盘
    client.js             # 渲染进程：发现 webview、执行 DOM/JS、上报状态
    core/
      decoder.js          # SseDecoder + ChatGptDecoder（纯）
      selectors.js        # 页面选择器与判据
      session.js          # 会话槽、单飞锁、人机让渡状态机
      errors.js           # 错误码
    test/
      decoder.test.mjs
      session.test.mjs
      selectors.test.mjs
    docs/
      DESIGN.md           # 第二阶段实现时补
```

- 安装后是两个独立 bundle 行（`chatgpt-panel` 与 `chatgpt-bridge`），互不依赖；面板的"打开 ChatGPT"按钮仍由 `chatgpt-panel` 提供。
- 好处：Bridge 可单独卸载；`chatgpt-panel` 的代理/PAC 逻辑零回归。

### 10.1 Host 侧接口（工具）

| 工具 | 入参 | 行为 |
|---|---|---|
| `chatgpt_web_status` | – | 页面是否可达、登录态、当前 URL、是否正在生成、上次错误 |
| `chatgpt_web_send` | `text`, `timeoutMs?` | 单飞发送并等待收束，返回 `{ text, thinking?, images?, conversationUrl, messageId }` |
| `chatgpt_web_read` | `since?` | 读最后一条（或自 `since` 之后的）助手回复，不发送 |
| `chatgpt_web_interrupt` | – | 点停止按钮并收束为 partial |
| `chatgpt_web_new_chat` | – | 新建对话（导航 `/`）并清会话槽 |

错误码（沿用 webcode 风格）：
`NO_WEBVIEW` / `TAB_NOT_MOUNTED` / `AMBIGUOUS_TAB` / `NEED_LOGIN` / `CAPTCHA_REQUIRED` / `BRIDGE_DISCONNECTED` / `SEND_NOT_CONFIRMED` / `PROMPT_TRUNCATED` / `STREAM_TIMEOUT` / `HUMAN_DRAFT_PRESENT` / `HUMAN_NAVIGATED` / `RATE_LIMITED`。

### 10.2 客户端 ↔ Host 协议

同源 HTTP，两条：

- `GET  /plugins/dsh-chatgpt-bridge/events?after=<seq>&wait=25000`
  长轮询取命令；无命令 25s 返回空，客户端立刻重连。
- `POST /plugins/dsh-chatgpt-bridge/report`
  客户端上报：`{ kind: 'state' | 'result' | 'log', … }`，带 `commandId`。

数据流（一次发送）：

```
tool call → host 入队 cmd{send,text} → 长轮询把 cmd 交给 client
  → client: 前置检查（tab/登录/是否在生成/输入框是否有人写） 
  → 写输入框 → 回读 → Enter → 等 user 气泡 → 等 assistant 节点增长
  → 流式：每 250ms 上报 {state:'streaming', text, stopped:false}
  → 收束：上报 {state:'done', text, messageId}
host 解析后 resolve 工具 Promise（失败则 reject 结构化错误）
```

### 10.3 并发与锁

- **Host 单飞锁**：同一时刻只允许一个 `send`；其余排队（上限 1，直接返回 `BRIDGE_BUSY` 更安全）。
- **人机让渡**（webcode 完全没做的部分，本方案必须补）：
  1. 发送前：输入框 `textContent` 非空 → `HUMAN_DRAFT_PRESENT`，不覆盖。
  2. 发送前：当前 URL 与会话槽不符 → `HUMAN_NAVIGATED`，不清空、不跳转。
  3. 生成中：检测到最后一条 user 消息不是我们发的 → 判"人插话了"，停止采集并返回 partial + 提示。
  4. 任何时刻：用户手动点停止 → 按 partial 收束（不报错）。
- **会话槽**：`{ dshSessionId → conversationUrl, lastMessageId }` 落 `$DSH_HOME\chatgpt-bridge\state.json`；页面导航后以实际 URL 为准更新，不强行拉回。

### 10.4 错误与降级

| 场景 | 行为 |
|---|---|
| 页面不在 | `NO_WEBVIEW`，提示"在左侧 Browser 标签打开 chatgpt.com" |
| Cloudflare 人机验证 | `CAPTCHA_REQUIRED`，提示用户手动过（自动化无能为力，也不该硬闯） |
| 登录过期 | `NEED_LOGIN`，指向面板的"打开 ChatGPT" |
| 发送未确认 | 回读输入框 + 气泡计数，12s 内未确认 → `SEND_NOT_CONFIRMED` |
| 输入被截断 | `PROMPT_TRUNCATED`，按 webcode 的方式压缩重试一次 |
| 60s 无首字 | `STREAM_TIMEOUT`（可配） |
| tab 被关/主窗刷新 | 客户端心跳消失 → Host 立刻 `BRIDGE_DISCONNECTED`，不空等 |

### 10.5 持久化选型

- 会话槽、限流时间戳、协议版本写 `$DSH_HOME\chatgpt-bridge\state.json`（Host 侧 `node:fs`，与 `chatgpt-panel` 同风格）。
- **不落盘**：页面内容、cookie、用户草稿。

### 10.6 安全边界

- 桥只在 `127.0.0.1` 的 Host Web 服务上开路由，且依赖 DSH 自身的同源鉴权（`dsh-app://app` 转发时带 Host cookie）。
- 注入脚本只在 `chatgpt.com` 主世界运行，不改页面全局命名（用 `__dshBridge` 单命名空间，卸载时删除）。
- 不读取、不导出 guest cookie；不把页面 HTML 全量回传（只回传消息节点文本）。
- 工具入参长度上限（例如 100k 字符）与返回值上限（例如 200k 字符），防止把整页塞进模型上下文。

---

## 十一、自动化测试方案

### 11.1 单元（无浏览器）

- `core/decoder.js`：喂录制的 SSE 片段（JSON-patch / 结构帧 / 完成帧 / 截断），断言 text/thinking/images 与 `complete/partial`。
- `core/session.js`：锁与人机让渡状态机的表驱动测试（草稿、导航、插话、停止）。
- `core/selectors.js`：给定 HTML 片段断言命中的节点。

### 11.2 集成（假页面）

- 用 `jsdom` 造一个最小 ChatGPT 骨架（composer + user/assistant 节点 + 停止按钮），把 `client.js` 的 DOM 操作函数挂在假 `webview.executeJavaScript` 上跑一遍"写→发→收"。验证的是状态机而不是真站点。

### 11.3 端到端（人工，必做）

1. 打开侧栏 ChatGPT（已登录），调 `chatgpt_web_send("你好")` → 收到回复。
2. 连发两轮 → 第二次复用同一 URL、上下文连续。
3. 输入框先手写半句 → 应返回 `HUMAN_DRAFT_PRESENT`，且草稿不丢。
4. 生成中点停止 → partial 收束，不报错。
5. 关掉 Browser tab 再发 → `BRIDGE_DISCONNECTED`。
6. 把系统时间/网络切断 → `STREAM_TIMEOUT`。

---

## 十二、主要技术风险

| # | 风险 | 影响 | 缓解 |
|---|---|---|---|
| 1 | **客户端能否稳定拿到 `<webview>` 元素**（本阶段只有代码级证据，未现场跑过） | 方案 A 的根 | 第二阶段第一件事：用最小客户端插件 `console.log(document.querySelectorAll('webview'))` 验证；失败则退到方案 A2（asar 补丁暴露 eval） |
| 2 | tab 卸载即销毁页面 | 长回复中途丢失 | 桥检测心跳；提示用户别切走；必要时自动重开并重发（仅在未开始流式时） |
| 3 | ChatGPT 改版 | 选择器失效 | 选择器集中 + 运行时自检 + 明确错误码，不静默失败 |
| 4 | Cloudflare 挑战 | 完全不可用 | `CAPTCHA_REQUIRED` + 人工介入；不做绕过 |
| 5 | 主世界 fetch hook 与页面竞争 | 流抓不全 | 以 DOM 收束为主、SSE 为辅；hook 失败不影响主流程 |
| 6 | 工具超时 | 长回复被截断 | 工具超时 ≥ 300s，内部 60s 无首字即失败 |
| 7 | 人机并发操作 | 消息错乱 | 10.3 的让渡状态机 |
| 8 | 多 tab 歧义 | 发错窗口 | 只认一个 chatgpt tab，其余报 `AMBIGUOUS_TAB` |

---

## 十三、验证证据（可复现）

1. **Host 是 Node 子进程**：`lib/main.js:11784-11802` 的 `spawn(..., { env: desktopNodeEnvironment(...) })` + `:11550-11559` 的 `ELECTRON_RUN_AS_NODE: "1"`；进程树 `16204 → 18276/12708/13196`，无 renderer/GPU。
2. **Host 插件在 16204 内**：`Get-NetTCPConnection -State Listen` 显示 `17891`（chatgpt-panel PAC）owner = 16204。
3. **主窗口允许 webview**：`lib/main.js:20281` `webviewTag: primary`。
4. **webview 挂进主文档**：`ElectronWebviewPresentation.ts:52-61`（`document.createElement('webview')`）与 `:68-73`（`this.host.append(element)`）。
5. **guest 安全参数**：`lib/main.js:18162-18176`。
6. **tab 卸载即销毁**：`ElectronWebViewImpl.ts:65-70`、`:112-120`；`lib/main.js:18129-18143`。
7. **主窗口 reload 全清**：`lib/main.js:18234-18238`。
8. **无 CDP**：`lib/main.js` 全文 `remote-debugging` 0 命中、`debugger` 0 命中。
9. **客户端与 Host 同源**：`lib/main.js:20798-20805`（`dsh-app://app` 非静态请求转发 Host）。
10. **Host 路由注册方式**：本项目 `index.js:740-794`。
11. **输入框选择器**：2026-11-25 现场 CDP 探针（`.ProseMirror[contenteditable="true"][role="textbox"]`；无 `#prompt-textarea`、无 `textarea`）+ `providers.js:352-368`。

---

## 十四、第二阶段开工前必须实测的五件事

1. 客户端插件里 `document.querySelectorAll('webview')` 能否拿到元素、能否 `executeJavaScript` 往返（最小验证脚本，5 分钟）。
2. `webview.executeJavaScript` 在 `sandbox:true` guest 里执行 ProseMirror 写入是否生效（`execCommand` vs `InputEvent`）。
3. ChatGPT 当前 DOM 的用户/助手节点选择器与"停止按钮"标识（现场复核 7.2/7.3）。
4. 工具调用的实际超时上限（决定长回复策略）。
5. tab 隐藏（未卸载）与卸载的边界：切到别的左侧面板时 `<webview>` 是否被 detach。

---

## 十五、未决问题

- 工具执行时 DSH 是否允许 300s 级别（需查 `ctx.tools.register` 的 timeout 语义）。
- 是否要把 `chatgpt_web_send` 做成流式工具输出（首字即返回），还是等收束一次性返回。
- 一个 DSH 会话是否允许绑多个 ChatGPT 会话槽（当前默认一个）。
- 是否需要在面板里加"桥接开关"，避免用户不想被自动化时仍被占用。

---

## 十六、交付说明

- 分支：`docs/chatgpt-bridge-technical-investigation`
- 基线：`7b0af244a2fddedb73073976c7cc9b22196e45db`（main）
- 本阶段改动：仅本文件（docs-only）
- 未修改：`chatgpt-panel` 运行代码、`dsh-proxy-router`、DSH 核心、任何生产代码
- 未部署：任何新插件
- 下一步：等审查确认"是否接受客户端半截 + DOM 自动化"这一前提，再进入实现阶段

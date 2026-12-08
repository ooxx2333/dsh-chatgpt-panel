# 附录 1：三项补充旁证（docs-only addendum）

- 追加日期：2026-12-08
- 关系：本文件是 `CHATGPT-BRIDGE-INVESTIGATION.md` 的**补充旁证**，不重写、不修改原报告，也不改变原报告的任何结论。
- 性质：以下三条均为**新增旁证**（代码级证据），使原报告中"方案 A 可行"的判断更硬，但**不改变方案 A 的选择**。
- 未改动：任何插件代码、DSH 核心、生产代码；未部署、未启动插件实现。

---

## 旁证 1：宿主 preload 自己就在按选择器定位侧栏 `<webview>`

- 源码：`D:\DeepseekHarness\resources\app.asar\lib\preload-app.cjs:2028`
- 证据形态：宿主自身的 preload 脚本用 `webview[data-sidebar-browser-frame]` 选择器定位侧栏浏览器元素。
- 技术含义：
  - 这不只是"客户端 `ElectronWebviewPresentation` 自己 `createElement('webview')` 再 append"这一条构建侧推理；宿主侧代码也按同一选择器在**渲染进程 DOM** 中查找该节点，说明该元素在客户端插件运行环境中**确实存在且可被 `querySelectorAll` 命中**。
  - 由此，原报告 §十三 证据 4 从"代码级推断"升级为"构建侧 + 消费侧两条独立证据"。
  - 仍属代码级证据：**尚未**在运行中的渲染进程里现场执行 `document.querySelectorAll('webview')` 并确认返回非空——见文末"唯一未现场验证事项"。

---

## 旁证 2：插件不能自建 webview，也不能更换 partition；tab 关闭即销毁、无 keep-alive

- 源码：
  - `D:\DeepseekHarness\resources\app.asar.unpacked\lib\main.js:18153-18179`（`will-attach-webview` 与 `did-attach-webview` 段）
  - `D:\DeepseekHarness\resources\app.asar.unpacked\lib\main.js:18109`（强制 partition 常量 `persist:dsh-sidebar-browser-df282126`）
- 证据形态：
  - `will-attach-webview` 强制 `partition` 为该固定值，并把 `src` 约束为 `about:blank#<lease>` 形态；
  - `did-attach-webview` 之后的销毁路径表明 tab 关闭 / 元素被移除即 `destroyed`，没有保活机制。
- 技术含义：
  - 桥接方案**不能**自行创建侧栏 webview、**不能**换分区、**不能**让页面在 tab 关闭后存活；
  - 原报告 §10.4「tab 被关/主窗刷新 → `BRIDGE_DISCONNECTED`」与 §12 风险 2「tab 卸载即销毁」由此坐实，第二阶段**不需要再验证这一条**；
  - 也意味着"自动化期间页面必须挂在侧栏"是硬约束，桥只能用错误码提示用户重新打开，不能自愈。

---

## 旁证 3：Host 子进程内没有任何 Chromium 调试通道（CDP 不可达）

- 源码：
  - `D:\DeepseekHarness\resources\app.asar.unpacked\lib\main.js:11784-11802`（Host 以 `ELECTRON_RUN_AS_NODE` 子进程启动）
  - Host 侧运行时：`@deepseek-ai\dsh-desktop-host\lib\index.js:519` 只使用 `ctx.webServer` / `ctx.connection.browserPeer`，不引用 `webContents` / `BrowserWindow`
  - 全仓检索：无 `webContents.debugger`、无 `commandLine.appendSwitch`、无 `remote-debugging`
  - 唯一暴露的调试口是 `DSH_DESKTOP_HOST_INSPECT_PORT`（Node `--inspect`），不是 Chromium
- 技术含义：
  - Host 插件只能扮演"决策 / AI 侧"，真实点击与读取必须由客户端半截在渲染进程执行；
  - 不重启应用、不改核心代码时，**CDP 完全不可达**；Node `--inspect` 只能调试 Host 自己的 JS，不能驱动页面。

---

## 唯一尚未现场验证的事项

**客户端插件能否在运行中的渲染进程里实际拿到当前 `<webview>` DOM 元素，并成功调用 `executeJavaScript` 完成一次往返。**

- 现状：旁证 1 已证明元素存在于渲染进程 DOM 的代码路径上，但未在运行实例中实测。
- 验证方式（第二阶段第一件事，约 5 分钟）：最小客户端插件里执行
  ```js
  const el = document.querySelector('webview[data-sidebar-browser-frame]')
  const ret = el ? await el.executeJavaScript('1+1') : null
  ```
  预期 `ret === 2`。
- 失败退路：若拿不到或不可执行，则退回"asar 补丁暴露受控 eval"路径（本仓库已有补丁基建），而不是改 DSH 核心。

---

## 结论（未变）

- 三条旁证只增强证据强度，**不改变方案 A 的选择**，也不改变原报告中的任何结论。
- 第二阶段的开工门槛仍然是上面那一条现场验证；验证通过即可进入实现阶段。

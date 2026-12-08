# V1/V2 现场验证结果（2026-12-08 23:22 CST）

探针：`probe/`（`@local/dsh-chatgpt-bridge-probe` 0.1.0，只读）
环境：DSH 桌面版，profile=desktop，GUI `http://127.0.0.1:60315`；侧栏当时开着 2 个 ChatGPT 标签页
证据落盘：`%USERPROFILE%\.dsh\chatgpt-bridge-probe\events.ndjson`（3 条）与 `result.json`

> 下面粘贴的 URL 中会话 ID 已抹成 `<redacted>`，原始记录只在上述本机文件里。

## 1. client-loaded —— 客户端 bundle 确实被加载（未刷新页面）

```json
{
  "phase": "client-loaded",
  "href": "dsh-app://app/",
  "webviewCount": 2,
  "readyState": "complete",
  "at": "2026-12-08T15:22:36.261Z"
}
```

结论：`plugin_manager install_bundle` 之后客户端半截即刻生效，`immediately: true` 生效，无需重启应用。

## 2. V1 —— 找到侧栏 `<webview>`

```json
{
  "phase": "V1",
  "ok": true,
  "waitedMs": 0,
  "webviewCount": 2,
  "target": {
    "tag": "WEBVIEW",
    "attrs": {
      "data-sidebar-browser-frame": "webview",
      "partition": "persist:dsh-sidebar-browser-df282126",
      "allowpopups": "",
      "src": "https://chatgpt.com/c/<redacted>",
      "aria-label": "<redacted>"
    },
    "url": "https://chatgpt.com/c/<redacted>"
  }
}
```

要点：

- `document.querySelector('webview[data-sidebar-browser-frame]')` 命中，**不需要等待**（`waitedMs: 0`）。
- 同屏有 2 个 ChatGPT webview（另一个是自定义 GPT 会话），因此正式实现必须按 URL 选目标、并处理 `AMBIGUOUS_TAB`。
- 元素属性与宿主一致：`partition` 为固定常量，`src` 是真实会话 URL —— 桥可以读 URL 来维护会话槽。

## 3. V2 —— `executeJavaScript` 往返成功

```json
{
  "phase": "V2",
  "ok": true,
  "value": 2,
  "type": "number"
}
```

结论：`<webview>.executeJavaScript('1+1')` 返回 `2`，客户端与页面主世界之间**双向可执行**，且无需任何 asar 补丁。

## 判定

| 阶段 | 结果 | 含义 |
|---|---|---|
| client-loaded | 通过 | 客户端插件能在 DSH 渲染进程运行 |
| V1 | 通过 | 能拿到当前侧栏 ChatGPT 的 DOM 元素 |
| V2 | 通过 | 能在页面里执行 JS 并取回结果 |

架构验证通过：**方案 A 的"客户端半截 + executeJavaScript"路线成立**，不需要修改 DSH 核心或 `app.asar`。

## 边界（本次未验证）

- V3（读页面 URL/DOM 状态）与 V4（读一条已完成回复）未做——审查只授权到 V2。
- 未验证"隐藏但未卸载"的 tab 是否仍可执行；本次两个 tab 都是挂载状态。
- 未验证长驻轮询、并发、人机冲突；这些属于实现阶段。

## 复现

```powershell
# 安装（已在本次执行）
# plugin_manager install_bundle target=<repo>\probe
Get-Content "$env:USERPROFILE\.dsh\chatgpt-bridge-probe\events.ndjson" -Tail 3
```

# R8 生命周期：执行中关闭一个侧边栏（真机，2026-12-13 12:40）

## 怎么做的

1. 同一个 b180 侧边栏里有两个空闲 webview（view=5 / view=7）；
2. 同时发两条不同会话的长任务（各要 300 词，纯 ASCII prompt）：
   - A `ask-3694ffd9-1076-4231-b2e1-c198d7cc9a51`
   - B `ask-a5793c2f-906e-4edb-912a-1e1eb472c540`
3. 两条都在跑时，手动关掉其中一个侧边栏（webview 从 DOM 移除）。

## 结果

| job | view | 开始 | 结束 | 结果 |
|---|---|---|---|---|
| A | 5 | 04:40:28.953Z | 04:40:39.939Z | **done**，回复以 `R8K2-A-044027` 结尾 |
| B | 7 | 04:40:28.957Z | 04:40:32.502Z（3.5s） | **failed / EXCEPTION** |

B 的 meta 原文：

```
The WebView must be attached to the DOM and the dom-ready event emitted before this method can be called.
  at WebViewElement.getWebContentsId (node:electron/js2c/isolated_bundle:1:6420)
  at WebViewElement.executeJavaScript (...)
  at guest (... client.js:1155:44)
  at waitReply (... client.js:1822:30)
```

## 说明

- **被关掉的 webview 不再持租约**：B 失败后 `/state.active` 回到 0，宿主没有把它当活任务；
- **另一个任务照常完成**：A 在被关事件之后继续跑到 39.9s，回复完整且 marker 正确；
- **没有自动重发**：B 只有一条记录（`requestId r8k2-044027-B`），终止态不再派发；
- **没有错误会话回复**：B 的 reply 为空，A 的回复只落在自己的会话；
- 关掉后 `/state` 里该页面的客户端 `webviews` 从 3 变成 1（两个侧边栏都关了），旧渲染端随后被 b181 版本门禁判 stale。

## 补的一处代码（b181）

关侧边栏时 Electron 抛的是「WebView must be attached to the DOM」，原来被笼统归为 `EXCEPTION`。
b181 起识别该文案并归为 `WEBVIEW_GONE`（`meta.turnLost=true`），便于事后区分「页面被关」和「脚本 bug」。
本次证据是 b180 上采的，b181 只是把错误名改清楚，行为不变（该 turn 已经失去执行环境，只能失败）。

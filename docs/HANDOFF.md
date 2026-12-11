# 交接：对话桥接（BUILD b153）到哪了

> 给"换台机器继续做"的自己和下一个 Agent 看。当前代码版本 `1.5.2`，桥接内部标记 `BUILD = 'b153'`。

## 一句话状态

宿主半（路由、队列、幂等、续接记忆）**写完并测过**；渲染半**已经在真机上跑通完整往返**（2026-12-11 20:35，6.2 秒拿到「面板桥接 OK」，随后连跑 3 轮 R6 主题对话 + 2 次 `[[scan]]` 全部 `done`）。当前状态：可用，下一步是续接演练与打包发布。

## 必须先知道的运行事实

1. **改代码后必须重启 DSH**，刷新页面（F5）**不会**重新加载插件的宿主和渲染代码。这一点在 2026-12-11 的排查里被反复验证：`/plugins/dsh-chatgpt-panel/bridge/state` 一直返回**旧**结构（没有新加的 `client.code` / `client.clients`），而文件早就是新的。
2. 验证"新代码到底加载没加载"：重启后看 `/state`，`client.code` 应为 `b153`。宿主半也带了同一套字段，所以只要这一项没出现，就说明还在旧代码上，别急着怀疑逻辑。
3. 宿主路由（`/bridge/*`）和面板共用同一个 DSH 端口（如 `http://127.0.0.1:62248`），端口每次重启会变；`tools/ask.ps1` 会自己扫端口。

## 已经修掉的三个真 bug（都是这轮真机测出来的）

| 现象 | 根因 | 修法 |
| --- | --- | --- |
| `DRAFT_PRESENT composerTextLength=1` | 注入页面的正则写在模板字符串里，`/\s/` 被解析成字面 `s`，换行没被去掉 | 页面片段里的正则反斜杠一律写两遍：`/[\\s\\u200b-\\u200f\\u2060\\ufeff]+/g` |
| `EXCEPTION probe is not defined` | 把独立桥并进面板时丢了 `const probe` | 在 `const outgoing` 之后补 `const probe = normalizeText(outgoing).slice(0, 24)` |
| 上一轮崩溃留下的同一段文字被当成"用户草稿"而拒发 | 只判断"长度 > 0" | `sameAsOutgoing`：草稿去掉空白后等于本次要发的正文时不算冲突，交给 `SEND` 的 `already` 分支直接提交 |

另外还有两处健壮性改动：`GUEST_TIMEOUT_MS` 20s→30s；`loadURL` 之后改成等 `dom-ready`/`did-finish-load`/`did-fail-load`（45s 上限）+ `safeGuest()`，不再盲等 1.2s。

## b153 改了什么（2026-12-11 真机实测后）

| 问题 | 表现 | 修法 |
| --- | --- | --- |
| 一个任务把驱动半永久卡死 | 首次真机测试：SEND 成功、SUBMIT 没完成，之后心跳冻结在 `claim` 时刻、任务永远 `claimed`，只有重启 DSH 才能恢复 | ① 驱动半每 3s 打 `POST /ping`（与任务槽无关）；② 宿主每 5s 巡检，`claimed` 超 45s 无心跳 → `CLIENT_STALLED`；③ 驱动半给每个任务加 `timeoutMs + 45s` 总预算，超时报 `CLIENT_TIMEOUT` 并释放槽位 |
| `/ask` 日志里 `url` 恒为 null | 传了 `url` 但走的是 `conversationId` 分支，`job.url` 是空串 | 日志新增 `urlRequested`，原样记录请求里的 `url` |
| `package.json` 带 UTF-8 BOM | 干净环境安装时整个 bundle 被静默跳过（`Unexpected token '﻿'`），面板直接消失 | 本 worktree 已剥掉 BOM，并把 `index.js`/`README.md`/`交付说明.md`/`安装说明.md`/`docs/HANDOFF.md` 一并转成无 BOM；`.ps1` 保留 BOM（Windows PowerShell 5.1 需要它读中文） |

## 回家第一件事：验证一次往返

1. 重启 DSH，确认 `GET http://127.0.0.1:<端口>/plugins/dsh-chatgpt-panel/bridge/state` 里出现 `"code":"b153"`。
2. 侧栏先打开一次 ChatGPT 的 Browser 标签（有 `webview[data-sidebar-browser-frame]` 才会被驱动），并登录。
3. 跑：

   ```powershell
   powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\tools\ask.ps1 `
     -Text "桥接自检：请只回复「面板桥接 OK」这五个字，不要别的。" `
     -ConversationId "6b1ad9b7-e570-83ec-8229-082f53debb03" -TimeoutSeconds 300
   ```

4. 通过的标准：`reply` 是「面板桥接 OK」，并且 `/state` 的 `recent` 里这条 `state=done`、`meta.assistantCount` 比 baseline 大。

如果又失败，按这个顺序看：失败码 → `meta`（`draftText` / `snapshot` / `submitAttempts` / `sent`）→ `C:\Users\<你>\.dsh\chatgpt-panel\bridge\jobs.ndjson` 里的 `event` 序列。

## 还没做的事

- **上下文续接只在代码里，没在真机上验证过**：`LIMIT_DETECT` 靠页面文字命中（中英各若干条正则），命中后 `CONTINUE` 点续接按钮，`runJob` 在新会话里重发原问题（最多 2 次）。真机上要么等真实触发，要么临时把 `LIMIT_DETECT` 的 `patterns` 改宽做演练。
- **面板卡片的「对话桥接」区块**只做过渲染冒烟（`__test-chatgpt-client.mjs` 的 bridge/busy/gone 三个分支），没在真机上看过实际心跳与"刚才续接过"的提示。
- **打包与发布**：`1.5.0` 只有源码入库，没有 `pnpm pack` 产物，也没有 GitHub Release。
- **旧的独立插件 `dsh-gpt-bridge` 已从 profile 摘掉**，源码目录还留在 `default-workspace/dsh-gpt-bridge/`，可以删。

## 相关文件

- `bridge-host.js` — 宿主半，路由表见 `docs/BRIDGE.md`
- `client.js` — 面板 + 渲染半驱动（`installBridge`，约 859 行起），`BUILD` 常量在 `POLL_MS` 旁边
- `tools/ask.ps1` — 命令行问一句
- `docs/BRIDGE.md` — 路由、幂等四闸、续接流程、失败码表、文本协议
- `docs/CONVERSATION-LOG.md` — 跟 ChatGPT 的交流记录（每次往返的原文、turnKey、耗时、据此做的决定）；**回忆对话先看这里，再看 `git log`**

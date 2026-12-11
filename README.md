# dsh-chatgpt-panel

在 DSH 左侧栏加一个 **ChatGPT** 入口：点一下就在 DSH 内置 Browser tab 里打开 <https://chatgpt.com/>，并且只把需要外网的站点交给本地智能代理（默认 `127.0.0.1:7891`），其余照常直连。

灵感与实现骨架来自 `dsh-wwai-panel`（右侧内置浏览器开 top-level 页面），差别在于 ChatGPT 在国内网络下必须走代理，而 DSH 的 Browser tab 没有任何 per-tab 代理旋钮。

## 它做了什么

1. **让 webview 走代理。** 插件在 `127.0.0.1:17891` 起一个极小的 PAC 服务，点「启用」时把 Windows 的 `AutoConfigURL` 指向它；命中名单的域名 → `PROXY 127.0.0.1:7891`，其余 → `DIRECT`。撤回时把 `AutoConfigURL / ProxyEnable / ProxyServer` 恢复原样。
2. **两种代理范围**（面板上随时切，浏览器会自动重新拉取 PAC）：
   - **只代理外网站点**（默认，`mode: 'openai'`）：内置 OpenAI 域名 + **第三方登录域**（Google / Apple）+ 你自己加的域名；
   - **全部外网走智能代理**（`mode: 'all'`）：除 `localhost / 127.0.0.1 / 无点主机名` 外全部交给 7891，由 mihomo 自己按 `GEOIP,CN` 分流。

   Chromium 拿到 PAC 脚本后会一直用缓存，只有 URL 变化才重取；所以 PAC 地址带 `?v=<revision>`，每次切范围/改名单都会把 `AutoConfigURL` 重写成新版本号，切换立即生效。
3. **外网检测 + 由你决定。** 输入任意地址，插件同时做两次测量（直连 `--noproxy '*'` 与经 7891），给出 `直连可达 / 只有代理可达 / 都可达 / 都不可达` 的判定，然后你可以点「只让此站走代理」「全部走智能代理」或「保持直连」。
4. **出网范围开关（内核级）。** 面板「出网范围」在 `按域名分流` / `全部走节点` 之间切：前者国内站点直连、只有国外域名走节点，国内网站看到的仍是你的真实 IP；后者所有流量（含 B站、网盘、银行）都从节点出去，对外只剩一个 IP，代价是这些站点可能变慢或被限，随时可切回。实现是从 `~/.dsh/proxy-router/config.yaml` 与 `state.json` 读出 mihomo 控制口与 secret，`PATCH /configs { mode: 'rule' | 'global' }`，切完立刻回读状态；内核没起来时该区块显示「读不到」而不是假装成功。注意 mihomo 的 `global` 模式走的是内核自己的 **GLOBAL 选择器**，而它出厂指着 `DIRECT`（直接出去 = 还是真实 IP），所以切到「全部走节点」时面板会顺手把 GLOBAL 选择器拨到 `PROXY`（即「智能代理」里当前选中的节点/自动选速），并在说明里显示「当前经由 xxx」；拨不动时给出警告而不是静默。
5. **代理节点选择。** 面板「代理节点」把订阅里的节点全列出来（`名称 · 实测延迟`，没测过的单独标「未测速」）：选「自动选速」由内核按延迟挑最快的，选某个节点则固定用它；固定状态刷新订阅、重启 DSH 都不会丢。「刷新订阅」现场重拉订阅并热重载内核，节点变了不用重启 DSH。
6. **打开站点可选 ChatGPT / Grok / X.com。** 面板「打开站点」三个 chip 决定这张卡点「打开」时进哪个网站（`state.json` 里的 `target`）；同时「仅该站点」这一档代理范围会跟着换名单 —— ChatGPT 用内置的 OpenAI + Google 登录域名，Grok 用 `grok.com / x.ai / x.com` 一套，X 用 `x.com / twitter.com / t.co / twimg.com` 一套，都带上 Google 登录域名。换站点会顺带 bump PAC 的 `?v=` 修订号，浏览器立刻重新拉脚本，不用重启。
8. **对话桥接：Agent 直接跟侧栏 ChatGPT 说话。** 装好面板后，DSH 里的 Agent 可以不经你手工复制粘贴，直接把问题丢进侧栏那个 ChatGPT 会话：宿主半暴露 POST /plugins/dsh-chatgpt-panel/bridge/ask 等五个路由，面板半（同一个 client.js）负责自动开/切会话、写输入框、发出去、盯回复、把回答转成 Markdown 取回。单一任务槽 + requestId/同文合并/发送前检查三重幂等，避免重发；追问默认落在上一次的会话里；**ChatGPT 提示「对话过长」时自动点续接按钮、在新会话里重发原问题**，并把记忆里的会话切到新的那个。详见 [docs/BRIDGE.md](docs/BRIDGE.md)。
7. **修补 DSH 内置浏览器的两个硬限制**（改的是安装目录里的 `resources/app.asar`，见下文「关于 app.asar 补丁」）：第三方登录弹窗（`window.open`）可以打开；内置浏览器的 Cookie/登录态改成**全机共用一个 `persist:` 分区**，换对话、换工作区、重启都保留。

## 目录

```
index.js            宿主半：PAC 服务、注册表开关、检测/名单/范围、/plugins/dsh-chatgpt-panel/status 路由
bridge-host.js      宿主半：对话桥接的队列、幂等、会话记忆、/plugins/dsh-chatgpt-panel/bridge/* 路由
client.js           面板半：侧栏入口、自动开 Browser tab、状态卡片、范围切换、外网检测 + 对话桥接驱动
cordis.patch.yml    把插件插进 profile 的 bundle 树
locale/zh.json      插件卡元信息（中文）
locale/en.json      插件卡元信息（英文）
icon.svg            侧栏图标
tools/ask.ps1       命令行向侧栏 ChatGPT 提问（自动发现端口）
docs/DETAIL.md      设计与限制细节、补丁说明
docs/BRIDGE.md      对话桥接：路由、幂等、上下文续接、失败码
docs/CONVERSATION-LOG.md  跟 ChatGPT 的交流记录（每次真机往返的原文、turnKey、耗时、决定）
```

## 安装

```powershell
# 1) profile 的 package.json 里加依赖与 bundle 条目（本机已加过则跳过）
#    "@local/dsh-chatgpt-panel": "link:C:/Users/01993245/Documents/deepseek-harness/default-workspace/dsh-chatgpt-panel"
#    dsh.profile.bundles 里加 "@local/dsh-chatgpt-panel"

# 2) 装依赖
& 'C:\Users\01993245\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe' `
  'C:\Users\01993245\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\pnpm\bin\pnpm.mjs' `
  install --dir 'C:\Users\01993245\.dsh\profiles\desktop'

# 3) 重启 DeepSeek Harness
```

重启后左侧栏出现 **ChatGPT**；点它 → 若代理未接入，卡片上点「启用智能代理并打开」。

## 使用前提

- 智能代理插件的内核在跑（`proxy_status` 里 `running: true`，端口 7891）。
- 想让第三方登录（Google / Apple）可用，需要下文的 asar 补丁已生效；没打补丁时请用 **邮箱 + 密码** 登录。

## 关于 app.asar 补丁

DSH 内置浏览器的两处行为写死在主进程 `resources/app.asar/lib/main.js` 里，插件层无法覆盖：

| 原行为 | 补丁后 |
| --- | --- |
| `setWindowOpenHandler` 一律 `{ action: 'deny' }`，只把 URL 转发成新 Browser tab | 通过 `allowedNavigation` 校验的 `window.open` 直接 `{ action: 'allow' }`，弹窗内再套一层同样的安全守卫 |
| `partition = 'dsh-sidebar-browser-<randomUUID>'`，每次启动全新分区 | `partition = 'persist:dsh-sidebar-browser-<FNV-1a(共享身份)>'`，**全机一个分区**：换对话、换工作区、重启都用同一份 Cookie |

补丁做法：不动 209 MB 数据区，只把 `lib/main.js` 标记为 `unpacked`，新文件写到 `resources/app.asar.unpacked/lib/main.js`，并把 asar 头整体后移 16 字节。原文件已备份为 `resources/app.asar.original.bak`。

- 打补丁：`node __asar-patch.js`（工作区根目录，走 `ELECTRON_RUN_AS_NODE`）。
- 沿用已有的 Cookie 罐：`__asar-apply.ps1 -SharedIdentity 'cwd:C:\path\to\your\workspace'`。分区名就是这段字符串的 FNV-1a 哈希（本机 `cwd:` + `...default-workspace` → `6370ffd5`），指向老罐就不用重新登录；不传则用默认身份 `dsh-shared`。
- 撤销补丁：跑 `__restore-dsh-asar.ps1`（把备份拷回 `app.asar`，删掉 `app.asar.unpacked/lib/main.js`）。**先关掉 DSH 再跑。**
- 升级 DeepSeek Harness 会覆盖这两处，需要重新打补丁。

## 更新记录

- **1.5.2**：真机跑通后的健壮性修复 —— ① 驱动半永久卡死（SEND 成功、SUBMIT 卡住后心跳冻结、任务永远 `claimed`）：驱动半每 3s 打 `POST /bridge/ping`，宿主每 5s 巡检，`claimed` 超 45s 无心跳直接判 `CLIENT_STALLED`；驱动半另加 `timeoutMs + 45s` 总预算兜底报 `CLIENT_TIMEOUT`。② `/ask` 日志补 `urlRequested`（传了 `url` 但走 `conversationId` 分支时不再记录成 null）。③ `package.json` 等文本文件的 UTF-8 BOM 全部剥掉（BOM 会让 DSH 静默跳过整个 bundle，干净环境装不上面板）。`BUILD` 标记升到 `b153`。
- **1.5.1**：修三个真机 bug —— ① 注入页面的正则反斜杠被模板字符串吃掉（`\s` 变字面 `s`，只剩一个换行也被当成草稿）② 并入面板时丢了 `const probe`（`probe is not defined`）③ 上一轮崩溃残留的同一段文字被当成用户草稿而拒发（改为「草稿 == 本次正文」时不算冲突）。另加 `BUILD` 标记：`/bridge/state` 的 `client.code` 能证明渲染进程加载的是哪份代码（**刷新页面不重载插件代码，必须重启 DSH**）。交接见 [docs/HANDOFF.md](docs/HANDOFF.md)。- **1.5.0**：新增**对话桥接** —— Agent 直接驱动侧栏 ChatGPT（不必复制粘贴）。单任务槽、requestId 幂等、同文合并、发送前查重；追问自动沿用上一会话；**上下文到顶自动续接新窗口并重发**（最多 2 次，续接后追问仍落在新会话）。面板卡片多一块「对话桥接」状态（空闲/在跑、心跳秒数、最近一次结果、刚才是否续接过），新增 bridge-host.js、  tools/ask.ps1、docs/BRIDGE.md。
- **1.4.1**：打开站点增 **Gemini**，复用 Google 登录态（同一套 Google 域名已在代理名单里）。
- **1.4.0**：打开站点可选 **ChatGPT / Grok / X.com**，代理名单跟着站点切。
- **1.3.1**：切到「全部走节点」时把 mihomo 的 GLOBAL 选择器拨到 PROXY（出厂指着 DIRECT，等于白切）。
- **1.3.0**：新增**出网范围**（按域名分流 / 全部走节点）与**代理节点选择**（自动选速 / 固定某节点 / 刷新订阅）。- **1.2.1**：补丁把内置浏览器的存储身份从「按工作区派生」改成**全机固定一个**。之前身份是 `cwd:<工作区路径>`，同机两个工作区 = 两个 Cookie 罐，换到另一个工作区的对话里登录就没了（现象：「换个对话窗口，登录消失」）；未归组会话还会退化成 `session:<id>` 各一份。`__asar-apply.ps1` 新增 `-SharedIdentity` / `-ExpectHash`，可指向已有分区沿用登录。
- **1.2.0**：PAC 地址带 `?v=<revision>`，切范围/改名单后浏览器立刻重取脚本（1.1.0 之前只改服务端文本，Chromium 用缓存，等于没切）；内置名单补上 Google / Apple 登录域（`accounts.google.com`、`gstatic.com`、`googleusercontent.com` 等），「只代理外网站点」模式下 Google 账号登录不再报 `ERR_CONNECTION_TIMED_OUT`。
- **1.1.0**：新增「全部外网走智能代理」范围与「外网检测」；交付补丁脚本与安装说明。
- **1.0.0**：首个版本，PAC 接管 Browser tab 的代理，`window.open` 补丁与登录态持久化。

## 回滚

- 代理侧：面板里点「恢复系统代理」；或跑 `__pac-off.mjs`；或手动删掉 `HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings\AutoConfigURL`。
- 补丁侧：关掉 DSH → 跑 `__restore-dsh-asar.ps1` → 启动 DSH。
- 插件侧：从 profile `package.json` 删掉依赖与 bundle 条目 → 重启 DSH。

细节、验证记录与已知限制见 [docs/DETAIL.md](docs/DETAIL.md)。

## 仓库结构

```
index.js client.js cordis.patch.yml package.json icon.svg   ← 插件本体
locale/ docs/                                               ← 文案与实现细节
安装说明.md                                                   ← 上手步骤（桌面用户看这个）
交付说明.md                                                   ← 换机 / 撤销 / 验证记录
tools/
  __asar-patch.js         生成补丁版 app.asar：只把 lib/main.js 标记 unpacked 再整体后移头部，209 MB 数据区一个字节都不动
  __asar-apply.ps1        一键打补丁：备份 → 生成 → 安装 → 四项校验（关掉 DSH 再跑，默认 D:\DEEPSEEK HARNESS）
  __restore-dsh-asar.ps1  一键还原到原厂字节
  __pac-off.mjs           代理侧应急恢复：按 state.json 里的备份把 AutoConfigURL / ProxyEnable / ProxyServer 写回
```

`tools/__asar-patch.js` 要用 Electron 自己跑（asar 读写走它自己的 fs 实现）：

```powershell
$env:ELECTRON_RUN_AS_NODE = '1'
& 'D:\DEEPSEEK HARNESS\DeepSeek Harness.exe' tools\__asar-patch.js
```

两个 `.ps1` 用 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File ...` 跑（本机没有 `pwsh`，脚本带 UTF-8 BOM，避免 PowerShell 5.1 把中文读成 GBK）。
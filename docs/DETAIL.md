# 设计与限制：把 chatgpt.com 放进 DSH 内置浏览器

## 一、为什么绕不开三处改动

1. **不能 iframe。** ChatGPT 与 wwai.pro 一样带 `X-Frame-Options` 反嵌套，只能整页 top-level 打开。
2. **DSH 内置 Browser tab 没有代理参数。** `@deepseek-ai/dsh-client-ui-sidebar-browser` 只认 `ctx.sidebarRight.openTab('browser', { params: { url } })`，没有任何 proxy 字段；主进程 `lib/main.js` 的 `will-attach-webview` 强制 `sandbox: true`、`nodeIntegration: false`、`webviewTag: false`。
3. **Host 插件够不到那个 session。** DSH Host 是主进程 `spawn` 出来的 node 子进程，拿不到 `electron.session`，也就无法 `ses.setProxy()`；主进程里也没有 `--proxy-server` / `commandLine.appendSwitch`。因此 webview 只走 **Chromium 的系统代理解析**。

结论：代理这一层只能用 **Windows PAC（`AutoConfigURL`）**；弹窗与登录态这两层只能改主进程的 `lib/main.js`（见第六节）。

## 二、PAC 方案

```
DSH webview ──► Chromium 系统代理解析 ──► http://127.0.0.1:17891/proxy.pac
                                             │
                       命中代理范围 ──────────┴──► PROXY 127.0.0.1:7891（mihomo 智能代理）
                       其余 ──────────────────► DIRECT（不经过代理）
```

- PAC 服务：`node:http`，`127.0.0.1:17891`，`/proxy.pac`（`application/x-ns-proxy-autoconfig`、`no-store`）+ `/health`。每次请求都重新读 `state.json`。
- **PAC 版本化（1.2.0 修的关键坑）**：Chromium 下载一次 PAC 脚本后会一直用缓存，只有 `AutoConfigURL` 这个 **URL 字符串变了** 才会重新拉取。所以地址是 `http://127.0.0.1:17891/proxy.pac?v=<revision>`：`state.rev` 在切范围 / 加域名 / 删域名时自增，`touchPac()` 顺手把注册表里的 `AutoConfigURL` 重写成新版本号并 `InternetSetOption` 通知。1.1.0 只改服务端文本、URL 不变，浏览器继续按旧脚本解析——表现就是「切到全部走代理了，Google 登录还是 `ERR_CONNECTION_TIMED_OUT`」。
- 两种范围（`scope`）：
  - `openai`（默认）：`config.domains` + `state.hosts` 合成名单，用 `dnsDomainIs(host, "." + name)` 后缀匹配，末尾再兜一个 `isPlainHostName` 判断；命中 → `PROXY 127.0.0.1:7891; DIRECT`。
  - `all`：`localhost / 127.0.0.1 / ::1 / isPlainHostName(host)` 直连，其余 `return "PROXY 127.0.0.1:7891; DIRECT";`，国内站点由 mihomo 的 `GEOIP,CN → DIRECT` 规则再拦一道。
- 内置名单：`chatgpt.com`、`chat.com`、`openai.com`、`oaistatic.com`、`oaiusercontent.com`、`openai.org`、`sora.com`、`chatgpt.livekit.cloud`；以及第三方登录域 `accounts.google.com`、`accounts.youtube.com`、`apis.google.com`、`gstatic.com`、`googleusercontent.com`、`idmsa.apple.com`、`appleid.apple.com`。在本机实测：`accounts.google.com / ssl.gstatic.com / www.gstatic.com / apis.google.com` 直连全部超时（`000`），经 7891 分别 `302 / 404 / 404 / 301`；而 `appleid.apple.com`（403/403）、`login.microsoftonline.com`（302/302）、`login.live.com`（200/200）、`idmsa.apple.com`（200/200）直连即可，所以 Apple / 微软的登录域不放进名单。
- 注册表：只在「启用」时写 `AutoConfigURL`（带 `?v=` 版本号），并把 `AutoConfigURL / ProxyEnable / ProxyServer` 备份进 `$DSH_HOME/chatgpt-panel/state.json`；恢复时逐项还原（原来为 null 就删值）。判断「是不是我们的」用前缀匹配，所以版本号变化不影响启停与恢复。
- 通知系统重读：`powershell.exe` 调 `wininet.dll` 的 `InternetSetOption(39 / 37)`，失败不影响结果（Chromium 自己会轮询）。
- 自愈：`apply()` 时若 `state.enabled === true`，等 1.2s 重新挂上；写入后回读校验，不符则提示可能被组策略锁定。
- 兜底：`ctx.effect` 清理时先 `disableProxy()` 再关服务；`process.once('exit')` 再恢复一次。

## 三、外网检测（先测、再由你决定）

- 入口：面板里输入任意地址 → `GET /plugins/dsh-chatgpt-panel/status?action=probe&url=<地址>`。
- 实现：`normalizeTarget()` 补 `https://` 并只接受 http/https；`probeTarget()` **并行**跑两条 `curl.exe`：
  - 直连：`--noproxy '*' -m 10`；
  - 代理：`-x http://127.0.0.1:7891 -m 12`。
- 判定（`ok` = 状态码 200–399）：

| 直连 | 代理 | verdict | 面板文案 |
| --- | --- | --- | --- |
| 失败 | 成功 | `proxy` | 「只有智能代理能连通，建议交给代理」 |
| 成功 | 成功 | `both` | 「直连和代理都通」 |
| 成功 | 失败 | `direct` | 「直连可以，代理反而不通」 |
| 失败 | 失败 | `none` | 「两边都没通」 |

- 结果卡还附带 `covered`（该域名当前是否已在代理名单内），并按需给出三个决策按钮：**只让此站走代理**（`action=add&domain=`，自动去掉 `www.`）、**全部走智能代理**（`action=scope&mode=all`）、**保持直连**（纯前端收起）。
- 名单维护：`action=remove&domain=` 可移除；`snapshot` 返回 `scope / domains / builtinDomains / hosts`。

## 四、面板行为

- 侧栏 `id: 'chatgpt'`、`order: 22`、`label: 'ChatGPT'`。
- 挂载后拉 `/plugins/dsh-chatgpt-panel/status` 与 `/plugins/dsh-proxy-router/status`；拉不到就显示失败卡片（可重试 / 在系统浏览器中打开），不会白屏。
- 代理已接好时：`useLayoutEffect` 自动 `openBrowserTab()` 一次（模块级 `autoOpenedOnce` 保证只自动跳一次，之后停在卡片上，因为范围切换与检测都在卡片里），点侧栏走 `chatgptTabId` 复用同一个 Browser tab。
- 卡片内容：状态 pill（代理已接入 / 未接入、内核运行 / 未运行、`127.0.0.1:7891`、当前出口节点+自动/固定）、代理范围两个 chip、额外名单、外网检测输入区、主按钮「启用智能代理并打开」、次按钮「恢复系统代理」「重新检测」「在系统浏览器中打开」、登录方式提示。
- `openBrowserTab()` 照抄 wwai：先 `layout.selectPanel(null)` 回到对话（Browser tab 需要 on-screen Session 宿主），再 `sidebar.openTab('browser', { params: { url } })`，失败重试 8 次、间隔 150 ms，成功后从 `sidebar.openTabs.getSnapshot()` 反查新 tab 记下 id。

## 五、Host API

`GET|POST /plugins/dsh-chatgpt-panel/status`（同源，JSON，`cache-control: no-store`）：

| action | 作用 |
| --- | --- |
| `snapshot`（默认） | 代理状态、PAC 状态、范围、名单、`127.0.0.1:7891` 是否在监听 |
| `enable` / `disable` | 挂上 / 撤下 PAC（含备份与恢复） |
| `probe&url=` | 直连 vs 代理双测，返回 `{ url, direct, proxy, verdict, host, covered }` |
| `scope&mode=openai` 或 `scope&mode=all` | 切换代理范围 |
| `add&domain=` / `remove&domain=` | 维护额外代理域名 |

## 六、app.asar 补丁（改主进程）

DSH 44.7.0 的内置浏览器有两个写死的行为，插件层够不到：

| 位置（原始 `lib/main.js`） | 原行为 | 补丁后 |
| --- | --- | --- |
| 约 18197–18207 行 `setWindowOpenHandler` | 一律 `{ action: 'deny' }`，仅把 URL 经 `DESKTOP_IPC.browserOpenRequested` 转发成新 tab（opener 丢失） | `postBody === void 0 && attachedLease !== void 0 && lease?.guest === guest && lease.owner === owner && !owner.isDestroyed() && this.allowedNavigation(url)` 时 `{ action: 'allow' }`；另加 `did-create-window` 守卫，popup 里的 `window.open` 仍 deny、导航仍走 `allowedNavigation` |
| 约 18105–18113 行 `acquire()` | `partition = 'dsh-sidebar-browser-' + randomUUID()`，进程内 Map 缓存 | `partition = 'persist:dsh-sidebar-browser-<FNV-1a(共享身份)>'`，**全机一个固定分区**，Cookie/登录态落盘，换对话/换工作区/重启都复用 |

补丁的落地方式（不重打包 209 MB 数据区）：

1. `__asar-patch.js` 读 asar 头（`[4][headerSize][payloadSize][jsonSize][json@16]`，数据区 `base = 8 + headerSize`），把 `lib/main.js` 条目改成 `unpacked: true`，新 `main.js` 放到 `.asar-work/app-patched.asar.unpacked/lib/main.js`；
2. 头 JSON 变大 → 新头拼接后整体后移 16 字节（4 字节对齐），条目 `offset` 相对 `base` 因此仍然有效；
3. 输出 `.asar-work/app-patched.asar`，用 Electron 自带 asar reader 回读校验；
4. 备份 `resources/app.asar` → `resources/app.asar.original.bak`，写入 `resources/app.asar.unpacked/lib/main.js`，再用 `[System.IO.File]::Copy(..., $true)` 覆盖 `app.asar`。

几个必须记住的坑：

- 处理原始字节必须 `process.noAsar = true`，否则 asar 层会把路径吞掉（`ENOENT ... not found in app.asar`）。
- 产物文件名必须以 `.asar` 结尾（Electron 在路径里**第一个** `.asar` 处切分，`app.asar.patched` 会被当成内部路径）。
- 头 JSON 里的 `offset / size` 是**字符串**，必须 `Number()` 后再参与加法。
- 头字段语义：偏移 0 = 4，4 = `headerSize`，8 = `payloadSize`（= 4 + jsonSize + padding），12 = `jsonSize`，16 = JSON。

撤销：关掉 DSH → `__restore-dsh-asar.ps1`（备份拷回 + 删 `app.asar.unpacked/lib/main.js`）。升级 DSH 会覆盖补丁，需要重打。

### 为什么存储身份要统一（1.2.1）

原始链路：`src/client/electron/workspace.ts` 的 `browserWorkspace()` 把「存储身份」算成

```ts
return workspace === undefined ? `session:${sessionId}` : `cwd:${workspace.path}`
```

（注释：*Use the Workspace's canonical CWD, not its record id; ungrouped Sessions remain isolated.*）→ `ElectronWebViewImpl` 把它作为 `workspaceKey` 传给 `bridge.acquire()` → 主进程 `acquire()` 再把它哈希成分区名。

于是**一个工作区 = 一份 Cookie 罐**，未归组会话更是 `session:<id>` 各一份。本机两个工作区实测：

| 身份字符串 | FNV-1a 分区 | 目录里的东西 |
| --- | --- | --- |
| `cwd:C:\Users\01993245\Documents\deepseek-harness\default-workspace` | `6370ffd5` | `IndexedDB/https_github.com_0`、`https_chatgpt.com_0`、`Network/Cookies` 69,632 B |
| `cwd:C:\Users\01993245\Desktop\LOG` | `7b9ff3ad` | 只有 `Network/Cookies` 20,480 B，目录 09:37 才建 |

在第二个工作区的对话里打开内置浏览器，就是一份空白罐 → 「换个对话窗口，登录就没了」。所以 1.2.1 直接把身份换成固定字符串（默认 `dsh-shared`，可用 `DSH_SHARED_IDENTITY` 指定），全机只留一个 `persist:` 分区；想沿用老罐的登录就传 `-SharedIdentity 'cwd:<那个工作区路径>'`（本机 = `6370ffd5`）。

## 七、已知限制（诚实清单）

1. **补丁是本地魔改。** 升级 DeepSeek Harness 会覆盖，需要重跑 `__asar-patch.js`；补丁改坏了用 `__restore-dsh-asar.ps1` 复原。除这两处外未改动主进程其他逻辑。
2. **PAC 是系统级设置。** 只影响名单内域名，但确实改了 `HKCU` 的 `AutoConfigURL`；企业策略锁了该值时会启用失败并提示。启用的这段时间里，其他应用访问名单内域名也会走 7891。
3. **`all` 模式会把所有外网交给 mihomo。** 分流靠 mihomo 的规则（`GEOIP,CN` 直连 + 代理组），节点很慢时非国内站点会一起变慢；用 `openai` 模式最稳。
4. **检测是黑盒判定。** 只看 HTTP 状态码，不看内容（有些站点直连返回 403 也算 `ok`）；POST 站点、需要登录的页面测的是首页。
5. **Cloudflare 可能质询。** Electron UA 与真 Chrome 有差异，偶尔会看到人机验证；过不去时点「在系统浏览器中打开」。
6. **登录态全机共用一份。** 所有对话、所有工作区的内置浏览器共用同一份 Cookie（补丁第 1 条的共享身份），所以登录只要做一次；代价是同一个 DSH 里的所有 Browser tab 共享同一个账号上下文。
7. **仅 Windows。** 注册表、`wininet.dll`、`curl.exe --noproxy` 都是 Windows 专属。
8. **口令/密钥不落盘。** 插件不保存任何代理凭证；7891 是 mihomo 的混合端口，安全边界由智能代理插件负责（只监听 127.0.0.1）。

## 八、验证记录

- 直连 `https://chatgpt.com/`：`curl: (35) Recv failure: Connection was reset`（status 000）；经 `-x http://127.0.0.1:7891`：`200`。
- 宿主自测 `__test-chatgpt-panel.mjs`：snapshot / PAC 200 / enable / probe / disable 全绿，备份为 `{autoConfigUrl: null, proxyEnable: '0x0', proxyServer: '127.0.0.1:7890'}`。
- 宿主自测 `__test-chatgpt-panel2.mjs`（新功能，`pacPort 17892` 避免抢 17891）：范围切换、PAC 文本、名单增删、probe 判定全绿。
- 面板自测 `__test-chatgpt-client.mjs`（stub `__ModuleLoader__` + React 状态队列）：`main:chatgpt` / `sidebar.panellist:chatgpt` 注册正确，off / probe / fail / loading 四个分支都渲染出预期文案。
- Chromium 实测（headless Edge，系统 PAC 生效）：`https://chatgpt.com/cdn-cgi/trace` 返回 `ip=187.5.5.83`（代理出口 IP，非本机），同时 `https://example.com/` 正常直连 → PAC 分流按预期工作。
- asar 补丁：`node --check`（以 `.mjs` 校验）EXIT=0；Electron asar reader 回读 patched `lib/main.js`、`package.json`、`preload-app.cjs` 均正常；安装后 `resources/app.asar` = 209,083,023 字节。

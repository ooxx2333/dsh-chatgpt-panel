# Bridge V1/V2 现场验证探针（只读）

用于回答第二阶段唯一的开工问题：

> DSH 的客户端插件能不能在运行中的渲染进程里拿到侧栏 `<webview>`，并成功执行一次 `executeJavaScript`？

## 它做什么

- 客户端半截：页面加载后 2s 开始，用 `webview[data-sidebar-browser-frame]`（宿主 preload 自己用的选择器）查找元素，最多等 90s；找到后调一次 `executeJavaScript('1+1')`。
- Host 半截：只开一个本地路由 `POST /plugins/dsh-chatgpt-bridge-probe/report`，把结果写到 `$DSH_HOME/chatgpt-bridge-probe/result.json` 和 `events.ndjson`。
- 结果分四条上报：`client-loaded`（模块是否加载）、`V1`（元素是否存在，含 URL/属性/总数）、`V2`（`1+1` 是否等于 2）、`error`（异常）。

## 它不做什么

- 不点击、不输入、不发送、不导航、不读对话内容、不改页面。
- 不修改 DSH 核心、不改 `app.asar`、不碰现有 ChatGPT 会话。

## 通过标准

| 阶段 | 通过 |
|---|---|
| `client-loaded` | 有上报，说明客户端 bundle 被真实加载 |
| V1 | `ok:true` 且 `target` 非空 |
| V2 | `ok:true` 且 `value === 2` |

## 证据位置

```powershell
Get-Content "$env:USERPROFILE\.dsh\chatgpt-bridge-probe\result.json"
Get-Content "$env:USERPROFILE\.dsh\chatgpt-bridge-probe\events.ndjson" -Tail 20
```

## 卸载

```powershell
# 插件管理里移除 @local/dsh-chatgpt-bridge-probe 后重启 DSH；
# 该包不写任何 DSH 设置，唯一产物是上面两个证据文件。
```

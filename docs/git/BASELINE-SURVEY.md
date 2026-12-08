# Git 基线调查报告：origin/main 与本地 main

调查时间：2026-12-08 23:52 CST
仓库：`ooxx2333/dsh-chatgpt-panel`
调查范围：只读调查（`git log` / `git diff` / `git show` / 线上状态路由 / 文件存在性），**未执行 rebase、merge、reset、force push，未改任何代码或分支指针**。

## 1. 结论（先说结果）

1. **不是分叉，是本地 `main` 落后远端 1 个提交。**
   `origin/main`（`13ccd7c`）是本地 `main`（`7b0af24`）的**直接子提交**，两者是线性关系，没有共同祖先之外的分支。
2. **差的这 1 个提交只修 `package.json` 一行**：`files` 里中文文件名 `安装说明.md` 曾被写成 GBK 乱码 `瀹夎璇存槑.md`，`13ccd7c` 把它改回 UTF-8 正确名称。功能代码零差异。
3. **1.4.1 已经在远端 main 上**，也已经在运行中的 DSH 里部署并生效（线上 status 的 `targets` 含 `gemini` 即 1.4.1 的功能）。
4. **处理方式不需要 rebase / merge / reset**：后续只需 `git fetch` 后 `git merge --ff-only origin/main` 让本地 `main` 指针前进 1 格即可（本阶段未执行，等授权）。

## 2. 提交关系

```
* 13ccd7c (origin/main, origin/HEAD) fix(manifest): 修复 package.json files 里被写成乱码的 安装说明.md
* 7b0af24 (main)                       feat(panel): 打开站点新增 Gemini（复用 Google 登录态）（1.4.1）
* 3c1a9d7                             feat(panel): 打开站点可选 ChatGPT / Grok / X.com，代理名单随站点切换（1.4.0）
```

父提交实测：

```text
7b0af24  parents = 3c1a9d7
13ccd7c  parents = 7b0af24      ← 直接父子，非分叉
```

`git branch -vv` 实测：

```text
main  7b0af24 [origin/main: behind 1] feat(panel): 打开站点新增 Gemini（复用 Google 登录态）（1.4.1）
```

## 3. 代码差异（全部）

`git diff 13ccd7c..7b0af24` 只有一个文件、一行：

```diff
diff --git a/package.json b/package.json
@@ -18,7 +18,7 @@
     "docs",
     "icon.svg",
     "README.md",
-    "安装说明.md"
+    "瀹夎璇存槑.md"
   ],
```

方向说明：`a/` 是 `13ccd7c`（修复后），`b/` 是 `7b0af24`（修复前）。即远端版本是**正确 UTF-8 名称**，本地旧提交里是乱码版本。除这一行外无任何功能差异（1.4.0/1.4.1 的站点与代理改动都在 `7b0af24` 里，远端已包含）。

## 4. 1.4.1 的部署状态

| 项 | 实测 |
|---|---|
| 安装方式 | profile `package.json` 依赖：`"@local/dsh-chatgpt-panel": "link:.../plugins-src/dsh-chatgpt-panel"`，即**直接运行工作树**，不是拷贝快照 |
| 工作树版本 | `package.json` → `1.4.1` |
| 工作树面板代码 vs origin/main | `git diff --stat origin/main -- . ':!probe' ':!docs/probe'` → **空**（完全一致） |
| 运行中宿主 status | `GET http://127.0.0.1:60315/plugins/dsh-chatgpt-panel/status` → 200，`targets` 含 `chatgpt/grok/x/gemini`，`pac.serving=true`、`pac.enabled=true`（`http://127.0.0.1:17891/proxy.pac?v=14`），`proxy` 7891 `running=true` |
| 侧边栏 asar 补丁 | `D:\DeepseekHarness\resources\app.asar.unpacked\lib\main.js` 存在（`persist:dsh-sidebar-browser-df282126` 分区由该补丁提供） |
| 端口 17891 | 监听中，OwningProcess 16204（DSH 宿主主进程） |

结论：**远端 main、工作树、部署实例三者一致，均为 1.4.1**。

## 5. 风险与建议

1. **link 安装的副作用**：线上插件版本 = 当前工作树分支内容。目前在 `probe/v3v4-status-read` 上工作，面板部分仍等于 1.4.1（probe 分支只新增 `probe/` 与 `docs/probe/`）；但若以后在某分支改面板代码，线上会立即跟着变，需要自觉区分"验证分支"与"发布分支"。
2. **本地 main 落后 1 条**：若直接在本地 `main` 上开新分支，会缺 manifest 修复（打包 `files` 里是乱码名）。后续开分支前先 `git fetch && git merge --ff-only origin/main`。
3. **本报告不改动以上任何状态**；指针同步等授权后再做。

## 6. 证据命令

```powershell
git log --oneline --decorate --graph --all -12
git log -1 --format="%H %P %s" 7b0af24
git log -1 --format="%H %P %s" 13ccd7c
git diff --stat 13ccd7c..7b0af24
git diff 13ccd7c..7b0af24 -- package.json
git branch -vv
git show origin/main:package.json   # "version": "1.4.1"
git diff --stat origin/main -- . ':!probe' ':!docs/probe'
Invoke-WebRequest http://127.0.0.1:60315/plugins/dsh-chatgpt-panel/status
Test-Path D:\DeepseekHarness\resources\app.asar.unpacked\lib\main.js
```

## 7. 明确未做的事

- 未 rebase、未 merge、未 reset、未 force push；
- 未移动 `main` 指针、未改远端；
- 未改 1.4.1 的任何代码。

# 构建身份（V5.2-G3.5）

本文说明 `/v5/status` 新增的 `identity` 字段是怎么产生、怎么验证、为什么能代表"Host 实际加载的代码"，以及在什么情况下它会失效。

## 1. 要解决的问题

Host 通过 ESM `import` 加载 `probe/index.js`，Node 在进程启动时把这些文件读进内存，之后**不再重读磁盘**。因此：

- Host 启动后 `git HEAD` 只代表工作区，不代表运行中的代码；
- 重新 checkout、切换分支、`git pull` 都不会改变已加载的模块；
- V5.2-G3.4 正是因为"无法证明运行代码含 G3.3.1"而 BLOCKED。

`identity` 的目标不是"声明一个版本号"，而是提供**可复核的错配证据**：把一个由干净构建生成、加载时冻结、可被独立重算的清单暴露出来。

## 2. 字段

`GET /plugins/dsh-chatgpt-bridge-probe/v5/status` 新增：

```json
"identity": {
  "valid": true,
  "reason": "ok",
  "sourceCommit": "<40 hex>",
  "generatedAt": "2026-12-09T12:56:47.474Z",
  "files": {
    "index.js": { "expected": "<sha256>", "actual": "<sha256>", "match": true },
    "...": {}
  },
  "mismatch": []
}
```

| 字段 | 含义 |
|---|---|
| `valid` | 清单存在、格式合法、且所有受控文件重算后与清单一致 |
| `reason` | `ok` / `manifest-missing` / `manifest-invalid` / `manifest-incomplete` / `source-mismatch` |
| `sourceCommit` | 生成清单时工作树的 HEAD（干净树下生成） |
| `generatedAt` | 生成时间（ISO） |
| `files[*]` | 每个受控文件的清单哈希、磁盘重算哈希、是否一致 |
| `mismatch` | 不一致的文件名列表 |
| `verification` | `{ method: "hash-bracket-dynamic-import", consistent: bool, changed: [] }`：本次加载是否通过哈希括号一致性检查 |

旧的 `version` / `build` 字段语义不变（`build` 仍等于 `version`），`identity` 是唯一新增字段。

受控文件（`probe/build-identity.js` 的 `TRACKED_FILES`）：`index.js`、`build-identity.js`、`load-probe.js`、`v5-status.js`、`v5-http.js`、`v5-release.js`、`v5-endpoints.js`、`v5-audit.js`、`queue.js`、`release-auth.js`、`client.js`、`package.json`。

## 3. 生成流程

1. 把要部署的代码提交（工作区必须干净，`assertClean` 会拒绝脏树）。
2. 在仓库根运行：

   ```powershell
   node probe/tools/make-build-identity.mjs
   ```

   它执行：`git status --porcelain` 必须为空 → `git rev-parse HEAD` → 对每个受控文件算 SHA-256 → 写入 `probe/build-identity.json`。

3. 单独提交清单（`chore(v5.2-g3.5): build identity manifest for <code commit>`）。
4. 部署这一份树（链接安装 / 复制安装 / 打包），然后重启 Host。
5. 部署后核对：

   ```powershell
   node probe/tools/make-build-identity.mjs --check
   # identity ok: <sourceCommit> (<generatedAt>)   退出码 0
   ```

   以及 `GET .../v5/status` 的 `identity.valid === true` 且 `sourceCommit` 等于第 1 步的提交。

## 4. 加载与冻结（V5.2-G3.5.1 起为"哈希括号"）

G3.5 的初版在 `index.js` 里用静态 `import` 引入 Host 模块，然后在模块体里算哈希。ChatGPT 审查指出这是一个 TOCTOU：ESM 在**实例化阶段**就会读取并解析完整个静态依赖图，之后才执行任何模块体——所以模块体里的哈希读到的一定是"加载之后"的磁盘字节，而不是"加载所用的字节"。若部署目录在 Host 启动期间被替换，可能出现"内存里是旧模块、磁盘是新模块、清单与新磁盘匹配、status 报 valid"的情况。

G3.5.1 把它改成括号式加载（`probe/load-probe.js`）：

```js
const before = inspectBuildIdentity({ root })   // 1. 哈希
const mods = await defaultLoad()                 // 2. 动态 import（此刻才读文件）
const after = inspectBuildIdentity({ root })     // 3. 再哈希
const identity = sealIdentity(before, after)     // 4. 一致才报 ok
```

`index.js` 因此不再静态引入 `queue.js` / `v5-endpoints.js` / `v5-http.js` / `v5-audit.js` / `v5-release.js` / `v5-status.js`，而是在顶部用 top-level await 调用 `loadProbe`。`sealIdentity` 返回深度冻结对象：

- 前后两次哈希一致且清单匹配 → `valid:true`、`verification.consistent:true`；
- 窗口内任何受控文件发生变化（含清单出现/消失）→ `valid:false`、`reason:"source-changed-during-load"`、`mismatch` 列出文件、`verification.consistent:false`。

`verification.method` 固定为 `"hash-bracket-dynamic-import"`。

### 能证明什么、不能证明什么

能证明：括号内的所有 Host 模块（`queue.js`、`v5-endpoints.js`、`v5-http.js`、`v5-audit.js`、`v5-release.js`、`v5-status.js`）是在两次哈希之间被加载的；两次哈希都与清单一致，说明这些字节在窗口开始与结束时相同，因此加载到的就是清单所描述的字节——**除非**文件在毫秒级窗口内被改掉又改回（ABA），或部署方在两次哈希之间原子替换并在结束后换回。

不能证明：

- 入口 `index.js` 与括号之前就已求值的辅助模块（`build-identity.js`、`load-probe.js`）自身的字节——它们的求值发生在第一次哈希之前；
- `client.js`（独立客户端 bundle，不由 Host import）与 `package.json`（在括号前被读取）；
- 没有任何签名/抗篡改能力：能同时改写源码与清单的人仍可伪造一致结果。

因此工程的最终前提是：**部署目录在 Host 启动与模块加载期间必须保持不可变**。部署脚本应先 `--check` 再重启，重启后核对 `identity.valid === true`；如看到 `source-changed-during-load`，说明启动期间目录被动过，应视为部署失败并重试，而不是"偶发"。

Top-level await 的代价：插件的模块求值变成异步（Node 对 ESM 的 TLA 支持，DSH 通过 `import()` 加载插件，会等 TLA 完成）。本阶段未重启真实 Host，因此**该点只做了语法检查与代码审查，未经真实 Host 验证**。

## 5. 为什么它能指认"实际加载的代码"

1. 清单哈希是对**同一目录**下、被 `import` 的同一批文件计算的（模块解析根 = `PROBE_DIR`）；
2. 清单在干净树下生成，`sourceCommit` 就是这些哈希对应的提交；
3. Host 启动时重算并冻结，之后不再受磁盘影响；
4. 部署方只要跑 `--check` 或看 `identity.valid`，就能确认"部署目录里的字节 = 清单里的字节 = 该提交"。

也就是说：**`identity.valid === true` 且 `sourceCommit === X` 表示"这批被加载的文件与 commit X 的构建清单逐字节一致"**。它不能证明"Host 进程内跑的确实是这批字节"到什么程度——这一点由 ESM 单次求值 + 同一路径保证，且清单覆盖了全部会被 `index.js` 直接导入的 Host 模块。

## 6. 边界与失效场景（必须如实说明）

- **不是签名，不能抗篡改**：能同时改写源码与清单的人可以伪造一致结果。它只用于发现"部署/打包/checkout 造成的错配"。
- **清单自身不在受控列表内**：不能让清单哈希自己（自指不可能）。清单的正确性依赖 `--check` 与提交历史；`sourceCommit` 指向代码提交，清单提交是它的子提交，`identity` 不记录清单提交 SHA。
- **只覆盖 probe 目录**：不含 `package.json` 之外的依赖、不含客户端构建产物之外的其它插件。
- **客户端代码也在列表内**（`client.js`）：如果只更新 Host 不更新客户端、或反之，`valid` 会变 `false`——这是有意的"整套一致"要求。
- **降级行为**：清单缺失/损坏/不完整/不匹配时，`valid:false`，`reason` 说明原因，`mismatch` 列出文件；旧客户端只读 `version` 不受影响。
- **必须重启才更新**：不重启 Host 时，`identity` 反映的是启动时加载的代码；磁盘上换了文件也不会变（这正是要修的"G3.4 无法证明"问题的解法）。

## 7. 部署方式与风险

| 方式 | 风险 | 缓解 |
|---|---|---|
| 链接安装（junction/symlink 到源码目录） | 源码目录被切分支/编辑后，清单与文件不一致 | 部署动作 = 切到目标提交 + `--check` 通过后再重启；不一致时 status 会显式报 `source-mismatch` |
| 复制安装 | 只复制部分文件导致清单不完整 | 复制整个 `probe/`（含 `build-identity.json`），复制后跑 `--check` |
| 打包（`files` 列表） | 清单漏打包 | `package.json` 的 `files` 已含 `build-identity.js` / `build-identity.json` / `v5-status.js` |
| 版本升级 | 只改 `package.json` 不改清单 | `package.json` 在受控列表内，升级后必须重新生成清单并重启 |

## 8. 证据类别

- **真实测试**：`probe/test/v52g35-build-identity.test.mjs`（12 例）与 `v52g35-status-identity.test.mjs`（7 例）用真实文件系统与生产模块运行；
- **静态/代码审查**：`probe/index.js` 的接线（模块求值时冻结、status 调用 `buildStatusBody`）只做了语法检查与代码走查——插件模块需要 DSH 的 `ctx` 才能 import，本阶段没有在真实 Host 上加载（按授权禁止重启）。
- 本阶段 **0 次真实 POST**、0 次重启、0 次 WebView 操作、未改动任何真实状态文件。

# R2 最小双向通信原型 — 架构

> 隔离原型。只用 Mock WebView；**没有**接触真实 Host、WebView、浏览器、profile、Junction、旧队列、旧锁或网络。
> 本文所有“通过”仅指隔离测试通过，不代表真实 WebView 通信可用。

## 1. 一张图

```
                    ┌──────────────────────────────┐
   git commit  ───►  │ build-from-git.js            │  只从目标 commit 读文件
   (目标 SHA)        │  git show <sha>:<file>       │  （绝不读工作区）
                    └──────────────┬───────────────┘
                                   │ files
                                   ▼
                    ┌──────────────────────────────┐
                    │ identity.js                  │
                    │  buildIdentity()             │  sourceCommit + files{sha256} + digest
                    │  verifyIdentity()            │  不匹配 → IDENTITY_MISMATCH，拒绝启动
                    └──────────────┬───────────────┘
                                   │ verified identity
                                   ▼
   ┌────────────────────────────────────────────────────────────┐
   │ runtime.js  createRuntime()                                │
   │   1) verifyIdentity(manifest, running files, commit)       │
   │   2) state.js: load/create generation（legacyInherited=false）│
   │   3) assertDisjoint(genRoot, legacyPaths)                  │
   │   4) channel.js                                            │
   └──────────────┬─────────────────────────────────────────────┘
                  │
                  ▼
   ┌────────────────────────────┐        ┌──────────────────────────┐
   │ channel.js                 │  send  │ transport (mock-webview)  │
   │  requestId → command       │ ─────► │  records sent messages    │
   │  状态: sending/sent/       │        │  materialises replies     │
   │        replied/unknown     │ ◄───── │  on a virtual clock       │
   │  awaitReply: 只接受         │ replies│  （无浏览器/无网络）       │
   │   requestId 相同的回复      │        └──────────────────────────┘
   │  unknown 永不自动重发       │
   └──────────────┬─────────────┘
                  │
                  ▼
   generation 目录（独立）: generation.json / channel-state.json / channel-audit.ndjson
   旧状态（%DSH_HOME%\chatgpt-bridge-probe 等）: 不读、不写、不继承；仅作为 legacyPaths 参与“不重合”校验
```

## 2. 模块

| 文件 | 职责 | 关键约束 |
|---|---|---|
| `identity.js` | 从 `sourceCommit + files` 构建身份（sha256 per file + digest）；`verifyIdentity` | 文件名必须安全相对路径；文件缺失/多出/哈希不符/digest 不符 → `IDENTITY_MISMATCH` |
| `build-from-git.js` | 用 `git show <commit>:<path>` 读目标 commit 的文件 | 内容只由目标 commit 决定；与当前 checkout 无关 |
| `state.js` | 独立 state generation；legacy 目录/文件拒绝；路径不重合校验 | `STATE_ROOT_LEGACY` / `STATE_LEGACY_FILE_PRESENT` / `STATE_PATH_OVERLAP` / `STATE_GENERATION_EXISTS` |
| `channel.js` | requestId → command 状态机；发送、回复关联、去重、audit | 同一 requestId 至多执行一次；unknown 不自动重发；回复必须同 requestId |
| `mock-webview.js` | 隔离 transport：虚拟时钟、可编排回复（正常/错误关联/重复/超时） | 不触碰任何真实浏览器接口 |
| `runtime.js` | 组合身份校验 + 隔离代 + 通道 | 身份不符或路径重叠时拒绝创建 |

## 3. 状态机

```
send(requestId)                     awaitReply(requestId)
   │                                     │
   ├─ 已存在: replied  → DUPLICATE_REPLIED（不执行）
   ├─ 已存在: sending/sent → DUPLICATE_IN_FLIGHT（不执行）
   ├─ 已存在: unknown  → UNKNOWN_NO_RESEND（不执行，不自动重试）
   └─ 新建 → sending ──transport accepted──► sent ──同 requestId 回复──► replied
                     └─ timeout/error ─────► unknown（终态；新尝试须新 requestId + attemptOf）
```

- `unknown` 是终态：`awaitReply` 直接返回 `OUTCOME_UNKNOWN`；`send` 同 id 返回 `UNKNOWN_NO_RESEND`；
  只有 `attemptOf`（旧 unknown id）能建立**新 requestId** 的一次性关联（`attempt` +1，审计 `new-attempt`）。
- `awaitReply` 超时（`NO_REPLY`）**不改变** `sent` 状态：发送成功与回复成功是两个可区分的事实。
- 回复必须携带同一 `requestId`；不同 id 的回复记为 mismatch（审计 `reply-mismatch`），绝不完成当前请求。

## 4. 隔离证明（测试覆盖）

1. 生成根目录包含 `chatgpt-bridge-probe` 段 → 拒绝（`STATE_ROOT_LEGACY`）。
2. 生成根目录已存在 legacy 状态文件（`v51-queue.json` 等）→ 拒绝（`STATE_LEGACY_FILE_PRESENT`）。
3. 生成根与 legacy 路径相同/嵌套 → 拒绝（`STATE_PATH_OVERLAP`）。
4. 新建 generation 的 `legacyInherited=false`、`parent=null`；`channel.list()` 为空（不继承旧命令）。
5. 测试在 legacy 目录放一个伪造 `v51-queue.json`，跑完整轮次后其内容逐字节不变。
6. `allowExtraFiles` 默认 false：运行时有未列出的文件 → `IDENTITY_MISMATCH`。

## 5. 明确未解决（真实接入障碍）

| # | 限制 | 说明 |
|---|---|---|
| L1 | 身份是**自证**（self-attest） | 校验代码与被校验代码在同一进程；不能证明“校验前代码未被替换”。需要外部信任根（Host/签名/TPM）才能升级为第三方可验证 |
| L2 | 运行身份无法区分“同内容的另一份拷贝” | `sourceCommit + 哈希` 能发现内容不同，不能证明进程加载的是磁盘上的那一份；真实 Host 场景仍需 Host 侧上报 + 部署目录不可变 |
| L3 | Mock 不是 WebView | 真实发送/读取依赖 V5 客户端与 Host 路由；本原型的锁、队列、去重、unknown 语义需在真实链路上再验证一次 |
| L4 | 无 channel lock / host-restart 语义 | 原型故意不带锁与恢复；真实接入需把 V5.1.1 的锁与 `outcome_unknown` 规则移植进来 |
| L5 | 无真实身份凭据 | 未使用 TPM/DPAPI/生产密钥；身份只是哈希清单，不是密码学证明 |
| L6 | 无消息内容保密 | audit/state 为本地明文 JSON/NDJSON；真实接入需考虑敏感字段 |

## 6. 与真实链路的关系

```
R2 原型（本目录，隔离）                     真实 V5 链路（本轮禁止访问）
  identity ── 同构 ──────────────────────►  build-identity.json / TRACKED_FILES
  generation ── 同构 ────────────────────►  独立 state dir（替代 %DSH_HOME%\chatgpt-bridge-probe）
  channel ── 语义同构 ───────────────────►  /v5/send + /v5/result + client 轮询
  mock-webview ── 替身 ──────────────────►  真实 WebView executeJavaScript
```

原型先固定“语义与边界”，真实接入阶段再替换 transport 并接入 Host 路由、锁与审计。


## 7. R2.1：通道加固（transport 异常与中断恢复）

- transport 结果分类：`accepted` / `rejected` / `timeout` / `exception` / `unknown`（`classifyTransportResult`）。
- 发送前持久化失败 → `STATE_PERSIST_FAILED`，不产生任何外部效果。
- 接受后持久化失败 → status `unknown`（reason `PERSIST_AFTER_ACCEPT`），磁盘上的 `sending` 保留为证据。
- 重启恢复：`sending` → `unknown`（`RECOVERED_SENDING_ON_RESTART`），永不自动重发；`replied` 缺 reply → `STATE_INCONSISTENT`；JSON 损坏或缺字段 → `STATE_CORRUPT`，拒绝启动而不是当空队列。
- 审计写入失败单独计数（`auditFailures`），不影响发送结果。
- transport 明确拒绝 → status `failed`（`TRANSPORT_REJECTED`）；新尝试需要新 requestId + `attemptOf`。
- adapter 契约见 `adapters/contract.js`，WebView 适配准备见 `adapters/WEBVIEW-ADAPTER.md`。

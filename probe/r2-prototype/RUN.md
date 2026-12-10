# R2 原型运行说明（隔离）

要求：Node.js（本机 DSH 自带 node 即可）。无需安装依赖、无需网络、无需浏览器。

```powershell
cd probe\r2-prototype

# 1) demo：身份 → 隔离代 → mock 发送 → 关联回复 → 重复请求被拒
node demo.mjs

# 2) 全部测试（22 条）
node --test "test/*.test.mjs"

# 3) 为某个 commit 生成身份清单（只读 git，不读工作区）
node tools/build-identity.mjs --repo ..\.. --commit <full-sha> --prefix probe/r2-prototype --out version.json
```

## 在代码里使用

```js
import { createRuntime, readPrototypeFiles } from './runtime.js'
import { buildIdentity } from './identity.js'
import { MockWebView } from './mock-webview.js'

const files = readPrototypeFiles(process.cwd())
const manifest = buildIdentity({ sourceCommit: '<40-hex>', files })
const transport = new MockWebView({ replyDelayMs: 300 })
const runtime = createRuntime({
  generationRoot: 'C:\\temp\\r2-gen-1',   // 不得位于 chatgpt-bridge-probe 等 legacy 路径
  legacyPaths: ['C:\\Users\\<you>\\.dsh\\chatgpt-bridge-probe'],
  manifest,
  files,
  transport,
  fresh: true,
})

await runtime.channel.send({ requestId: 'req-0001-aaaa', conversationId: 'conv-1', text: 'ping' })
await runtime.channel.awaitReply({ requestId: 'req-0001-aaaa', timeoutMs: 5000, advance: 500 })
runtime.channel.status('req-0001-aaaa')
```

- `generationRoot` 必须是新目录（或已由 `createGeneration` 建好的代）；不能指向任何 legacy 目录，也不能与 `legacyPaths` 重叠。
- `advance` 只用于 Mock 的虚拟时钟；真实 transport 不需要它。
- 身份不符（commit 不同 / 文件哈希不同 / 文件增减 / digest 不同）会在 `createRuntime` 阶段抛出 `IDENTITY_MISMATCH`，不会进入发送。

## 测试覆盖清单

| 类别 | 用例 |
|---|---|
| 身份 | 确定性 digest、文件篡改、commit 不符、未列出文件、目标 commit 决定字节（临时 git 仓库，worktree 与目标分离） |
| 隔离 | legacy 根拒绝、legacy 文件拒绝、路径重叠拒绝、旧队列不被读取/修改、新代不继承 |
| 双向消息 | 正常往返、重复请求、回复关联错误、错后正确的回复、重复回复去重、无回复 NO_REPLY、重载后状态保留、非法 requestId |
| UNKNOWN | 发送超时→unknown、同 id 拒绝重发、新 requestId + attemptOf 的一次性新尝试、unknown 等待返回 OUTCOME_UNKNOWN |


## R2.1 补充

- 全套测试现在是 40 条（R2 的 22 条 + 加固 13 条 + adapter 契约 5 条）。
- adapter 契约与真实 WebView 接入前未解决项见 `adapters/WEBVIEW-ADAPTER.md`；本轮仍未连接真实 WebView、未调用 Host HTTP。

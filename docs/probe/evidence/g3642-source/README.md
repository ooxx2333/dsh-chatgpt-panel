# V5.2-G3.6.4.2 源码证据包（供独立只读审查）

- 仓库：`ooxx2333/dsh-chatgpt-panel`
- 基线：`e690f6924f1c439bcfd738cc19d15d093d9b1959`
- 目标 HEAD：`b5f7d736b1638fa4153ca133900d4321e9f84b58`
- 分支（目标代码所在）：`fix/v5.2g3642-filesystem-boundary`
- 本证据包分支：`docs/v5.2g3642-source-evidence`（docs-only，从目标 HEAD 拉出，未修改任何生产代码）

## 内容

| 文件 | 对应目标 HEAD 路径 | 说明 |
| --- | --- | --- |
| `00-diff-e690f69..b5f7d73.patch` | — | `git diff --full-index e690f69 b5f7d73` 的完整输出 |
| `files/01-g364-backup.js` | `probe/tools/g364-backup.js` | 完整文件（目标 HEAD blob 字节） |
| `files/02-g364-release.js` | `probe/tools/g364-release.js` | 完整文件 |
| `files/03-g364-identity.js` | `probe/tools/g364-identity.js` | 完整文件 |
| `files/04-g3642-boundary.test.mjs` | `probe/test/g3642-boundary.test.mjs` | 本轮新增测试（17 条） |
| `files/05-g364-architecture.test.mjs` | `probe/test/g364-architecture.test.mjs` | 本轮修改的旧测试 |
| `files/06-g3641-hardening.test.mjs` | `probe/test/g3641-hardening.test.mjs` | 本轮修改的旧测试 |
| `files/07-V5.2-G3.6.4.2-RESULT.md` | `docs/probe/V5.2-G3.6.4.2-RESULT.md` | 本轮报告 |
| `files/08-g3642-boundary-tap.txt` | `docs/probe/evidence/g3642-boundary-tap.txt` | 新增测试 tap 原文 |
| `files/09-g3642-suite-tap.txt` | `docs/probe/evidence/g3642-suite-tap.txt` | 全量 suite tap 原文 |
| `CODE-LOCATIONS.md` | — | 五项实现位置的精确行号 + 完整函数源码 |
| `meta/FILE-MAP.json` | — | 每个导出文件的 HEAD 路径、字节数、SHA256、Git blob SHA-1 |
| `meta/diff.sha256` | — | diff 文件的 SHA256 |
| `SHA256SUMS.txt` | — | 本包所有文件的 SHA256 |

## 路径说明

任务描述里写的是 `probe/g364-backup.js` 等路径；目标 HEAD 上这些文件的真实路径是 `probe/tools/g364-backup.js`、`probe/tools/g364-release.js`、`probe/tools/g364-identity.js`，测试在 `probe/test/`。本证据包按真实路径导出，映射见 `meta/FILE-MAP.json`。

## 导出方式与可复现性

导出使用 `git show <HEAD>:<path>` 直接读取目标 HEAD 的 blob 字节（不是工作区文件），写入 `files/`。因此：

- `files/` 内文件的 SHA256 与 `git show b5f7d73:<path> | sha256sum` 完全一致；
- `meta/FILE-MAP.json` 同时给出 Git blob SHA-1，可用 `git cat-file blob <sha1>` 独立核对；
- 工作区是 CRLF 检出，与 blob 字节不同，属预期差异，不要用工作区文件的哈希对照本包。

核对示例（PowerShell）：

```powershell
git -C <repo> show b5f7d736b1638fa4153ca133900d4321e9f84b58:probe/tools/g364-backup.js |
  ForEach-Object { $_ }
```

## 审查建议顺序

1. `CODE-LOCATIONS.md`：先看五项实现的位置与完整函数，再对照 `files/` 里的完整文件读上下文。
2. `00-diff-e690f69..b5f7d73.patch`：看本轮相对基线的全部改动（含未在代码索引中单列的部分）。
3. `meta/FILE-MAP.json` + `SHA256SUMS.txt`：确认拿到的是目标 HEAD 的字节，而不是工作区或旧副本。
4. `files/07-*.md` 与两份 tap：报告结论与原始测试输出。

## 边界声明

- 本证据包只做读取与导出；未运行任何真实 Host 请求，未重启、未部署、未备份、未恢复、未接触队列 / `outcome_unknown` / `host-restart` 锁；真实环境操作次数为 **0**。
- 测试结果均为隔离测试（`node --test`），不代表真实 DSH 环境行为。

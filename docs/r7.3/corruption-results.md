# R7.3 持久化损坏与索引一致性（第五阶段）

日期：2026-12-12　分支：prototype/v5.2g366-t71r51-b153

## 1. 损坏文件不再静默当成空队列

实现（`bridge-host.js` `loadJobs`）：

- 读文件失败（不存在）→ 正常空启动；
- 内容 JSON 解析失败 → 备份到 `jobs-state.json.corrupt-<ts>`，`jobs.ndjson` 写 `jobs-state-corrupt`（含 backup/bytes/error），host 继续工作，**不自动重发、不崩溃**；
- 恢复后 `jobs-restored` 事件照常。

## 2. 保留策略与幂等索引一致性

`saveJobs()` 现在先按 `MAX_JOBS` 截断任务，再用保留的 `id` 过滤 `byRequest` 索引（`.filter(([, id]) => keptIds.has(String(id)))`），避免「索引还在、任务已删」的悬空指针；索引本身也截到 `MAX_JOBS`。

写入改为 `openSync → writeSync → fsyncSync → closeSync → renameSync`：rename 前先把页写入磁盘，降低「rename 成功但内容还在页缓存」的窗口。

## 3. 证据

| 检查 | 结果 | 证据 |
|---|---|---|
| 损坏文件启动不崩溃 | PASS | `/state` 200，`active=0` |
| 备份文件生成 | PASS | `jobs-state.json.corrupt-1797043604337`（19B） |
| 损坏事件落日志 | PASS | `"event":"jobs-state-corrupt","bytes":17` |
| 恢复合法文件后正常 | PASS | 重载后 `code=b171`、`jobs-restored` |

命令：备份 → 写入 17 字节坏 JSON → 重载插件 → 观测 → 还原。

## 4. 边界

- 损坏时已丢失的 queued 任务无法恢复（文件本身就是唯一真相），这里只保证「不静默、有备份、可人工取证」。
- 未做断电级（power-loss）验证；fsync 只覆盖文件页，目录项未 fsync。

# V5 审查结论（冻结）

日期：2026-12-09
审查对象：`probe/v5-bidirectional` @ `fc1b658a4c530ce0cf72937d840322605b2c42fb`
代码实现提交：`8e8ba605d36b391fbda6375daa8116da1255a51e`
审查方式：GitHub 上的提交补丁 + 报告，静态只读；未本地复跑 42 项测试，未独立复现现场。

## 一、总体结论

| 层级 | 结论 |
|---|---|
| WebView 定位与执行 | 通过 |
| 页面状态读取 | 通过 |
| 回复 Markdown 提取 | 通过 |
| 单次真实发送 / 单次真实回复读取 | 通过实测 |
| 多 Tab 隔离 | 通过本次实测 |
| 身份校验 / 用户消息归属 / Assistant 回复归属 | 有阻断缺口 |
| 超时及迟到回调 / 多实例互斥 / Host 队列生命周期 | 未完成 |
| **V5 完整验收** | **不通过** |
| **正式插件发布** | **不授权** |

结论定级："最小双向通信链路成立；存在 4 个 P1 可靠性问题（2 个属发送安全边界），暂不进入正式插件开发。"

## 二、四个 P1（阻断）

### P1-1 身份缺失时放行发送
`probe/client.js:1034`

```js
if (baseline.conversationId && baseline.conversationId !== wanted) {
```

DOM 侧 `conversationId` 为 `null` 时条件不成立 → 继续 `guestSend`。要求：URL、DOM 两侧的 conversationId **都必须存在且等于目标**，WebView URL 与页面 `location.href` 一致；任一缺失/不一致 → `CONVERSATION_MISMATCH`；插入前再确认一次。

### P1-2 自动发送清空用户草稿
`probe/client.js` `guestSend`：`selectNodeContents` + `execCommand('delete')` + `insertText`，无"输入框是否为空"检查。要求：baseline 读 composer，非空 → `COMPOSER_NOT_EMPTY`，不清空、不覆盖、不发送；插入后做归一化全文精确比对（不能只比长度）。倾向始终拒绝覆盖用户草稿，不做自动备份恢复。

### P1-3 回复关联跨轮次兜底
`probe/client.js:356-362`：同 turn 无 assistant 时回退 `pool = fresh.filter(node => node.index > userIndex)`；且 `userIndex`（用户消息索引）与 `node.index`（assistant 索引）属不同索引空间，不可比较。要求：同 turn 恰好一个才可认领；同 turn 多个 → `AMBIGUOUS_REPLY`；同 turn 没有 → 继续等或超时；`userTurnIndex` 缺失不得降级为文档顺序认领（如需兼容则单独低置信度状态）。

### P1-4 用户消息匹配过宽
`probe/client.js:1091-1095`：取前 40 字符做 `includes`/前缀包含，且 `fresh.find(...)` 静默取第一个。要求：完整归一化文本精确匹配；多候选 → `AMBIGUOUS_USER_TURN`；不得以部分前缀匹配作为发送成功的充分证据。

## 三、两个 P2（下一阶段）

- **P2-1 超时缺任务隔离**：`callInGuest` 的 8s 只约束调用方，不取消 `executeJavaScript`；`runV5` 各异步阶段未校验实例 epoch；旧实例拿过命令后即使 `__chatgptBridgeActive` 易主也不会停。建议 epoch + request 状态机：每实例 epoch、每请求记录启动 epoch、跨异步边界校验、WebView 销毁/重建使旧 epoch 失效、迟到结果只丢弃、已发出的发送超时标 `SEND_OUTCOME_UNKNOWN` 且**不得自动重发**。
- **P2-2 Host 队列生命周期不全**：`probe/index.js` 只拒 `pending`，`claimed` 后可再入队；缺 `claimed → running → completed/failed/timeout/outcome_unknown` 收敛、租约与过期、迟到回报幂等、终态不可覆盖。

## 四、保留的设计（不推倒）

指定 conversationId 才领目标 Tab；多 Tab 命中拒绝发送；历史 assistant messageId baseline 排除；`data-final-response` 才算完成；`stabilized-uncertain` 不算完成；messageId 去重（需配合 Host 生命周期）；Host/Client build 匹配；8s guest 超时；不自动切换 Tab；不自动重试发送。

## 五、测试缺口（比新增成功路径更有价值）

DOM conversationId 为 null 必须拒绝；URL 与 DOM 不一致必须拒绝；baseline 后 URL 变化必须拒绝；composer 有草稿不得覆盖；同前缀两条用户消息必须拒绝歧义；有 turnKey 无同轮回复不得兜底；同时两条匹配用户消息必须拒绝；旧实例领任务后新实例加载旧实例不得继续；guest 超时但底层迟到成功不得重复发送/错误完成；claimed 后再次提交不得并发。

## 六、下一阶段

**V5.1：发送安全与请求归属加固。** 范围仅限：严格身份校验（缺失即拒）、禁覆盖草稿、用户消息精确匹配与歧义拒绝、Assistant 只认同 turn、epoch 隔离旧实例与迟到回调、Host 队列完整生命周期与互斥。先做静态/模拟故障测试，再考虑真实手操交叉、慢速生成、断网验证。

## 七、固定状态

- 本文件只记录审查结论，不包含任何代码修改；`8e8ba60`、`fc1b658` 保持原样。
- 未开始 V5.1 修改；等待单独授权后再动代码。

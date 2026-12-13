# R9 项目化：一个项目 = 一个仓库 + 一个 ChatGPT 会话

## 为什么

用户同时做「量化」和「momo」两个项目，需要并行、且上下文不能串。R8 已经能让两个
ChatGPT 页签同时各跑一个任务；R9 把「哪个页签对应哪个项目」变成显式配置，而不是靠
粘贴链接临时指定。

## 数据模型

```
projects.json  (在 DSH_HOME/chatgpt-panel/bridge/ 下)
[
  { "id": "p-xxxx", "name": "量化", "repo": "D:\\quant", "conversationId": "6b1c…" },
  ...
]
```

- 一个项目绑一个仓库、一个 ChatGPT 会话；`启动` 只发到本项目的会话，交接包按本项目仓库生成。
- `conversationId` 就是 ChatGPT 的会话 UUID（`/c/<id>` 里的那段）；没绑会话的标签会标「未绑定会话」。

## 面板

- 协同卡片上方是**项目标签页**：点一下切项目，再点当前标签进入编辑（名称 / 仓库 / 会话）。
- `+ 项目` 新建；编辑态可删除。
- `复制会话 ID` 复制当前项目的 ChatGPT 会话 UUID，别的会话可以拿它接着聊。
- 标签上的运行数来自 `/state.inFlight` 按 `job.projectId` 归组（R9 起任务带 projectId）。

## 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/bridge/projects` | 列出项目 |
| POST | `/bridge/projects` | 新建/更新 `{id?, name, repo, conversationId}` |
| DELETE | `/bridge/projects?id=` | 删除 |
| GET | `/collab?action=brief&project=<id>` | 用该项目仓库生成交接包，默认会话也用它的 |

## 已知取舍

- 一个项目一个会话 → 项目内天然串行；跨项目并行受 webview 数限制（现在 2 个页签 = 2 路）。
- 会话 UUID 手填容易错；下一步可以做成「从当前页签一键捕获」。

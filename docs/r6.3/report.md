# R6.3 多轮关联验证报告

生成时间：2026-12-11 21:16:54
桥接：端口 64723，client code=b154
会话：6b1ad9b7-e570-83ec-8229-082f53debb03（专用测试会话）

## 1. 第二轮真实往返

- 状态：done；耗时：5731 ms；turnKey：7bc1382b-7bcc-4ab2-ad81-bfcfb3c73b02
- 回复里出现标记「关联测试 B」：True
- 回复长度 6 字，hash=566d074e（正文不落盘）

## 2. 扫描前后对比

| 项 | 发送前 | 发送后 |
|---|---|---|
| turns | 4 | 2 |
| users | 4 | 2 |
| assistants | 4 | 2 |
| finals | 4 | 2 |

> 注：ChatGPT 页面会对长对话做虚拟化渲染，扫描只覆盖当前挂载的轮次（本次发送前 4 轮、发送后 2 轮）。因此「复扫稳定」只证明可见样本不漂移，不证明全部历史轮次稳定。

## 3. 最近两轮关联（脱敏）

| index | turnKey | user.len | user.hash | assistant.len | assistant.hash | messageId | sameTurn |
|---|---|---|---|---|---|---|---|
| 0 | b1c458c1-8426-47a7-b919-3e47cdad195e | 505 | a0f9e85d | 1521 | 32245f4d | f4ca9f3b-84e0-4c25-852f-cd45f739007d | True |
| 1 | 7bc1382b-7bcc-4ab2-ad81-bfcfb3c73b02 | 30 | 22a9b7e5 | 6 | 566d074e | f38aa4bb-6ba9-4b42-8532-c0e163c6a935 | True |

## 4. 验收项

| 验收 | 结果 |
|---|---|
| round2_real_reply | True |
| round2_marker_present | True |
| prev_row_has_assistant | True |
| last_row_has_assistant | True |
| prev_same_turn | True |
| last_same_turn | True |
| turn_keys_distinct | True |
| message_ids_unique | True |
| no_duplicates | True |
| rescan_stable | True |
| turnkey_matches_ask_meta | True |

## 5. 结论

判定：**PASS**（rescan_stable 用于证明重复扫描不漂移）

## 6. 复现

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File tools\r6.3-test.ps1
```


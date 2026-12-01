# 会话 01a1b171 流程分析（图像上下文视角）

- 会话文件：`~/.pi/agent/sessions/--D--AgentGround--/2026-11-06T15-19-18-528Z_01a1b171-5af2-72e9-b905-42f2ce75f28e.jsonl`
- 规模：463 行条目 / **160.0 MB**（单行即一条消息，图像全为内联 base64）
- 模型：`cliproxy/deepseek-flash`，thinking `max`；cwd `D:\AgentGround`
- 时间跨度：2026-11-06 15:19 → 18:33 UTC（约 3h14m）
- 起止状态：任务是「用 StartLux-4B 决策模型实时玩明日方舟视相博物馆·演化」，结束时仍在拖拽部署调参阶段

## 1. 任务与流程图

用户指令（首条）：用 startlux 4b 做实时决策模型，操作 MuMu 模拟器里的明日方舟当前活动，写策略实时玩游戏。

实际执行被拆成 5 个阶段，全部围绕「截图 → 看图 → 点屏幕」的闭环：

| 阶段 | 时间 | 内容 | 图像动作 |
|---|---|---|---|
| A 环境侦查 | 15:19–15:33 | 找 adb / MuMu / LM Studio / HF 可达性 / 找 startlux 权重仓 | 首次 `screencap` + `read`（1 张） |
| B 控制链打通 | 15:33–16:01 | `scratch/ak-play` → `projects/ak-evolution-agent/scripts/ak.py`；tap/swipe/shot 封装 | 每步一图，共 11 张 |
| C 实战侦察（教程锁 UI） | 16:01–17:19 | 教程只允许指定操作，误判为「输入无效」；试 `input tap` / `keyevent` / `motionevent` / `swipe`；并发下 4B 权重（hf → hf-mirror → curl 续传）、试编译 llama.cpp（缺 cublas 头）→ 改用 Windows 预编译 ik_llama | 密集看图，含 md5 比对、`ffmpeg crop` 二次读图 |
| D 重启恢复 | 17:19–17:42 | 输入彻底失效 → HOME 生效 → 判为游戏锁输入 → `am force-stop` + MuMuManager `control restart`（12 分钟） | 启动各阶段逐图确认 |
| E 重新进关 + 推理栈 | 17:42–18:33 | 重启后重新走标题/登录/活动/编队/进战斗；起 llama-server(12346) + `gguf_server`(8090)；再次试拖拽部署 | 全程逐图 |

循环形态始终是：

```text
adb screencap → read <png> → (看图) → bash: input tap/motionevent → adb screencap → read <png> → ...
```

每一步都要一张全新截图，**图像是这条流水线唯一的「世界状态」通道**。

## 2. 图像流实测数据

| 指标 | 数值 |
|---|---|
| 图像块总数 | **64**（全部来自 `read` 工具的 toolResult） |
| base64 字符总量 | **158.1 MB** |
| 解码后 PNG 总量 | 约 118.6 MB |
| 单图均值 | base64 2.47 MB / PNG ≈1.85 MB（1080×1920，RGBA） |
| 图像占会话文件体积 | **98.8%**（160.0 MB 中 158.1 MB） |
| 图像来源 | `read` PNG 截图（`ak.py shot`）+ 2 次 `ffmpeg crop` 放大裁片 |

补充观察：

- 工具侧已有 md5 去重意识（`md5sum` 比对判断「界面有没有变」），但只是**文本层面的去重判断**，图像字节仍然每次整份进上下文。
- 出现「同一画面读两次」的情况：裁片 `crop_map.png`、`zoom_cards.png` 都是对已读图的再读取，等于同一视觉信息在窗口里出现 2–3 份。
- 会话中每次 `read` 一张图，几乎必然在 1–2 轮内触发一次压缩（见下）。

## 3. 上下文插件（pi-dcp 0.11.0）实测行为

会话内 `pi-dcp-state` 快照 19 次，全部为：

```
pruneTools: []
stats: { pruneTokenCounter: 0, totalPruneTokens: 0, toolsPruned: 0, messagesCompressed: 0 }
```

- `context_edit` 条目 **25 次**：逐条核对 `targetId`，**全部指向 content 为空的 assistant 消息**（清空 assistant 空回复），没有一次作用在图像或 toolResult 上。
- `compaction` 条目 **15 次**，相邻间隔（分钟）：

```text
50.8, 17.9, 2.2, 2.4, 2.4, 3.0, 3.2, 2.3, 3.5, 3.9, 9.3, 34.8, 11.8, 4.0
```

  即：中段**每 2–4 分钟压缩一次**，151 分钟内 15 次。每次压缩都要对整段前缀做一次 LLM 摘要请求，并把上下文重建为「摘要 + firstKeptEntryId 之后的消息」。

结论：**DCP 在这类会话里只有「压缩」这一个杠杆在生效，而压缩是破坏前缀（缓存）最彻底的操作**；它的 tool-output 剪枝从未触发，即便触发，其占位符是固定文本 `[Output removed to save context - information superseded or no longer needed]`（`src/messages/prune.ts:PRUNED_OUTPUT_TEXT`），**不可恢复**——如果作用在图像上，等于把视觉证据直接烧掉。

## 4. 根因拆分

1. **图像没有生命周期**：64 张图从入窗到会话结束都按「图像」形态存在，直到被 compaction 整段吞掉；没有任何「移出窗口 → 落盘 → stub」的中间态。
2. **compaction 成为唯一的泄压阀**：图像 ~2k tokens/张（按 provider 常见 tile 计费），keepRecentTokens 默认 20k，等于「最近 6–8 张图」；再拍 2–3 张就再次越线 → 2–4 分钟一次压缩 → 每次压缩都重写整个前缀，prompt cache 从未命中过一段长前缀。
3. **压缩后不可回溯**：摘要里没有资产指针，模型无法「回看第 12 号的界面」；只能重新截图 → 又产生新图 → 又压缩。这是**自增强的增长回路**。
4. **会话文件不可用**：160 MB 的 jsonl，`/resume`、树导航、任何全量读取都很痛；图像占比 98.8%。

## 5. 由此确定的设计约束

- 图像必须在**离开窗口时**变成**可回溯的 stub**（含落盘路径），而不是被压缩吞掉或替换成不可恢复文本。
- 「哪些图还在窗口里」必须由**单调前进的前沿**决定，且 stub 一经生成就**字节不可变**，否则每次请求都在中段改动内容，前缀缓存永远作废。
- 与 DCP 的关系不能是「并列抢着改 messages」：DCP 在 `context` 阶段改写、以 compaction 重建前缀，图像插件必须能**在其改写结果之上**工作，并在顺序不可控时仍保持最终 payload 一致。

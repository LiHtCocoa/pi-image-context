# pi-image-context 设计草案（图像上下文管理插件 + 上下文管理器 adapter）

状态：M1–M4 已实现，24 个测试通过；M5（真实会话回放）待做。实现入口 `src/index.ts`，测试 `test/`。事实依据见 [会话 01a1b171 流程分析](session-analysis-01a1b171.md) 与 pi 1.4.0 / pi-dcp 0.11.0 源码。

## 1. 目标 / 非目标

目标

1. 图像**移出滑动窗口即落盘**，并在原位替换为**不可变 stub**（含资产指针与复读方式）。
2. 任何时刻进入 provider 的可见图像数量 ≤ `visibleImages`（可配置，含模型上限兜底）。
3. 请求级 **前缀不可变**：序列化后的 provider payload，其前缀在相邻请求间保持不变，唯一允许变化的位置是**单调前进的前沿（frontier）**。
4. 与上下文管理插件**协同而非竞争**：本插件在其改写结果之上工作；DCP 是默认 adapter，未来其它管理器新增 adapter。
5. 会话文件不再被 base64 图像撑大（可选模式）。

非目标

- 不做图像内容理解/摘要（不调模型描述图片）。
- 不替换 DCP 的压缩/剪枝策略，不接管其状态与命令。
- 不修改 pi 内核，不改 provider 行为。

## 2. 不变量（实现与测试的唯一真理源）

| ID | 不变量 | 违反后果 |
|---|---|---|
| I1 | **资产不可变**：asset 键 = 模型实际看到的那份字节的 sha256；落盘后只读，同 sha 只有一份 | 复看时图变了 |
| I2 | **occurrence 一次性**：每个图像块首次出现时分配单调递增 `oc#N`，永不复用、永不回退 | 引用错位 |
| I3 | **窗口单调（不回滚）**：一旦从 live 转 stub，永远 stub；重新看图必须产生**新** occurrence | 中段反复改写 |
| I4 | **stub 字节不可变**：`stubText = f(asset, occurrence)`，只用白名单字段；禁止窗口序号、"还剩几张"、"N 轮前"、`now()`、相对路径 | 缓存永久失效 |
| I5 | **幂等 / 顺序无关**：`apply(apply(x)) = apply(x)`；与 DCP 的加载顺序无关，最终 payload 逐字节相同 | 双写、抖动 |
| I6 | **前缀单调**：`commonPrefix(payload_t, payload_{t+1}) ⊇ [0, frontier(t))`，且 `frontier(t)` 单调不减 | 每轮全量重算 |

`frontier(t)` 定义：第 t 次请求中**最后一个非 live occurrence 所在消息的末尾偏移**。直观地说：只有当新图把某张旧图挤出窗口时，才允许在 frontier 处改动一次；此前所有字节冻结。

## 3. 架构：三层 + adapter 链

```text
       provider payload
              ▲
   ┌──────────┴───────────┐
   │ 3. egress            │  pi.on("context_with_system")   ← 保证在所有 context 处理器之后
   │   live→image, stub   │
   └──────────┬───────────┘
   ┌──────────┴───────────┐
   │ 2. ledger            │  pi.appendEntry("pi-image-ctx-state") + assets/*.png
   │   asset / occurrence │  session_start 恢复, session_compact 对账
   └──────────┬───────────┘
   ┌──────────┴───────────┐
   │ 1. ingress           │  pi.on("tool_result")  （也覆盖 user 消息里的 image 块）
   │   落盘 + 占位        │
   └──────────────────────┘
```

### 3.1 为什么是这两个 hook（顺序保证来自 pi 本身）

- `context_with_system` 的语义（`dist/core/extensions/types.d.ts`）：

  > Fired before each LLM call, **after every `context` handler has run** and Pi has restored the
  > prompt and tool state. `messages` is the full transcript including system messages.

  DCP 在 `context` 里返回 `{ messages }`。把 egress 放在 `context_with_system`，就**必然**跑在 DCP 改写结果之上，**不依赖扩展加载顺序**。这是「在其上修改」唯一可靠的机制，也是 adapter 设计的地基。

- `tool_result` 的语义：`content: (TextContent | ImageContent)[]` 可整体替换，且发生在 pi 做图像规范化/入库之前（`core/agent-session.d.ts` 注明该处同时处理 `tool_result` 处理器与图像规范化）。ingress 在此落盘与占位，与任何上下文管理器无关。

- 唯一例外：若未来某管理器**也用** `context_with_system`，顺序就回到加载顺序。此时由 `adapterOrder` 配置显式声明，并由测试 T4 覆盖两种顺序。

### 3.2 Adapter 契约

```ts
export interface ContextManagerAdapter {
  /** 稳定标识，用于 config.adapterOrder 与日志，如 "dcp@0.11" / "builtin" */
  readonly id: string;
  /** 探测该管理器是否生效，以及它对我们的占位符/图像做了什么 */
  probe(ctx: ProbeContext): AdapterProbe;
  /** 该管理器已吞掉/改写掉的 occurrence（不得再展开为图像） */
  dropped(occ: Occurrence, probe: AdapterProbe): boolean;
  /** 会话事件对账：compaction / context_edit / session_tree */
  reconcile(entries: SessionEntry[], ledger: Ledger): void;
  /** 需要注入的、会话内稳定的系统段落（可为空） */
  systemSection?(): string | undefined;
}
```

`AdapterProbe` 至少包含：`enabled`、`prunedToolCallIds`、`compressedBlockAnchors`、`lastCompactionId`。

装配：`adapters: ContextManagerAdapter[]`（默认 `[DcpAdapter, BuiltinAdapter]`）。egress 只对「所有 adapter 都未吞掉」的 occurrence 做窗口计数与展开。

### 3.3 DCP adapter 的 5 条冲突规则

1. **被剪枝的 toolResult 不复活**：内容等于 DCP 的 `PRUNED_OUTPUT_TEXT`（`src/messages/prune.ts`）时，`dropped()=true`；egress 既不再展开成图像，也不重写 stub——尊重管理层的 token 决策，ledger 仍保留 asset 供 `read` 复取。
2. **压缩摘要里的 marker 由 `summaryMarkers` 决定**：v0.2.0 起不再一律不动。摘要里的 marker 被识别为“同一 asset 的新一次出现”（新 slot → 新 ordinal），默认 `revive`（按窗口策略渲染图像/dup/stub），`pointer` 只给冻结 stub（不占窗口名额，`forceStub`），`ignore` 保持字节不动。三种模式都不改摘要的其余文字；作为交换，`systemSection()` 仍给模型一条会话内固定的压缩约定：压缩/摘要时必须原样保留形如 `⟦imgctx oc#17 sha:…⟧` 的字面量。
3. **`session_compact` 对账**：与 DCP 处理 `byRawId/byRef` 的方式同构——保留 ordinal 与 asset，只重建 entryKey→occurrence 的索引，**不重置 `nextOrdinal`**。
4. **不碰别人的文本**：只处理 `type==="image"` 的块与我们自己的占位符/stub 行；DCP 的 nudge、guidance、message-id 注入原样保留。
5. **顺序不可控时**：若探测到 DCP 也在 `context_with_system`，按 `adapterOrder` 执行；缺省把我们的 egress 排最后（`adapterOrder: ["dcp"]`）。

### 3.4 未来管理器的接入方式

新增一个管理器 = 新增一个 adapter（`probe/dropped/reconcile/systemSection`）+ 一行 `adapterOrder`，**不改核心**。测试矩阵要求新 adapter 复用 T4（顺序无关）与 T5（吞掉不复活）。

### 3.5 pi-dcp 1.x 与 0.11 的差异清单

同一个 adapter id `dcp` 同时覆盖两代，`probe.flavor` 报出实际探测到的一代，`pi-dcp` 是 `dcp` 的别名。差异与对策：

| 维度 | `@pi-vault/pi-dcp` 0.11 | `pi-dcp` 1.x | 本插件的对策 |
|---|---|---|---|
| 状态条目 | `pi-dcp-state` | 每个块一条 `pi-dcp:block`（schema v1） | `detectDcpFlavor()` 从分支尾部扫描两者，只用于诊断/flavor，不参与渲染 |
| 剪枝占位 | 固定文本 `[Output removed to save context …]` | `[DCP deduped: …]`；supersede/purge 只改 toolCall arguments，不影响 content | `isDcpDroppedResult()` 同时认两种，命中即记 `droppedSlotPrefixes`，不复活 |
| 压缩产物 | 由 compaction 决定 | 折叠区间 → `role:"user"`、**content 为纯字符串**的 `[DCP Block #bK \| depth \| priority \| covers \| title]` + 摘要；相邻 synthetic 块会合并进 active user 消息 | 把 string content 与数组合并同等对待（`rawContentOf`），marker 扫描照常 |
| 别名注入 | 向消息文本插入引用 id | 向每个 active 消息的**最后一个 text block** 追加 `\n@mN@` | `parseMarker()` 容忍尾部别名（`^@[mb]\d+@$`），否则每次请求都会丢图（T14 回归） |
| 嵌套块 | 无 | `compress` 可把 `bK` 再折叠成更深层块 | 无需特殊处理：被折叠的消息从 payload 消失，对应 occurrence 自然转 `orphan` |

验证：T14–T19（`test/pi-dcp.test.ts`，用 `test/fixtures/pi-dcp.ts` 复现 1.x 的可观察行为）+ `test/compat.test.ts` 单测 + README「Live acceptance」的真实 pi 1.7.0 + pi-dcp 1.0.0 运行。

## 4. 数据模型

```ts
type Asset = {
  sha: string;            // sha256(模型实际看到的字节)
  mime: string;           // image/png
  w: number; h: number; bytes: number;
  path: string;           // 绝对路径，落盘后只读
  createdAt: string;      // ISO，取自资产首次出现时刻
  origin: { tool: string; toolCallId?: string; sourcePath?: string };
};

type Occurrence = {
  oc: number;             // 单调递增序号
  sha: string;
  entryKey: string;       // 稳定键（message id / toolCallId），压缩后仍可对齐
  state: "live" | "stub" | "dropped";
  stub?: string;          // 一旦生成即冻结
};
```

落盘布局（资产全局内容寻址 + 每会话账本，`/resume`/fork 均可恢复）：

```text
<agentDir>/image-context/assets/<sha256>.<ext>   # 只读、跨会话共享、含 <sha>.json 元数据
<sessionDir>/imgctx/ledger.json                  # 原子写（tmp + rename）：occurrences / stub / nextOrdinal
```

marker 自带 `sha` 前 12 位，因此账本丢失时（fork、手工清理）仍能凭 sha 从全局资产库复原图片。

stub 文案（白名单字段，逐字节稳定）：

```text
[img stub oc#17 sha:a1b2c3d4e5f6 1080x1920 image/png 1.85MB captured 2026-11-07T00:12:03Z]
file: D:\AgentGround\projects\ak-evolution-agent\...\imgctx\assets\a1b2c3d4e5f6.png
re-view: read "D:\...\assets\a1b2c3d4e5f6.png"
```

## 5. 窗口策略

```ts
function plan(ledger: Ledger, cfg: Config, probe: AdapterProbe): Plan {
  const eligible = ledger.occurrences.filter((o) => !isDropped(o, probe));
  const live = new Set(eligible.slice(-cfg.visibleImages).map((o) => o.oc));
  const plan: Plan = { render: new Map(), newlyStubbed: [] };
  for (const o of ledger.occurrences) {
    if (o.state === "stub" || o.state === "dropped") { plan.render.set(o.oc, o.stub ?? null); continue; } // I3
    if (live.has(o.oc)) plan.render.set(o.oc, "image");
    else {
      o.state = "stub";
      o.stub = stubText(ledger.assets.get(o.sha)!, o);   // 一次性冻结（I4）
      plan.newlyStubbed.push(o.oc);
      plan.render.set(o.oc, o.stub);
    }
  }
  return plan;
}
```

配置（`~/.pi/agent/extensions/image-context.json`，项目可覆盖 `.pi/image-context.json`）：

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | |
| `visibleImages` | `3` | 窗口内可见图像数；`0` = 全部 stub（模型只能按需 `read`） |
| `ingressPersist` | `"placeholder"` | `"placeholder"`：入库即占位（会话文件不含 base64）；`"keep"`：保留图像块只落盘（egress 负责 stub） |
| `sources` | `{toolResult:true, userMessage:true}` | 覆盖哪些来源的 image 块 |
| `dedupeIdentical` | `true` | 窗口内同 sha 只展开一份 |
| `respectModelLimit` | `true` | 以模型 `inputLimits.images.maxPerRequest` 为硬上限（pi 尚未强制执行，见 docs/models.md:102） |
| `adapterOrder` | `["dcp"]` | |
| `systemHint` | `false` | 会话稳定的系统段：要求模型压缩时保留 `⟦imgctx oc#N⟧` |
| `failOpen` | `true` | 落盘失败时保留原图像块并告警，绝不静默丢图 |

## 6. 与 pi 的兼容点与缺口

- 运行环境实测：pi **1.4.0**（`@earendil-works/pi-coding-agent`），pi-dcp **0.11.0**（peer `^1.2.0`）。`tool_result` / `context_with_system` 均已存在。
- 图像缩放：`inputLimits.images.resize` 在**入窗前**生效且「encoded once」，改变模型不会重写历史图像（docs/models.md:83-102）。因此资产必须落盘「模型实际看到的 base64」，不能落原文件后重编码，否则复看字节不同（违反 I1）。
- compaction 语义：`reserveTokens=16384`、`keepRecentTokens=20k`，压缩后写入 `CompactionEntry`（含 `firstKeptEntryId` 与 `systemMessage` 检查点），**原始条目不被修改**（docs/session-format.md:134/248）。所以：
  - 压缩会重建前缀（无法避免）→ 本插件的价值之一是**让压缩不再被图像触发**（把 2–4 分钟一次压到几乎不发生）；
  - 只有 `ingressPersist:"placeholder"` 能真正缩小会话文件（压缩不改写原始条目）。

## 7. 集成测试矩阵

**捕获点**：`pi.on("before_provider_request")` 的 `event.payload`（真实 provider 字节）→ 规范化（键排序、去掉时间戳/请求 id）→ 逐消息 hash 数组 → 前缀比较。测试用 `createAgentSession` + 测试专用 fake provider（脚本化返回带 toolCall 的 assistant 消息 + 真实 PNG 文件），离线可跑。

| 用例 | 断言 | 覆盖不变量 |
|---|---|---|
| T1 窗口容量 | 任意请求 payload 内 `type==="image"` 块数 ≤ `visibleImages`（含 dedupe 与模型上限） | I3 |
| T2 stub 不可变 | oc#k 首次变 stub 后连续 20 轮，其所在消息 hash 恒定 | I4 |
| T3 前缀单调 | `commonPrefix(t, t+1)` 长度 ≥ offset(frontier(t))；`frontier` 序列单调不减；且 `frontier` 之后只允许追加 | I6 |
| T4 顺序无关 | `[image-context, dcp]` 与 `[dcp, image-context]` 两种加载顺序产生**逐字节相同**的 payload（含 DCP 注入的 message-id/nudge） | I5 |
| T5 DCP 吞掉不复活 | 让 DCP 剪枝一条含图 toolResult → 之后请求中该 oc 始终为 stub/absent，图像块总数不增；且 `session_compact` 后 `nextOrdinal` 不重置 | I2/I3 |
| T6 去重 | 同一 PNG 读 2 次 → 1 个 asset、2 个 occurrence；窗口内只展开 1 份图像 | I1 |
| T7 恢复 | `/resume` 后第一次 payload 与中断前最后一次共前缀一致（差异仅在 frontier 之后） | I6 |
| T8 失败回退 | 资产写失败（只读目录/磁盘满）→ 原图像块保留 + 告警；请求不中断 | failOpen |
| T9 体积 | `ingressPersist:"placeholder"` 下会话文件图像字节数为 0，且复看（`read` stub 路径）产生新 occurrence | I1/I3 |

附加：T10 长跑回归——用 01a1b171 的 64 张真实截图重放一个 40 轮读图循环，断言全程 `compaction` 次数 = 0（对照实测 15 次）。

## 8. 里程碑

| M | 内容 | 出口条件 |
|---|---|---|
| M1 | ledger + stub + egress（`ingressPersist:"keep"`，纯 `context_with_system` 层） | T1/T2/T3 绿 |
| M2 | ingress 落盘 + 占位模式 | T6/T8/T9 绿 |
| M3 | DcpAdapter + 顺序矩阵 | T4/T5 绿 |
| M4 | `/resume`、`session_tree`、`context_edit` 对账 | T7 绿 |
| M5 | `/imgctx` 状态与 UI、文档、真实会话验证 | T10 绿 |

## 9. 未决问题

1. `visibleImages` 默认值：3 是猜测；建议用 T10 实测「画面判读正确率 vs 压缩次数」曲线后定。
2. `ingressPersist` 默认取 `"placeholder"`（会话瘦身 + 可恢复）还是 `"keep"`（更保守，不动历史消息结构）？
3. `stubMode: "text+thumb"`：附带 64px 缩略图可提升视觉记忆但会产生额外图像 token；默认关闭，待测。
4. 是否需要 `/imgctx gc` 与跨会话共享资产库（同一 sha 跨会话复用，避免重复落盘）。
5. 目标项目命名与发布形态：`projects/pi-image-context` 作为独立 pi 包（`pi install -l`），还是并入 `pi-context-sanitizer` 的插件族？

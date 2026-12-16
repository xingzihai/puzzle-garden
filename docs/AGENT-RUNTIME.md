# Agent 运行时

本文说明构建 / 建模 agent 的单一循环、工具、提示、护栏、LLM 客户端、沙箱与记录。体素与建模共用同一个 runner，只替换 target。

## 1. 单一 runner

`runRun(input, deps)` 是一次 run 的唯一主循环。体素 target 与建模 target 都通过 `RunnerTarget` 接口接入，不实现第二个循环。

一次 run 的顺序：

1. 校验 `RunLimits`；GPT 特许运行必须 `maxCostCny = 0` 且不接草模子运行。
2. 写 `run.start`（题面 hash、seed、mode、limits、版本、配置、`replayInputs`）与 `prompt.system`（system 文本、工具 JSON、离线 token 估算）。`replayInputs` 用 blob 引用保存影响提示 / 工具 / 初始消息的公开输入（variant、model、initialDraft、initialDesign、initialBuildSheet、requireDesign、designAuthority、initialImages），不保存 apiKey 或 live 配置；旧记录可缺该字段。`--gates` 门槛配置与 massing host 不写入 `replayInputs`，回放带门槛 / 草模工具的 run 需重新传 `--gates` 并接入相同宿主。
3. 若有种子稿，写 `code.version(seed)`。
4. 组装消息：`system` + `user(题面)`；设计交接时追加第三条 user（`design.md` / BuildSheet / 渲染图）。
5. 每轮：
   - 写 `turn.start { elapsedMs }`。
   - 请求前护栏 → `reserveFor` 计算 `max_tokens` 与预留 → 写 `llm.request`。
   - `client.complete`：流式；`onDelta` 做退化检测；`beforeRetry` 问护栏；墙钟与外部取消通过合并 `signal` 取消请求。
   - 写 `llm.attempt` / `llm.response`。
   - 工具分发（顺序、逐个校验 JSON / schema；取消与墙钟信号透传）；写 `tool.call` / `tool.result`。
   - 退化取消时插入替代消息；轮末护栏。
   - 事实行 + 本轮图片追加到消息。
   - 若已提交，写交付并结束；否则继续。
6. 写 `run.end`（停止原因、failure、可选 `cancel` 取消位置、合计）与 `trace.json`（临时文件 + `rename` 原子写），关闭 store。

关键设计：

- 回放（strict）：CLI `--replay` 自动从 `run.start` 恢复 seed / model / variant / 初始稿 / 设计 / BuildSheet / designAuthority / requireDesign / 初始图片（旧记录缺 `replayInputs` 时回退 `run.start.seed`、`versions.model/promptVariant` 与 `code.version(seed)`；其余显式 CLI flags 优先；回放不读 `.env` 的 live 配置；`--gates` 与 massing host 不在 `replayInputs`，需重传 / 重接）。`RunnerDeps.replay` 按原 `turn.start.elapsedMs` 对齐时钟与事实行；mock/replay 使用虚拟时间（客户端退避/超时用主动计时器，runner 墙钟用被动计时器，不在真实工具执行时空转拨表），可确定重放 429 退避、请求 / 退避期间墙钟停止与外部取消：新记录在 `run.end.cancel` 写取消阶段（`request` / `backoff` / `tool` / `deliver`）与位置（尝试序号、退避时长、工具下标 / callId / 是否已进入执行），回放按记录时点中止注入 signal（请求在尝试内取消时仍由 `onRecordedCancel` 在原尝试处触发，退避在重试等待前、工具在对应调用的分发前或执行前、交付在交付开始前触发）。旧记录缺 `cancel` 时回退旧行为：有 `failure.class='cancelled'` 尝试则按原尝试触发，首个请求前取消则一开始已中止；其余旧记录取消按实际执行处理。边界：工具 / 交付渲染执行中途的墙钟仍按虚拟时钟与当时实际执行处理。
- `store` 由调用方创建；只有 `run.start` 已成功写入的有效 run 才由 runner 幂等写 `run.end`（已有则不重复追加）、落盘 trace 并关闭 store。`run.start` 之前的早失败（resolveTarget / system / limits / append `run.start` 抛错等）只安全关闭 store，不留下孤立 `run.end` 或不可派生的 trace，并保留原异常传播；`prompt.system` 等后续事件只有在 `run.start` 已写入后才可能失败，此时正常写 `run.end internal-error` 与 trace。
- 所有依赖注入：`client`、`check`、`render`、`store`、`clock`、`sleep`、`signal`、版本、token 计数、massing host。
- 工具执行顺序与模型返回顺序一致；每个 tool_call 都对应一条 tool 消息。工具阶段因墙钟 / 取消提前停止时，未执行的调用也补齐 `tool.call` / `tool.result`（`stopped`）与 tool 消息；工具宿主抛非 Abort 异常时为当前调用写可读 `internal-error` 结果、按原顺序补齐后续 `stopped` 配对，再把原异常交回 runner 以 `internal-error` 收尾，保持配对且不吞异常。
- 取消时已提交的状态要如实记录：`edit_code` 已写 `code.version` 后自动检查被取消，结果说明“编辑已生效、自动检查因取消未完成”；取消后未完成的 check / model 结果不写 `check.result` / `model.check`、不更新 `lastCheck`。
- 提交后本轮剩余调用必须回“已提交，未执行”；交付在写交付文件 / 事件前最终判定取消 / 墙钟（未提交则拒绝且不落盘），一旦交付文件与 delivery 事件提交（`deliver` 成功返回）即认可交付，保证 outcome、事件流与 trace 一致；交付固定到接受时的版本与 hash。

## 2. 两种 target

### 体素 target

- 工具：12 个体素工具（见下表）。
- `check_code`：预检 → bwrap 执行 → 读回 PGAR → 测量（含可选质量事实）→ 事实文本。执行成功但测量 / 门槛抛错时分别返回 `measurement-error` / `gates-error`：run、archive 与文本保留，但不算成功检查，`submit` 拒绝，run 本身继续（不中止）；`check.result` 事件带真实 `status`（旧事件缺字段按 `run.kind === 'ok'` 兼容）。
- 设计构建的 `check_code` 复用本次存档生成的逐对象差异与家具证据，反馈和落盘报告共用同一次测量。旧回调未返回数据时仍可独立计算。门窗按实际洞口测量，装饰边框不会撑大墙体。窗台和窗顶只在同一立面且高度范围重叠的窗之间比较。
- `edit_code` 成功后自动执行一次 `check_code`；同一草稿版本、seed、草模文档与检查上下文重复检查会复用上次稳定结果（异常 / 超时 / 测量 / 门槛错误不缓存），缓存命中仍写 `check.result` 事件并带真实 `status`。
- `submit` 要求当前稿最近一次 `check_code` 为成功状态且版本一致；交付 `delivery/building.pgar`，配置门槛时还要求门槛通过。接受提交不新增硬门：若最后成功检查仍有悬空/夹层，submit 工具结果与交付注记（`delivery/note.md` / `delivery` 事件）追加“非阻断”提示，列出测量事实；不改变接受结果、gates 或预算护栏。
- `view_building` 渲染最近一次成功存档。
- 软提示（只给事实与建议，不阻止工具/提交）：
  - `check_code` 成功文本在 `set`/`box` 低层调用 ≥10 次且占全部调用 ≥80%、同时缺少 `walls`/`roof`/`opening` 时，追加一条“构件提示”，鼓励用高层构件生成可被质量事实识别的结构/屋面/洞口；不改变状态、gates 或 submit。
  - 每轮事实行在当前版本成功检查但尚未看过该版图时追加“看图提醒”（列出最近看图版本），看完同版后消失。
  - 确定性进度状态只在成功检查带回测量指标时更新：首次有指标的成功检查作为基线；之后按运行期最好值判断悬空/夹层下降、可达/对称比例改善（≥0.005）或体素数显著增长（≥2% 且 ≥10 格）。连续 ≥10 轮且 ≥2 次新版本成功检查无改善时，事实行追加“进度提示”（上次进展轮次/版本、当前与最好状态、聚焦最高杠杆修复或核对后提交的建议）；没有可测指标或未达阈值时不提示，不参与护栏、停止或预算。

### 建模 target

- 工具：6 个（`write_code / read_code / edit_code / run_model / view_model / submit_model`）。
- `run_model`：预检 + 隔离执行 + ModelDocument 校验。
- `view_model`：渲染三视图；未配置渲染器时明确说明“没有看图”，不伪造。
- `submit_model`：要求当前版本已成功 `view_model`，代码 hash 与文档 hash 匹配当前稿；交付 `source.ts / model.json / manifest.json`。

### 质量事实（仅体素 `check_code`）

`@pg/analysis/quality-facts` 从最终网格与方块注册表提取确定性事实：4 档明度分布、同材质不透明平墙 Top 3、洞口对齐 / 宽度 / 同面净距（`args` 截断或缺失时按网格邻接保守识别，无法确认则计入未识别）、每个 `roof` 调用屋面顶面 y 范围（不推断檐口 / 屋脊），以及剔除 `roof` 调用格后的体量 footprint / 高度 / 6-连通体与部件表项数。最多 5 行，只报数字与位置，不判合格、不设门槛；结果进入测量段（`MeasureInput.quality`）与 `facts` 事件。施工系统提示在测量段后附 `QUALITY_FACTS_GUIDE`，简要说明这些“质量·”行的含义与自查方向（结合门槛、悬空 / 可达与多视角看图），不是硬门；测量段超长截断时优先保留质量事实行。质量事实计算 / 格式化失败只在测量段降级一行提示，不改变 `check_code` 状态、gates 或 submit 契约。

## 3. 体素工具

| 工具            | 作用                                                                                      | 关键限制                                                                       |
| --------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `write_code`    | 整份写入当前稿。                                                                          | 代码 ≤ 256 KiB。                                                               |
| `edit_code`     | 局部修改：每条 `find` 在当前稿恰好出现一次，任一失败全部不生效；成功后自动 `check_code`。 | 一次最多 20 条。                                                               |
| `read_code`     | 带行号读当前稿。                                                                          | 一次最多 400 行。                                                              |
| `check_code`    | 预检 → 执行 → 测量（含可选质量事实）。                                                    | 成功才算“已检查”；`measurement-error` / `gates-error` 不算成功且 submit 拒绝。 |
| `view_building` | 渲染最近成功存档，图附本轮末尾。                                                          | 一次 1–4 个视角；按当前保留图片字节限制预算。                                  |
| `probe`         | 查询最终格 / 来源调用；支持点、盒、剖面。                                                 | 点 ≤ 32；盒 ≤ 4096 格 / 剖面 ≤ 1200 格；超限自动裁剪并标注原请求。             |
| `plan`          | 维护施工计划：read / update / conflict。                                                  | 计划项 ≤ 64。                                                                  |
| `submit`        | 宣布完成。                                                                                | 当前稿必须已成功 `check_code`。                                                |
| `write_design`  | 写 / 整体替换本阶段设计文档。                                                             | 24,000 字符。                                                                  |
| `read_design`   | 读当前设计文档。                                                                          | —                                                                              |
| `massing`       | 派一次有界建模子运行，返回 contact 图与 `massing#N`。                                     | brief ≤ 4000；轮 4–40；费 ¥0.05–1。                                            |
| `read_massing`  | 按 id 读草模代码。                                                                        | 一次最多 400 行。                                                              |

工具参数由 zod 定义并生成 JSON Schema；生成时删除 `$schema` 键（模型接口不接受）。工具描述会进入 `versions.tools`，改动要重测。

推荐连招：`write_code → check_code → view_building`；`edit_code → view_building / probe`（`edit_code` 已自动检查，不需要再手动 `check_code`；只有 `write_code` 后仍需手动调用）。提交窗口内仅禁用 `massing`；窗口工具列表与事实行共用 `filterWindowTools`，host 未接线时不列 `read_massing`。

## 4. 提示变体

`input.variant` 决定附加段；`base` 只放约定段。变体进 `versions.promptVariant`，回放必须一致。

| 变体          | 用途                                                               |
| ------------- | ------------------------------------------------------------------ |
| `base`        | 约定段 + World API 声明；默认范围包含室内。                        |
| `craft`       | 形态方块做法提示 + 两段范例；用于哥特 / 巨构回归。                 |
| `craft2`      | 在 craft 上换“表面装饰”段。                                        |
| `craft-small` | 面向 1–3 层小体量：尺度、室内家具、状态写法；设计交接默认。        |
| `v02hint`     | 附 v0.2 删减稿，用于对照实验。                                     |
| `skeleton`    | 只搭体量骨架（分段实验第 1 段）。                                  |
| `detail`      | 在 craft 上叠加“骨架冻结、只加细部”（第 2 段，配 `--seed-code`）。 |
| `blueprint`   | 先写设计文档再搭骨架（两层实验骨架层）。                           |
| `refine`      | 先写自己的细化设计文档再细化（两层实验细化层）。                   |

`designAuthority: 'fixed'` 时追加“已确认方案”约定与施工手册：`design.md` 是唯一方案依据，构建 agent 不得自行改方案；无法实现时停止并报告冲突。

`craft-small` 的施工质量条目与设计阶段 `DESIGN_QUALITY_CARD` 共用 `packages/agent/src/prompt/quality-card.ts`；插值后 `CRAFT_SMALL_HINTS` 文本逐字节不变。设计阶段在其 intent system prompt 注入精简质量卡（见 [`DESIGN-PIPELINE.md`](DESIGN-PIPELINE.md)）。

## 5. 护栏

护栏是纯函数中间件，runner 维护状态。顺序：

```text
wall → cost → turns → cost-window → wall-window
     → context → image → degenerate → stuck → no-tool
```

| 护栏          | 触发                                                                                                                                 | 动作                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `wall`        | `elapsed ≥ wallMs`                                                                                                                   | 请求前 / 重试前停止 `wall`。                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `cost`        | 预留算出的 `max_tokens < 2000`                                                                                                       | 停止 `cost-budget`。                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `turns`       | 将要进行第 `maxTurns + 1` 轮                                                                                                         | 停止 `max-turns`；进入提交窗口的规则见下。                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `cost-window` | `limit − spent < 3 × max(最近 3 次花费)`                                                                                             | 进入提交窗口。                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `wall-window` | 距墙钟到点 `< 180 s`                                                                                                                 | 进入提交窗口。                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `context`     | 上次请求 `prompt_tokens > 900,000`                                                                                                   | 停止 `context-limit`。                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `image`       | 当前请求上下文实际保留的 base64 图片 > 32 MB / > 40 MB                                                                               | 软上限拒绝新的 `view_building`；硬上限停止 `image-budget`。保留量按消息实际图片重算：旧图按立面淘汰扣减，缓存命中不重复计。                                                                                                                                                                                                                                                                                                                                                |
| `degenerate`  | 输出尾部 8–400 字符单元连续重复 ≥ 8 次                                                                                               | 当场取消请求；连续 2 次退化后停止 `degenerate-loop`。                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `stuck`       | 连续 5 次同名同参数同结果，或连续 6 次同类错误签名（工具名 + 归一化状态/有效错误行，忽略坐标/行号/版本号数字，保留错误码与关键文本） | 同参第 3 次警告、第 5 次停止；同类错误第 2 次在下一轮事实行提醒（先读错误/相关代码、调整策略），第 6 次停止 `stuck`；成功、不同错误或不同工具重置。`check_code` 预检失败取首条诊断的 code+message（不取泛化标题行），`edit_code` 自动检查失败跳过编辑成功头与“自动检查（edit_code 后）：”前缀；缺 `status` 的旧/手工摘要按与真实 status 一致的口径推断（跳过“已提交，未执行 / 本轮已停止…未执行 / 本轮已取消…未执行”等非错误，识别英文/TS 诊断），新旧摘要混合计数不断档。 |
| `no-tool`     | 连续 3 轮没有工具调用                                                                                                                | 停止 `no-tool`。                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

提交窗口：

- `maxTurns` 为数字时，第 `maxTurns − submitWindow + 1` 轮起进入窗口；窗口内只禁用 `massing`，`write_code / view_building / probe / plan / read_massing` 等其余工具仍放行，便于末轮修复核对。
- 窗口工具列表与事实行共用 `filterWindowTools`；`massingEnabled=false` 时也不列 `read_massing`。
- 花费窗口与墙钟窗口也会进入窗口；一旦进入不退出。
- `maxTurns = null` 时不因轮数进窗口，由花费 / 墙钟窗口收尾。

停止原因（`StopReason`）：

```text
cost-budget, max-turns, wall, context-limit, image-budget,
degenerate-loop, stuck, no-tool, llm-error,
sandbox-unsupported, internal-error, cancelled
```

## 6. 预算与计费

- 金额按“元 × 1e8”的整数累计。
- 每次请求前 `reserveFor`：
  - 输入上界 = `prevPromptTokens + newBytes + 32 × newMessages + 1024 × newImages + (first ? 2048 : 0)`。
  - 输出预留 = `min(40000, floor((limit − spent − 输入上界) / 输出价))`。
  - 若 `max_tokens < 2000`，停止。
- 预留硬约束：`spent + reserved ≤ limit`；父 run 还要加上 `subrunReserved`。
- 子运行先预留、后结算；实际超过预留视为父预算不变量破坏，抛错。
- `limit = 0` 关闭花费护栏；GPT 特许运行不计费且必须关闭金额限制。

## 7. LLM 客户端

- OpenAI 兼容接口；请求 / 流块 / usage / failure 全部由 schema 校验。
- 消息序强校验：带 `tool_calls` 的 assistant 后必须紧跟且只跟一一对应的 tool 消息。
- 流式：`stream: true`、`stream_options.include_usage = true`；SSE 拼装由 `packages/llm/src/sse.ts`。容忍 `event:` / `id:` / `retry:` 与注释 / 未知字段行；`data` JSON 的 `error: null` 忽略，非空 `error` 与 `event: error` 按状态 / 可重试性分类（429 / 5xx / 可重试提示可重试；明确永久错误不可重试），并兼容缺省 `id / model / choices / finish_reason` 的流块；非法 JSON / 流块按 `invalid-response` 拒绝且不重试。
- 流式 tool_call 严格校验与归一化：按供应方 `index` 归并；同一 delta 内 `index` 不可重复、首块须有非空 `id` 与合法 `function.name`、`id` 不可重复、后续分片的 `id / name` 必须一致；参数拼不成合法 JSON 时替换为 `{}` 并把原文记入 `rawArguments`（`index` 归一为最终 `tool_calls` 数组位置）。返回前通过 `ChatResponseSchema` 最终闸门；runner 侧 `normalizeToolCalls` 对损坏结构兜底修复并跳过执行。回放旧记录时兼容旧供应方 `rawArguments.index`，按最终 `tool_calls` 位置重映射原文，新格式保持一一对应。
- 超时：总超时来自配置（默认 600 s）；空闲超时 180 s（keep-alive 注释算活动）。
- 重试：最多 4 次尝试；普通退避 1 / 2 / 4 s，429 退避 5 / 15 / 45 s；无抖动，便于测试与回放。当前 `LLM_CLIENT_VERSION = 6`。
- 每次尝试写 `llm.attempt`，含 outcome、charge、usage、timing、delay。`beforeRetry` 的 `RetryInfo` 同时透传该失败尝试的 `charge` / `usage`（可选字段兼容旧调用方）；runner 按实际 charge 计算待结算上界（HTTP 200 流内 429/5xx 虽 `class='http'` 但按 `reserve` 计入），HTTP 非 2xx 失败仍记 `none`/¥0。
- 取消：调用方 `signal`、墙钟、退化取消都会中止请求并保留 partial。

## 8. 沙箱

### 体素执行

- 先做 TypeScript 预检：类型检查 + 语法规则；有诊断上限、超时、内存上限。
- 再在 `bwrap` 非特权命名空间执行；只读根文件系统、无网络、`--die-with-parent`。
- 资源上限默认：墙钟 30 s、老生代 3072 MiB、地址空间 8 GiB、存档 256 MiB、报告 1 MiB、控制台 8 KiB、stderr 64 KiB。
- 代码 ≤ 256 KiB；草模资产 ≤ 8 份、单份 ≤ 16 MiB、合计 ≤ 32 MiB。
- 结果分类：`ok / build-error / timeout / out-of-memory / output-too-large / crashed / too-large / assets-too-large / unsupported`。
- 成功时复算 hash 并读回 PGAR；runner 与 CLI 共用同一 `runCode`。

### 建模执行

- 预检使用 `MODEL_DECLARATION` 与建模全局 shim。
- 默认墙钟 5 s、stdout 16 MiB、代码 ≤ 256 KiB、console 8 KiB。
- 只接受 `export default function build(model: Model): void`；同步、无 import。
- 输出 ModelDocument 后做 documentHash 复验。
- 预检、体素执行与建模执行都接受可选 `AbortSignal`：取消时终止预检 worker 或击毙 detached 子进程组（含后代），以 `AbortError` / `aborted` 结束；排队中的任务立即返回。

### 为什么不回退

`bwrap` 不可用、平台不是 Linux、无法创建非特权命名空间时，直接返回 `unsupported`；不会降级到无隔离执行。

## 9. 记录与 trace

- 每次 run 一个目录；`events.jsonl` 追加式记录，`blobs/` 内容寻址；blob 与交付文件用临时文件 + `rename` 原子写；`trace.json` 同样原子落盘并在失败时清理临时文件；`run.end` 仅在 `run.start` 已写入的有效 run 中存在且至多一条。
- 事件单行 ≤ 256 KiB；禁止 `data:image` 与疑似 API key。
- `run.end` 可选字段 `cancel` 记录外部取消位置（`{ turn, phase: 'request'|'backoff'|'tool'|'deliver', attempt?, delayMs?, toolIndex?, callId?, started? }`）；旧记录缺省仍可解析，回放回退旧行为。
- 事实文本格式版本 `FACTS_FORMAT_VERSION = 16`；`check_code` 缓存命中仍写 `check.result` 事件（带真实 `status`）。进度/看图软提示是可选事实行：旧调用缺省时输出与旧格式逐字节一致；严格回放使用同版本代码生成的提示是确定性的。
- `trace.json` 由事件派生：轮数、请求数、尝试数、token、命中率、费用、墙钟、图片、停止原因、版本、交付、子运行。
- `stopCategory` 归类：`delivered / budget / model-behavior / provider / host / cancelled`。
- 非 live run 的费用是模拟值，`simulated=true`，不进真实花费统计。

## 10. 草模子运行

- 父 agent 调 `massing`：写简报、轮数、费用、可选 seed。
- host 先检查父预算与墙钟，再按 `spent + pendingSubrun + cny ≤ limit` 预留。
- 子 run 目录：父 run 下 `sub/massing-N/`。
- 子运行复用 runner、建模 target、沙箱与渲染；默认 20 轮 / ¥0.5，上限 40 轮 / ¥1。
- 成功返回 `massing#N`、documentHash、contact 合成图；失败返回可读原因，不杀父 run。
- 相同简报 + 上限 + seed 可复用成功结果（只有一份）。
- 父 agent 用 `world.massingImport('massing#N', …)` 并入建筑；也可用 `surfaceShell` 直接写公式。

## 11. 安全边界

- 模型代码只在 bwrap 子进程中执行；宿主只传代码、seed、资产，不传文件系统路径。
- 预检与执行都设资源上限；超限分类返回，不挂起宿主。
- 渲染只服务白名单静态资源；页面不接受可执行脚本；只监听回环地址。
- 事件写入扫描密钥与 `data:image`；`.env` 被 hook 拒绝提交。
- 真实模型调用需要双重确认（`--live` + `PG_LIVE_CONFIRM=1`）；单次费用有硬上限。
- 不把官方 Minecraft 资源写入仓库；只从 `.work/mc-assets/` 读取。

## 12. 扩展点

- 新 target：实现 `RunnerTarget` / `TargetSession`，复用 runner、护栏、事件与计费。
- 新工具：在 `tools/schemas.ts` 注册 schema 与描述，在 `turn-tools.ts` 分发；补同名测试与工具描述 token 预算测试。
- 新护栏：实现 `Guard`，在 `runner-guards.ts` 排序；纯函数、只读状态。
- 新提示变体：加 `PromptVariant`、`extraSection` 与测试；改动会改变 `versions.prompt`。
- 新 LLM 供应商：保持 OpenAI 兼容 schema；价格表、模型枚举、mock 与重放要同步。

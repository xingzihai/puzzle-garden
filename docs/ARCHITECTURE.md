# 架构

本文说明当前代码的真实分层、包职责、主数据流与不变量。规格细节以各包源码和测试为准。

## 产品边界与重构授权

2026-12-15，项目所有者明确了研发分工。平台的核心是自研 Agent 循环。API 接入的 DeepSeek 在循环中理解建筑需求、制定方案、编写建造代码、使用工具、检查结果、修正问题并提交。宿主负责提供可靠的工具、约束、反馈和记录。Codex 及其子代理只负责系统研发和验证，禁止代替模型创作具体建筑或修补交付稿。

玩家提出新的建筑类型时，先把需求转成可重复的任务与验收条件。若运行失败，应复查原始事件和存档，修复可推广的机制，再用同一任务重新运行。模型自主创作、带用户输入或编译骨架的辅助创作、离线夹具和人工对照必须分别统计。此前松影书屋与稻田茶亭中手工精修的版本仅作对照，不属于 Agent 生成能力的证据。

项目所有者授权在现有设计限制质量时大胆删除和重构。重构前说明具体限制，重构后用回归测试、原始运行记录和跨题表现验证。保留已有用户数据、未经修改的模型交付物及可追溯证据。架构变更不改变真实 API 调用的费用授权和凭据边界。

## 1. 设计原则

1. **纯函数优先**：坐标、schema、几何、测量、计费、提示词等核心逻辑不读环境、不碰文件、不用时间或随机数；I/O 集中在入口层。
2. **依赖单向**：包只能依赖同层或更低层；禁止相对路径跨包；跨包必须走 `@pg/<包>/<入口>`。
3. **一个事实源**：数字进 `BuildSpec`，事件进 `events.jsonl`，trace 由事件派生；报告不另造一套数字。
4. **确定性**：随机数只从 `@pg/core/rng` 取；排序显式；hash 与写入顺序无关；归档只接受规范字节。
5. **可回放**：mock / script / replay / live 共用同一个 runner；提示、工具、版本、seed 都进记录。
6. **失败可分类**：schema、预检、执行、超时、渲染、预算、模型行为各有独立状态，不用布尔 `ok` 混淆。
7. **边界严格**：所有外部输入先过 zod；坐标、上限、路径、密钥、事件行大小都有硬检查。

## 2. 分层与包

层级由 `eslint.config.js` 的 `PACKAGES` 登记表强制：依赖只能指向同层或更低层；登记的纯函数包 / 文件禁止 Node 内置模块、I/O 与全局可变状态。

| 层  | 包                | 性质   | 职责                                                                                                    |
| --- | ----------------- | ------ | ------------------------------------------------------------------------------------------------------- |
| 0   | `@pg/core`        | 纯函数 | 整数坐标与范围、方块表 / 方块状态、稀疏体素网格、规范归档 PGAR、网格 hash、确定性随机数。               |
| 0   | `@pg/config`      | I/O    | 全仓唯一读取 `PG_*` 环境变量的包；非法值一次列全，不回显密钥。                                          |
| 1   | `@pg/blocks`      | 混合   | 方块注册表、中文名 / 形态 / 颜色 / 发光、能力目录与组合用法；`load` 读 `assets/`，其余为纯入口。        |
| 1   | `@pg/analysis`    | 纯函数 | 悬空、夹层、可达、可达目标、对称、屋面剖面、对象图与 diff、方块接口诊断、质量事实。只报事实，不判合格。 |
| 1   | `@pg/geometry`    | 纯函数 | `createWorld` 构件 API、分层写入、镜像、冲突索引、占地 / 轮廓、草模导入、曲面壳。                       |
| 1   | `@pg/modeling`    | 纯函数 | 参数化建模 `box / revolve / extrude / surface`、贝塞尔、网格 schema、体素化内核。                       |
| 2   | `@pg/llm`         | 混合   | 请求 / 响应 schema、SSE 拼装、价格与预留（纯）；流式客户端、超时、重试、mock（I/O）。                   |
| 2   | `@pg/store`       | 混合   | 事件 schema、规范 JSON、请求编码、trace 派生（纯）；run 目录、blob、交付原子写入（I/O）。               |
| 2   | `@pg/sandbox`     | I/O    | TypeScript 预检、bwrap 隔离执行、资源上限、分帧协议、结果分类。                                         |
| 2   | `@pg/render`      | 混合   | 网格化、面数据、相机与视角（纯）；Chrome 生命周期、页面协议、资源包（I/O）。                            |
| 3   | `@pg/design`      | 纯函数 | 概念蓝图 `Blueprint`、净空检查、版本 diff、路线站立面检查、示例。                                       |
| 3   | `@pg/agent`       | 混合   | 单一 runner、目标适配、工具、护栏、提示词、共享质量卡、事实文本、计费编排。                             |
| 4   | `@pg/interaction` | 混合   | 需求图、设计意图、方案、方案门、设计自检、报告、构建简报、会话状态机、预览、评审。                      |
| 5   | `@pg/web`         | I/O    | 模型无头渲染（三视图 / contact sheet）、渲染期间临时回环服务与无头渲染页模块。                          |

`tools/` 位于所有包之上：CLI 装配、生成器、一致性检查、题库运行器与测试工具。入口层可以依赖任意包，但包不能反向依赖 `tools/`。

### 关键依赖关系

```text
core ──────────────┬── geometry ── modeling
  │                │       │          │
  ├── blocks ──────┤       └── sandbox ──┘
  │                │              │
  ├── analysis ────┘              │
  │                               │
  ├── store ── llm ───────────────┤
  │                               │
  └── render ─────────────────────┘
                                  │
                                agent ── interaction ── web
                                  │
                                tools / CLI
```

更准确地说：`interaction` 依赖 `agent`（共用 gates schema 与构建入口）、`llm`、`blocks`、`core`；`agent` 不依赖 `design` / `interaction`；`design` 是独立的纯几何概念层，保留为早期概念草模与示例 / 测试（原 Web 查看器已移除）。

## 3. 三条主数据流

### 3.1 设计 → 施工

```text
用户原话
  │
  ▼
RequirementGraph（需求图：原话 / 推断 / 默认 / 确认分开）
  │
  ▼
DesignIntent（只写意图：矩形、房间、洞口、家具；宿主展开）
  │
  ▼
DesignScheme（唯一方案源：场地 / 楼层 / 空间 / 元素 / 洞口 / 交通 / 结构 / 屋面 / 立面 / 材质 / 细部 / 室内）
  │
  ├── 设计报告 design.md（给人确认）
  ├── SVG 预览（site / plan / axon / section / materials）
  ├── 语义方案门 + Must 台账（可机械核对的必须项）
  │
  ▼ 用户确认
BuildBrief
  ├── design.md          方案全文
  ├── build-task.md      四节施工题面
  ├── build-spec.json    机器约束（数字唯一来源）
  ├── gates.json         骨架门槛
  ├── prompt-meta.json   提示与能力版本
  └── design-intent.json 原始意图（intent 模式）
  │
  ▼
BuildSheet（期望对象 / 基准面 / must 链接 / forbiddenRules / 冲突）
  └── tools/build-seed.ts → 可选 initialDraft 施工骨架
  │
  ▼
@pg/agent runner（designAuthority=fixed）
  │  写代码 → check_code → 测量 / 质量事实 / 看图 → submit
  ▼
delivery/building.pgar + 渲染图 + events.jsonl + trace.json
  │
  ▼
构建自证（BuildSheet / conformance-diff / conformance-evidence）
  │
  ▼
ReviewReport（must 逐条证据 + 客观测量 + 看图；accept / targeted-revision / redesign）
```

要点：

- 设计层确认前可以反复修订；确认后构建层不得静默改方案，只能按 `design.md` / BuildSheet 施工。
- `BuildSpec` 与 `build-task.md` 的数字由同一份 `DesignScheme` 派生；题面里每个数字都必须能在 spec 中找到。
- 构建自证是 report-only：不改变构建 outcome / exit code，但评审会读取它。

### 3.2 体素 agent 单次 run

```text
题面（markdown）
  │ extractTaskBody（去掉引用块与来源节）
  ▼
system 提示 + 模型可见 world.d.ts + 工具表
  │
  ▼
┌──────────── runner 循环 ────────────┐
│ 请求前护栏 → LLM 流式请求            │
│ → 工具调用 → 工具结果 / 图片          │
│ → 轮末护栏 → 事实行                  │
│ → 交付或停止                         │
└──────────────────────────────────────┘
  │ 工具内部
  ├── check_code：预检 → bwrap 执行 → PGAR → 测量 → 事实文本
  ├── edit_code：成功后自动 check_code（同稿缓存复用）
  ├── view_building：PGAR → Chrome → PNG（预算按当前保留图片计算）
  ├── massing：子 run 生成 ModelDocument → contact 图 → massing#N
  └── submit：固定代码版本 / hash → delivery
  │
  ▼
run 目录：events.jsonl + blobs/ + delivery/ + trace.json
```

### 3.3 参数化建模

```text
建模代码（export default function build(model: Model)）
  │ 类型预检（MODEL_DECLARATION + world shim）
  ▼
bwrap 子进程执行（同步、无 import、受资源上限）
  │
  ▼
ModelDocument { version: 2, parts[] }
  │
  ├── view_model：Chrome 渲染三视图 / contact
  ├── submit_model：source.ts + model.json + manifest.json
  └── massingImport / surfaceShell：体素化 → 放入建筑
```

建模子运行由体素 agent 的 `massing` 工具发起时，会复用同一个 runner、同一套护栏与计费；子运行失败不会杀掉父 run。

## 4. 核心不变量

### 坐标与几何

- `x` 向东、`y` 向上、`z` 向南；设计 / 交互 / 几何层的 `bounds` 是半开区间 `[min, max)`。
- 设计 / 建模坐标必须是整数；建模层的浮点坐标只存在于网格与体素化内部，范围 `|v| ≤ 100000`。
- 体素坐标范围：`x/z ∈ [−2²⁵, 2²⁵)`，`y ∈ [−2048, 2048)`；导出 Minecraft 时另裁。
- 一个格只有一个方块状态；网格按“后写覆盖”记录来源（部件 / 调用），几何层在写入前决定优先级：**开洞 > 结构 > 装饰**。
- `air` 只能写入 `opening` 层；跨层覆盖会进入冲突报告，装饰被盖会带 `lostDecor` 与样例。

### 确定性

- 禁止 `Math.random()`；需要随机时用 `mulberry32(seed)`。
- 字符串排序用码点比较，不用 `localeCompare`（受 locale 影响）。
- 网格 hash 与写入顺序无关；PGAR 只写规范形式，读取时只接受规范形式。
- 渲染、体素化、测量都不得依赖当前时间或全局状态。

### 归档与记录

- PGAR 魔数 `PGAR`，格式版本 1；调色板 / 部件表 / 调用表 / 区块 / 挖空记录全部按固定顺序，未用项剔除。
- 事件按 `seq` 连续追加；单行 ≤ 256 KiB；禁止 `data:image` 与疑似 API key；大对象只存 blob 引用。
- `trace.json` 只由事件派生，不存第二份统计。
- 交付物固定为 `delivery/building.pgar`；建模交付为 `source.ts / model.json / manifest.json`。

### 预算与版本

- 金额一律按“元 × 1e8”的整数记账；每次请求前预留，满足 `spent + reserved + subrunReserved ≤ limit`。
- 模型、价格表、LLM 客户端、事件 schema、工具、提示词、事实格式、沙箱、浏览器、Node、Git 等版本都进 `run.start`。
- 回放要求提示变体、工具 hash、seed 与版本一致；不一致要显式报差异。

### 会话与评审

- 同一 `design id` 的 `revision` 逐次 +1，旧版本保留。
- 确认后不能静默改方案；必须显式进入 `revise` 并产生新 revision。
- `compile` / `startBuild` 只接受当前 revision 且等于 `confirmedRevision`。
- 构建结果必须绑定启动时的 `runId`；评审必须同时匹配 design revision 与 runId。
- 旧评审、伪造 waiver、无 provenance 的 satisfied / accept 一律不能作为接受依据。

## 5. 包职责明细

### `@pg/core`

- `coord.ts`：坐标校验、区块坐标、52 位安全整数区块键、`CoreError`。
- `block-state.ts`：方块表注入、状态字符串解析 / 规范化 / 格式化 / 拼写建议。
- `grid.ts`：稀疏区块网格、调色板、部件表、调用表、挖空记录、包围盒。
- `archive.ts`：PGAR 读写与严格校验。
- `hash.ts`：128 位网格 hash（写入顺序无关）。
- `rng.ts`：`mulberry32` 与整数区间。

### `@pg/blocks`

- `registry.ts`：校验 `block-states.json` 与 `v02/registry/blocks.json` 一致，生成方块表与 BlockInfo。
- `load.ts`：从 `assets/` 读数据（只读；Node 入口）。
- `color.ts` / `capability-catalog.ts` / `block-usages.ts`：颜色候选、状态能力、组合用法。

### `@pg/modeling`

- `schema.ts`：`ModelDocument` v1 / v2、Part、变换、轮廓、旋转母线、网格上限。
- `model.ts`：`createModel()`，记录 `box / revolve / extrude / surface` 与 `bezier`。
- `parametric.ts`：参数曲线 / 曲面采样；`mesh.ts`、`box.ts`、`revolve.ts`、`extrude.ts`、`surface.ts`。
- `voxelize.ts`：逐三角求交、壳 / 实体模式、孤立格清理、`leaky` 标记。

### `@pg/geometry`

- `world.ts`：`createWorld(table, options)` 返回 `WorldHost`；构件组合、锚点、句柄。
- 构件：`plinth / walls / opening / floorPlate / stair / steps / roof / colonnade / rail / enclosure / paving / set / box / massingImport / surfaceShell`。
- `writer.ts`：写入分层、冲突索引、调用 / 部件登记、覆盖报告。
- `roof.ts` / `walls.ts` / `circulation.ts` / `site.ts` / `shell.ts` / `massing-import.ts` / `voxel-place.ts`。

### `@pg/analysis`

- `floating.ts`：沿面邻接连不到地面的实体格；按 26 邻接分组，标记只靠棱角相连的组。
- `seams.ts`：同一列上下两块有水平延展的实体之间 1–2 格空气缝。
- `reach.ts` / `reach-targets.ts`：按 MC 1.20.1 近似行走规则，从场地外可达的站立点、目标与阻挡原因。
- `symmetry.ts`：沿 x / z 水平镜面，实体与玻璃的匹配比例。
- `roof-profile.ts`：屋面逐层轮廓、按列竖向厚度、叠层。
- `as-built.ts`：从最终网格提取 wall / slab / roof / opening / site / furniture / unknown 对象图。
- `object-diff.ts`：期望对象 vs as-built 对象图；家具单独比较。
- `block-interface.ts`：指定相邻两格的半砖接口接触 / 缝隙 / 仅棱接触诊断。
- `quality-facts.ts`：明度档、同材质平墙 Top3、洞口对齐 / 间距（截断 args 保守识别）、屋面顶面 y 范围、剔除 roof 调用格后的体量事实（最多 5 行，不判合格）。

### `@pg/design`

独立的纯函数概念层：`Blueprint` schema、净空检查、版本 diff、示例体量、屋面旋转壳示例、路线站立面检查。保留为早期概念草模与示例 / 测试（原 `@pg/web` 查看器已移除）；与交互层的 `DesignScheme` 不是同一个类型。

### `@pg/llm`

- `schema.ts`：Message / ToolDef / ChatRequest / StreamChunk / Usage / ChatResponseSchema / LlmFailure。
- `client.ts`：发送前 schema 与消息序校验、流式请求、总超时 / 空闲超时、最多 4 次尝试、退避重试、取消。
- `sse.ts`：SSE 拼装、流式 tool_call 严格校验与 `ChatResponse` 最终 schema 闸门。
- `cost.ts` / `pricing.ts` / `mock*.ts`：费用与预留、价格表、mock 传输。

### `@pg/store`

- `events.ts`：事件信封、`RunLimits`、`StopReason`、`RunSummary`、`PrecheckSummary`、`Versions`。
- `run-dir.ts`：`events.jsonl` 追加 / 读回、blob、交付白名单、单行安全扫描。
- `atomic-write.ts`：同目录临时文件 + `rename` 原子写；blob 与交付文件共用（`trace.json` 收尾也使用同目录临时文件 + `rename`）。
- `derive.ts`：由事件派生 trace。
- `canonical-json.ts` / `request-codec.ts`：规范 JSON 与请求体去重存放。

### `@pg/sandbox`

- `precheck.ts`：TypeScript 类型检查 + 语法规则；有内存 / 超时 / 代码大小上限。
- `run.ts`：检测 bwrap、按资源上限执行体素代码、分帧解析、hash 复算、串行队列。
- `modeling.ts`：建模代码预检 + 隔离执行 + ModelDocument 校验。
- `rules.ts` / `protocol.ts` / `frame.ts` / `classify.ts`：白名单、协议、分帧、结果分类。

### `@pg/render`

- `render.ts`：参数校验、读存档、网格化、面数上限、逐视角取景、浏览器调度、版本。
- `mesh.ts` / `mesh-parts.ts` / `scene-buffer.ts`：面数据与场景缓冲。
- `camera.ts`：9 个固定视角与像素框 / frameFill。
- `browser.ts`：Chrome 启动 / 复用 / 请求拦截 / 超时 / 进程组清理。
- `asset-pack.ts` / `mc-catalog.ts`：本机官方资源包检测；缺失时回退。

### `@pg/agent`

- `runner.ts`：单一主循环；请求、计费、护栏、消息历史、事件、trace；取消透传与幂等收尾。
- `target.ts` / `voxel-target.ts` / `modeling-target.ts`：体素与建模两种目标。
- `tool-calls.ts` / `abort.ts` / `runner-finish.ts`：工具调用结构修复与配对、取消信号辅助、`run.end` / trace 收尾。
- `tools/`：12 个体素工具；`modeling-tools/`：6 个建模工具。
- `guards/`：墙钟、费用、轮数、费用窗口、墙钟窗口、上下文、图片、退化重复、卡死、无工具。
- `prompt/`：system 提示、施工手册、craft / craft-small / staged 等变体，以及设计与施工共享质量卡 `quality-card.ts`。
- `massing/`：草模子运行宿主。
- `gates.ts` / `facts.ts` / `task-body.ts` / `conformance-summary.ts`：门槛、事实文本（可选质量事实）、题面截取。

### `@pg/interaction`

- `requirements.ts` / `design-intent.ts` / `scheme.ts`：需求图、意图、方案。
- `design-intent-normalize.ts` / `design-expand*.ts`：意图规范化与宿主展开。
- `design-self-check.ts`：最多 4 行的设计自检事实摘要（只报事实，不设门槛）。
- `scheme-gate.ts` / `must-ledger.ts` / `must-links.ts` / `must-clause.ts`：必须项台账（含 forbidden 子集）与语义门。
- `report.ts` / `preview*.ts`：设计报告与纯 SVG 预览。
- `brief.ts` / `lint.ts` / `build.ts`：BuildBrief / BuildSpec（含 forbiddenRules）/ gates / promptMeta 编译与 lint。
- `session.ts` / `store.ts`：会话状态机与持久化。
- `review*.ts`：评审结构、证据、禁项追踪与确定性生成。

### `@pg/web`

- `model-render.ts`：建模三视图 / contact sheet（供 `model:agent` / `agent:massing` 注入截图通道）。
- `model-render-server.ts`：渲染期间临时启动的回环只读服务（随机端口；仅渲染页、四个页面模块、three 白名单与 `/api/model`，无 CLI / 无常驻端口）。
- `model-render-shell.ts` 与 `page/`：函数草模无头渲染页所需的最小 DOM / three 场景、相机与 JSON 窄化；面向用户的草模查看器（原 `cli.ts` / `server.ts` / `shell.ts` / 蓝图查看页）已移除。

## 6. 入口地图

| 入口                          | 用途                                               |
| ----------------------------- | -------------------------------------------------- |
| `tools/design-agent.ts`       | 离线 example / mock 或真实设计的命令行会话。       |
| `tools/design-build.ts`       | 读取设计会话 artifacts，跑一次构建。               |
| `tools/design-preview.ts`     | 由 session 或 scheme JSON 生成 SVG 预览。          |
| `packages/agent/src/cli.ts`   | 体素 agent 单 run（无草模 host）。                 |
| `tools/agent-massing.ts`      | 体素 agent + 草模子运行 host。                     |
| `tools/model-agent.ts`        | 建模 agent（demo / live）。                        |
| `tools/model-build.ts`        | 单份建模代码原子交付。                             |
| `tools/run-build.ts`          | 本地执行一份建造代码，走与 `check_code` 相同路径。 |
| `tools/render-archive.ts`     | 任意 PGAR 出交付视角图。                           |
| `tools/design-conformance.ts` | BuildSpec + PGAR → 一致性报告。                    |
| `tools/conformance-matrix.ts` | 4 类房子 × 3 变体的离线矩阵。                      |
| `tools/check.ts`              | 统一离线门禁。                                     |

原交互设计台网页工作台与 `tools/interaction-server.ts` 入口已移除；`tools/interaction-server-session.ts` / `build.ts` 等内部模块仍被会话 / 评审测试引用，不对外暴露。`@pg/web/model-render` 是库接口，由建模 / 构建 agent 入口内部调用，无独立命令行。

## 7. 运行模式

| 模式              | 读环境 | 联网 | 执行模型代码 | 渲染       | 用途                                   |
| ----------------- | ------ | ---- | ------------ | ---------- | -------------------------------------- |
| `example`         | 否     | 否   | 否           | 否         | 交互层示例。                           |
| `mock` / `script` | 否     | 否   | 真实沙箱     | 可真实渲染 | 离线演练、回归。                       |
| `replay`          | 否     | 否   | 按记录回放   | 按记录     | 严格回放已有 run。                     |
| `live`            | 是     | 是   | 真实沙箱     | 真实渲染   | 真实模型运行；需 `PG_LIVE_CONFIRM=1`。 |

## 8. 错误模型

- **边界解析错误**：zod 的 `safeParse` / `parse`，错误信息带路径与期望值，直接给模型或用户看。
- **领域错误**：`CoreError`（coordinate / archive / block）、`ConfigError`、`SandboxError`、`MassingError`、`SessionStoreError`、`SessionTransitionError`、`DesignBuildError`、`CliArgError`。
- **工具结果**：可辨识联合（`CheckStatus`、`RunResult`、`ModelExecution`、`RenderResult`），不用布尔 `ok` 掩盖失败类别。
- **护栏停止**：`StopReason` 有限集合；trace 再归类为 `delivered / budget / model-behavior / provider / host / cancelled`。
- **记录层兜底**：事件文本超长会截断并标记 `…（已截断）`；不会让一条超长诊断中断整个 run。

## 9. 延伸阅读

- 工作流与命令：[`WORKFLOWS.md`](WORKFLOWS.md)
- 数据格式：[`DATA-FORMATS.md`](DATA-FORMATS.md)
- Agent 运行时：[`AGENT-RUNTIME.md`](AGENT-RUNTIME.md)
- 设计管线：[`DESIGN-PIPELINE.md`](DESIGN-PIPELINE.md)
- 几何与渲染：[`GEOMETRY-RENDERING.md`](GEOMETRY-RENDERING.md)
- 开发与门禁：[`DEVELOPMENT.md`](DEVELOPMENT.md)

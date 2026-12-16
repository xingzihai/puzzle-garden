# 数据格式

本文列出跨层传递的主要数据、持久化文件与二进制格式。所有 schema 都由 zod 定义并以源码为准；这里给结构和口径，不复制完整字段表。

## 1. 坐标与单位

| 层                    | 约定                                                                           |
| --------------------- | ------------------------------------------------------------------------------ |
| 设计 / 交互 / 几何    | `x` 东、`y` 上、`z` 南；`bounds` 为半开区间 `[min, max)`；单位约 1 格 ≈ 1 米。 |
| 概念蓝图 `@pg/design` | 整数坐标；`bounds` 半开；`Element` 支持 `box / wedge-x / wedge-z / lathe`。    |
| 体素网格              | 每个整数坐标一个格；`y=0` 是地表层，`y=1` 压在地表上表面。                     |
| 建模                  | 局部坐标用浮点，`                                                              | v   | ≤ 100000`；`-0`规范为`0`；旋转为 Euler XYZ 弧度。 |
| 渲染                  | 正交相机；固定视角；世界坐标裁剪面按 three.js 口径。                           |

坐标硬范围：`x/z ∈ [−2²⁵, 2²⁵)`，`y ∈ [−2048, 2048)`。

## 2. RequirementGraph

需求图把“用户原话 / 代理推断 / 默认值 / 用户确认”分开记录，避免代理拟定的尺寸自动升级成硬要求。

顶层字段：

```text
graphId, revision, sourceText,
requirements[], spaces[], site, constraints[], preferences[],
ambiguities[], conflicts[], missing[], capabilities[], decisions[]
```

关键枚举：

- `source`: `user | agent | default | imported`
- `kind`: `function | space | site | dimension | aesthetic | constraint | capability | operation`
- `priority`: `must | should | could`
- `status`: `proposed | assumed | confirmed | rejected | unresolved`
- `affects`: `site | plan | section | facade | roof | structure | circulation | interior | material | budget | experience | scope`

条目必须带 `quote` 与 `evidence` 字段（可为 `null`），不能省略。尺寸未知时写 `null` / `unknown`，不猜数字。

## 3. DesignIntent

模型只写“意图”，几何展开、ID 注入、面积与计数由宿主完成。

```text
meta { title, concept, scope }
site { bounds, orientation, entrance, outdoorZones[], notes }
program {
  levels[] { id, name, height, floorMaterialId, elevation? }
  rooms[]  { id, name, level, kind, rect, areaM2?, occupancy,
             adjacency[], daylight, notes }
}
walls[]      { roomId, side, kind, thickness?, materialId? }
stairs[]     { id, name, roomId, fromLevel, toLevel, rect, kind }
openings[]   { id, roomId, side, kind, width, height, sill, shape, ... }
furniture[]  { id, roomId, kind, rect, ... }
roof / facade / materials / details ...
```

`Rect2` 是半开区间 `{ x: [x0, x1], z: [z0, z1] }`，两轴都必须正面积。`y` 不进入 intent，由楼层标高派生。

## 4. DesignScheme

交互层唯一的设计方案源；用户确认的是它，构建简报也从它派生。

```text
meta { id, revision, title, concept, status, scope, sourceRequirements }
site { bounds, buildingBounds, orientation, entranceSide, outdoorZones[], notes }
levels[]       { id, name, elevation, height }
spaces[]       { id, name, level, kind, bounds, connections[], notes }
elements[]     { id, name, level, kind, bounds, material, spaceId, thickness, notes }
openings[]     { id, name, level, host, kind, side, bounds, fill, frameMaterial, notes }
circulation[]  { id, name, kind, level, width, accessible, fromSpaceId, toSpaceId, points[] }
structure      { system, material, spanX, spanZ, floorThickness, cantilever, notes }
roof           { form, material, pitchDegrees, eaveHeight, ridgeHeight,
                 overhang, drainage, skylights[], notes, segments[]? }
facades[]      { side, material, ... }
materials[]    { id, name, block, role, notes }
details[]      { id, description, priority, ... }
interiors[]    { level, spaces[], furnitureSpecs[], ... }
decisions[]    { id, source, ... }
open[]         { ... }
budget         { ... }
forbidden[]    { text }
```

约束：

- `meta.id` 稳定；同一 id 的 `revision` 逐次 +1，旧版本保留在 `designs`。
- `status`: `draft | review | confirmed | superseded`。
- `scope`: `exterior | exterior+entry | exterior+interior`。
- 元素 `kind`: `wall | slab | roof | stair | column | railing | furniture | landscape | glazing | marker | canopy`。
- 洞口 `kind`: `door | window | opening | gate`；挂在墙 / 楼板上，宽高与窗台 / 过梁由 `bounds` 与楼层标高派生。
- 交叉引用、id 唯一性、bounds 正面积、楼层标高一致性由 `checkDesignScheme` 校验。
- 生成前只对 element / furniture 的零厚度平面做确定性扩厚；缺失字段与反序 bounds 仍严格拒绝。

## 5. 设计报告与构建产物

### `design.md`

由 `compileDesignReport(scheme, requirements)` 生成，给用户确认。面积只按 `space.bounds` 的地面投影计算，并明确标注“外包、未扣墙厚”；不写方案字段之外的数字。

### `build-task.md`

四节施工题面：

1. 项目与设计依据（引用 `design.md`）。
2. 机器约束（`build-spec.json` 的摘要）。
3. 必须项（must）与可自由处理范围。
4. 交付与执行（工具、提交、验收口径）。

`extractTaskBody` 只把正文喂给构建 agent，引用块与来源节不进入 `fed`，但全文仍算 `task.sha256`。

### `build-spec.json`

`BuildSpec` 是机器约束与数字唯一来源：

```text
schemeId, schemeRevision, title, scope, entranceSide?,
bounds, siteBounds,
levels[], spaces[], elements[], openings[], routes[],
structure, roof, facades[], materials[], details[], interiors[],
counts { levels, spaces, elements, openings, routes, musts,
         footprintX, footprintZ, footprintAreaM2 },
budget, forbidden[], forbiddenRules[]?, musts[]
```

`musts` 每项 `{ id, text, source }`，`source ∈ requirement | detail | constraint`，上限 300。

`forbiddenRules` 每项 `{ id, text, source }`，`source ∈ base | scheme | constraint | legacy`，上限 50；与 `forbidden` 一一对应。`forbidden` 文本是权威顺序：`specForbiddenRules` 按文本匹配结构条目，旧 spec 缺省时补 `forbidden-legacy-N`，不在 `forbidden` 里的孤立规则不提升。

### `gates.json`

复用 `@pg/agent/gates` 的 schema：

```text
forbidApis[]?
symmetry? { axis, at?, min }
structureSpans? { x: [min,max], z: [min,max] }
reachAll?
reachInsideWalls? { minRatio }
floatingAllowApis[]?
sourceRegions[]? { name, bounds, apis, minCells, minColumns, minRatio }
```

不设任何字段等同于不带门槛。

### `prompt-meta.json`

```text
compilerVersion, schemeId, schemeRevision,
requirementsGraphId, requirementsRevision,
capabilityCardVersion, designReportChars, taskChars
```

不含时间戳，便于逐字节比较与回放。

### `design-intent.json`

intent 模式下模型原始意图；旧路径可能没有该文件。

## 6. 会话

### 文件

```text
.work/sessions/<sessionId>/
  session.json
  design.md
  build-task.md
  build-spec.json
  gates.json
  prompt-meta.json
  design-intent.json
  build-sheet.json
  build-sheet.md
  verified-must-map.json
  preview/{site,plan-*,axon,section,materials}.svg
  preview/index.html
```

`build-sheet.*` 与 `verified-must-map.json` 在 `design:build` 装配时写出；`design-intent.json` 只在 intent 模式存在。

`design:build` 启动时还会只读解析 `session.json` 中与 `build-spec.json` 的 `schemeId` / `schemeRevision` 一致且 `meta.status=confirmed` 的当前 revision DesignScheme（仅字段缺失 `confirmedDesignRevision: undefined` 兼容回退 `spec.schemeRevision`；显式 `null` 视为未确认，其余取值必须是合法正整数并精确命中唯一 design 的 `meta.revision`，否则视为无匹配；缺失 / 未确认 / 坏值 / 不匹配 / 歧义 / 坏 JSON 视为 `null`，不回退 `designs.at(-1)`）。该方案只用于从 `elements[kind=wall].thickness` 为施工骨架 seed 恢复墙厚、校验单段屋面与匹配多段 `roof.segments`，不修改 `BuildSpec` 或 `BuildSheet`。

`sessionId` 只允许 `[a-z0-9][a-z0-9_-]{0,63}`，禁止路径分隔符。写入用临时文件 + `rename` 原子替换。

### 状态机

```text
intake → understand → clarify → design → check → review → revise → confirm
      → compile → build → post-review → accept
                                  ├→ targeted-revision → revise
                                  └→ redesign → revise
error 是失败终态；失败前阶段记录在 failure.stage。
```

合法迁移表由 `STAGE_TRANSITIONS` 强制。关键不变量：

- 同一 design id 的 revision 逐次 +1。
- 确认后不能静默改方案；必须 `requestRevision` 进入 `revise`，产生新 revision。
- `compile` / `startBuild` 只接受当前 revision 且等于 `confirmedRevision`。
- 构建结果绑定 `runId`；评审同时匹配 design revision 与 runId。
- 旧评审进 `reviewHistory`，只作展示；当前 `review` 必须重验。

### `SessionState`

```text
sessionId, stage, failure?,
requirements, designs[], intents[],
currentDesignRevision, confirmedDesignRevision,
questions[], answers[], check,
datum?, datumConflict?, datumChoice?, designConflicts?,
brief, build, review, reviewHistory?, reviewWaivers?,
revisionReason, events[], nextEventSeq
```

`events[]` 是可序列化会话事件（`session.start`、`user.message`、`requirements.version`、`design.version`、`design.confirmed`、`brief.compiled`、`build.started`、`build.finished`、`review.recorded`、`session.outcome` 等），上限 5000。

### WebSummary / WebSnapshot

`tools/interaction-server-contract.ts` 的 `WebSummary` 是内部会话方案卡数据结构（原网页工作台已移除，模块仅作为未导出、无网页入口的测试支撑保留）：`schemeId / revision / title / concept / scope / scopeLabel / rooms[] / musts[] / open[] / decisions[]`；新增可选 `selfCheck?: string`（最多 4 行设计自检事实，旧快照 / 缓存可能缺省，保持向后兼容）。自检摘要按会话统计未决冲突数；CLI 方案展示不传冲突数。

## 7. PGAR 存档格式 v1

PGAR 是体素存档的唯一规范二进制形式。小端序；字符串为 `u32` 字节长度 + UTF-8；读取时任何非规范形式都报 `invalid-archive`。

```text
magic            4 字节 "PGAR" (0x50 0x47 0x41 0x52)
formatVersion    u16 = 1
apiVersion       u16
flags            u16（bit0 = 空存档）
reserved         u16 = 0
bounds           6 × i32：minX,minY,minZ,maxX,maxY,maxZ（空存档为 0）
cellCount        u32

paletteCount     u32
palette[]        UTF-8 规范方块状态字符串，按码点严格升序，不含 air

partCount        u32
parts[]          { id u32, parent u32, name str }，id 严格升序，parent 必须为 0 或更小的已有 id

callCount        u32
calls[]          { id u32, line u32, api str, args str }，id 严格升序

chunkCount       u32
chunks[]         { cx i32, cy i32, cz i32, cellCount u16,
                   cells[] { localIndex u16, paletteIndex u32, partId u32, callId u32 } }
                 区块按 (cy, cz, cx) 升序；格按 localIndex 升序

carvedCount      u32
carved[]         { x i32, y i32, z i32, callId u32 }，按 (y, z, x) 升序
```

写入规则：

- 只写用到的调色板项、部件、调用；部件父链会补全。
- `localIndex = (ly << 8) | (lz << 4) | lx`。
- 空存档 `flags` bit0 = 1 且 `cellCount = 0`。
- 读取时校验：magic、版本、保留位、palette 严格升序、state 规范、part/call id 升序与 parent 合法性、区块与格顺序、索引范围、hash、包围盒、末尾无多余字节。

## 8. ModelDocument 与建模交付

### `ModelDocument`

```text
{
  version: 1 | 2,
  parts: Part[]
}
```

`Part`：

```text
{ id, name, role, color, material?, positions[], indices[], bounds, source }
```

- `role`: `volume | roof | floor | connection`。
- `color`: 小写 `#rrggbb`。
- `material`: 可选方块名或 `name[props]`；v1 不允许，v2 起允许。
- `source`: 可辨识联合：
  - `box { size, transform }`
  - `revolve { profileSegments, radialSegments, sampledProfile, transform }`
  - `extrude { outline, height, transform }`
  - `surface { uSegments, vSegments, closedU, transform }`
- 上限：128 部件、200000 顶点、400000 三角、段数 4–128。
- 网格校验：索引范围、非退化三角、包围盒一致、float32 渲染精度镜像。

### 交付目录

```text
<out>/
  source.ts       原始建模代码
  model.json      ModelDocument
  manifest.json   { format: "pg-model", version: 1, status: "ok",
                    codeVersion, codeHash, documentHash, seed,
                    modelingApi, modelFormat }
```

`model:build` 先写临时目录，成功后 `rename`；目标目录已存在则拒绝，不会留下半个交付。

### 体素化

- `shell`：只留表面壳，按 `thickness`（1–4）做 6 邻接膨胀；`role=roof` 默认 shell。
- `solid`：6 邻接洪水填内部；开放壳标 `leaky`。
- 默认清理孤立格；可按部件覆盖 `mode` / `thickness`。
- 输出每部件升序整数格与全文档汇总；导入建筑时再做放置、旋转、材质解析与整次 commit。

## 9. BuildSheet 与一致性证据

### `build-sheet.json`

由 `tools/build-sheet.ts` 从 `BuildSpec` 派生，是施工层机器合同：

```text
spec { schemeId, revision, sha256, ... }
datum { slabTopY, standingY, gradeY, entryTransition, floorThickness, source }
layers { priority: ["opening","structure","decoration"], recipe[], materials[] }
objects[]：wall / slab / roof / opening / furniture / check
musts[]：must id、文本、source、objectIds、explicitObjectIds、declaredObjectIds、linkScope、linkReason
forbiddenRules[]：id、text、source、checkIds[]、status（恒为 unverified）
conflicts[]
markdown
```

- `verified` 只来自 planner 显式映射；details 的文档链接默认进入 `declared`。planner 只把 `detail.linkScope=verified` 且所有 `elementIds` 都解析为真实可差分对象（墙 / 板 / 屋面 / 洞口）的 detail 标为 `verified`；混合、未知、`furniture:` / `material:` / `site:` 引用降级 `declared`。链接不等于已核验。
- `forbiddenRules` 与 `BuildSpec.forbidden` 同序；`checkIds` 是保守映射到的覆盖检查 id，未发现违反或未绑定检查时保持 `unverified`，不声称满足。
- 不使用歧义的 `floorY`；统一用 `slabTopY / standingY / gradeY / entryTransition`。
- 确定性：无时间戳，对象与 must 保持原始顺序。

### `conformance-diff.json` / `conformance-evidence.json`

- `conformance-diff`：期望对象 vs as-built 对象图的逐对象 diff，含 hard / soft 与证据。
- `conformance-evidence`：schemaVersion 2，report-only；把 must 与对象、diff、检查、渲染、waiver 绑定。可选 `forbidden[]`：`{ ruleId, status: unverified | violated, reason? }`；`clauseSummary.forbidden[]` 记录结构化禁项追踪（`id / text / source? / status / checkIds / reason`）。禁项 absence 只保持 `unverified` 或被检查反证为 `violated`，永不写成 `met`。
- `blocking` = hard fail + hard unverified，是唯一阻断门；soft unverified 不阻断，但 `fullyVerified=false`。
- 所有证据绑定 `specSha256` / `archiveSha256`；不匹配时不得信任。

### `review.json`

由 `ReviewReport` 生成，包含：

```text
designVersion { schemeId, revision }
buildRunId
objective { measurements[], notes[] }
visual { verdict, strengths[], weaknesses[], notes[] }
defects[] { id, category, severity, description, evidence, requirementIds[], suggestedAction }
verdict { status, musts[], mustsTruncated }
nextAction { kind, instructions, affectedSpaceIds[], affectedElementIds[] }
provenance { version, evidence, specSha256, archiveSha256, verifiedMustIds[],
             unattributedHardFails?, globalBlockers?, forbiddenRuleIds?, forbiddenViolations? }
```

`verdict.status`: `satisfied | partial | not-satisfied`。`nextAction.kind`: `accept | targeted-revision | redesign | ask-user`。`mustsTruncated=true` 时永远不能 accept。`musts[].clauses` 为可选 clause 证据（旧报告缺省为空数组）；`detail-*` 保持 `unverified`，禁项只保持 `unverified` 或被反证为 `violated`，不伪装 `met`。`forbiddenViolations` 非空时阻断 accept 且不能被用户 waiver 覆盖。

## 10. run 目录与事件

```text
.work/runs/<runId>/
  events.jsonl
  blobs/<sha256>
  delivery/
    building.pgar
    ...（建模交付则是 source.ts / model.json / manifest.json）
  trace.json
  sub/massing-N/...   （草模子运行）
```

### `events.jsonl`

每行一个事件：

```json
{ "v": 1, "seq": 0, "ts": "...", "runId": "...", "turn": null, "type": "run.start", "body": {} }
```

- `seq` 从 0 连续递增；读取时校验连续性。
- 单行上限 256 KiB；大对象先 `putBlob`，事件里只放 `{ sha256, bytes }`。
- 禁止 `data:image` 与疑似 API key。
- 事件类型：

```text
run.start, prompt.system, versions.render,
turn.start, llm.request, llm.attempt, llm.response,
tool.call, tool.result, code.version, check.result,
model.check, facts, render.result, guard, submit, delivery,
model.delivery, subrun.result, run.end
```

事件 schema 版本当前为 1；`run.start` 里另记 `eventsSchema`（3；GPT 特许运行 4）与 `Versions`。新写的 `run.start` 带可选 `replayInputs`（`variant`、`model`、`initialDraft` / `initialDesign` / `initialBuildSheet` / `initialImages[].png` 的 blob 引用、`requireDesign`、`designAuthority`），只保存公开运行输入、绝不保存 apiKey / live 配置；`--gates` 与 massing host 不在其中，回放需重传 / 重接。旧记录缺该字段仍可解析，CLI replay 回退 `seed` / `versions` / `code.version(seed)`。`check_code` 状态 `measurement-error` / `gates-error` 仍写 `check.result` 并保留 `archive` / `run` / 文本，但不视为成功检查，`submit` 拒绝；同一版本 / seed / 草模文档 / 检查上下文缓存命中也会写 `check.result`。新写的 `check.result`（含缓存命中）带可选字段 `status`（与工具 `CheckStatus` 同一集合，记录真实检查状态）；旧事件缺 `status` 仍可解析，离线评审 / 内部构建日志在有 `status` 时严格按 `status === 'ok'` 判定检查通过，缺省时回退 `run.kind === 'ok'`。新写的 `run.end` 可带可选 `cancel`（`{ turn, phase: 'request'|'backoff'|'tool'|'deliver', attempt?, delayMs?, toolIndex?, callId?, started? }`）记录外部取消发生点，供 strict 回放按记录时点触发取消；旧 `run.end` 缺该字段仍可解析并回退旧回放行为。

### `trace.json`

由事件派生，不再写第二份统计；同目录临时文件 + `rename` 原子落盘，`run.end` 仅在 `run.start` 已成功写入的有效 run 中存在且至多一条（`run.start` 前的早失败只关闭 store，不写孤立 `run.end` / trace）：

```text
runId, mode, seed, stopReason, stopCategory, delivered, simulated,
hitRate, totals { turns, requests, attempts, promptTokens, hitTokens,
missTokens, completionTokens, reasoningTokens, costCny, wallMs,
images, imageBytes },
versions, render, versionDiff, delivery?, failure?,
lastArchive?, lastModel?, parent?, subruns?
```

`stopCategory`: `delivered | budget | model-behavior | provider | host | cancelled`。

## 11. 版本与兼容

- 事件 schema 版本：`EVENTS_SCHEMA_VERSION = 1`；`Versions.eventsSchema` 3 / 4 表示是否支持子运行 / 无计费。
- 体素事实文本格式：`FACTS_FORMAT_VERSION = 16`（进 `Versions.factsFormat`）；措辞、截断规则、事实行结构或质量事实摘要改动时递增（16：可选进度提示与当前版本看图软提醒；缺省时旧行逐字节不变）。
- LLM 客户端版本：`LLM_CLIENT_VERSION = 6`（进 `Versions.llmClient`）；SSE 解析 / tool_call 校验 / 重试表变化时递增。
- `ModelDocument` 读取兼容 v1 / v2；v1 带 `material` 会拒绝。
- `BuildSpec.entranceSide` 是可选的；旧文件缺失时消费方按 `selectEntranceOpening` 回退。
- 旧 `session.json` 可能缺少 `intents` / `datum` / `reviewHistory` / `reviewWaivers`；读取时按缺省值兼容。
- 旧 run 可能缺少 `assets` / `subrun.result` / `parent`；读取 schema 保持可选。
- 不要手写 PGAR、ModelDocument 或事件；用对应写入函数 / schema，保证规范形式。

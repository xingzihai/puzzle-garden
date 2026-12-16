# 设计管线

`@pg/interaction` 负责把用户原话变成可确认、可施工、可评审的建筑方案。本文按阶段说明真实流程、数据契约与边界。

## 1. 定位

交互层不是“让模型直接写体素代码”，而是：

1. 先把需求与假设分开记录；
2. 让模型只写设计意图，宿主做确定性几何展开；
3. 用纯函数检查方案；
4. 用可读报告 + SVG 预览让用户确认；
5. 把确认方案编译成构建层能执行的机器合同；
6. 构建后把实测证据绑回方案，生成评审。

## 2. 会话状态机

```text
intake → understand → clarify → design → check → review → revise → confirm
      → compile → build → post-review → accept
                                  ├→ targeted-revision → revise
                                  └→ redesign → revise
error
```

| 阶段                             | 进入条件 / 产物                                            |
| -------------------------------- | ---------------------------------------------------------- |
| `intake`                         | 会话创建；`session.start`。                                |
| `understand`                     | 生成需求图；`requirements.version`。                       |
| `clarify`                        | 最多 2 轮、每轮最多 3 个问题；可跳过。                     |
| `design`                         | 生成 `DesignIntent` 或旧 `DesignScheme`；写方案 revision。 |
| `check`                          | 语义方案门 / 必须项 / 标高 / 冲突检查。                    |
| `review`                         | 当前 revision 的检查结果与问题清单。                       |
| `revise`                         | 用户要求修改；产生新 revision。                            |
| `confirm`                        | 用户确认当前 revision。                                    |
| `compile`                        | 编译 `BuildBrief`；写 artifacts。                          |
| `build`                          | 绑定 `runId`；构建进行中。                                 |
| `post-review`                    | 构建结束；生成 / 读取评审。                                |
| `accept`                         | 所有 must met 或带当前 revision 的显式 waiver。            |
| `targeted-revision` / `redesign` | 评审后的定向修改 / 重做。                                  |
| `error`                          | 运行失败终态；`failure.stage` 记录失败前阶段。             |

不变量：

- 同一 `design id` 的 `revision` 逐次 +1，旧版本保留。
- 确认后不能静默改方案；必须 `requestRevision` 进入 `revise`。
- `compile` / `startBuild` 只接受当前 revision 且等于 `confirmedRevision`。
- 构建结果绑定启动时的 `runId`；评审必须同时匹配 design revision 与 runId。
- 旧评审进 `reviewHistory`；无 provenance 的 satisfied / accept 不能被信任。

## 3. 需求图

`RequirementGraph` 把来源分开：

- `source=user`：用户原话，必须带 `quote`。
- `source=agent`：代理推断，必须带 `evidence`。
- `source=default`：默认建议。
- `source=imported`：外部资料。

`status` 区分 `proposed / assumed / confirmed / rejected / unresolved`。代理拟定的尺寸不能自动升级成用户硬要求。

需求图包含需求、功能空间、场地、约束、偏好、歧义、冲突、缺失、能力边界与决策。未知尺寸写 `null` / `unknown`，不猜数字。

## 4. 澄清

- 默认最多 2 轮；每轮最多 3 个问题。
- 问题面向“用户才知道的取舍”：功能、场地、预算、风格、必须项、不可接受项。
- 用户回答进 `ClarificationExchange`，同时进入后续需求图与方案提示。
- 可跳过；跳过不阻塞设计，但未确认项保持 `assumed` / `unresolved`。

## 5. 设计意图 → 方案

### 5.1 默认 intent 路径

模型只写 `DesignIntent`：

- 场地矩形、入口、室外分区；
- 楼层、房间矩形、面积、occupancy、adjacency、daylight；
- 墙、楼梯、洞口、家具；
- 屋面 / 立面 / 材质 / 细部。

宿主做确定性展开：

- 楼层标高、墙段、洞口、楼板、屋面、楼梯、家具、立面、材质；
- 面积、counts、warnings；
- 零厚度平面修复（element / furniture 的零面积 bounds 按确定性规则扩厚）；
- 交叉引用、id 唯一性、bounds 正面积、楼层一致性校验。

同一 intent + host 必须逐字节相同。展开不猜方案、不自动缩放、不读文件、不调模型。

门窗宽度沿立面量取。南北墙取 x 跨度，东西墙取 z 跨度。展开时先在墙段两端各留一份墙厚，避让其他洞口时也保留这段退距。独占房间某一侧的外窗优先在同向墙段保留全宽。若原墙仍有净宽，换面前先在原墙缩窄并记录 `opening-shrunk`。入口仍须保留所需宽度。

### 5.2 旧 `legacy-scheme` 路径

`--legacy-scheme` 直接生成完整 `DesignScheme`，只用于回归 / 回放。默认路径是 intent。

### 5.3 分阶段生成

方案可以按 `DesignSchemeCore / Envelope / Interior` 分阶段生成，工具 schema 只暴露本阶段字段，运行时丢弃其他阶段字段。这样模型不会把整份方案塞进一个阶段覆盖前一阶段。

### 5.4 结构化输出

两种模式：

- `tool`：单个 `submit_*` 工具调用，参数是 JSON。
- `content-json`：正文里写单个 JSON 对象；live 默认。

生成失败分类：

```text
invalid-options, request-failed, aborted, truncated, model-refusal,
no-tool-call, no-content-json, multiple-tool-calls, unexpected-tool,
invalid-json, schema-invalid, expand-invalid
```

schema 失败可以走定点修复（`repair_requirements` / `repair_scheme`）；修复仍失败就带诊断返回。

设计叙事默认只在 `content-json` 首版（`revision <= 1`）以 thinking enabled 发送，再以 thinking disabled 输出严格 JSON；修订轮（`revision > 1`）与 `tool` 模式默认跳过叙事，可用 `narrative: true / false` 显式覆盖。叙事失败降级为 warning，不阻塞意图生成。

### 5.5 建筑质量卡与设计自检

- 设计阶段在 `INTENT_SYSTEM` 注入共享质量卡精简版 `DESIGN_QUALITY_CARD`（`packages/agent/src/prompt/quality-card.ts`）；施工 `craft-small` 使用同一文件的完整条目，`CRAFT_SMALL_HINTS` 文本逐字节不变。
- `packages/interaction/src/design-self-check.ts` 把方案压成最多 4 行事实：体量与层高、屋面坡度 / 挑檐、立面开间 / 窗墙比与洞口标高、室内空房 / 家具与未决 open / 冲突数（冲突数由调用方可选传入）。只报事实，不判合格、不设门槛；空方案或字段缺失安全返回。
- 该摘要用于修订提示的 `previousSelfCheck`（上一版方案自检，作为定向修改依据）、CLI 方案展示与会话快照的 `summary.selfCheck`（最多 4 行自检事实；旧快照缺省时显示占位）。

## 6. 方案检查

### 6.1 必须项台账

`MustLedger` 是 must 侧的单一清单：

- 来源：需求图的 `priority=must` 项 + 硬约束（排除 forbidden）+ 可选 `scheme.details` 的 `priority=must` 项（`detail-*`）。
- `id` 与 `BuildSpec.musts[].id` 完全一致；约束带 `constraint-`、细部带 `detail-` 前缀。
- 禁止项约束单独进入 `MustLedger.forbidden` 子集（`source=constraint`、`check=forbidden`、初始 `unverified`），不混入 `entries` / `spec.musts`，不改变既有计数；`counts.detail` 记录细部 must 数（旧账本缺省 0）。
- `check` 分类：`geometry / dimension / opening / furniture / material / budget / accessibility / forbidden / unverified`。
- 状态：`met / not-met / unverified / waived`。

不新增、改写或截断 must。

### 6.2 语义方案门

展开家具时按实际落地的门洞保留门内一格，内门两侧均预留，楼梯上下层留出梯段投影。常规锚点已满时，先寻找能放下原尺寸的空隙。主入口优先取入口侧的非窗洞口，门内净空按要求的进深和所在高度检查。未找到入口时，该项保持未检查。完整通路仍需用建成后的可达性测量验证。

`scheme-gate.ts` 把能从 must 原文与方案字段直接对上的项做确定性检查：

- 外轮廓 / 室内净尺寸；
- 外墙厚度；
- 入口方位与净宽；
- 南窗方位 / 宽 / 窗台；
- 屋面形式 / 坡度；
- 材料选择；
- 长桌 / 长凳 / 座位 / 门内净空 / 柜台与长桌净距。

每个失败带 must id、expected / actual 与可行动选项（repair / waive / redesign）。识别不了的 must 保持 `unchecked`，不把“没有检查”写成 pass。

### 6.3 标高合同

`FloorDatum` 只保留明确字段：

```text
slabTopY, standingY, gradeY, entryTransition
```

- `slabTopY` 是结构楼板顶所在格，楼板占 `[slabTopY, standingY)`。
- `entryTransition`: `flush | one-step | unknown`。
- 有高差但不允许台阶时，产生持久化冲突；用户只能选 `raise-site / accept-step / waive / redesign`。

### 6.4 设计冲突

统一冲突列表覆盖：

- 方案门问题；
- 标高冲突；
- 室外分区冲突；
- 家具降级 / 不可实现项。

每个冲突有稳定 id、选项与用户选择；未解决的 blocking 冲突会阻止确认或构建。

### 6.5 概念蓝图检查（`@pg/design`）

交互层的 `DesignScheme` 与 `@pg/design` 的 `Blueprint` 不是同一类型。后者保留为早期概念草模与相关检查 / 测试（原 Web 查看器已移除）：

- `checkBlueprint`：轴对齐包围盒净空侵入；楔体 / 旋转壳按包围盒保守判定。
- `validateRoute`：站立面支承、头顶 3 格净空、相邻格水平 1 格 / 升降 ≤1。
- `diffBlueprint`：按 id 比较元素 / 空间。

这些检查只证明所列净空 / 路线，不声称全部施工能力通过。

## 7. 报告与预览

### 7.1 设计报告

`compileDesignReport(scheme, requirements)` 生成中文 Markdown：

- 项目概念、需求与来源；
- 场地、面积 / 空间表、楼层标高；
- 平面 / 剖面说明、结构、屋面；
- 立面 / 材质、细部、室内；
- 必须项 / 自由范围、未决问题。

数字口径：

- 面积只按 `space.bounds` 的地面投影计算，并标注“外包、未扣墙厚”。
- 报告不写方案字段之外的数字，不把估算说成实测。

### 7.2 SVG 预览

`renderPreviewBundle` 生成：

```text
site.svg
plan-<level>.svg
axon.svg
section.svg
materials.svg
index.html
```

完全离线、确定性；不启动浏览器、不调用模型。

## 8. 构建简报

`compileBuildBrief(scheme, requirements, options)` 输出 `BuildBrief`：

```text
designMarkdown   用户确认的方案全文（design.md）
taskMarkdown     四节施工题面（build-task.md）
spec             BuildSpec（build-spec.json）
gates            GateConfig（gates.json）
promptMeta       PromptMeta（prompt-meta.json）
```

### 8.1 数字唯一来源

题面里的每个阿拉伯数字都必须能在 `BuildSpec` 中找到（包括 id / 文本里的数字）。lint 不求解几何，只检查结构一致性与“题面没有第二套数字”。

### 8.2 必须项

`musts` 来自：

- 需求图的 must；
- 硬约束；
- `details[].priority=must`（id 加 `detail-` 前缀）。

`BASE_FORBIDDEN` 还会加入四条通用禁项：不得改已确认方案、不得加第二栋主体、不得承诺 World API 不支持的实体、不得自行删除 must。

`BuildSpec` 同时写出文本 `forbidden[]` 与同序的结构化 `forbiddenRules[]`（`id / text / source: base | scheme | constraint`；约束复用 `constraint-*` id）。读取时 `specForbiddenRules` 以 `forbidden` 文本顺序为权威：能按文本匹配结构条目则复用其 id，旧 spec 缺省时补 `forbidden-legacy-N`，不在 `forbidden` 文本里的孤立规则不提升。

### 8.3 四节题面

1. 项目与设计依据。
2. 机器约束（`build-spec.json` 摘要）。
3. must 与可自由处理范围。
4. 交付与执行（工具、提交、验收）。

构建 agent 只读 `extractTaskBody` 截出的正文，避免把来源 / 引用块当施工要求。

## 9. 持久化

`SessionStore`：

```text
.work/sessions/<sessionId>/
  session.json
  design.md
  build-task.md
  build-spec.json
  gates.json
  prompt-meta.json
  design-intent.json
  preview/...
```

- `sessionId` 只允许 `[a-z0-9][a-z0-9_-]{0,63}`。
- 原子写：临时文件 + `rename`。
- 读回时校验 id、stage、数组、`nextEventSeq`；坏 waiver / history 丢弃。
- 伪造 waiver、无 provenance 的 satisfied / accept、legacy 评审一律清空。

## 10. 构建交接

`design:build` 读取 artifacts：

1. `build-spec.json` 过 `BuildSpec`；
2. `build-task.md` 过 `extractTaskBody`；
3. `gates.json` 过 `gatesSchema`；
4. 组装 `RunnerInput`：
   - `initialDesign = design.md`；
   - `initialBuildSheet`（BuildSheet markdown）；
   - `designAuthority = 'fixed'`；
   - `variant = 'craft-small'`；
   - `initialDraft`：由 BuildSheet + BuildSpec + 已确认 DesignScheme 经 `tools/build-seed.ts` 生成确定性施工骨架（`floorPlate / walls / opening / roof`）：
     - 对已确认朝向、位置和标高的齐平主入口，沿门宽向外续铺一格楼板材质。仅当首层楼板唯一且与外墙轮廓吻合、施工图无冲突、铺面在场地内且与已有构件不相交时生成。与楼板共边且室外空间、景观构件和材质均匹配的贴地平台也可自动铺设。台阶和其余场地仍由构建阶段处理。
     - 在楼板和外墙上恢复边界可靠的材质分区。标注洞外一格的净空范围，符合材质和空间条件的异色框嵌入现有墙体，避开玻璃、门槛与相邻洞口。
     - 对单层、单围护且楼板轮廓一致的方案，按家具边界和材质放置无冲突的桌凳、柜架和地毯。具备梁位且满足净空要求的吊灯会随支承梁一起生成。只有定位注释的家具仍需补做。
     - 墙厚：从 scheme `elements`（`kind=wall`）按 bounds 完全一致或同层四侧外墙元素包围盒恰等于 BuildSheet wall、厚度一致的可靠匹配恢复；无 / 多个同 bounds / 缺 thickness / 多侧不一致时保守回退 `thickness 1` 并写注释；厚度过大仍按内部空间检查跳过该墙。
     - 屋面方向：`gable` / `shed` 优先用 BuildSheet 自带 `ridge` / `high`；`shed` 显式 `high` 仅在 `overhang=0` 时保留，`overhang>0` 时因 World 显式 `high` 会取消高侧出檐、与 BuildSheet 均匀挑檐 bounds 冲突而跳过并注释。否则按 design-expand 确定性规则用屋面内部矩形（来自 scheme 单段校验/唯一匹配到的多段 `rect`，或 BuildSheet 内部矩形 `width = boundsXspan - 2*overhang`、`depth = boundsZspan - 2*overhang`）推导 `ridge = width >= depth ? 'x' : 'z'`，`shed` 默认高侧 `ridge x → south`、`ridge z → east`（`overhang=0` 时显式写 `high`；`overhang>0` 时写 `ridge` 以保留高侧出檐、对齐 BuildSheet 均匀出檐 bounds）。多段屋面（scheme/spec 带 `roof.segments` 或多个 roof 元素）只有 BuildSheet 屋面 bounds/属性唯一对应某一屋面段时按该段 `rect` 推导，否则跳过并注释“多段屋面，留给 agent”，不按折叠后的整体 bbox 猜方向；单段 scheme 的顶层字段/唯一屋面元素 bounds 与 BuildSheet 不一致时同样保守跳过。坡面 `maxInset` 与 `packages/geometry/src/roof.ts` 对齐（gable 只看 ridge 法向轴，shed 区分显式 high 与默认高侧，hip/pyramid 取两轴较小值）。`peakY` 对齐 `ridgeY`；仍跳过 `ridge`/`high` 非法或冲突、内部矩形非正、bounds y 与 eave/ridge 不一致及 World 不支持的屋面。
     - 仍跳过带 `unverifiedReason`、重叠墙、无法可靠映射的洞口；无可用结构或超字节上限返回 null 不注入。
5. 跑一次体素 agent。

`readDesignSession` 从 `session.json` 按 `confirmedDesignRevision` 选 revision：仅字段缺失（`undefined`）兼容回退 `spec.schemeRevision`；显式 `null` 视为未确认，其余取值必须是合法正整数并精确命中唯一 design 的 `meta.revision`（否则直接 fail closed，不回退 `designs.at(-1)`）。随后校验 `status=confirmed` 及 `meta.id` / `meta.revision` 与 `build-spec.json` 一致后把该 DesignScheme 作为可选 `confirmedScheme` 带入 seed 输入；缺 `session.json`、未确认、损坏或不匹配时为 `null`，不抛错。`trustedVerifiedObjects` 复用同一严格解析结果，未确认 / 坏 revision 不会污染 verified mapping。

`--dry-run` 写出施工图和必须项映射，打印包含 `seed code: N 字符` 的摘要（未生成时为 `seed code: 未生成`）。如需实际执行初稿并核对存档，使用 `design:inspect`。构建层不得改方案，无法实现时停止并报告冲突。

新编译的 `gates.json` 包含半开区间 `siteXZ` 和方块上限 `maxBlocks`。场地检查遍历所有最终实体格，包含出檐、铺装与装饰，并报告越界数量、样本位置和调用来源。旧配置缺少这些字段时沿用原有门槛。正式构建在创建模型客户端前比对会话确认记录和四份简报文件，详见[构建工作流](WORKFLOWS.md)。

## 11. 构建自证与评审

### 11.1 BuildSheet

`tools/build-sheet.ts` 从 `BuildSpec` 派生：

- 统一标高 `slabTopY / standingY / gradeY / entryTransition`；
- 分层做法：`opening > structure > decoration`；
- 楼板占用 `[elevation - floorThickness, elevation)`。单层包络高于墙顶时，只有层顶、檐口与同层全部墙段的顶标高一致才按墙顶截断。施工图与实物差分共用这套预期边界。
- 墙和楼板按同层同类构件的累计体积选主材，同量按材质 id 排序。窗优先使用 `fill` 明确引用的玻璃材质。施工图通过可选的 `materialRegions` 保留多材质分区。初稿仅在能可靠映射到构件的范围内应用分区，冲突或超出限制时保守跳过并留下说明。
- 期望对象（wall / slab / roof / opening / furniture / check）；
- must → object 链接：`verified` 只来自 planner 的显式映射，details 的文档链接默认算 `declared`。planner 只在 `detail.linkScope=verified` 且所有 `elementIds` 都能解析为真实可差分对象（墙 / 板 / 屋面 / 洞口）时才视为 `verified`；混合、未知、`furniture:` / `material:` / `site:` 引用降级 `declared`。链接不等于已核验；
- 禁项行 `forbiddenRules[]`：与 `BuildSpec.forbidden` 同序，含 `id / text / source / checkIds / status`；`status` 永远为 `unverified`，未绑定检查需人工确认；markdown 增加“禁止项”节；
- 冲突列表。

### 11.2 Conformance

`conformance-diff` / `conformance-evidence`：

- 期望对象 vs as-built 对象图；
- 屋面 form / pitch / eave / ridge；
- 窗遮挡 / 窗几何；
- 门宽 / 门高 / 门槛高差 / 门内净空；
- must 逐条证据；
- report-only，不改变构建 outcome / exit code。

### 11.3 ReviewReport

确定性生成器把事实拼成：

```text
objective { measurements[], notes[] }
visual { verdict, strengths[], weaknesses[], notes[] }
defects[] { category, severity, description, evidence, requirementIds[], suggestedAction }
verdict { status, musts[], mustsTruncated }
nextAction { kind, instructions, affectedSpaceIds[], affectedElementIds[] }
provenance { version, evidence, specSha256, archiveSha256, verifiedMustIds[],
             unattributedHardFails?, globalBlockers?, forbiddenRuleIds?, forbiddenViolations? }
```

规则：

- 没有 conformance 证据时 must 一律 `unverified`，不根据整体视觉结论推断。
- 只有 verified 证据允许 `met`；启发式 hard fail 只按直接对象归属 `not-met`。
- 看图为默认建议；只有 must 文本明确要求视觉证据（看图 / 视觉证据 / 效果图确认 / 渲染图确认等）时，visual fail / 未评审才影响该 must。
- `mustsTruncated=true` 时永远不能 accept。
- 证据必须匹配当前 `specSha256` / `archiveSha256`；不匹配全部 unverified。
- `nextAction.affectedSpaceIds / affectedElementIds` 按 BuildSpec 里的真实空间与元素 / 洞口 / 家具 / 路线 / 细部对象解析，按 spec 原始顺序排序；不凭猜测制造不存在的 id。
- clause 级 `not-met` 生成带期望 / 实测 / 位置 / 证据 / 建议的 `def-clause-*` defect；must 级 `not-met` 生成 `def-must-*`。`unverified` 建议按证据细化（视觉必须项、定性 clause、可测 clause、无 clause 必须项分别提示），避免一刀切要求批量豁免。
- `detail-*` must 在 clause 编译中保留关联对象引用与 `linkScope` 诊断，但仍是 qualitative `unverified`，不把对象存在伪装成细部满足。
- 禁项追踪：`BuildSpec.forbiddenRules` 与 `MustLedger.forbidden` 同源可追踪；证据文件可选带 `forbidden[]`（`ruleId / status: unverified | violated / reason?`）与 `clauseSummary.forbidden[]`，旧证据仍从 clauses / hard fail 保守反查。`detail-*` 保持 `unverified`；禁项只保持 `unverified` 或被检查反证为 `violated`，永不写成 `met` 或 `satisfied`。发现违反时生成 blocker 级 `def-forbidden-*`，verdict 为 `not-satisfied`、nextAction 为 `targeted-revision`，写入 `provenance.forbiddenViolations` 且不能被用户 waiver 覆盖；未发现违反时保持 `unverified`，不强制逐条豁免。

### 11.4 接受门槛

`reviewAcceptBlockers`：每条 must 必须 `met`，或带当前 revision 的显式用户 waiver；`unverified` / `not-met` 都阻止 accept。空 musts 视为无需逐条证明。库级 accept 还会检查 `verdict=satisfied`、`nextAction=accept`、`mustsTruncated=false`、客观测量全部 pass、provenance 完整，且未被未归因 hard fail / 全局阻断 / `forbiddenViolations` 阻断。

## 12. 网页工作台（已移除）

原交互设计台网页前端（`tools/interaction-web/`）、CLI 入口（`tools/interaction-server.ts`）、静态页面服务与 `dev:web` / `design:web*` 脚本已移除。设计与评审通过 CLI（`design:example` / `design:mock` / `design-agent --live` / `design:build` / `design:preview`）完成；`tools/interaction-server-session.ts` / `build.ts` / `preview.ts` 等内部模块仍被会话 / 评审测试引用，仅作为未导出、无网页入口的测试支撑保留，不再提供 HTTP 页面或启动入口。

## 13. 能力边界

设计层会明确写出的边界：

- 不做施工图级节点、结构计算、机电、消防、规范审查。
- 不做精确曲面施工；旋转壳只表达函数形体。
- 不自动寻路；路线检查只验证手写站立点。
- 不保证所有 must 都能机械检查；识别不了的保持 `unchecked`。
- 室内、家具、楼层与细部必须进入方案；不能只做外观空壳。
- 小体量靠比例、开间、檐口、材质、家具与光线，不靠缩小版巨构。

这些边界应进入 `open` / `decisions` / 报告，而不是等构建失败才暴露。

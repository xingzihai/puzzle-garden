# 拼图花园（Puzzle Garden）

> 一句自然语言需求 → 一份可确认的建筑方案 → 一次可施工、可检查、可复现的体素建筑。

拼图花园是一个面向体素建筑（Minecraft 1.20.1 方块体系）的多层系统：交互层把自然语言需求整理成需求图、设计意图与建筑方案；构建层把确认后的方案编译成施工简报，交给带工具循环的 LLM agent 在沙箱里写 TypeScript 建造代码；几何、分析、渲染与评审层负责把结果变成可测量、可看图、可交付的体素存档。

**0.4.0-alpha.3 · 源码公开，个人私用免费，商业使用须付费授权。**

免费范围仅限自然人为本人私人、非商业目的使用。企业内部使用、商业部署、接单生成和商业代码复用须事先签订书面许可合同并按约付费。已按 Apache-2.0 授权的旧内容仍适用原条款。

[个人使用许可](LICENSE) · [商业授权与申请](COMMERCIAL.md) · [历史版本与第三方声明](THIRD_PARTY_NOTICES.md)

Source available for private, noncommercial use by individuals. [Commercial licensing and earlier versions](COMMERCIAL.md#english-summary).

## 让 DeepSeek 从文字独立建造

完成下方的环境和 `.env` 配置后，给 Studio 一个 UTF-8 的 `.txt` 或 `.md` 需求文件和单次预算。以下命令经项目的工具循环调用 DeepSeek API，按实际用量计费。它会在新目录里保留施工记录，复核原稿，再生成本地画廊。

```bash
PG_LIVE_CONFIRM=1 npm run studio -- benchmark/platform/sky.md --gates benchmark/platform/sky.json --max-cny 1.85
```

默认从空稿建造时，DeepSeek 先提出两案，由两次隔离请求换序比较外形和人物活动。首轮意见不合就退回两案重新构思。决选后由作者预排必经点，估算高差和转折空间。施工后重新实走、拍摄全景和室内。隔离观察者先看图猜用途，封存后再由另一轮核对主题和活动。仍有缺口时，对照前后图提出修改意见，由 DeepSeek 自行返工。交付页标明待核项。看图和评选都计入同一预算。评委回执无效、预算不足或进入收尾阶段时，实际执行范围以[原稿验真记录](docs/STUDIO-FIELD.md)为准。

打开输出目录的 `gallery/index.html` 查看原图、下载存档、逐步查看去程与返程。返程按路点倒序重新寻路，未走通会标出具体路段。阅读 `acceptance.md` 核对交付、步行和结构风险。默认要求实体步行路线。无步行要求的任务可加 `--no-route`，允许借用默认地表可加 `--require-route`。路线采用离线近似模型。

新建的实体路线项目会在单件原稿核验后生成[建筑光环境报告](docs/STUDIO-LIGHT.md)。从画廊打开，可在日间、黄昏和夜间拖动同机位开关灯对照，沿去程查看脚下光级、遮挡和向外溢出的光。已有原稿也可离线评测，命令为 `npm run studio:light -- ./my-project/gallery/A001 --out ./my-light`。报告使用项目渲染器，服务端光级与画面观感分开验证。

点画廊的“导入游戏”可下载由已核验原稿转换的 Java 版 1.20.1 数据包和方块统计。请在全新的空旷测试世界手动试放，命令会覆盖原有方块。详见[试放说明与限制](docs/WORKFLOWS.md#在测试世界试放)。

如果想从多个原创方案中择优，再由 DeepSeek 精修并复评，可以使用[多方案评选](docs/STUDIO-CONTEST.md)。默认生成两稿，以下预算覆盖整个流程。打开输出目录下的 `index.html` 可对照原图、局部变化和两轮评审记录。

```bash
PG_LIVE_CONFIRM=1 npm run studio:contest -- benchmark/field/i.md --gates benchmark/field/i.json --max-cny 5.75
```

已有运行可离线复核，不消耗 API 额度。

```bash
npm run studio -- --review .work/studio/r1 .work/studio/r2
```

[最新实测记录与开放条件](docs/STUDIO-HORIZON.md)列出六道新题的首发、逐轮重建、独立盲评和原版游戏验证。当前仍需人工复核。

要对多轮作品做匿名多视角评审、验证玩家动线或检查本机负载，请看[盲评与原版实测](docs/STUDIO-FIELD.md)和[并发压测](docs/STUDIO-LOAD.md)。

严格验收、跨轮对照和原件校验见[自由建造与验真](docs/WORKFLOWS.md)，项目边界及上线标准见[建筑平台规划](docs/BUILDING-PLATFORM.md)。

## 核心能力

- **需求 → 方案**：`@pg/interaction` 完成澄清、需求图、设计意图、方案展开、净空 / 语义检查、设计报告、SVG 预览与用户确认。
- **方案 → 施工**：`@pg/interaction/brief` 把确认方案编译成 `design.md`、`build-task.md`、`build-spec.json`、`gates.json`；`design:build` 交给构建 agent，方案权威固定为 `fixed`。
- **Agent 工具循环**：单一 runner + 12 个体素工具 / 6 个建模工具，带费用、轮数、墙钟、上下文、图片、退化重复、卡死等护栏。
- **安全执行**：模型代码先做 TypeScript 类型预检，再在 Linux `bwrap` 非特权沙箱中执行；资源有上限、串行执行、失败可分类。
- **确定性几何**：稀疏体素网格、规范归档格式（PGAR）、可复现 hash、写入分层与冲突报告、镜像、构件 API。
- **参数化建模**：`box / revolve / extrude / surface` + Bézier，模型文档体素化后可导入建筑；支持曲面壳与草模子运行。
- **测量与自证**：悬空、夹层、可达、对称、屋面剖面、对象 diff、BuildSpec 一致性检查、Must 证据链。
- **渲染**使用无头 Chrome 和 three.js。离线施工核对提供 9 个视角，正式交付默认输出 6 张图。缺少官方 Minecraft 资源时自动使用方块配色和简化几何。
- **可回放记录**：每次 run 写事件流、blob、交付物与 trace；支持 mock / replay / live 三种模式。

## 系统一览

```text
自然语言
  │
  ▼
@pg/interaction   需求图 → 设计意图 → 方案 → 报告 / 预览 → 确认
  │  design.md / build-task.md / build-spec.json / gates.json
  ▼
@pg/agent         runner + 工具 + 护栏 + 提示词
  ├── @pg/llm          OpenAI 兼容流式客户端、计费、mock / replay
  ├── @pg/sandbox      类型预检 + bwrap 隔离执行
  ├── @pg/geometry     构件 API → 分层写入 → 冲突报告
  ├── @pg/modeling     参数化模型 → 体素化
  ├── @pg/analysis     悬空 / 夹层 / 可达 / 对称 / 屋面 / 对象 diff
  ├── @pg/render       体素存档 → PNG 视角
  └── @pg/store        事件、blob、交付物、trace
  │
  ▼
delivery/building.pgar + 渲染图 + 检查 / 评审证据
```

更完整的包职责、层级与数据流见 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)。

## 环境要求

- **Node.js** `>=24.19.0 <25`（仓库内 `.nvmrc`；使用 Node 原生 TypeScript type stripping，无构建步骤）。
- **Linux**：沙箱执行需要 `bwrap`（bubblewrap）并能创建非特权命名空间；没有 `bwrap` 时只能跑不执行模型代码的离线路径。
- 渲染需要 **Chrome / Chromium** `>=154`，默认路径为 `/usr/bin/google-chrome`。`design:inspect` 可用 `--chrome <路径>` 指定浏览器。
- 离线示例、核对、mock 和 replay 无须模型密钥。真实调用需配置兼容接口和 API key，并获得明确授权。

## 快速开始

安装依赖后可全程离线试用。这里单独使用 `.work/quickstart` 保留已有会话。

```bash
npm ci
npm run check                      # 格式 / 类型 / lint / 依赖 / 资产 / 测试配对 / 覆盖率
npm run design:example -- --out .work/quickstart
npm run design:preview -- --session ses-example-tea --out .work/quickstart
npm run design:build -- --session ses-example-tea --out .work/quickstart --dry-run
npm run design:inspect -- --session ses-example-tea --out .work/quickstart --strict
```

打开 `preview/index.html` 看方案图。`design:build --dry-run` 只准备施工资料，`design:inspect` 才会在 bwrap 中执行初稿，生成可复查的 `draft.ts` 和 `draft.pgar`。茶亭初稿会按方案铺设平台、区分墙面材质、保留门窗净空，并在单层空间内放置位置和尺寸明确的桌凳、柜架、地毯及有梁支承的吊灯。信息不足或有冲突的构件会留待补做。

打开最后一条命令打印的 `index.html`，先看整体与四向立面，再切到**剖切轴测**和**室内平视**检查门窗、灯具与通道。核对页内嵌 9 张图，含默认交付的东南轴测、四向立面和俯视，另有西北轴测、剖切轴测和室内平视。没有 Chrome 时加 `--no-render`。编辑施工稿后可加 `--code <building.ts>`，在 bwrap 中重建并保存独立快照。每份快照都保留测量结果和原稿，便于对比。已有 PGAR 时加 `--archive <存档路径>` 可跳过沙箱建造，直接核对该存档。

`--strict` 会在骨架门槛未过、结构存在阻断差异或指定铺装大面积缺失时返回 1，并保留报告。对能定位且指定硬质铺装的首层楼板、平台和步道，每个区域至少一半为空气或草方块时会阻断。局部异色收边会提示复核。即使返回 0，仍需逐项查看路线与家具、必须项证据、禁项和视觉效果。路线只核对指定站立点和部分直线段，不能证明全宽通行或无障碍。

示例会话停在待确认阶段。茶亭的结构和家具可以全部通过，同时显示「必须项已证实 0/5」。展开「必须项」可查看仍缺自动证据的要求，以及需要看图核实的檐口和门槛细节。

上述示例输出到 `.work/quickstart/ses-example-tea/`，省略 `--out` 时会话根目录默认为 `.work/sessions`。

```text
session.json
design.md
build-task.md
build-spec.json
gates.json
prompt-meta.json
design-intent.json        # 仅 intent 模式
build-sheet.json / build-sheet.md
verified-must-map.json
preview/{site,plan-*,axon,section,materials}.svg + index.html
inspection/seed-*/{index.html,inspection.json,conformance-diff.json,conformance-evidence.json,draft.ts,draft.pgar}
```

> 原「交互设计台」网页工作台与三维草模查看器已移除；设计与评审走 CLI / `design:preview`，建模截图由 `@pg/web/model-render` 在内部无头调用。

继续离线体验：

```bash
npm run design:mock -- --out .work/quickstart # 用 tools/fixtures/design-agent-mock.json 走真实校验与落盘
npm run model:build -- --code benchmark/modeling/function-study.ts --out .work/modeling-demo
npm run model:agent                # 建模 agent 离线演练（真实沙箱 + 真实 Chrome）
```

## 运行真实模型（会产生费用）

仅在获得项目所有者对本次任务与预算的明确授权后运行。设计和构建会分别向配置的服务发送任务内容，并可能分别计费。先准备需求文件 `brief.md` 和本地配置，保留已有的 `.env`。

```bash
test -e .env || cp .env.example .env
chmod 600 .env
# 编辑 .env，填写 PG_LLM_BASE_URL、PG_LLM_API_KEY、PG_LLM_MODEL=deepseek-flash
```

所有 `--live` 路径都需要 `PG_LIVE_CONFIRM=1` 作为第二道确认。建议只为当前命令设置，避免在 `.env` 中长期启用。不要提交 `.env`。先运行设计会话并按提示确认方案。

```bash
PG_LIVE_CONFIRM=1 node --env-file=.env tools/design-agent.ts --live --task ./brief.md --session ses-live-tea
```

确认方案后可先离线核对同一会话。正式构建单独运行，示例将单次构建预算设为 1 元。正数 `PG_MAX_RUN_COST_CNY` 可进一步收紧上限，实际费用以服务商账单为准。

```bash
PG_LIVE_CONFIRM=1 node --env-file=.env tools/design-build.ts --session ses-live-tea --live --max-cny 1
```

直接运行体素任务用 `npm run agent:live`，参数化模型任务用 `npm run model:agent:live`。两者同样需要明确授权和费用确认。具体命令、退出码与产物见 [`docs/WORKFLOWS.md`](docs/WORKFLOWS.md)。

## 仓库结构

```text
packages/        14 个 workspace 包（core / modeling / geometry / design / agent / interaction / ...）
tools/           CLI 入口、生成器、一致性检查、fixture 与测试工具
benchmark/       交互层、建模层与体素构建层的离线题库
assets/          只读导入数据（方块状态 / 能力目录 / tokenizer / v0.2 夹具），含 sha256 清单
generated/       生成产物（World API 声明文档、方块能力目录、MC 渲染图）
docs/            架构、工作流、数据格式、开发、agent、设计管线、几何渲染、参考手册
graphify-out/    代码知识图谱（graphify query / path / explain）
.work/           运行产物（会话、run、渲染、基准），不入库
```

## 文档

| 文档                                                       | 内容                                            |
| ---------------------------------------------------------- | ----------------------------------------------- |
| [`docs/README.md`](docs/README.md)                         | 文档地图与推荐阅读顺序                          |
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)             | 分层、包职责、数据流、不变量、入口              |
| [`docs/WORKFLOWS.md`](docs/WORKFLOWS.md)                   | 设计 → 构建、建模、渲染、评审的完整命令         |
| [`docs/DATA-FORMATS.md`](docs/DATA-FORMATS.md)             | 会话、方案、BuildSpec、PGAR、模型文档、run 事件 |
| [`docs/DEVELOPMENT.md`](docs/DEVELOPMENT.md)               | 环境、质量门禁、测试策略、代码约定              |
| [`docs/AGENT-RUNTIME.md`](docs/AGENT-RUNTIME.md)           | runner、工具、护栏、LLM、沙箱、预算             |
| [`docs/DESIGN-PIPELINE.md`](docs/DESIGN-PIPELINE.md)       | 交互层状态机、intent、scheme、报告、简报、评审  |
| [`docs/GEOMETRY-RENDERING.md`](docs/GEOMETRY-RENDERING.md) | 体素核心、World API、建模、分析、渲染           |
| [`docs/REFERENCE.md`](docs/REFERENCE.md)                   | npm scripts、环境变量、包入口、资产与题库       |

## 质量与基准

统一离线门禁是 `npm run check`，CI 额外跑 `npm run check:conformance`。覆盖率门槛：行 90%、分支 85%、函数 90%。每个产品源文件都要求同名测试；没有测试的文件会被 `check:tests` 拦下。

`benchmark/` 下有：

- `benchmark/tasks/m1-01…m1-10`：体素构建题（must / forbidden / 尺寸 / 风格可观察条款）。
- `benchmark/modeling/`：参数化建模草模题与一份手写函数研究稿。
- `benchmark/interaction/`：交互层语义理解与方案设计题。

## 已知限制

- 只在 Linux + `bwrap` 上执行模型代码；Windows / macOS 无法跑真实构建。
- 官方 Minecraft 资源需自行导入 `.work/mc-assets/1.20.1/`，仓库不分发官方二进制、贴图或模型。资源不可用时，回退渲染仍可检查体量与布局，颜色、纹理和复杂方块的形状可能与游戏内不同。回退不改变 PGAR 的方块状态。
- 体素坐标、半开区间、方块状态与确定性 hash 都有严格口径；不要用手写 JSON 绕过 schema。
- 设计层是“概念 / 方案”级，不等同于施工图；评审证据能证明的范围以报告中的 `blocking` / `fullyVerified` 为准。
- 真实模型调用有费用与随机性；可复现性以记录、seed、版本与 replay 为准，不保证跨模型逐字节一致。

## 许可证与声明

本版新增的项目原创内容适用[拼图花园个人使用许可 1.0](LICENSE)。请查看[适用场景与旧版授权边界](COMMERCIAL.md)、[版权声明](NOTICE)和[第三方声明](THIRD_PARTY_NOTICES.md)。项目维护者保留在其享有权利的范围内自行商业化、部署和许可的权利。

Minecraft 是 Mojang Synergies AB 的商标，DeepSeek 是杭州深度求索人工智能基础技术研究有限公司的商标；本项目与二者无隶属或背书关系。

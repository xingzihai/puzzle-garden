# 工作流

本文按“从零到交付”的顺序给出可执行命令。所有命令都从仓库根目录运行。

## 0. 安装与环境

```bash
node --version        # 需要 >=24.19.0 且 <25（见 .nvmrc）
npm ci
bwrap --version       # Linux 沙箱；没有它只能跑不执行模型代码的离线路径
google-chrome --version   # 渲染需要 >=154；也可用 --chrome 指定路径
```

只有明确授权使用真实模型时才需要以下配置。离线示例和施工核对无需密钥。

```bash
test -e .env || cp .env.example .env
chmod 600 .env
# 编辑 .env，填写 PG_LLM_BASE_URL、PG_LLM_API_KEY、PG_LLM_MODEL=deepseek-flash
```

`PG_*` 只由 `@pg/config` 读取。运行 `--live` 会向配置的服务发送任务内容并产生费用，请先获得项目所有者对任务和预算的明确授权，再为本次命令设置 `PG_LIVE_CONFIRM=1`。请勿提交 `.env`。

开发辅助：`npm run test:one -- <file...>` / `npm run test:watch` 跑单测；`npm run gen:world` / `npm run gen:catalog` 重新生成 World API 与方块能力目录。推送前，`pre-push` 会运行 `npm run check` 和 `npm run check:conformance`。

## 1. 设计会话（离线）

### 1.1 示例

```bash
npm run design:example -- --out .work/quickstart
```

- 不调用模型，使用 `exampleRequirements` / `exampleScheme`。
- 本文示例使用独立根目录 `.work/quickstart`。省略 `--out` 时默认使用 `.work/sessions`。
- 会话目录 `ses-example-tea/` 包含 `session.json`、`design.md`、`build-task.md`、`build-spec.json`、`gates.json` 和 `prompt-meta.json`。仅意图模式另写 `design-intent.json`。
- 一次性示例和 mock 停在待确认阶段。已有不同会话时会保留原记录，请改用新的 `--session` 或 `--out`。

### 1.2 Mock 剧本

```bash
npm run design:mock -- --out .work/quickstart
```

- 剧本：`tools/fixtures/design-agent-mock.json`（已从旧 `docs/examples/` 迁出）。
- 走真实 schema 校验、方案门、lint 与落盘，只是模型响应来自剧本。
- 上述命令生成 `.work/quickstart/ses-mock-tea/`。

### 1.3 预览

```bash
npm run design:preview -- --session ses-example-tea --out .work/quickstart
# 或直接读一份 DesignScheme JSON
npm run design:preview -- --design <scheme.json>
```

输出目录默认 `<session>/preview/`，包含：

```text
site.svg
plan-<level>.svg
axon.svg
section.svg
materials.svg
index.html
```

完全离线、确定性；不启动浏览器、不调用模型。

### 1.4 恢复与修订

```bash
# 预览后恢复离线示例，按提示确认或提出修改
npm run design:mock -- --session ses-example-tea --out .work/quickstart --resume
# 仅有真实模型会话时使用下一条，可能产生费用
PG_LIVE_CONFIRM=1 node --env-file=.env tools/design-agent.ts --live --session ses-live-tea --resume
```

恢复会从 `session.json` 的当前阶段继续；确认后修改必须显式进入 `revise`，产生新 revision。

## 2. 交互设计台（已移除）

原交互设计台网页前端（`tools/interaction-web/`）、CLI 入口（`tools/interaction-server.ts`）、静态页面服务与 `dev:web` / `design:web*` 脚本已移除，不再提供 4174 网页工作台。请使用第 1 节与第 3 节的 CLI 流程完成设计、确认、预览与构建；`design:preview` 可生成 SVG 预览。

`tools/interaction-server-session.ts` / `interaction-server-build.ts` 等内部模块仍被会话 / 评审测试引用，仅作为未导出、无网页入口的测试支撑保留。

## 3. 从设计到构建

### 3.1 只装配，不发请求

```bash
npm run design:build -- --session ses-example-tea --out .work/quickstart --dry-run
```

`--dry-run` 不读环境、不创建 client、不发请求；只读取 artifacts、组装 `RunnerInput`、打印摘要，并把 `build-sheet.json` / `build-sheet.md` / `verified-must-map.json` 写到会话目录。摘要包含 `seed code: N 字符`（BuildSheet 无法生成可用骨架时为 `seed code: 未生成`）；真实构建装配时同一份 `build-seed` 骨架会作为 `initialDraft` 注入，让 agent 从合法坐标起步再做细部。

初稿会按方案生成能确定的楼板、外墙、门窗和屋面，恢复边界明确的材质分区，遇到安全的齐平入口或贴地平台时补铺地面。在单层围护和楼板一致、构件不冲突时，初稿还可放置桌凳、柜架、地毯和有梁支承的吊灯。检查 `draft.ts` 中的跳过说明和只有注释的家具，逐项核实剩余工作。

### 3.2 离线施工核对

```bash
npm run design:inspect -- --session ses-example-tea --out .work/quickstart --strict
# 核对同一版本的已有存档，可在没有 Chrome 和 bwrap 的环境使用
npm run design:inspect -- --session-dir .work/quickstart/ses-example-tea --archive <building.pgar> --no-render
```

默认用与构建相同的初稿生成器，运行类型预检和 bwrap，测量实际 PGAR。传入 `--archive` 会跳过建造。默认使用无头 Chrome 生成 9 张 1280 × 960 的核对图，包含默认交付的 6 个视角和额外的西北轴测、剖切轴测、室内平视。可用 `--chrome <路径>` 指定浏览器，或用 `--no-render` 跳过渲染。命令不读取模型配置，不改变确认和验收状态。

每次成功核对都在会话的 `inspection/` 下创建独立快照。单页 `index.html` 内嵌图片，可离线切换视角、展开构件差异和必须项证据。楼板与屋面目标可达性和方案路线分开报告。工具按实际网格核对给定站立点，并补测同高、沿单轴的直线路段，每条路线最多补测 4096 格。未逐格核对的区段单独标明。场地不超过 120 × 120 格且最低层站立面不低于 1 时附俯视图。路线提示不改变退出码，也不能证明全宽通行。

路线受阻时，先查看首个无法站立的坐标。报告会区分脚下缺少支承、站立面过低和实际挡路方块。若存档保留了完整来源，还会显示写入调用编号、代码行号和 `w.box` 两端坐标。若连续饰条挡住门外通道，应沿门宽拆开饰条，保留原门宽和标高。

程序可读 `inspection.json`、`conformance-diff.json`、`conformance-evidence.json`。生成初稿时另存 `draft.ts` 和 `draft.pgar`。

生成报告默认返回 0。加 `--strict` 时，已配置的骨架门槛未过或结构差异阻断会保留报告并返回 1。执行错误返回 1，参数错误返回 2。家具、禁项、定性要求、未核实证据和视觉品质仍需逐项评审。上线或交付决策应查看正式评审结果。

### 3.3 真实构建

```bash
PG_LIVE_CONFIRM=1 node --env-file=.env tools/design-build.ts --session ses-live-tea --live
```

`npm run design:build` 本身不带 `--env-file`。真实运行请用上面的 `node --env-file` 形式。设计和构建分开计费，单次构建可另加 `--max-cny` 限制预算。最终费用以服务商账单为准。

也可以直接指定会话目录：

```bash
PG_LIVE_CONFIRM=1 node --env-file=.env tools/design-build.ts --session-dir .work/sessions/<id> --live
```

必须存在的 artifacts：

```text
design.md
build-task.md
build-spec.json
gates.json
```

有 `session.json` 时，正式构建只接受当前已确认且已编译的方案（`compile`、`build` 或 `post-review`），并比对上述四个文件与会话简报。不匹配时在创建模型客户端之前退出。仅有这四份文件的旧交接目录仍可使用，缺少会话证据的关联保持待核实。

构建层会：

1. 用 `extractTaskBody` 截取施工题面正文。
2. 设置 `designAuthority: 'fixed'`，把 `design.md` 作为唯一方案依据。
3. 跑一次体素 agent；成功交付写 `delivery/building.pgar`。
4. 生成 BuildSheet、conformance 影子报告与 `review.json`，并回写会话状态。

常用选项：

```text
--seed <int>          沙箱 rng 种子，0–4294967295（默认 0）
--max-cny <num>       单次 run 上限，0 < x ≤ 3.5
--max-turns <int>     轮数上限 4–200（默认不限）
--wall-ms <int>       墙钟上限，≥60000
```

退出码：交付 `0`；未交付 / 运行失败 `1`；参数 / 配置 / 确认 / 读文件错误 `2`。

### 3.4 构建后评审

构建成功后会写：

```text
run 目录/
  events.jsonl
  blobs/
  delivery/building.pgar
  trace.json
  build-sheet.json
  conformance-diff.json
  conformance-evidence.json
  review.json
  conformance-summary.txt
```

评审语义：

- `blocking` 才是阻断门；`ok` 只表示 CLI 退出码，soft unverified 时仍可能 `ok=true`。
- must 只有拿到 verified 证据才算 `met`；启发式 hard fail 只按直接对象归属 `not-met`。
- 看图为默认建议；只有 must 文本明确要求视觉证据时，visual fail / 未评审才影响该 must。
- 禁项违反（结构化 `forbiddenRules` / 证据 `forbidden` 或映射检查失败）会阻断 accept，且不能被用户 waiver 覆盖；detail / 禁项未验证保持 unverified，不伪装成 met / satisfied。
- 伪造 waiver、无 provenance 的 satisfied / accept、旧评审都不能作为接受依据。

## 4. 体素 agent 单 run

### 4.1 离线 mock（包内 CLI）

```bash
node packages/agent/src/cli.ts packages/agent/fixtures/tasks/small-house.md \
  --mock packages/agent/fixtures/scripts/success.json \
  --out .work/runs
```

- 剧本生成真实 SSE 字节流；预检、bwrap、渲染仍是真实程序。
- 不读环境、不联网。

### 4.2 真实模型

```bash
PG_LIVE_CONFIRM=1 npm run agent:live -- \
  benchmark/tasks/m1-01.md \
  --max-cny 3.5 \
  --out .work/runs
```

`agent:live` 脚本已包含 `--live` 与 `--env-file=.env`。`--out` 默认 `.work/runs/`。

### 4.3 自由建造、验真与离线画廊

### 多方案评选

通过 [Studio 多方案命令](STUDIO-CONTEST.md) 可从同一题面并行生成独立稿、匿名看图评审并进行一轮局部精修。仅预置代码且未要求设计的自由 Studio 模式进入精修流程，先读原稿和回看全景，再局部编辑。精修始终属于有预置输入的辅助分支。

### 一次生成、复核与浏览

`npm run studio -- 需求.txt --max-cny 1.85` 调用一次现有的 Studio 生成命令，需要配置 `.env` 并设置 `PG_LIVE_CONFIRM=1`。在默认工程目录 `.work/studio/` 下创建新目录，也可加 `--out 新目录`。支持 `--gates 文件.json`。原始记录只存放在 `runs/`，对外分享前另行检查题目、作品代码及模型说明是否包含隐私。

默认要求 `--require-built-route`，可用 `--require-route` 放宽到默认地表，或为雕塑等无动线任务指定 `--no-route`。独立报告始终列出严格实体动线的复核结果。无动线任务可能正常交付，同时在报告里标记缺少步行证据。失败或中断须保留原记录，禁止手工补建筑、补回执或改成品。

```bash
PG_LIVE_CONFIRM=1 npm run studio -- benchmark/platform/sky.md --max-cny 1.85 --gates benchmark/platform/sky.json --out .work/first-station
npm run studio -- --review .work/first-station/runs --out .work/station-review
```

第二条命令复用本地运行，不发送 API 请求。查看 `gallery/index.html`、`acceptance.md` 和 `acceptance.json`。同题的不同轮次允许并排对照。只有经过核验、整条路线能离开默认地表独立走通时，才生成对应的“步行导览”。按模型提供的路点顺序逐段取最短路径，实际路线可能有其他走法。导览属于离线测量结果，原始渲染图及存档保持原样。

#### 在测试世界试放

画廊将可映射的已交付 PGAR 原稿转换成 Java 版 1.20.1 数据包。无需模组。只操作新建的单人测试世界。放置命令会覆盖方块，分片失败时可能只放置一部分，不能一键撤销。先备份，清空目标范围并确认周围区块已加载。

1. 在“导入游戏”下载这件作品的 ZIP。将完整 ZIP 放入测试世界的 `datapacks` 文件夹。开启创造模式与命令，进入世界后运行 `/reload`。安装本身不会放置建筑。
2. 飞到预留区域中心，脚部所在层对应原稿最低格。确认水平范围、高度和维度边界后，复制该作品显示的 `/function` 命令执行一次。导览坐标换算为游戏坐标时，减去页面显示的原稿基准点，再加上执行时的脚部方块坐标。
3. 核实分片接缝、方块更新、流体与重力，再按导览实走入口、各功能区、目的地和返程。若有异常，保留原始记录并在新测试世界重试。删除数据包不会移除放好的建筑。

转换使用 [Java 版数据包格式 15](https://feedback.minecraft.net/hc/en-us/articles/16499677456781-Minecraft-Java-Edition-1-20-Trails-Tales) 和 [place template](https://feedback.minecraft.net/hc/en-us/articles/6731464524941-Minecraft-Java-Edition-1-19) 命令。每个非空分片每轴至多 48 格。仅导出实际方块及状态，不生成默认地表，不清空空白处，不添加实体、容器内容或告示牌文字。CSV 按方块名合并状态并统计占用格数，实际备料量需考虑双格物件及合成方式。原稿、导览、衍生 ZIP 与 CSV 的摘要分别列在画廊校验清单。若缺失原件或校验失败，不导出数据包。无法完整映射时保留原件并在卡片中提示。

### 分步使用

`studio:live` 复用体素 runner，指定 `--live --prompt-variant studio`。它接受 UTF-8 的 `.txt` 玩家需求，去掉首尾空白后限 1–12000 个字符。传入 `.md` 时保留现有题面截取规则。普通需求无需手工准备设计、初稿、图片或门槛文件。

```bash
mkdir -p .work
printf '%s\n' '我想在街角开一家能入内参观的小店，请自行决定店铺主题与风格。' > .work/shop.txt
PG_LIVE_CONFIRM=1 npm run studio:live -- .work/shop.txt --require-route --max-cny 1.85 --out .work/studio/r1
```

Studio 要求自由设计模式下先有设计记录。提交前须通过当前稿的代码检查和所有已设门槛，并且在更早一轮成功返回过本版两种不同的全局视图，至少一种为斜视。局部、剖切和室内图不计入全景。图像附在工具回合结束后，同一回合发出的看图和提交不能替代下一轮看图反馈。默认视角为东南和西北，西南、东北可选。`focus` 用 `min` 和 `max` 指定三维半开区间，可在构建场景前裁掉外部遮挡，适合检查街角、廊道、楼层和巨构的局部。

单独使用 `studio:live` 时，需要允许默认地表的步行体验才加 `--require-route`。模型向 `probe` 提供 `route`，按实际到访顺序列出 2–8 个脚部坐标。宿主从各段起点逐段寻路并输出步数和较大下落次数。最后一版须有成功回执，改动后需要重验。失败时下一轮给出断点附近的支承、脚部和头顶方块及其来源。每条路线最多展开 12 万个站立点，搜索达到上限视为未核实。近似规则允许跳高一格和下落至多三格，忽略楼梯朝向，不模拟梯子，地面采用场景默认地表。路线能通不保证模型选择的路点就是题目要求的地点，也不保证游戏中通行、回程或无障碍。

跨海、悬空或需要整体迁移的场景建议用 `--require-built-route`。它包含路线检查，关闭默认 y=1 站立面，每一步都要有存档内的实体支承。离线验真会额外用这个口径复算已有的普通路线。画廊中的“默认地表实测通过 · 仅实体未通过”提示该段通行可能依赖场地，应核对地表条件。对旧记录的复算不改变原本的提交结果。可在 `agent:evidence` 上加同名参数严格筛选。

若模型明明在代码中写了楼板，探查却显示空气，先用 `probe.points` 查具体位置，再用 `probe.box` 确认范围。存在挖空记录时，工具会标出 API、调用编号和已知源行。没有记录的空气仍显示“无”。若挖空来自 `opening` 层，必须让挖空区域避开要保留的实体。仅把 `structure` 层的写入移到代码末尾不会改变层级优先级。探查读取当前成功存档，不会改写作品。

Studio 的实体路线会避开花盆、蜡烛和灯笼所在的整格，不借这些装饰物垫脚。去程成功后，按路点倒序另行搜索返程并反馈给模型。两次路线可能不同。单行体验仍可由模型提交，但返程失败会触发独立报告的复核项。`agent:evidence` 按回执当时的规则验证原件。`studio:acceptance` 和步行导览总用当前净空规则复算。旧稿若无法复现去程，画廊会保留原件及原始回执、标明原因并隐藏导览。只走通去程时，导览会注明返程失败的位置。

可另用 `benchmark/platform/conservatory.md`、`benchmark/platform/canopy.md` 及各自同名的 JSON 作不同用途的对照。雨林观测营要求观鸟点比入口高至少 18 格，须手工核对点位用途与高差。总高度上限无法单独证明观鸟路线满足要求。

复测可用下列三份用户意图和对应的 JSON 约束。每次单独请求均可能计费。

```bash
for task in mega micro sky; do
  PG_LIVE_CONFIRM=1 npm run studio:live -- "benchmark/platform/$task.md" \
    --gates "benchmark/platform/$task.json" --require-built-route --max-cny 1.85 --out .work/studio/r2
done
```

| 可选配置                                         | 检查范围                                                                                                                                             |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `extent.maxX`、`extent.maxZ`、`extent.maxHeight` | 所有最终实体占用的东西、南北和垂直格数，含边饰和地面，首尾都计入                                                                                     |
| `extent.minY`、`extent.maxY`                     | 最低和最高方块的绝对 y 坐标                                                                                                                          |
| `extent.minBodySpan`、`extent.minBodyHeight`     | 排除 y ≤ 0 和流体后，最大六面连通体的较长水平跨度和高度。适用于明确要求单一主体的任务。仍需人验铺地、引桥或细杆是否造成跨度虚高                      |
| `maxBlocks`                                      | 最终实体格数上限                                                                                                                                     |
| `lanternSupport`、`potSupport`                   | 吊灯核对正上方，座灯和花盆核对正下方。空格、水、岩浆、普通花盆及接触面错误的半砖不能充当承托。检查仅覆盖明确失败的邻格，不模拟完整方块碰撞和更新行为 |

离线核对和浏览使用同一批运行目录。画廊输出位置需为新目录或空目录。

```bash
npm run agent:evidence -- --require-autonomous --require-panorama --require-route .work/studio/r2
npm run studio:acceptance -- --strict --markdown .work/studio-review.md .work/studio/r2
npm run studio:gallery -- --out .work/gallery .work/studio/r1 .work/studio/r2
(cd .work/gallery && sha256sum -c SHA256SUMS)
```

打开 `.work/gallery/index.html`。画廊不执行建筑代码，不附带原始会话。核验交付与未交付草稿分开展示。分享前检查原稿和模型说明是否含有私人信息。验真命令加 `--json` 输出逐次明细，使用 `node tools/agent-evidence.ts --json` 可以避开 npm 的日志。严格模式下任一运行不符合所选要求即返回非零。工具能核对本地请求、回复、版本、探查回执和交付文件的一致性。无法用这些记录证明模型理解了每张图片，也不提供服务商签名。

`studio:acceptance -- --strict` 逐项核对来源、同版全景回传和实体路径。缺失证据、路线范围存疑、灯盆承托疑点或上下断层均返回非零。提示可能来自有意悬浮或多栋设计，须人工判断。这个命令针对要求独立步行的 Studio 委托；不会给予美术评分。

### 4.4 严格回放

新体素记录会保存本次门槛配置的内容引用。回放优先采用显式 `--gates`，否则恢复原门槛。旧记录没有此引用时需要另行提供同一份配置。严格回放需要相同的任务正文、提示、工具协议和测量行为。跨版本比较用离线验真，或按相同条件独立复跑。

```bash
node packages/agent/src/cli.ts benchmark/tasks/m1-01.md --replay .work/runs/<runId>
```

回放会校验提示、工具、seed、版本与事件流；不一致会报差异。

- CLI 自动从原 run 的 `run.start` 恢复 seed / model / variant 与 `replayInputs`（种子稿、设计文档、BuildSheet、designAuthority、requireDesign、初始图片），通常无需重抄 `--seed` / `--seed-code` / `--seed-design` / `--seed-images` / `--prompt-variant` / `--require-design`；显式给出的 flags 优先。旧记录缺 `replayInputs` 时仍按原 CLI flags/默认值回放（seed / variant / seed 稿可从原事件恢复）。`--gates` 门槛配置与 massing host 不在 `replayInputs` 中，回放带门槛或草模工具的 run 需重新传 `--gates` 并接入相同宿主（当前单 run CLI 未接线 massing host，这类 run 会按工具 / 提示不一致报差异）。
- 回放不读取 `.env` live 配置；墙钟、429 退避 / 超时与外部取消走虚拟时间与记录触发点，不真实等待。新记录在 `run.end.cancel` 持久化取消阶段（请求 / 退避 / 工具 / 交付）与位置，回放按记录时点触发取消（退避等待中、具体工具调用前 / 执行前、交付渲染前都确定性停止且不多发后续请求）；旧记录缺 `cancel` 时回退旧行为（仅在记录到 `failure.class='cancelled'` 尝试或首个请求前取消时自动触发，工具 / 交付 / 退避取消按实际执行处理）。

## 5. 草模子运行（massing）

父构建 agent 可以把自由造型需求交给一次有界的建模子运行，拿到 `massing#N` 文档与 contact 图，再用 `world.massingImport` 并入建筑。

```bash
# 离线：需要一份剧本；success.json 可用于冒烟
npm run agent:massing -- benchmark/tasks/m1-09.md \
  --mock packages/agent/fixtures/scripts/success.json \
  --seed 7

# 真实模型
PG_LIVE_CONFIRM=1 npm run agent:massing:live -- benchmark/tasks/m1-09.md \
  --max-cny 3.5 \
  --out .work/runs
```

约束：

- 子运行默认 20 轮、¥0.5；上限 40 轮、¥1。
- 父预算必须满足 `spent + subrunReserved ≤ limit`；子运行失败不杀父 run。
- 子运行目录在父 run 下的 `sub/massing-N/`。
- `--without-massing` 可关掉草模工具，使用直接构件组。

## 6. 参数化建模

### 6.1 单份代码交付

```bash
npm run model:build -- \
  --code benchmark/modeling/function-study.ts \
  --out .work/modeling-demo
```

- 目标目录必须不存在；先写临时目录，成功后 `rename`，不会留下半个交付。
- 产物：`source.ts`、`model.json`、`manifest.json`。
- 预检 + bwrap 执行 + ModelDocument 校验。

### 6.2 建模 agent

```bash
npm run model:agent          # 离线 demo
PG_LIVE_CONFIRM=1 npm run model:agent:live -- \
  --task <题面.md> \
  --max-cny 1 \
  --out .work/runs
```

建模工具：`write_code / read_code / edit_code / run_model / view_model / submit_model`。

### 6.3 模型渲染

原三维草模查看器（`npm run massing` / `dev:massing`、4173 端口）已移除。建模三视图与 contact 合成图由 `@pg/web/model-render` 在 `model:agent` / `agent:massing` 内部临时启动回环无头渲染页完成；没有独立的命令行或常驻网页入口。

## 7. 渲染存档

```bash
node tools/render-archive.ts .work/runs/<runId>/delivery/building.pgar --out .work/render
```

默认交付 6 张 2048 × 1536 的图，视角为 `iso-se / south / east / north / west / top`。默认迭代使用 `iso-se / iso-nw`，分辨率为 1024 × 768。需要查看室内和剖切时，可按第 3.2 节用 `design:inspect --archive` 核对同一个存档。

要求：

- Chrome `>=154`。
- 体素上限：4,000,000 格 / 8,000,000 面（默认）。
- 官方资源缺失时回退到颜色 + 简化几何，状态写进 `RenderVersion.assets`。

## 8. 一致性检查

```bash
# 完整离线矩阵 + 回归
npm run check:conformance

# 单个会话 + run
node tools/design-conformance.ts \
  --session-dir .work/sessions/<id> \
  --run .work/runs/<runId>
```

检查项：屋面 form / pitch / eave / ridge，窗遮挡 / 窗几何，门宽 / 门高 / 门槛高差 / 门内净空，以及真实会话的 provenance 完整性。

语义：

- `blocking` = hard fail + hard unverified；这是唯一阻断门。
- `fullyVerified` 表示全部可验证项都验证过。
- `ok` 只对应 CLI 退出码；不要拿 `ok` 当阻断门。
- hip / 多段 / butterfly / curved 等未支持项记为 soft unverified，不阻断。

## 9. 性能基准

```bash
npm run bench            # 全部
npm run bench -- grid    # 名称过滤
```

结果带机器信息与负载，写到 `.work/bench/<时间>.json`。基准不进 `npm run check`；单元测试里不写计时断言。

## 10. 题库

```bash
benchmark/tasks/m1-01.md            # 体素构建题（must / forbidden / 尺寸 / 风格）
benchmark/modeling/*.md             # 建模草模题
benchmark/interaction/s*.md         # 交互层题
```

体素题通过 `agent:live` / `agent:massing` 运行；交互题通过 `design-agent --live` 运行；建模题通过 `model:agent:live` 运行。

## 11. 退出码速查

| 入口                        | 0                    | 1                        | 2                           |
| --------------------------- | -------------------- | ------------------------ | --------------------------- |
| `packages/agent/src/cli.ts` | 已交付               | 未交付 / 停止            | 参数 / 配置 / 确认          |
| `design-agent`              | 已确认并落盘         | 未确认 / lint / 生成失败 | 参数 / 配置 / 确认 / 读文件 |
| `design-build`              | 已交付               | 未交付 / 运行失败        | 参数 / 配置 / 确认 / 读文件 |
| `model-agent`               | 已交付               | 未交付 / 运行失败        | 参数 / 配置 / 确认 / 读文件 |
| `model-build`               | 成功                 | 执行失败 / 目录已存在    | 参数 / 读文件               |
| `design-conformance`        | 无 blocking          | 有 blocking              | 参数 / 读取 / 完整性        |
| `run-build`                 | `check_code` 状态 ok | 预检 / 执行失败          | —                           |

## 12. 常见问题

**`bwrap` 不可用**

```bash
bwrap --version
bwrap --unshare-all --die-with-parent --ro-bind / / true
```

Ubuntu 上若被 AppArmor 限制，需要调整内核 / AppArmor 配置；沙箱不会回退到无隔离执行。

**Chrome 找不到或版本过低**

- 默认 `/usr/bin/google-chrome`；用 `--chrome` 指定。
- 最低主版本 154；页面只使用 SwiftShader WebGL。
- 无头模式需要能启动 Chromium 的进程组；容器里要留足够共享内存（已带 `--disable-dev-shm-usage`）。

**`PG_LLM_*` 未生效**

- 只有带 `--env-file=.env` 的脚本会自动加载；其他入口请手动导出或使用 `node --env-file`。
- `PG_LIVE_CONFIRM` 必须是字符串 `1`；其他值会报配置错误。

**交付目录已存在**

`model:build` 原子交付要求 `--out` 不存在。换一个目录或先删除旧目录。

**核对页没有渲染图，或材质与游戏内不同**

- 若命令含 `--no-render`，请去掉该选项并重新核对。打开新命令打印的报告路径，旧快照不会自动更新。
- 本机缺少可用的 `.work/mc-assets/1.20.1/` 资源包时仍能生成图片，渲染器会用方块配色和简化几何近似展示。渲染记录中的 `RenderVersion.assets.source` 为 `fallback` 时，`reason` 会说明原因。该模式不会改写存档里的方块。

更完整的开发与排错见 [`DEVELOPMENT.md`](DEVELOPMENT.md)。

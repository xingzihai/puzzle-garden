# 参考手册

## 1. npm scripts

| 脚本                              | 实际命令                                                     | 用途                                                        |
| --------------------------------- | ------------------------------------------------------------ | ----------------------------------------------------------- |
| `npm run typecheck`               | 根 + render 页面 tsconfig（增量缓存）                        | 全仓类型检查；缓存写 `.work/cache/tsc/`。                   |
| `npm test`                        | `node --import ./tools/test-no-network.ts --test ...`        | 单元测试（不含 integration）。                              |
| `npm run test:one`                | `node --import ./tools/test-no-network.ts --test` + 额外参数 | 指定测试文件（如 `npm run test:one -- tools/a.test.ts`）。  |
| `npm run test:watch`              | 单元测试 glob + `--watch`                                    | 单元测试 watch 模式。                                       |
| `npm run test:coverage`           | 带覆盖率门槛                                                 | 行 90 / 分支 85 / 函数 90。                                 |
| `npm run test:integration`        | 所有 `*.integration.test.ts`                                 | 浏览器 / bwrap 集成测试。                                   |
| `npm run test:tools`              | `tools/**` 非 integration 测试                               | 工具测试。                                                  |
| `npm run check`                   | `node tools/check.ts`（8 步，默认 4 并发，固定顺序汇总）     | 本地 / CI 统一离线门禁。                                    |
| `npm run check:conformance`       | 矩阵 `--strict` + 回归测试                                   | CI 单独跑。                                                 |
| `npm run check:deps`              | 依赖声明 / 跨包路径 / 精确版本                               | 质量门禁。                                                  |
| `npm run check:assets`            | 资产 sha256                                                  | 质量门禁。                                                  |
| `npm run check:tests`             | 测试配对                                                     | 质量门禁。                                                  |
| `npm run lint`                    | ESLint，`--max-warnings=0 --cache`                           | 规范；缓存写 `.work/cache/eslint/`。                        |
| `npm run format` / `format:check` | Prettier（`--cache`）                                        | 格式；缓存写 `.work/cache/prettier/`。                      |
| `npm run gen:world`               | `node tools/generate-world.ts`                               | 重新生成 World API 声明与文档。                             |
| `npm run gen:catalog`             | `node tools/build-block-catalog.ts`                          | 重新生成方块能力目录与用法。                                |
| `npm run bench`                   | 性能基准                                                     | 写 `.work/bench/`。                                         |
| `npm run design:example`          | `design-agent --example`                                     | 离线示例。                                                  |
| `npm run design:mock`             | `design-agent --mock tools/fixtures/design-agent-mock.json`  | 离线 mock。                                                 |
| `npm run design:build`            | `node tools/design-build.ts`                                 | 设计 → 构建（live 需手动 `--env-file`）。                   |
| `npm run design:preview`          | `node tools/design-preview.ts`                               | SVG 预览。                                                  |
| `npm run design:inspect`          | `node tools/design-inspect.ts`                               | 离线核对初稿或已有 PGAR，可用 `--no-render` 和 `--strict`。 |
| `npm run agent`                   | `node packages/agent/src/cli.ts`                             | 体素 agent 单 run。                                         |
| `npm run agent:live`              | `node --env-file=.env ... --live`                            | 真实体素运行。                                              |
| `npm run agent:massing`           | `node tools/agent-massing.ts`                                | 体素 + 草模 host。                                          |
| `npm run agent:massing:live`      | `node --env-file=.env ... --live`                            | 真实草模 host。                                             |
| `npm run model:build`             | `node tools/model-build.ts`                                  | 单份建模代码交付。                                          |
| `npm run model:agent`             | `node tools/model-agent.ts --demo`                           | 建模 agent 离线。                                           |
| `npm run model:agent:live`        | `node --env-file=.env ... --live`                            | 建模 agent 真实。                                           |
| `npm run prepare`                 | 设置 `core.hooksPath=.githooks`                              | 安装 hooks。                                                |

未暴露为 npm script 的入口：

```bash
node packages/agent/src/cli.ts <task.md> --mock <script.json> --out .work/runs
node packages/agent/src/cli.ts <task.md> --replay <runDir>
node tools/run-build.ts <code.ts> --out <dir> [--seed <int>]
node tools/render-archive.ts <a.pgar> --out <dir>
node tools/design-conformance.ts --session-dir <dir> --run <dir>
node tools/conformance-matrix.ts [--strict]
node tools/generate-world.ts
node tools/build-block-catalog.ts
node tools/render-mc-gallery.ts
node tools/assets-manifest.ts [--write]
node tools/import-mc-assets.ts --accept-minecraft-assets
```

## 2. 环境变量

只有 `@pg/config` 读取 `PG_*`；拼错前缀会报错，不会静默忽略。

| 变量                  | 默认             | 说明                                  |
| --------------------- | ---------------- | ------------------------------------- |
| `PG_LLM_BASE_URL`     | 无（必填）       | OpenAI 兼容接口根地址，不带末尾斜杠。 |
| `PG_LLM_API_KEY`      | 空               | 真实调用需要；离线路径不需要。        |
| `PG_LLM_MODEL`        | `deepseek-flash` | 模型名。                              |
| `PG_LLM_TIMEOUT_MS`   | `600000`         | 单次请求总超时；上限 `2^31−1`。       |
| `PG_MAX_RUN_COST_CNY` | `3.5`            | 单次 run 费用上限；0 关闭护栏。       |
| `PG_LIVE_CONFIRM`     | 未设置           | 必须是 `1`；`--live` 的第二道确认。   |

相关但不属于 `@pg/config` 的约定：

- `GRAPHIFY_*`：Graphify 图谱工具使用。
- `PG_LIVE_CONFIRM=1` 只是确认，不替代 `--live`。
- `.env` 不入库；`.env.example` 是模板。

## 3. 包与导出

| 包                | 层  | 主要导出                                                                                                                                                                                               |
| ----------------- | --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `@pg/core`        | 0   | `archive`、`block-state`、`coord`、`grid`、`hash`、`rng`、`bench`                                                                                                                                      |
| `@pg/config`      | 0   | `.`（`Config` / `loadConfig` / `ConfigError` / `DEFAULTS` / `KNOWN_KEYS`）                                                                                                                             |
| `@pg/blocks`      | 1   | `registry`、`load`、`color`、`capability-catalog`、`block-usages`                                                                                                                                      |
| `@pg/analysis`    | 1   | `as-built`、`floating`、`seams`、`reach`、`reach-targets`、`symmetry`、`roof-profile`、`object-diff`、`block-interface`、`quality-facts`                                                               |
| `@pg/geometry`    | 1   | `.`（`createWorld`、`rect`、`MassingError`）、`world.d.ts`                                                                                                                                             |
| `@pg/modeling`    | 1   | `model`、`schema`、`declaration`、`voxelize`、`parametric`、`errors`、`model.d.ts`                                                                                                                     |
| `@pg/llm`         | 2   | `schema`、`client`、`cost`、`pricing`、`mock`                                                                                                                                                          |
| `@pg/store`       | 2   | `events`、`run-dir`、`derive`、`canonical-json`、`request-codec`                                                                                                                                       |
| `@pg/sandbox`     | 2   | `precheck`、`run`、`modeling`                                                                                                                                                                          |
| `@pg/render`      | 2   | `render`、`asset-pack`、`model-pack`、`mc-catalog`                                                                                                                                                     |
| `@pg/design`      | 3   | `schema`、`checks`、`diff`、`example`、`massing`、`roof-example`、`routes`                                                                                                                             |
| `@pg/agent`       | 3   | `runner`、`target`、`massing-host`、`modeling-target`、`task-body`、`tools/*`、`facts`、`gates`、`prompt/system`、`prompt/quality-card`、`guards/*`                                                    |
| `@pg/interaction` | 4   | `schema`、`report`、`session`、`brief`、`lint`、`store`、`preview`、`design-intent*`、`design-expand`、`design-self-check`、`generate*`、`conversation*`、`review*`、`must-*`、`capability`、`prompts` |
| `@pg/web`         | 5   | `model-render`（无头三视图 / contact；无网页查看器与 HTTP 服务导出）                                                                                                                                   |

`tools/` 不是 workspace 包，直接以 Node 执行。

## 4. 目录

```text
assets/
  MANIFEST.json            资产 sha256 清单
  mc-1.20.1/               方块状态 / 能力目录 / 资源元数据
  v02/                     v0.2 注册表、benchmark、夹具
  deepseek-v4/             tokenizer
benchmark/
  tasks/                   体素构建题
  modeling/                建模草模题 + 手写函数研究稿
  interaction/             交互层题
docs/                      当前工程和使用文档
generated/                 生成产物（World API 文档、方块能力目录、MC 渲染图）
graphify-out/              知识图谱
packages/                  14 个 workspace 包
tools/                     CLI、生成器、检查、fixture
.work/                     运行产物（gitignore）
```

## 5. 资产

| 路径                                       | 内容                          | 来源 / 许可                       |
| ------------------------------------------ | ----------------------------- | --------------------------------- |
| `assets/mc-1.20.1/block-states.json`       | 1003 方块 / 24135 状态的属性  | minecraft-data 3.116.0（MIT）     |
| `assets/mc-1.20.1/block-capabilities.json` | 能力 / 连接 / 支撑 / 用法事实 | 项目生成数据；不含官方贴图 / 模型 |
| `assets/mc-1.20.1/mc-assets.json`          | 本机资源导入元数据            | 元数据                            |
| `assets/v02/registry/blocks.json`          | 中文名、形态、平均色、家族    | v0.2 导入产物                     |
| `assets/v02/benchmark/`                    | v0.2 题面与关键条款           | 公开题；val 不再是密封集          |
| `assets/v02/fixture-cells/`                | 24 个冻结 PGAR 夹具           | 用于测量校准；只有方块名          |
| `assets/deepseek-v4/`                      | tokenizer                     | DeepSeek 官方（MIT）              |

红线：不提交官方 Minecraft jar / 贴图 / 模型 / 官方纹理渲染图；官方资源只进 `.work/mc-assets/`。

## 6. 题库

| 目录                                           | 内容                                                          |
| ---------------------------------------------- | ------------------------------------------------------------- |
| `benchmark/tasks/m1-01…m1-10`                  | 体素构建题：must / forbidden / 尺寸 / 风格可观察条款 / 来源。 |
| `benchmark/tasks/m1-07.gates*.json`            | 对应题目的骨架门槛配置。                                      |
| `benchmark/modeling/chinese-hex-pavilion.md`   | 中式六角亭草模题。                                            |
| `benchmark/modeling/curved-pavilion.md`        | 曲面亭草模题。                                                |
| `benchmark/modeling/rounded-gallery.md`        | 圆角廊草模题。                                                |
| `benchmark/modeling/tilted-canopy-pavilion.md` | 斜挑棚草模题。                                                |
| `benchmark/modeling/twin-tower-bridge.md`      | 双塔桥草模题。                                                |
| `benchmark/modeling/function-study.ts`         | 手写函数研究稿，不是 LLM 产物。                               |
| `benchmark/interaction/s1-tea-pavilion.md`     | 溪畔茶亭。                                                    |
| `benchmark/interaction/s2-village-house.md`    | 村口木石小屋。                                                |
| `benchmark/interaction/s3-corner-studio.md`    | 街角工作室。                                                  |
| `benchmark/interaction/s4-small-courtyard.md`  | 小型院落。                                                    |

## 7. 速查：上限与常量

| 项                  | 值                                                                     |
| ------------------- | ---------------------------------------------------------------------- |
| Node                | `>=24.19.0 <25`                                                        |
| Chrome              | `>=154`                                                                |
| 单次 run 费用硬上限 | ¥3.5（`--max-cny`）                                                    |
| 默认墙钟            | 40 分钟（`2_400_000 ms`）                                              |
| 默认提交窗口        | 3 轮                                                                   |
| 花费窗口            | 最近 3 次实际花费的 3 倍                                               |
| 墙钟窗口            | 到点前 180,000 ms                                                      |
| 上下文停止线        | 900,000 prompt tokens                                                  |
| 图片软 / 硬上限     | 当前保留图片 32 MiB / 40 MiB base64                                    |
| 事实文本格式版本    | `FACTS_FORMAT_VERSION = 16`                                            |
| LLM 客户端版本      | `LLM_CLIENT_VERSION = 6`                                               |
| 退化重复            | 8–400 字符单元连续 ≥8 次；连续 2 次取消后停止                          |
| 卡死                | 同参同结果第 3 次提醒 / 第 5 次停止；同类错误第 2 次提醒 / 第 6 次停止 |
| 无工具              | 连续 3 轮                                                              |
| 体素代码            | ≤256 KiB                                                               |
| 草模资产            | 8 份 / 单份 16 MiB / 合计 32 MiB                                       |
| 体素化导入          | ≤500,000 格                                                            |
| 渲染                | 4,000,000 格 / 8,000,000 面                                            |
| PGAR 事件行         | ≤256 KiB                                                               |
| BuildSpec musts     | ≤300                                                                   |
| Review musts        | ≤300；截断则不能 accept                                                |
| 会话事件            | ≤5000                                                                  |
| 会话 id             | `[a-z0-9][a-z0-9_-]{0,63}`                                             |

## 8. 许可证与声明

- [拼图花园个人使用许可 1.0](../LICENSE)仅对自然人私人非商业使用免费。[商业授权指南](../COMMERCIAL.md)说明商业使用、机构使用、生成成果和此前 Apache-2.0 授权的边界。
- 版权与第三方：`NOTICE`、`THIRD_PARTY_NOTICES.md`。
- Minecraft 是 Mojang Synergies AB 的商标；本项目非官方产品，无隶属或背书。
- DeepSeek 是杭州深度求索人工智能基础技术研究有限公司的商标；本项目无隶属或背书。
- 当前源码树不分发 Minecraft 游戏二进制、贴图、模型或官方资源渲染图；历史提交可能含早期文件。

## 9. 相关命令

```bash
graphify query "<问题>"       # 代码图谱查询
graphify path "<A>" "<B>"     # 关系路径
graphify explain "<概念>"     # 概念解释
graphify update .             # 更新图谱（AST-only）
```

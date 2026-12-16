# 开发

本文面向修改代码、加包、跑门禁与维护生成产物的人。所有约束以 `eslint.config.js`、`tsconfig.json`、`package.json` 和 CI 为准。

## 1. 环境

| 依赖              | 要求                        | 用途                                         |
| ----------------- | --------------------------- | -------------------------------------------- |
| Node.js           | `>=24.19.0 <25`（`.nvmrc`） | 原生 TypeScript type stripping，无构建步骤。 |
| npm               | 随 Node                     | npm workspaces。                             |
| bwrap             | Linux，可创建非特权命名空间 | 沙箱执行模型代码。                           |
| Chrome / Chromium | `>=154`                     | 渲染、看图、建模三视图。                     |
| Git               | 任意近版                    | hooks、fixture 快照、Graphify。              |

```bash
npm ci
npm run prepare        # 设置 core.hooksPath=.githooks
```

`.npmrc` 固定 `save-exact=true`：依赖版本必须精确，不用 `^` / `~` / `latest`。

## 2. 常用命令

| 命令                                       | 作用                                                       |
| ------------------------------------------ | ---------------------------------------------------------- |
| `npm run check`                            | 统一离线门禁（8 步并行，固定顺序汇总）。                   |
| `npm run check:conformance`                | 多户型一致性矩阵 + diff 回归（CI 单独跑）。                |
| `npm test`                                 | 单元测试（非 integration），带网络闸门。                   |
| `npm run test:one -- <file...>`            | 只跑指定测试文件（同样带网络闸门）。                       |
| `npm run test:watch`                       | 单元测试 watch 模式。                                      |
| `npm run test:coverage`                    | 覆盖率门禁：行 90% / 分支 85% / 函数 90%。                 |
| `npm run test:integration`                 | 浏览器 / bwrap 等集成测试。                                |
| `npm run test:tools`                       | `tools/**` 下非 integration 测试。                         |
| `npm run typecheck`                        | 根 + render 页面 tsconfig；增量缓存写 `.work/cache/tsc/`。 |
| `npm run lint`                             | ESLint，零警告；缓存写 `.work/cache/eslint/`。             |
| `npm run format` / `format:check`          | Prettier；缓存写 `.work/cache/prettier/`。                 |
| `npm run gen:world`                        | 重新生成 World API 声明与文档。                            |
| `npm run gen:catalog`                      | 重新生成方块能力目录 / 用法。                              |
| `npm run check:deps`                       | 依赖声明、跨包相对路径、精确版本。                         |
| `npm run check:assets`                     | `assets/MANIFEST.json` 的 sha256 校验。                    |
| `npm run check:tests`                      | 每个产品源文件必须有同名测试。                             |
| `npm run bench`                            | 性能基准；结果写 `.work/bench/`。                          |
| `npm run agent:live`                       | 体素 agent 真实运行。                                      |
| `npm run agent:massing:live`               | 体素 agent + 草模子运行。                                  |
| `npm run model:agent` / `model:agent:live` | 建模 agent。                                               |
| `npm run model:build`                      | 单份建模代码原子交付。                                     |
| `npm run design:example` / `design:mock`   | 离线设计会话。                                             |
| `npm run design:build`                     | 设计 → 构建。                                              |
| `npm run design:preview`                   | SVG 方案预览。                                             |
| `npm run design:inspect`                   | 离线运行施工初稿或核对已有 PGAR，输出单页报告与 JSON。     |

## 3. 质量门禁

`npm run check` 仍执行固定 8 步：

1. `format:check`
2. `typecheck`
3. `lint`
4. `check:deps`
5. `check:assets`
6. `check:tests`
7. `test:coverage`
8. `test:tools`

`tools/check.ts` 默认以 4 并发运行这些步骤，但按上述固定顺序输出结果并汇总失败项；任一步失败、超时或被中断，退出码非 0。CI 在此之后单独跑 `check:conformance`，避免把矩阵塞进本地统一门禁。

### 3.1 覆盖率

`test:coverage` 只统计 `packages/*/src/**` 下被测试 import 过的文件；因此 `check:tests` 会先保证每个产品源文件都有同名测试。一个完全没有测试的文件不会出现在覆盖率报告里，不能靠覆盖率兜底。

### 3.2 测试配对

规则：

- `packages/` 下每个 `.ts` 产品源文件必须有同名 `.test.ts`。
- 例外：`*.bench.ts`、`*.d.ts`、只含类型声明的文件、只含 `export … from` 的 `index.ts` / `schema.ts` 入口。
- 少数入口由 integration 测试覆盖，列在 `tools/check-tests.ts` 的 `COVERED_BY_INTEGRATION`。
- 测试文件也受层级约束，但可以用 `node:test` 等 Node 内置模块。

### 3.3 测试网络闸门

`tools/test-no-network.ts` 会把 `globalThis.fetch` 替换成抛错函数。测试里的 HTTP 必须通过依赖注入的 mock fetch；漏网的真实请求会立刻失败。puppeteer 走 pipe，不受影响。

### 3.4 基准

单元测试里不写计时断言。性能只在 `npm run bench` 测；结果带机器信息与负载，写到 `.work/bench/<时间>.json`。基准不进质量门禁。

## 4. 编码约定

### 4.1 语言与模块

- ESM（`"type": "module"`），NodeNext，`.ts` 扩展名显式导入。
- 只允许可擦除语法（`erasableSyntaxOnly`）：不用 `enum`、`namespace`、参数属性。
- `strict`、`noUncheckedIndexedAccess`、`exactOptionalPropertyTypes`、`noImplicitOverride`、`noImplicitReturns`、`noFallthroughCasesInSwitch`、`noPropertyAccessFromIndexSignature`、`noUnusedLocals`、`noUnusedParameters`、`useUnknownInCatchVariables` 全开。
- 不引入构建步骤；Node 直接执行 `.ts`。

### 4.2 分层与纯函数

- 包只能依赖同层或更低层；跨包必须走 `@pg/<包>/<入口>`，禁止相对路径跨包。
- 纯函数包 / 文件禁止 Node 内置模块、I/O、`process`、`globalThis.Math`、`Math.random`、时间与全局可变状态。
- `@pg/config` 是唯一允许读 `process.env` 的地方；其他包通过参数拿配置。
- 纯函数代码只能运行时 import 对方登记的纯入口；非纯入口只能 `import type`。

### 4.3 确定性与排序

- 禁止 `Math.random()`；用 `@pg/core/rng` 的 `mulberry32`。
- 字符串排序用码点比较，不用 `localeCompare`。
- 不依赖当前时间、locale、文件系统遍历顺序。
- 事件、归档、报告、证据都要求确定性输出；不要写时间戳到可比较文件里。

### 4.4 schema 与错误

- 所有外部输入先过 zod；用 `strictObject`、上限、`.readonly()`。
- 工具结果用可辨识联合，不用布尔 `ok`。
- 错误信息要可行动：带路径、实际值、合法范围、下一步建议。
- 记录层文本超长要截断并标记，不让一条诊断中断 run。

### 4.5 依赖与资产

- 根与包的依赖版本必须精确。
- 外部 import 必须在对应包的 `dependencies` 里声明；测试可以用根 `devDependencies`。
- `assets/` 是只读导入数据，不手改；更新后跑 `node tools/assets-manifest.ts --write`。
- 新增资产必须写清来源、许可证与 sha256；不确定能否再分发的数据不要入库。

### 4.6 格式

- Prettier：120 列、单引号、尾逗号、分号、LF。
- `.editorconfig`：2 空格、UTF-8、LF、文件末尾换行。
- `assets/**` 按二进制处理，不做行尾转换。

## 5. 新增包 / 新增纯文件

新增 workspace 包：

1. 创建 `packages/<name>/package.json`，`name` 为 `@pg/<name>`，声明精确依赖与 `exports`。
2. 在 `eslint.config.js` 的 `PACKAGES` 登记 `layer` 与 `pure` / `pureFiles`；登记表必须与 `packages/` 目录一致。
3. 在 `tsconfig.json` 的 include 范围内（`packages/*/src/**/*.ts` 自动覆盖）。
4. 每个产品源文件写同名测试。
5. 跑 `npm run check:deps`、`npm run typecheck`、`npm run lint`、`npm test`。

新增纯函数文件：

1. 如果包整体非纯，把文件加进 `PACKAGES[dir].pureFiles`。
2. 约定文件 `x.ts` 对应导出子路径 `@pg/<包>/x`。
3. 纯文件只能相对 import 同包内同样登记为纯函数的文件。
4. 写同名测试；纯函数文件不得用 Node 内置模块或 I/O。

例如 `packages/agent/src/prompt/quality-card.ts` 与 `packages/interaction/src/design-self-check.ts` 已登记为纯文件，并分别导出 `@pg/agent/prompt/quality-card`、`@pg/interaction/design-self-check`。

## 6. 生成产物

以下文件由脚本生成，不要手改：

| 文件                                        | 生成命令                                | 说明                                               |
| ------------------------------------------- | --------------------------------------- | -------------------------------------------------- |
| `packages/geometry/world.d.ts`              | `node tools/generate-world.ts`          | 模型可见 World API 声明。                          |
| `packages/geometry/world.candidate.d.ts`    | 同上                                    | 候选声明，供对比。                                 |
| `generated/WORLD-API-GENERATED.md`          | 同上                                    | 人类可读 API 文档；`generate-world.test.ts` 校验。 |
| `generated/MC-BLOCK-CAPABILITIES.md`        | `node tools/build-block-catalog.ts`     | 方块能力目录（人类可读）。                         |
| `packages/blocks/src/capability-catalog.ts` | 同上                                    | 机器可读能力目录。                                 |
| `packages/blocks/src/block-usages.ts`       | 同上                                    | 提示词可引用的组合用法。                           |
| `assets/mc-1.20.1/block-capabilities.json`  | 同上                                    | 能力事实目录。                                     |
| `generated/mc-visual/*.png`                 | `node tools/render-mc-gallery.ts`       | fallback / 官方渲染示例图。                        |
| `assets/MANIFEST.json`                      | `node tools/assets-manifest.ts --write` | 资产 sha256 清单。                                 |

官方 Minecraft 资源导入：

```bash
node tools/import-mc-assets.ts --accept-minecraft-assets
```

资源只进 `.work/mc-assets/1.20.1/`（已 gitignore），不入库。方块状态与 v0.2 注册表导入脚本见 `tools/import-mc-block-states.ts`、`tools/build-mc-catalog.ts`。

## 7. 测试策略

### 单元测试

- 与源文件同名，放在旁边。
- 纯函数优先：坐标、schema、几何、分析、计费、提示词、facts、guards。
- 用 `node:test` + `node:assert/strict`。
- 不写计时断言；不访问网络；不依赖当前时间。
- 性能测试放 `*.bench.ts`。

### 集成测试

- 文件名 `*.integration.test.ts`，`npm run test:integration` 同时运行最多三个测试文件，避免大量浏览器和沙箱进程竞争资源。
- 需要 Chrome 或 bwrap。
- 渲染、沙箱逃逸、模型无头渲染页、完整 run 等在这里覆盖。
- CI 不跑集成测试；本地按需跑。

### fixture

- `tools/fixtures/` 保存一致性、run、设计 mock 的稳定输入。
- `packages/agent/fixtures/` 保存题面、mock 剧本、草模 harness。
- 绝对路径必须写成 `<repo>` 占位，不能带机器路径。

### 一致性矩阵

`tools/conformance-matrix.ts` 生成 4 类房子 × good / wrong / unsupported，共 12 个 case；默认把 false-positive / false-negative / unexpected 当失败，`--strict` 再把 prototype-gap 当失败。运行时只写系统临时目录，不依赖 `.work`。

## 8. Graphify 工作流

仓库带有 `graphify-out/` 知识图谱。

- 问代码问题前先 `graphify query "<问题>"`；关系用 `graphify path "<A>" "<B>"`；概念用 `graphify explain "<概念>"`。
- 需要广域导航时优先 `graphify-out/wiki/index.md`。
- 只在 query / path / explain 不够时读 `graphify-out/GRAPH_REPORT.md`。
- 修改代码后运行 `graphify update .`（AST-only，不花 API 费用）。
- `graphify-out/graph.json` 每次构建整体重写；PR 里的大 diff 是预期行为，不要建议跳过图谱重建。

## 9. Git hooks 与 CI

- `pre-commit`：检查暂存文件的 Prettier / ESLint；拒绝 `.env`；rebase / cherry-pick / merge 中跳过。
- 推送时，`pre-push` 会自动执行完整离线门禁和一致性回归。
- `post-commit` / `post-checkout` / `post-merge` / `post-rewrite`：重建 Graphify 图谱。
- CI `check`：`npm ci` → `npm run check` → `npm run check:conformance`。
- CI `codeql`：JavaScript / TypeScript 静态分析。
- CI `dependency-review`：PR 依赖审查，high 及以上失败。

## 10. 提交与评审

- 提交前可手动运行 `npm run check` 和 `npm run check:conformance`。
- PR 模板在 `.github/PULL_REQUEST_TEMPLATE.md`。
- 代码变更应同步更新测试、文档与生成产物。
- 不要提交 `.env`、`.work/`、官方 Minecraft 资源、`node_modules/`。
- `graphify-out/` 的更新可以随代码提交；大 diff 正常。

## 11. 常见开发问题

**类型检查找不到页面文件**

`packages/render/src/page/` 由 `packages/render/tsconfig.page.json` 单独检查；根配置也包含它与 `packages/web/src/page/*.ts`（函数草模无头渲染页模块），供 ESLint projectService 与类型检查使用。原 `packages/web/tsconfig.page.json` 已随查看器移除。

**依赖能解析但 check:deps 失败**

npm workspaces 会提升依赖；未在包 `package.json` 声明的 import 仍能解析，但会被 `check-deps` 拦下。把依赖加到真正使用它的包。

**测试没跑但覆盖率通过**

覆盖率只统计被 import 的文件。先看 `check:tests` 是否报缺少同名测试。

**生成文件与源码不一致**

先跑对应生成命令，再跑测试；不要手改 `generated/`、`world.d.ts`、`assets/MANIFEST.json`。

**Graphify 图谱过期**

```bash
graphify update .
```

脏的 `graphify-out/` 文件是 hooks / 增量更新的正常结果，不是跳过图谱的理由。

**缓存导致检查结果异常**

`typecheck` / `lint` / `format` 的缓存都在 `.work/cache/`（可安全删除整个目录或对应子目录后重跑）：

```bash
rm -rf .work/cache
```

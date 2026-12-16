# 几何、建模与渲染

本文说明体素底层、World 构件 API、参数化建模、测量、一致性检查与渲染。所有坐标约定见 [`DATA-FORMATS.md`](DATA-FORMATS.md)。

## 1. 体素核心

### 1.1 坐标

- `x/z ∈ [−2²⁵, 2²⁵)`，`y ∈ [−2048, 2048)`。
- 坐标必须是安全整数；不会自动取整。
- 区块 16×16×16；区块键压成 52 位安全整数，不用字符串键。
- `y=0` 是地表层，`y=1` 压在地表上表面。

### 1.2 网格

`Grid` 是稀疏区块存储：

- 每格记录方块状态、来源部件、来源调用。
- 调色板去重；`air` 不写入实体格。
- 部件表与调用表按 id 升序；部件有父链。
- 挖空记录单独保存来源调用。
- 写入“后写覆盖”，覆盖优先级由几何层在写入前决定：**开洞 > 结构 > 装饰**。
- hash 与写入顺序无关；用于交付身份与回放。

### 1.3 方块状态

`oak_stairs[facing=east]` 这类文本会被解析成唯一规范形式：

- 方块名只含 `a-z0-9_`，不带 `minecraft:`。
- 三种空气（`air / cave_air / void_air`）统一写成 `air`。
- 属性只保留与默认值不同的项，按码点排序。
- 非法属性 / 值会给拼写建议与合法范围，不静默回退。
- 方块表由 `assets/mc-1.20.1/block-states.json` 注入；1003 个方块、24135 个状态。

### 1.4 归档

PGAR 格式见 [`DATA-FORMATS.md`](DATA-FORMATS.md) §7。要点：

- 只写规范形式；读取只接受规范形式。
- 未用调色板 / 部件 / 调用剔除。
- 调色板、部件、调用、区块、挖空全部排序。
- 任何多余字节、非规范状态、错误顺序、索引越界都报 `invalid-archive`。

## 2. 方块注册表与资产

`@pg/blocks` 校验两份数据一致：

- `assets/mc-1.20.1/block-states.json`：状态属性合法值（来自 minecraft-data，MIT）。
- `assets/v02/registry/blocks.json`：中文名、形态、材质族、颜色、发光。

`BlockInfo`：

```text
id, zh, shape, family, color, luminance, transparent
```

- `shape`: `cube / plant / light / glass / slab / stairs / fence / fence_gate / wall / pane / door / trapdoor / button / pressure_plate / carpet / sheet / fluid / other`
- `family`: `wood / leaves / plant / metal / stone / wool / concrete / terracotta / glass / ...`
- `color`: `none` 或 `texture / tint / brightest / opaque` + RGB + confidence。
- `luminance`: 0–15，取该方块任一状态最大值。
- `transparent` 来自 minecraft-data，**不能**用来判断相邻面是否要画（台阶、楼梯为 false）。

资产红线：

- 官方 Minecraft jar / 贴图 / 模型 / 官方纹理渲染图不入库。
- 官方资源只导入 `.work/mc-assets/1.20.1/`（gitignore）。
- `assets/MANIFEST.json` 记录 sha256；`npm run check:assets` 校验。

## 3. World 构件 API

`createWorld(table, options)` 返回 `WorldHost`。模型代码只看到 `world.d.ts` 声明；宿主实际对象还带内部写入器。

### 3.1 基础操作

| API                                 | 作用                                      |
| ----------------------------------- | ----------------------------------------- |
| `set(x, y, z, block, writeLayer?)`  | 写一格；`air` 只能写 `opening` 层。       |
| `box(from, to, block, writeLayer?)` | 写半开盒；`to` 不含。                     |
| `get(x, y, z)`                      | 读最终方块状态字符串。                    |
| `part(name, fn)`                    | 建立一个部件作用域；内部调用登记父部件。  |
| `mirror({ axis, at }, fn)`          | 按 x / z 轴镜像执行；句柄作用域必须匹配。 |
| `rect(minX, minZ, maxX, maxZ)`      | 构造占地矩形。                            |

构件参数的 `footprint / outline / region` 等外部输入会把反写的 min/max 逐轴归一化；底层 `rect()` 仍严格拒绝反序并给出正确顺序示例。`walls` / `enclosure` 墙厚超过占地可容纳范围时返回带宽度、深度与最大允许厚度的错误；`opening` 同一调用只生成一次基础方案。

### 3.2 构件

| 构件            | 作用                                                   | 返回                         |
| --------------- | ------------------------------------------------------ | ---------------------------- |
| `plinth`        | 台基：承托轮廓、外挑、顶面。                           | `bounds / top / edge(side)`  |
| `walls`         | 外墙：墙厚、开间、层数、墙顶、立面。                   | `top / facade(side) / ...`   |
| `opening`       | 门窗 / 洞：矩形、拱、尖拱、圆；挂在立面。              | `Opening` 句柄               |
| `floorPlate`    | 楼板：轮廓、厚度、顶面。                               | `bounds / top / region`      |
| `stair`         | 楼梯：起止标高、方向、宽度。                           | `bounds / path`              |
| `steps`         | 踏步 / 台阶。                                          | `bounds / path`              |
| `roof`          | 屋面：平 / 双坡 / 四坡 / 单坡 / 多段 / 出檐 / 女儿墙。 | `top / footprint / ...`      |
| `colonnade`     | 柱廊：柱距、柱高、柱径。                               | `bounds / ...`               |
| `rail`          | 栏杆：沿表面、留口。                                   | `bounds`                     |
| `enclosure`     | 围墙 / 院墙。                                          | `bounds / ...`               |
| `paving`        | 铺装：区域、材质、图案。                               | `bounds`                     |
| `massingImport` | 导入草模文档：体素化、放置、旋转、材质。               | `MassingHandle`              |
| `surfaceShell`  | 参数曲面 / 旋转壳：公式采样 → 体素化。                 | `bounds / cellCount / leaky` |

`walls` / `roof` / `floorPlate` 返回的 `Surface` 是后续构件的锚点；不能拿任意对象冒充表面。句柄创建时的镜像作用域必须与当前作用域匹配（前缀）。

### 3.3 写入分层与冲突

`writeLayer`：

- `opening`：开洞 / 空气；优先级最高。
- `structure`：墙、板、屋面、柱、楼梯等。
- `decoration`：表面装饰、家具、线脚。

写入器为每次调用登记：

- 调用 id、api 名、源码行号、规范 JSON 参数（≤200 字符）。
- 部件 id / 名称 / 父部件。
- 每格来源。
- 跨构件冲突：同层覆盖 / 跨层覆盖、胜方 / 败方、格数、样例。
- 装饰被结构 / 开洞盖掉的 `lostDecor` 与样例。

冲突报告不阻止构建；模型会在 `check_code` 的事实文本里看到覆盖计数与样例。

### 3.4 草模导入

`world.massingImport(id, options)`：

1. 按 id 从宿主注入的资产取 `ModelDocument`；缺失报 `asset-missing`。
2. 二次校验 ModelDocument；非法报 `document-invalid`。
3. 按 `mode / thickness / overrides / cleanup` 体素化。
4. 解析每部件材质：显式 `materials[partId]` > `material` > 部件 `material` > 角色 + 颜色默认池。
5. 放置 / 旋转 / y<1 / 越界检查，整次一次 commit。
6. 返回 `massing#N` 句柄。

资产上限：8 份、单份 16 MiB、合计 32 MiB、单次导入 500,000 格。

### 3.5 曲面壳

`world.surfaceShell({ kind: 'surface' | 'revolve', ... })`：

- `surface`：`position(u, v) → [x,y,z]`，`u/v ∈ [0,1]`，可 `closedU`。
- `revolve`：`profile(t) → [radius, height]`，绕 +y 轴。
- 段数 4–128；采样 → 网格校验（含 float32 渲染精度）→ 体素化 → 一次 commit。
- `solid: true` 与 `thickness` 不能同传；`thickness` 只用于壳。
- 材质必填；壳的 `role=roof`，实体 `role=volume`。

## 4. 参数化建模

### 4.1 模型代码

```ts
export default function build(model: Model): void {
  // 同步；无 import；只用全局 Model
}
```

`createModel()` 接口：

```ts
model.box({ id, name, role, color, material?, transform?, size })
model.revolve({ id, name, role, color, material?, transform?, profile, profileSegments?, radialSegments? })
model.extrude({ id, name, role, color, material?, transform?, outline, height })
model.surface({ id, name, role, color, material?, transform?, uSegments, vSegments, closedU?, position })
model.bezier(points, t)
model.finish()
```

- `role`: `volume | roof | floor | connection`。
- `color`: 小写 `#rrggbb`。
- `transform`: Euler XYZ 弧度、缩放各轴 > 0；缺省单位变换。
- `revolve` 母线：半径 ≥0；高度严格递增；只有首尾允许半径为 0。
- `extrude` 轮廓：简单多边形（无重复闭合点、无共线退化、无自交）；凸 / 凹都接受。
- `surface` 的采样必须产生非退化三角；网格校验包含包围盒一致与 float32 镜像。
- `finish()` 返回独立快照；之后不能再添加部件。

上限：128 部件、200000 顶点、400000 三角；字符串 / 名称有长度上限。

### 4.2 建模执行

`@pg/sandbox/modeling`：

- 用 `MODEL_DECLARATION` 与全局 shim 做 TypeScript 预检。
- bwrap 执行；默认 5 s、16 MiB stdout、console 8 KiB。
- 返回 `ModelExecution`：`ok / precheck-error / build-error / timeout / out-of-memory / output-too-large / crashed / aborted / too-large / unsupported`。
- 成功时复验 documentHash；`source.ts / model.json / manifest.json` 原子交付。

### 4.3 体素化

`voxelize(document, options)`：

- 对每个三角求交：三角 AABB 候选格 + 13 轴 SAT + 共面特判。
- `shell`：表面壳 + 6 邻接膨胀；`thickness` 1–4。
- `solid`：6 邻接洪水填内部；开放壳标 `leaky`。
- 默认清理孤立格；可按部件覆盖。
- 输出每部件升序整数格、包围盒、计数、`leaky`、孤立格统计。
- 只用 IEEE-754 f64 的加减乘、比较与 `Math.floor`；不做 float32 量化。
- 单次导入上限 500,000 格。

## 5. 测量

`@pg/analysis` 只报事实，不判合格；措辞不出现“通过 / 不合格 / 应当 / 必须修”。

| 测量                     | 口径                                                                                                                                                                                                                               |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 悬空 `floating`          | 沿面邻接连不到地面的实体格；`y ≤ 1` 视为落地；按 26 邻接分组，区分只靠棱角相连。                                                                                                                                                   |
| 夹层 `seams`             | 同一列上下两块有水平延展的实体之间 1–2 格空气；上下各至少 2 个面邻实体。                                                                                                                                                           |
| 可达 `reach`             | 按 MC 1.20.1 近似行走：站立点、可达集合、最高可达、目标可达、差一步阻挡原因；下落 ≤3 格；楼梯朝向 / 台阶半格 / 梯子不精确，近似只会高估。                                                                                          |
| 可达目标 `reach-targets` | 每个 `floorPlate`、每个带女儿墙的平屋面推出一个站立点；推不出的列原因；无女儿墙平顶跳过。                                                                                                                                          |
| 对称 `symmetry`          | 沿 x / z 水平镜面，实体 / 玻璃匹配比例；不比较材质与朝向；≥0.8 才算基本对称轴。                                                                                                                                                    |
| 屋面剖面 `roof-profile`  | 逐层格数 / 包围盒、正下方是否有实体、按列竖向连续段、叠层。                                                                                                                                                                        |
| 对象图 `as-built`        | 从最终网格提取 wall / slab / roof / opening / site / furniture / unknown；确定性 ID / 排序；opening.host。                                                                                                                         |
| 对象 diff                | 期望对象 vs as-built；墙 / 板按 union 包络；屋面取最大 footprint；洞口按 subtype family + 墙法向 + 空间重叠匹配；容差 0 格。                                                                                                       |
| 家具 diff                | 单独比较 bounds / 主材 / 座位数。                                                                                                                                                                                                  |
| 方块接口                 | 指定相邻两格的半砖接触 / 缝隙 / 仅棱接触；只支持 cube / slab。                                                                                                                                                                     |
| 质量事实 `quality-facts` | 明度 4 档分布、同材质平墙 Top3、洞口对齐 / 宽度 / 同面净距（`args` 截断或缺失时保守识别）、每个 roof 调用屋面顶面 y 范围（不推断檐口 / 屋脊）、剔除 roof 调用格后的体量 footprint / 高度 / 6-连通体。最多 5 行，只报事实不判合格。 |

`as-built` 对大型网格用逐个归约代替数组展开（避免 `Math.max(...cells)` 的 RangeError），洞口边界用首格索引保持原匹配语义；样例提取（`samplesOf`）用固定容量维护排序后的前 20 项。测量结果会进入 `check_code` 的事实文本，并在超长时按上限截断；质量事实失败只降级一行提示。

## 6. 门槛与一致性

### 6.1 骨架门槛

`gates.json` 支持：

- `forbidApis`：存档 / 挖空来源出现即失败。
- `symmetry`：轴、镜面位置、最小匹配比例。
- `structureSpans`：结构类构件在 x / z 的跨度闭区间。
- `reachAll`：所有可达目标必须可达。
- `reachInsideWalls`：有内部的墙段中，能走到的比例 ≥ minRatio。
- `floatingAllowApis`：允许悬空的来源 api；空数组 = 不允许任何悬空。
- `sourceRegions`：指定区域的实际存活格来源、格数、列数、比例。

门槛只判定，不修改方案；`submit` 是否拒绝由工具层决定。

### 6.2 一致性检查

`tools/design-conformance.ts`：

- 屋面 form / pitch / eave / ridge；
- 窗遮挡 / 窗几何；
- 门宽 / 门高 / 门槛高差 / 门内净空；
- 真实会话的 provenance 完整性。

语义：

- `blocking` = hard fail + hard unverified，是唯一阻断门。
- `ok` 只表示 CLI 退出码；soft unverified 时仍可能 `ok=true`。
- `fullyVerified` 表示全部可验证项已验证。
- hip / 多段 / butterfly / curved 等未支持项记 soft unverified，不阻断。

`tools/conformance-matrix.ts` 用 4 类房子 × good / wrong / unsupported 共 12 个 case 做回归。

## 7. 渲染

### 7.1 流水线

```text
PGAR 字节
  → readArchive（严格校验）
  → 网格化：每格 → 可见面
  → 材质 / 调色板 / 官方模型几何
  → scene-buffer（宿主只传面数据）
  → Chrome 页面（three.js）
  → 固定视角截图
  → PNG + hash + camera + pixelsPerCell + bbox + frameFill
```

宿主负责网格化；页面只收面数据。浏览器由 puppeteer-core 驱动，`pipe: true`；关闭时先 `browser.close()`（≤5 s），再对进程组 `SIGKILL`。

### 7.2 视角

| 视角                          | 用途                                 |
| ----------------------------- | ------------------------------------ |
| `south / east / north / west` | 四向立面。                           |
| `top`                         | 俯视。                               |
| `iso-se / iso-nw`             | 两个等轴测。                         |
| `interior`                    | 室内站立高度，沿主空间长轴。         |
| `cutaway`                     | 东南斜上剖视，切掉屋面上部与近侧墙。 |

正式交付默认渲染 `iso-se / south / east / north / west / top` 共 6 张图，分辨率为 2048 × 1536。离线 `design:inspect` 在这 6 个视角后追加 `iso-nw / cutaway / interior`，共 9 张图，分辨率为 1280 × 960。默认迭代使用 `iso-se / iso-nw`，分辨率为 1024 × 768。

### 7.3 上限

- 4,000,000 格。
- 8,000,000 面。
- 单轴跨度 ≤65535。
- 调色板 / 体积有上限；超限返回 `too-large`，分类给出 `cells / faces / span / volume / palette`。

### 7.4 资源

- 默认 Chrome `/usr/bin/google-chrome`，最低主版本 154。
- 官方资源目录：`.work/mc-assets/1.20.1/`，包含 `catalog.json`、`model-pack.bin`、`manifest.json`。
- 缺失 / 非法时回退：颜色 + 简化几何；`RenderVersion.assets.source = fallback`，`reason` 说明原因。
- SwiftShader WebGL；启动参数固定并写入 `RenderVersion.flags`。

## 8. 模型渲染（`@pg/web/model-render`）

面向用户的草模 / 模型网页查看器（原 `npm run massing` / `dev:massing`、4173 端口）已移除。`@pg/web` 只保留建模 agent 截图用的内部无头渲染链路：

- `model-render-server.ts` 在渲染期间临时监听 `127.0.0.1` 的随机端口，只提供无头渲染页、四个页面模块、three 白名单与 `/api/model`；无 CLI、无 npm script，渲染结束立即关闭。
- `model-render-shell.ts` 与 `page/` 只保留函数草模渲染页所需的最小 DOM、three 场景、相机与 JSON 窄化。
- `renderModelViews` 用 headless Chrome 截取 `overall / top / side` 三张图。
- `renderModelContact` 拼成固定 1536×384 的 contact 合成图。
- 结束时关闭自己启动的浏览器与服务，清理临时用户目录；只结束自有进程，不按名字全局 pkill。
- 支持 `AbortSignal`；中止时尽快释放页面 / 浏览器 / 服务。

## 9. 性能与规模建议

- 大建筑优先用构件组合，不要逐格 `set`。
- 草模体素化上限 500,000 格；曲面段数过高会放大三角数与导入成本。
- 渲染上限 4M 格 / 8M 面；超出时减少细节或缩小取景窗口。
- 测量是纯函数，但仍按全网格遍历；超大网格的 `check_code` 会变慢。
- 所有随机用法都通过 seed；同一代码 + seed + 版本应产生同一 PGAR。

## 10. 测试重点

- 坐标 / 状态 / 归档的规范形式与错误分支。
- 构件写入优先级、镜像、冲突、`lostDecor`。
- 体素化的壳 / 实体 / 泄漏 / 孤立格 / 上限。
- 测量的边界条件（落地、悬空、夹层、可达、对称）。
- 渲染的 camera / 面数 / 资源回退 / 进程清理。
- 一致性矩阵的 good / wrong / unsupported 分类。

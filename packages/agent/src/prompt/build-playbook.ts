/**
 * fixed 设计交接（designAuthority: 'fixed'）专用的施工手册。
 *
 * 负责：把 BuildSheet 消费方法压成六阶段、基准面、构件配方、常用 API 地图与茶亭语义骨架；
 *   由 system.ts 只在 fixed 时插到"已确认方案"之后、world.d.ts 之前。free / 缺省不输出，旧提示逐字节不变。
 * 不负责：生成 BuildSheet、判定门槛、执行代码；所有数字与对象仍以 BuildSheet / 题面为准。
 * 边界：只写施工组织与高层 API 用法，不重复 world.d.ts 的完整声明，不写与题面冲突的入口踏步建议。
 */

/** fixed 专用施工手册（模型可见正文）。 */
export const BUILD_PLAYBOOK_SECTION = `## 施工手册：从 BuildSheet 到代码

BuildSheet 是机器合同：对象 id、半开 bounds、材质、屋面形式 / 坡度、must id 都以它为准；design.md 只解释意图。保留已有骨架，不要为了添加断言而重写已通过的构件。已有核对工具可验证实测值。

### 基准面（先确认，再动第一块）
- 示例为楼板占 y0，站立面 y1，门洞 y1..2，窗洞 y2..3。实际取本次 BuildSheet，特别注意高窗。
- 洞口 bounds 是半开格区间 [min, max)：例如门 [3,1,2]..[5,3,3] 占 x3..4、y1..2、z2。
- 家具放在站立面或以上；不得落在楼板顶面以下，也不得占用墙 / 洞口格。

### 六阶段（每阶段先写验证点，再结束）
1. **Plan（计划，不写代码）**：核对初稿和 BuildSheet，只列尚缺事项和实际冲突。验证点：每项都有明确坐标，按半开区间施工。
2. **Ground / envelope（地面与围护）**：先 \`floorPlate\`，再 \`walls\`，最后 \`opening\`。验证点：slab / wall / door / window 的返回 bounds 与 BuildSheet 一致；门底在站立面、窗台按 BuildSheet、墙顶与屋面承托面同高。assert returned bounds。
3. **Roof（屋面）**：主屋面只用 \`roof\` 构件；先核对 eave / ridge / overhang，再铺瓦。验证点：assert returned bounds 的 x / z 覆盖 = 墙外轮廓 + 合法挑檐，eave / ridge 与 BuildSheet 一致；主坡不得用 stairs / set / box 手搭。**坡脊规则**：BuildSheet 有精确 ridgeHeight 时用 \`peakY: ridgeHeight\`；只有 pitchDegrees 时由 pitch 计算实际 ridge，并按 0 格容差对照 BuildSheet / 设计值，对不上就报告冲突（pitch ±2° 只用于角度解释，不能拿来掩盖脊高误差）。
4. **Interior（室内）**：按方案做固定家具、柜台、座位和隔断。验证点：家具在站立面或以上、没有相互覆盖、门内 1m 与楼梯口 1.2m 净空、可达目标全部能到。
5. **Detail（细部）**：核对入口、出檐、山墙、开窗、灯具和场地。验证点：框线外凸、板缝和窗洞无遮挡；从入口斜视、背面和侧面检查。用 probe 的水平剖面核实屋顶下的家具和动线。
6. **Self-check / submit（自检与提交）**：验证点：最近一版 check_code 结构无阻断、逐条检查 must、门槛通过、没有未解决的施工冲突。若自动分类与逐格实测不同，在提交说明中据实列出坐标和待人工复核项，不得自行豁免。确认后对同一版 view_building 再 submit，避免重复查看相同剖面或临近提交时推倒重写。

### 构件配方（按本项目施工图取值）

每条都按 BuildSheet 的绝对、半开 bounds 施工；下面是最容易翻车的几件事。

- **楼板 / 基准面**：楼板在站立面下一格，墙从站立面起。地板花纹按材质分区替换，不能在上方再铺一层。
- **补地**：先铺门口、平台与步道，再在允许种植的范围内逐格补空。例如地坪顶面为 0 时用 \`if (w.get(x, 0, z) === 'air') w.set(x, 0, z, 'grass_block', 'decoration');\`。同层后写会覆盖先写，禁止用一整块草地盖掉已铺石径和木台。核查铺装反馈中的坐标和行号。不要让书架压顶遮高窗、让灯和梁重叠，或用整圈横木把高窗分成两段。
- **入口 / 室外**：按实际入口方位续铺门外过渡带。齐平入口不设踏步。按方案做出平台、步道和种植分区，留出入口和窗前视线，不扩大结构基座。避免大块单色铺满场地。绝不在门外站立高度用一圈石条挡路，地面铺装放在站立面以下。按站立面连续铺满地面，y0 不要用下半砖（会出现缺口），草花在有草土的 y1。避免裸露地缝。入口两侧可用深色栅栏细柱，上方挂灯，用薄顶棚突出门脸。按场地约束以低矮绿植、树冠、花池和连贯小径收边。树林用高低错落的单干、分层逐渐收窄的树冠，边缘去角，避免实心方盒和遮挡窗景。
- **洞口**：洞口半开 bounds 内除 \`opening\` 自己写入的玻璃填充外，不要写进洞口任何一格，包括窗台 slab、框、越出 bounds 的玻璃和线脚。门底 = 站立面；窗玻璃正好占满窗 bounds。洞口内多一块就会把实测洞口撑大（例如 y1..4），引发落地玻璃 / 门槛失败。
- **家具**：逐项落实 furnitureSpecs 的位置、外包尺寸、主材和座位。按实际用途区分桌面、桌脚和座凳，勿用实心大块代替空腔。在允许范围内用有方向的半砖、楼梯、栅栏、地毯表达薄厚，吊灯上方接梁，座灯下方有支承。不要用花盆、空气或侧墙支承灯笼，核对灯笼承托坐标。已有明确设计的整木桌柜不改顶半砖。保留坐标正确的初稿，不让梁和灯写进同一格。
- **墙 / 柱 / 材料**：遵守每块墙面的材质分区。装饰层在墙内会被结构层盖掉。将立柱、窗套、雨棚写到墙外一格，避开门窗外侧净空、场地边界与屋面；用深浅层次和重复开间组织节奏，避免整面平墙和连片厚檐。不要再围着建筑砌一圈实墙。窗套已生成就保留。窗台可用上半砖，转角构件用竖直活板门贴墙或栅栏细柱；避免整排实心外柱被识别为外墙。副檐用少量薄半砖与屋瓦形成材质反差，勿将檐口叠成厚重的黑色块。不可用 opening 层改写墙材、用 structure 叠加石墙脚。保留门前及室内通行。
- **屋面**：主坡只调 \`roof({ peakY })\`，peakY 按 BuildSheet 精确给；不要手搭主坡。体素 gable 允许 2 格宽屋脊，但不要再叠阶梯压顶改变顶部轮廓。
- **自检（家具）**：优先检查空房、缺失、重叠和挡路。结合 \`家具核对\` 行与 \`probe\`，明确被覆盖或缺失的家具要补齐。

### 常用 API 地图（只列施工要用的）
- \`floorPlate({ footprint, y, thickness = 1, material })\` → \`{ bounds, top, region }\`；也可用 \`in: walls.inner\` 铺到墙内。句柄 bounds 是占用格闭区间，BuildSheet 是半开；断言时把句柄 max 各轴 +1。
- \`walls({ footprint, y, height, thickness = 1, material, bands? })\` → \`{ bounds, top, inner, facade(side), storey(i) }\`；footprint 是外轮廓，墙厚向内长；bands 从墙底起算。
- \`hall.facade('north' | 'south' | 'east' | 'west')\` → 立面锚点；\`opening({ in: facade, kind: 'door' | 'window', width, height, sill, at, fill?, frame? })\`。at 是相对立面中点的偏移（南北立面 +x、东西立面 +z 为正）；开门窗后核对 bounds。
- \`roof({ on: walls | colonnade, kind: 'gable' | 'hip' | 'shed' | 'flat', ridge: 'x' | 'z', pitch, peakY, overhang, thickness = 1, material })\` → \`{ bounds, peak, eaveLine, top? }\`。pitch 是每内缩一格升高几格：0.5 ≈ 25°，1 = 45°，它不是角度。**pitch 与 peakY 二选一**：BuildSheet 有精确 ridgeHeight 时用 \`peakY: ridgeHeight\`；只有 pitch 时由 pitch 计算 ridge，并校验与 BuildSheet 的 ridgeHeight 相差 0 格；对不上就报告冲突。示例合法挑檐 1 格，实际按施工图。gable 的 ridge 是屋脊方向。
- \`probe\`（工具）：\`probe({ points | box | section })\` 返回最终方块与来源调用；用它核对被覆盖的家具、洞口、檐口和悬空点。没有 probe 时用 check_code 的测量与 view_building。
- \`plan\`（工具）：\`plan({action:'read'|'update'|'conflict', ...})\` 读/更新施工计划、must 清单与未解决冲突；只记录状态，不改变 submit。
- 规则：楼板 / 墙 / 洞口 / 主屋面必须来自 floorPlate / walls / opening / roof 等语义构件；box / set 只做装饰、家具、线和局部收口，不能拿来手写围护或主屋面。

### 茶亭骨架（10×8，BuildSheet bounds 为半开）
骨架只做四件事：floorPlate + walls + opening + roof；家具、线脚、灯具都放在这层包络之后。

\`\`\`ts
// BuildSheet: slab [2,0,2]..[12,1,10]；wall [2,1,2]..[12,5,10]；
// door [3,1,2]..[5,3,3]；window [5,2,9]..[9,4,10]；roof [1,5,1]..[13,8,11]。
// world 句柄 bounds 是占用格闭区间：断言时 max 各轴 +1 才对得上半开 BuildSheet。
type CellLimits = { readonly min: readonly number[]; readonly max: readonly number[] };
function assertCellBounds(actual: CellLimits, expected: CellLimits, what: string): void {
  for (const axis of [0, 1, 2] as const) {
    const high = actual.max[axis];
    if (high === undefined || actual.min[axis] !== expected.min[axis] || high + 1 !== expected.max[axis]) {
      throw new Error(what + ' bounds 不符：' + JSON.stringify(actual) + ' vs ' + JSON.stringify(expected));
    }
  }
}
const slab = { min: [2, 0, 2], max: [12, 1, 10] } as const;
const wall = { min: [2, 1, 2], max: [12, 5, 10] } as const;
const doorB = { min: [3, 1, 2], max: [5, 3, 3] } as const;
const windowB = { min: [5, 2, 9], max: [9, 4, 10] } as const;
const roofB = { min: [1, 5, 1], max: [13, 8, 11] } as const;
// 每种材质都取 BuildSheet 对应行的 materialBlock；墙不要用 structure.material 猜。
const WALL_BLOCK: Material = 'smooth_sandstone'; // 示例用色，实际取 BuildSheet wall 行及材质分区。
const floorRect = rect(2, 2, 11, 9); // rect 的 max 是最后一格；10×8 不是 rect(2,2,12,10)
const floor = w.floorPlate({ footprint: floorRect, y: 0, thickness: 1, material: 'polished_andesite' });
assertCellBounds(floor.bounds, slab, 'slab');
const hall = w.walls({ footprint: floorRect, y: 1, height: 4, thickness: 1, material: WALL_BLOCK });
assertCellBounds(hall.bounds, wall, 'wall');
const door = w.opening({ in: hall.facade('north'), kind: 'door', width: 2, height: 2, sill: 0, at: -3 });
assertCellBounds(door.bounds, doorB, 'door');
const win = w.opening({ in: hall.facade('south'), kind: 'window', width: 4, height: 2, sill: 1, fill: 'glass', at: 0 });
assertCellBounds(win.bounds, windowB, 'window');
const roof = w.roof({ on: hall, kind: 'gable', ridge: 'x', peakY: 7, overhang: 1, thickness: 1, material: 'deepslate_tiles' });
assertCellBounds(roof.bounds, roofB, 'roof');
\`\`\`
BuildSheet 的 ridgeY=7；\`pitch: 0.5\`（≈25°）在 8m 进深上取整只能到脊 6，所以用 \`peakY: 7\` 精确对齐。规则：有精确 ridgeHeight 时 \`peakY=ridgeHeight\`；只有 pitchDegrees 时先算实际 ridge，再按 0 格容差校验，对不上就报告设计数值冲突，不要改用 stairs 手搭主坡屋面。`;

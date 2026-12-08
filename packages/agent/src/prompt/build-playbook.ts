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

BuildSheet 是机器合同：对象 id、半开 bounds、材质、屋面形式 / 坡度、must id 都以它为准；design.md 只解释意图。每完成一个构件就核对返回值，不要等最后再猜。

### 基准面（先确认，再动第一块）
- 楼板占 y0，站立面 y1，门洞 y1..2，窗洞 y2..3；以本 run 的 BuildSheet 为准。
- 洞口 bounds 是半开格区间 [min, max)：例如门 [3,1,2]..[5,3,3] 占 x3..4、y1..2、z2。
- 家具放在站立面或以上；不得落在楼板顶面以下，也不得占用墙 / 洞口格。

### 六阶段（每阶段先写验证点，再结束）
1. **Plan（计划，不写代码）**：读 BuildSheet，复述每个包络对象的半开 bounds、must 清单与未解决冲突。验证点：复述值与 BuildSheet 逐轴一致；有冲突先停。后续每次构件调用都 assert returned bounds。
2. **Ground / envelope（地面与围护）**：先 \`floorPlate\`，再 \`walls\`，最后 \`opening\`。验证点：slab / wall / door / window 的返回 bounds 与 BuildSheet 一致；门底在站立面、窗台按 BuildSheet、墙顶与屋面承托面同高。assert returned bounds。
3. **Roof（屋面）**：主屋面只用 \`roof\` 构件；先核对 eave / ridge / overhang，再铺瓦。验证点：assert returned bounds 的 x / z 覆盖 = 墙外轮廓 + 合法挑檐，eave / ridge 与 BuildSheet 一致；主坡不得用 stairs / set / box 手搭。**坡脊规则**：BuildSheet 有精确 ridgeHeight 时用 \`peakY: ridgeHeight\`；只有 pitchDegrees 时由 pitch 计算实际 ridge，并按 0 格容差对照 BuildSheet / 设计值，对不上就报告冲突（pitch ±2° 只用于角度解释，不能拿来掩盖脊高误差）。
4. **Interior（室内）**：先铺楼板与固定家具、柜台、座位，不做任何隔断。验证点：assert returned bounds 后确认家具全部在站立面或以上、被盖掉的 must 家具为 0、门内 1m 与楼梯口 1.2m 净空、可达目标全部能到。
5. **Detail（细部）**：门窗框、腰线、檐口、灯具、铺装。验证点：assert returned bounds 不回退包络；腰线 / 线脚不穿洞口；入口按 BuildSheet 做齐平，除非 BuildSheet 明确要求，不设踏步；看外观与室内各至少一张图。
6. **Self-check / submit（自检与提交）**：逐条对 must 与 BuildSheet 对象做证据核对。验证点：check_code 的一致性 blocking = 0、每条 must 为 met 或明确 waived、没有未解决冲突，再 submit；不要用"看起来对了"代替 assert returned bounds。

### 构件配方（照做，不临场发挥）

每条都按 BuildSheet 的绝对、半开 bounds 施工；下面是最容易翻车的几件事。

- **楼板 / 基准面**：\`floorPlate({ y: 0, thickness: 1, material })\`。石基座与室内地面必须是同一个 y0 层：直接替换周边格的材质，不要另铺 y1 石带，也不要把楼板"放"在地面上——y1 的水平 slab 会并进楼板对象，把 y 厚度量成 2。窗台是洞口下沿的墙格，不是另加的 slab。
- **入口 / 室外**：北门外只放一条与门同宽、1 格深的 y0 齐平过渡带（顶面 = 室内楼板顶面），让 threshold 可测；不要在四角或檐下铺砾石、平台、踏步。入口过渡带不是室外分区；四角铺装会被判成外挑基座。
- **洞口**：洞口半开 bounds 内除 \`opening\` 自己写入的玻璃填充外，不要写进洞口任何一格，包括窗台 slab、框、越出 bounds 的玻璃和线脚。门底 = 站立面；窗玻璃正好占满窗 bounds。洞口内多一块就会把实测洞口撑大（例如 y1..4），引发落地玻璃 / 门槛失败。
- **家具**：\`furnitureSpecs.bounds\` 是绝对半开区间，必须逐轴精确。用且只用该条 \`materialId\` 填满该体积；不要用 stairs / fence / slab / wool / carpet 代替，不要在 bounds 外加坐垫、台面、桌腿，也不要把灯吊到声明 bounds 之上。速记：table 4×2×1 → 4×2 实心台面；bench 4×1×1 → 5 个座位；counter 1×2×1；light 1×1×1 且 bounds 为 y1..2 时是落地灯。高一格、低一格或换一种方块都是硬失败，不是装饰。
- **墙 / 柱 / 材料**：墙格至少 90% 用 BuildSheet 该 element 的材质；嵌在墙面内的深色腰线、壁柱都算进这 90%。要放对比色柱子就移出墙平面，或直接用同材质。柱也是墙材质。
- **屋面**：主坡只调 \`roof({ peakY })\`，peakY 按 BuildSheet 精确给；不要手搭主坡。体素 gable 允许 2 格宽屋脊，但不要再叠阶梯压顶改变顶部轮廓。
- **自检（家具）**：家具完成后先 \`check_code\`（现在会打印 \`家具核对\` 行），再对每个未通过项用 \`probe({ box: bounds })\` 逐格核对，改完再 check。家具缺失、尺寸不对或被遮挡时绝不 submit。

### 常用 API 地图（只列施工要用的）
- \`floorPlate({ footprint, y, thickness = 1, material })\` → \`{ bounds, top, region }\`；也可用 \`in: walls.inner\` 铺到墙内。句柄 bounds 是占用格闭区间，BuildSheet 是半开；断言时把句柄 max 各轴 +1。
- \`walls({ footprint, y, height, thickness = 1, material, bands? })\` → \`{ bounds, top, inner, facade(side), storey(i) }\`；footprint 是外轮廓，墙厚向内长；bands 从墙底起算。
- \`hall.facade('north' | 'south' | 'east' | 'west')\` → 立面锚点；\`opening({ in: facade, kind: 'door' | 'window', width, height, sill, at, fill?, frame? })\`。at 是相对立面中点的偏移（南北立面 +x、东西立面 +z 为正）；开门窗后核对 bounds。
- \`roof({ on: walls | colonnade, kind: 'gable' | 'hip' | 'shed' | 'flat', ridge: 'x' | 'z', pitch, peakY, overhang, thickness = 1, material })\` → \`{ bounds, peak, eaveLine, top? }\`。pitch 是每内缩一格升高几格：0.5 ≈ 25°，1 = 45°，它不是角度。**pitch 与 peakY 二选一**：BuildSheet 有精确 ridgeHeight 时用 \`peakY: ridgeHeight\`；只有 pitch 时由 pitch 计算 ridge，并校验与 BuildSheet 的 ridgeHeight 相差 0 格；对不上就报告冲突。本任务合法挑檐 1 格。gable 的 ridge 是屋脊方向。
- \`probe\`（工具）：\`probe({ points | box | section })\` 返回最终方块与来源调用；用它核对被覆盖的家具、洞口、檐口和悬空点。没有 probe 时用 check_code 的测量与 view_building。
- \`plan\`（工具）：\`plan({action:'read'|'update'|'conflict', ...})\` 读/更新施工计划、must 清单与未解决冲突；只记录状态，不改变 submit。
- 规则：楼板 / 墙 / 洞口 / 主屋面必须来自 floorPlate / walls / opening / roof 等语义构件；box / set 只做装饰、家具、线和局部收口，不能拿来手写围护或主屋面。

### 茶亭骨架（10×8，BuildSheet bounds 为半开）
骨架只做四件事：floorPlate + walls + opening + roof；家具、线脚、灯具都放在这层包络之后。

\`\`\`ts
// BuildSheet: slab [2,0,2]..[12,1,10]；wall [2,1,2]..[12,5,10]；
// door [3,1,2]..[5,3,3]；window [5,2,9]..[9,4,10]；roof [1,5,1]..[13,8,11]。
// world 句柄 bounds 是占用格闭区间：断言时 max 各轴 +1 才对得上半开 BuildSheet。
function assertCellBounds(actual: Bounds, expected: Bounds, what: string): void {
  for (const axis of [0, 1, 2] as const) {
    if (actual.min[axis] !== expected.min[axis] || actual.max[axis] + 1 !== expected.max[axis]) {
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
const WALL_BLOCK = '<BuildSheet wall 行的 materialBlock>' as Material;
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

/**
 * craft-small 变体的 system 附加段：1–3 层小体量与室内质量。
 *
 * 负责：把"占地 8–30m、1–3 层、5k–30k 方块"的小建筑做法压成一段提示 + 三段短范例，
 *   由 system.ts 在 `variant: 'craft-small'` 时插到"工作方式"之后、world.d.ts 之前。
 * 不负责：拼接与 variant 选择（system.ts）；范例能否通过 world.d.ts 预检由
 *   craft-small.integration.test.ts 验证。
 * 内容来源：owner 2026-10-19 的"精致中小型建筑 + 室内 / 家具 / 楼层"转向要求；
 *   方块组合目录来自 @pg/blocks/block-usages（官方 1.20.1 资源 + 人工整理）。
 *   尺度、方块状态与写法按 Minecraft 1.20.1 / world.d.ts API 9。
 * 适用边界：1–3 层、占地 8–30m、5k–30k 方块的小建筑；巨构 / 教堂仍用 craft / craft2。
 *   修订时先跑小建筑样例、看 check 测量与渲染图，按证据改，不要凭印象加长。
 */

import { BLOCK_USAGE_PROMPT } from '@pg/blocks/block-usages';

import {
  BUILDING_QUALITY_ANTI_PATTERN_BULLETS,
  BUILDING_QUALITY_FACADE_BULLETS,
  BUILDING_QUALITY_INTERIOR_BULLETS,
  BUILDING_QUALITY_MASSING_BULLETS,
} from './quality-card.ts';

/** 小体量与室内做法提示（模型可见正文）。 */
export const CRAFT_SMALL_HINTS = `## 小体量：尺度、比例与克制

目标：地上 1–3 层、占地 8–30m、总方块 5k–30k。先把下面这些数做对，再谈装饰。

${BUILDING_QUALITY_MASSING_BULLETS}

## 室内：先排空间序列，再做家具

题面或设计报告明确要求室内、家具、楼层时，室内必须完成，不能只做空壳；室内质量与外观同等重要。

${BUILDING_QUALITY_INTERIOR_BULLETS}

## 有方向的方块：状态写全

门、活板门、栅栏门、楼梯、半砖都有方向或半格状态；只写方块名会得到默认朝向，门开向、坡向、正面都会错。

- stairs：facing 指向上坡/高侧，half=bottom|top，shape=straight|inner_left|inner_right|outer_left|outer_right。檐口、转角、家具收头都要写全。
- slab：type=bottom|top|double。窗台、压顶、台阶、桌面用不同 type 找高度。
- door：上下两格成对，half=lower|upper，facing 取进门方向（南立面的门写 north），hinge=left|right 定开向；双开门用 mirror，只写一半。
- trapdoor：facing 按安装面写，half=top|bottom，open=true|false。阁楼口、检修口、窗板、桌面都要写全。
- fence_gate：facing、open=true|false；院门和室内隔断门按开向写，同一排保持一致。
- pane / fence / wall 会自动连接；端头、转角补柱或收口，不要留半截。carpet、pressure_plate、button、sign、ladder、lantern、chain 也要按用途选状态：sign 分 standing（rotation）与 wall（facing），ladder 写 facing，chain 写 axis。
- 原木/木柱/竖纹方块：用 axis=x|y|z 明确方向，柱 axis=y、梁 axis=x/z；顶面年轮与侧面树皮观感不同，梁柱方向写反一眼能看出来。
- 同一构件不要六个面都靠一种方块：墙顶加压顶/檐口，墙脚换深色，窗洞内侧做窗套；顶面、侧面、室内背面都要有收口。

## 立面细部：小建筑靠收口

${BUILDING_QUALITY_FACADE_BULLETS}

## 常见失败（交付前逐条自查）

${BUILDING_QUALITY_ANTI_PATTERN_BULLETS}

${BLOCK_USAGE_PROMPT}`;

/** 三段短范例：檐口、窗框/窗台、室内家具与门/活板门状态（模型可见正文）。 */
export const CRAFT_SMALL_EXAMPLES = `## 范例代码

### 范例 1：小建筑檐口（外挑 1 格，转角收口）

\`\`\`ts
/** 小建筑檐口：沿墙顶外挑 1 格倒置楼梯（高侧贴墙），下沿一圈浅色半砖收边。 */
function eave(
  w: World,
  x0: number,
  z0: number,
  x1: number,
  z1: number,
  y: number,
): void {
  const stair = (f: 'north' | 'south' | 'east' | 'west'): Material =>
    \`spruce_stairs[facing=\${f},half=top]\` as Material;
  const cap = 'smooth_stone_slab[type=bottom]' as Material;
  w.box([x0 - 1, y, z0 - 1], [x1 + 1, y, z0 - 1], stair('south')); // 北檐
  w.box([x0 - 1, y, z1 + 1], [x1 + 1, y, z1 + 1], stair('north')); // 南檐
  w.box([x0 - 1, y, z0], [x0 - 1, y, z1], stair('east')); // 西檐
  w.box([x1 + 1, y, z0], [x1 + 1, y, z1], stair('west')); // 东檐
  w.box([x0 - 1, y - 1, z0 - 1], [x0 - 1, y - 1, z1 + 1], cap);
  w.box([x1 + 1, y - 1, z0 - 1], [x1 + 1, y - 1, z1 + 1], cap);
  w.box([x0, y - 1, z0 - 1], [x1, y - 1, z0 - 1], cap);
  w.box([x0, y - 1, z1 + 1], [x1, y - 1, z1 + 1], cap);
}
// 用法：墙外皮 x0..x1 / z0..z1，墙顶 y；外挑 1 格，小建筑别再加大。
\`\`\`

### 范例 2：窗框与窗台（开洞后写在装饰层）

\`\`\`ts
/** 南立面窗：窗洞先由 opening 挖好；z 取墙外一格，窗框外凸 1 格。 */
function southWindow(
  w: World,
  x0: number,
  x1: number,
  y0: number,
  y1: number,
  z: number,
): void {
  const jamb = 'stripped_spruce_log[axis=y]' as Material;
  w.box([x0 - 1, y0 - 1, z], [x1 + 1, y0 - 1, z], 'smooth_stone_slab[type=bottom]'); // 窗台
  w.box([x0 - 1, y0, z], [x0 - 1, y1, z], jamb); // 左框
  w.box([x1 + 1, y0, z], [x1 + 1, y1, z], jamb); // 右框
  w.box([x0 - 1, y1 + 1, z], [x1 + 1, y1 + 1, z], 'spruce_slab[type=bottom]'); // 过梁
}
// 用法：窗台离室内地面约 0.9m；同一排窗的 y0 / y1 对齐，窗宽按开间。
\`\`\`

### 范例 3：室内长凳、书架与门/活板门状态

\`\`\`ts
/** 靠墙长凳 + 书架：z 为贴墙的那一格，家具向房间内排，前面留 1.2m 通道。 */
function nook(w: World, x0: number, x1: number, z: number, y: number): void {
  w.box([x0, y + 1, z], [x1, y + 2, z], 'bookshelf'); // 书架两格高，避开窗洞
  w.box([x0, y, z + 1], [x1, y, z + 1], 'spruce_slab[type=bottom]'); // 长凳座面约 0.5m
}

/** 门与检修口：有方向的方块状态写全；门洞先由 opening 挖好。 */
function doorSet(w: World, x: number, y: number, z: number): void {
  // 门：上下成对；facing 取进门方向（南立面的门写 north），hinge 定开向
  w.set(x, y, z, 'spruce_door[facing=north,half=lower,hinge=left]', 'opening');
  w.set(x, y + 1, z, 'spruce_door[facing=north,half=upper,hinge=left]', 'opening');
  // 阁楼检修口：活板门写 facing / half / open
  w.set(x + 2, y + 4, z, 'spruce_trapdoor[facing=north,half=top,open=false]', 'opening');
}
// 门扇、活板门写在 'opening' 层，否则会被洞层的空气盖掉。
\`\`\``;

/** 插入 system 约定段与 world.d.ts 之间的整段（标题之间用一个空行分隔）。 */
export const CRAFT_SMALL_SECTION = `${CRAFT_SMALL_HINTS}\n\n${CRAFT_SMALL_EXAMPLES}`;

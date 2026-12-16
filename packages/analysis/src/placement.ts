/**
 * 预估原稿放进空旷测试世界时的局部风险。仅报告有明确依据的几类方块。
 * 不模拟邻接更新、红石和液体。重力列只报最先失去直接支承的位置。
 */
import type { BlockState } from '@pg/core/block-state';
import { XZ_MAX, XZ_MIN, Y_MAX, Y_MIN } from '@pg/core/coord';
import data from './support-1.20.1.json' with { type: 'json' };
import type { Grid } from '@pg/core/grid';

export interface PlacementRisk {
  readonly kind:
    'gravity' | 'soil' | 'candle' | 'plant' | 'attachment' | 'pair' | 'flow' | 'cover' | 'jump' | 'coral' | 'lid';
  readonly count: number;
  readonly examples: readonly string[];
}

const gravity = new Set(data.falling);
const bits = data.bits;
type Node = number | readonly [string, Readonly<Record<string, Node>>];
const lookup: Readonly<Record<string, number>> = data.lookup;
const trees = data.trees as unknown as readonly Node[];

// 24,135 种原版状态的 GameTest 探测结果，按方块和能改变承托能力的属性压缩。
// 规范化后的 PGAR 省略默认属性，查询时还原。缺失测量时保留未知，不将未知当作未通过。
function supports(grid: Grid, state: BlockState | undefined, bit: number): boolean | undefined {
  const name = state?.name ?? 'air';
  const index = lookup[name];
  let node: Node | undefined = index === undefined ? undefined : trees[index];
  while (node !== undefined && typeof node !== 'number') {
    const key: string = node[0];
    const v: string | undefined = state?.props[key] ?? grid.table.blocks.get(name)?.props.get(key)?.default;
    node = v === undefined ? undefined : node[1][v];
  }
  return node === undefined ? undefined : (node & bit) !== 0;
}

export function supportsLight(grid: Grid, support: BlockState | undefined, hanging: boolean): boolean | undefined {
  return supports(grid, support, hanging ? bits['lantern[hanging=true,waterlogged=false]'] : bits.lantern);
}

const offsets = { north: [0, 1], east: [-1, 0], south: [0, -1], west: [1, 0] } as const;
const walls = new Set(['wall_torch', 'soul_wall_torch', 'redstone_wall_torch', 'ladder', 'tripwire_hook']);
const torch = new Set(['torch', 'redstone_torch', 'soul_torch']);
const bush = new Set([
  'poppy',
  'dandelion',
  'blue_orchid',
  'allium',
  'azure_bluet',
  'oxeye_daisy',
  'cornflower',
  'lily_of_the_valley',
  'fern',
  'grass',
  'white_tulip',
  'pink_tulip',
  'red_tulip',
  'orange_tulip',
  'lilac',
  'rose_bush',
  'peony',
  'sunflower',
  'large_fern',
  'tall_grass',
  'oak_sapling',
  'spruce_sapling',
  'dark_oak_sapling',
  'birch_sapling',
  'jungle_sapling',
  'acacia_sapling',
  'cherry_sapling',
]);
const label: Record<PlacementRisk['kind'], string> = {
  lid: '箱盖正上方的方块会阻止开箱。请留出开盖空间，双箱两格都需检查',
  coral: '活珊瑚自身与六面邻格均不含水，更新后可能变成失色的死珊瑚。若要保色，请核对贴面的水体和防漏，干区可换稳定材质',
  jump: '台阶正上方的悬灯只留两格净空，逆向上跳或水流中可能被卡，请移开灯具或加高',
  cover: '上方覆盖会使土径或耕地退化，检查上方构件或换用稳定地面',
  flow: '液体紧邻空格或易损摆件，更新后可能漫流。确认有意水景的去向，核对下方和侧边围挡，干燥摆件应显式 waterlogged=false',
  pair: '两半无法配对，可能整件消失。床从 foot 沿 facing 到同色同向 head，门和双格植物下半正上方要有匹配的上半',
  gravity: '缺少底托的重力方块（含最低层），请自带稳定基底或改用不会下落的材料',
  soil: '杜鹃根部缺土，请核实土壤或黏土承托',
  plant: '直接种植缺合适土壤，请核实土壤或使用已有盆栽方块',
  candle: '蜡烛底部缺落脚面，请检查半砖面和支点',
  attachment: '安装处支承不合适，请检查朝向、贴合面与下方基础',
};

const tallPlants = new Set([
  'lilac',
  'rose_bush',
  'peony',
  'sunflower',
  'large_fern',
  'tall_grass',
  'tall_seagrass',
  'pitcher_plant',
]);
function prop(grid: Grid, state: BlockState, key: string): string | undefined {
  return state.props[key] ?? grid.table.blocks.get(state.name)?.props.get(key)?.default;
}
function facingOffset(grid: Grid, state: BlockState) {
  const facing = prop(grid, state, 'facing');
  return facing === 'north' || facing === 'east' || facing === 'south' || facing === 'west'
    ? offsets[facing]
    : undefined;
}
function brokenPair(grid: Grid, state: BlockState, x: number, y: number, z: number): string | undefined {
  const bed = state.name.endsWith('_bed');
  const key = bed ? 'part' : 'half';
  const dir = facingOffset(grid, state);
  const first = prop(grid, state, key) === (bed ? 'foot' : 'lower');
  const sign = first ? 1 : -1;
  const coords: [number, number, number] = bed
    ? [x - sign * (dir?.[0] ?? 0), y, z - sign * (dir?.[1] ?? 0)]
    : [x, y + sign, z];
  const other = grid.get(...coords)?.state;
  const required = bed ? (first ? 'head' : 'foot') : first ? 'upper' : 'lower';
  if (
    other?.name === state.name &&
    prop(grid, other, key) === required &&
    (!bed || prop(grid, other, 'facing') === prop(grid, state, 'facing'))
  )
    return;
  return (
    '[' +
    [x, y, z].join(',') +
    '] ' +
    state.canonical +
    ' 缺 ' +
    required +
    '，[' +
    coords.join(',') +
    '] 为 ' +
    (other?.canonical ?? 'air')
  );
}
const possibleLeaks = [
  [0, -1, 0, '下'],
  [0, 0, -1, '北'],
  [1, 0, 0, '东'],
  [0, 0, 1, '南'],
  [-1, 0, 0, '西'],
] as const;
const adjacent = [...possibleLeaks, [0, 1, 0, '上']] as const;
function nearby(grid: Grid, x: number, y: number, z: number): BlockState | undefined {
  if (x < XZ_MIN || x > XZ_MAX || z < XZ_MIN || z > XZ_MAX || y < Y_MIN || y > Y_MAX) return;
  return grid.get(x, y, z)?.state;
}

// Java 1.20.1 CoralBlock 与 BaseCoralPlantTypeBlock.scanForWater 查询水流体标签。
// 珊瑚、扇与墙扇也能靠自身含水存活。海草等自带水流体，装水的炼药锅不提供水流体。
const liveCoral = /^(?:brain|bubble|fire|horn|tube)_coral(?:_block|_fan|_wall_fan)?$/;
const waterCells = new Set(['water', 'bubble_column', 'kelp', 'kelp_plant', 'seagrass', 'tall_seagrass']);
function wetNeighbor(grid: Grid, x: number, y: number, z: number): boolean {
  return adjacent.some(([dx, dy, dz]) => {
    const n = nearby(grid, x + dx, y + dy, z + dz);
    return n && (waterCells.has(n.name) || prop(grid, n, 'waterlogged') === 'true');
  });
}

// 只检查直接开放的出口。不把有意布置的瀑布或积水断言为错误，不模拟含水构件的局部碰撞面。
function flowHint(grid: Grid, state: BlockState, x: number, y: number, z: number): string | undefined {
  const liquid = state.name === 'water' || state.name === 'lava';
  const contains = prop(grid, state, 'waterlogged') === 'true';
  if (!liquid && !contains) return;
  const openings = [];
  for (const [dx, dy, dz, side] of possibleLeaks) {
    const neighbor = nearby(grid, x + dx, y + dy, z + dz);
    if (
      !neighbor ||
      neighbor.name === 'flower_pot' ||
      neighbor.name.startsWith('potted_') ||
      torch.has(neighbor.name) ||
      neighbor.name.endsWith('_carpet')
    ) {
      openings.push(side + (neighbor ? '(' + neighbor.name + ')' : ''));
    }
  }
  if (!openings.length) return;
  return (
    '[' +
    [x, y, z].join(',') +
    '] ' +
    state.canonical +
    (contains && state.props['waterlogged'] === undefined ? ' 默认含水' : '') +
    ' → ' +
    openings.join('/')
  );
}
export function measurePlacementRisks(grid: Grid): PlacementRisk[] {
  const risks = new Map<PlacementRisk['kind'], { count: number; examples: string[] }>();
  function record(kind: PlacementRisk['kind'], example: string) {
    let risk = risks.get(kind);
    if (!risk) {
      risk = { count: 0, examples: [] };
      risks.set(kind, risk);
    }
    risk.count++;
    if (risk.examples.length < 3 || example < (risk.examples[2] ?? '')) {
      risk.examples.push(example);
      risk.examples.sort();
      risk.examples.length = Math.min(risk.examples.length, 3);
    }
  }
  for (const { x, y, z, state } of grid.cells()) {
    const name = state.name;
    if (
      (name === 'lantern' || name === 'soul_lantern') &&
      prop(grid, state, 'hanging') === 'true' &&
      grid.get(x, y - 3, z)?.state.name.endsWith('_stairs') &&
      !grid.get(x, y - 2, z) &&
      !grid.get(x, y - 1, z)
    ) {
      record('jump', '[' + [x, y, z].join(',') + '] ' + name + ' 下方台阶 y=' + String(y - 3));
    }
    const flow = flowHint(grid, state, x, y, z);
    if (flow) record('flow', flow);
    if (liveCoral.test(name) && prop(grid, state, 'waterlogged') !== 'true' && !wetNeighbor(grid, x, y, z)) {
      record('coral', '[' + [x, y, z].join(',') + '] ' + state.canonical + ' → dead_' + name);
    }
    if (name.endsWith('_bed') || name.endsWith('_door') || tallPlants.has(name)) {
      const problem = brokenPair(grid, state, x, y, z);
      if (problem) record('pair', problem);
    }
    let kind: PlacementRisk['kind'] = 'attachment';
    let bit: number;
    let sx = x,
      sy = y - 1,
      sz = z;
    if (name === 'chest' || name === 'trapped_chest' || name === 'ender_chest') {
      // 原版 isChestBlockedAt 与正上方 isRedstoneConductor 逐状态交叉核对。
      // 按被压住的箱格计，双箱任一半被挡都要核对。此处不模拟猫、玩家站位或视线。
      sy = y + 1;
      kind = 'lid';
      bit = bits.chestClear;
    } else if (name === 'dirt_path' || name === 'farmland') {
      sy = y + 1;
      kind = 'cover';
      bit = bits[name];
    } else if (
      name === 'spore_blossom' ||
      name === 'hanging_roots' ||
      name === 'weeping_vines' ||
      name === 'weeping_vines_plant' ||
      name === 'cave_vines' ||
      name === 'cave_vines_plant'
    ) {
      sy = y + 1;
      bit = bits[name];
    } else if (gravity.has(name)) {
      kind = 'gravity';
      bit = bits.gravity;
    } else if (name === 'azalea' || name === 'flowering_azalea') {
      kind = 'soil';
      bit = bits.azalea;
    } else if ((bush.has(name) && state.props['half'] !== 'upper') || name === 'dead_bush' || name === 'wither_rose') {
      kind = 'plant';
      bit = name === 'dead_bush' || name === 'wither_rose' ? bits[name] : bits.dandelion;
    } else if (name === 'candle' || name.endsWith('_candle')) {
      kind = 'candle';
      bit = bits.lantern;
    } else if (
      walls.has(name) ||
      ((name.endsWith('_button') || name === 'lever') && prop(grid, state, 'face') === 'wall')
    ) {
      const facing = prop(grid, state, 'facing');
      if (facing !== 'north' && facing !== 'south' && facing !== 'east' && facing !== 'west') continue;
      sx += offsets[facing][0];
      sz += offsets[facing][1];
      sy = y;
      bit = bits[facing];
    } else if (name.endsWith('_wall_sign') || name.endsWith('_wall_banner')) {
      const dir = facingOffset(grid, state);
      if (!dir) continue;
      sx += dir[0];
      sz += dir[1];
      sy = y;
      bit = bits.oak_sign;
    } else if ((name.endsWith('_sign') && !name.endsWith('_hanging_sign')) || name.endsWith('_banner'))
      bit = bits.oak_sign;
    else if (name === 'bamboo' || name === 'bamboo_sapling') bit = bits.bamboo;
    else if (torch.has(name)) bit = bits.lantern;
    else if (name.endsWith('_carpet')) bit = bits.red_carpet;
    else if (name.endsWith('_door') && state.props['half'] !== 'upper') bit = bits.oak_door;
    else if (name.endsWith('_pressure_plate')) bit = bits.stone_pressure_plate;
    else continue;
    const support = nearby(grid, sx, sy, sz);
    if (supports(grid, support, bit) !== false) continue;
    if (name.endsWith('_concrete_powder') && support?.name === 'water') continue;
    const example =
      '[' +
      [x, y, z].join(',') +
      '] ' +
      state.canonical +
      (sy === y ? ' 背后 [' + [sx, sy, sz].join(',') + '] 为 ' : sy > y ? ' 上方为 ' : ' 下方为 ') +
      (support?.canonical ?? 'air');
    record(kind, example);
  }
  return [...risks.keys()].sort().map((kind) => ({ kind, ...(risks.get(kind) ?? { count: 0, examples: [] }) }));
}

export function placementHint(risks: readonly PlacementRisk[]): string {
  return risks
    .map((r) => label[r.kind] + '，共 ' + String(r.count) + ' 处，示例 ' + r.examples.join('、') + '。')
    .join('\n');
}

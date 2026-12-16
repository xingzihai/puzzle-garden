/**
 * 预估原稿放进空旷测试世界时的局部风险。仅报告有明确依据的几类方块。
 * 不模拟邻接更新、红石和液体。重力列只报最先失去直接支承的位置。
 */
import type { BlockState } from '@pg/core/block-state';
import { XZ_MAX, XZ_MIN, Y_MAX, Y_MIN } from '@pg/core/coord';
import data from './support-1.20.1.json' with { type: 'json' };
import type { Cell, Grid } from '@pg/core/grid';

export interface PlacementRisk {
  readonly kind:
    | 'gravity'
    | 'soil'
    | 'crop'
    | 'candle'
    | 'plant'
    | 'attachment'
    | 'detachedControl'
    | 'detachedWall'
    | 'pair'
    | 'flow'
    | 'cover'
    | 'jump'
    | 'coral'
    | 'lid'
    | 'scaffold';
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

export function chestClear(grid: Grid, cover: BlockState | undefined): boolean | undefined {
  return supports(grid, cover, bits.chestClear);
}

export function supportsDoor(grid: Grid, support: BlockState | undefined): boolean | undefined {
  return supports(grid, support, bits.oak_door);
}

const offsets = { north: [0, 1], east: [-1, 0], south: [0, -1], west: [1, 0] } as const;
const walls = new Set(['wall_torch', 'soul_wall_torch', 'redstone_wall_torch', 'ladder', 'tripwire_hook']);
const torch = new Set(['torch', 'redstone_torch', 'soul_torch']);
// 仅列出基底确定的作物。瓜果、成熟花卉、甘蔗等各有不同条件，不能按农田统一处理。
const farmlandCrops = new Set([
  'wheat',
  'carrots',
  'potatoes',
  'beetroots',
  'melon_stem',
  'pumpkin_stem',
  'attached_melon_stem',
  'attached_pumpkin_stem',
  'torchflower_crop',
  'pitcher_crop',
]);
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
  scaffold:
    '脚手架缺少有效支承，更新后可能脱落。请从稳固顶面起柱，沿脚手架向上可传力，沿四个水平方向累计最多伸出 6 格，手填 distance 不能替代支点',
  lid: '箱盖正上方的方块会阻止开箱。请留出开盖空间，双箱两格都需检查',
  coral: '活珊瑚自身与六面邻格均不含水，更新后可能变成失色的死珊瑚。若要保色，请核对贴面的水体和防漏，干区可换稳定材质',
  jump: '台阶正上方的悬灯只留两格净空，逆向上跳或水流中可能被卡，请移开灯具或加高',
  cover: '上方覆盖会使土径或耕地退化，检查上方构件或换用稳定地面',
  flow: '检查水下作用和流体边界。开放出口或易损摆件附近可能漫流。确认有意水景的去向，核对下方和侧边围挡，干燥摆件应显式 waterlogged=false',
  pair: '两半无法配对，可能整件消失。床从 foot 沿 facing 到同色同向 head，门和双格植物下半正上方要有匹配的上半',
  gravity: '缺少底托的重力方块（含最低层），请自带稳定基底或改用不会下落的材料',
  soil: '杜鹃根部缺土，请核实土壤或黏土承托',
  crop: '种植基底不符，更新后作物可能脱落。请保留作物，修正根部下方的最终铺层或调整种植高度，检查后续写入是否覆盖了基底',
  plant: '直接种植缺合适土壤，请核实土壤或使用已有盆栽方块',
  candle: '蜡烛底部缺落脚面，请检查半砖面和支点',
  detachedControl: '上下安装的按钮或拉杆缺少支承。核对 face 指定的安装面，吊装应紧贴顶板，落地应有实际底托',
  detachedWall: '壁挂件背后是空气。背面必须紧贴可支承的实墙，核对 facing 反方向一格，不要悬挂在开口里',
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
export interface PairMismatch {
  readonly coords: readonly [number, number, number];
  readonly required: 'head' | 'foot' | 'upper' | 'lower';
  readonly other: BlockState | undefined;
}

/** 旧版回执与留存诊断共用同一配对规则。超出坐标域的邻格不可能出现在原稿中。 */
export function brokenPair(grid: Grid, cell: Cell): PairMismatch | undefined {
  const { x, y, z, state } = cell;
  const bed = state.name.endsWith('_bed');
  if (!bed && !state.name.endsWith('_door') && !tallPlants.has(state.name) && state.name !== 'small_dripleaf') return;
  const key = bed ? 'part' : 'half';
  const dir = bed ? facingOffset(grid, state) : undefined;
  const first = prop(grid, state, key) === (bed ? 'foot' : 'lower');
  const sign = first ? 1 : -1;
  const coords: [number, number, number] = bed
    ? [x - sign * (dir?.[0] ?? 0), y, z - sign * (dir?.[1] ?? 0)]
    : [x, y + sign, z];
  const other = nearby(grid, ...coords);
  const required = bed ? (first ? 'head' : 'foot') : first ? 'upper' : 'lower';
  if (
    other?.name === state.name &&
    prop(grid, other, key) === required &&
    (!bed || prop(grid, other, 'facing') === prop(grid, state, 'facing'))
  )
    return;
  return { coords, required, other };
}
function pairExample(cell: Cell, { required, coords, other }: PairMismatch): string {
  const { x, y, z, state } = cell;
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

function cropRisk(grid: Grid, { x, y, z, state }: Cell): string | undefined {
  if (state.name !== 'nether_wart' && !farmlandCrops.has(state.name)) return;
  // 双格作物只从根部检查。不据土壤湿度、天空光或未模拟的随机刻推断存活。
  if (state.name === 'pitcher_crop' && prop(grid, state, 'half') !== 'lower') return;
  const required = state.name === 'nether_wart' ? 'soul_sand' : 'farmland';
  const below = nearby(grid, x, y - 1, z);
  if (below?.name === required) return;
  return `[${[x, y, z].join(',')}] ${state.canonical} 下方 [${[x, y - 1, z].join(',')}] 末态为 ${below?.canonical ?? 'air'}，需要 ${required}`;
}

function controlRisk(grid: Grid, { x, y, z, state }: Cell, checkSurvival: boolean): string | undefined {
  const face = prop(grid, state, 'face');
  if (face !== 'floor' && face !== 'ceiling') return;
  const floor = face === 'floor';
  const sy = floor ? y - 1 : y + 1;
  const support = nearby(grid, x, sy, z);
  const side = floor ? '下方' : '上方';
  // 旧回放只检测空气，必须保留原始回执文案。新协议额外检查半砖的实际贴合面。
  if (!checkSurvival) {
    if (!support) return `[${[x, y, z].join(',')}] ${state.canonical} ${side}为空气`;
    return;
  }
  const gap = floor ? 'bottom' : 'top';
  if (support && (!support.name.endsWith('_slab') || prop(grid, support, 'type') !== gap)) return;
  const backing = support ? `${support.canonical}（${gap} 半砖）` : 'air';
  return (
    `[${[x, y, z].join(',')}] ${state.canonical} ${side} [${[x, sy, z].join(',')}] 末态为 ${backing}，` +
    `请保留开关并用完整方块或 type=${floor ? 'top' : 'bottom'} 的半砖贴合安装面`
  );
}

type Scaffold = readonly [number, number, number];

/** Java 1.20.1 的脚手架与下半扇门都查询下方方块的 isFaceSturdy(UP)。
 * 从所有支点按横跨距离逐层扩散，向上不增加距离，不能向下吊挂。
 * 只报告稳态仍不可能得到支承的格子，不用稿中 distance 或推测放置顺序判错。 */
function removeSupportedScaffolds(grid: Grid, pending: Map<string, Scaffold>): void {
  let frontier = new Set<Scaffold>();
  for (const site of pending.values()) {
    const [x, y, z] = site;
    const under = nearby(grid, x, y - 1, z);
    if (under?.name !== 'scaffolding' && supports(grid, under, bits.oak_door) !== false) frontier.add(site);
  }
  const sides = Object.values(offsets);
  for (let span = 0; span <= 6 && frontier.size; span++) {
    const next = new Set<Scaffold>();
    for (const [x, y, z] of frontier) {
      for (let h = y; pending.delete([x, h, z].join(',')); h++) {
        if (span === 6) continue;
        for (const [dx, dz] of sides) {
          const neighbor = pending.get([x + dx, h, z + dz].join(','));
          if (neighbor) next.add(neighbor);
        }
      }
    }
    frontier = next;
  }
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
  // 只报柱底直接接触的水源，不把向上传播的高度当作已知事实。
  if (
    state.name === 'water' &&
    prop(grid, state, 'level') === '0' &&
    nearby(grid, x, y - 1, z)?.name === 'magma_block'
  ) {
    openings.push('底部 magma_block 可能形成向下的气泡柱，请核对水中站位');
  }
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
export function measurePlacementRisks(
  grid: Grid,
  options?: {
    separateDetachedWalls?: boolean;
    checkControls?: boolean;
    checkSurvival?: boolean;
    checkPlants?: boolean;
  },
): PlacementRisk[] {
  const risks = new Map<PlacementRisk['kind'], { count: number; examples: string[] }>();
  const scaffolds = new Map<string, Scaffold>();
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
  for (const cell of grid.cells()) {
    const { x, y, z, state } = cell;
    const name = state.name;
    if (options?.checkSurvival) {
      const crop = cropRisk(grid, cell);
      if (crop) record('crop', crop);
    }
    if ((options?.checkControls || options?.checkSurvival) && (name.endsWith('_button') || name === 'lever')) {
      const control = controlRisk(grid, cell, options.checkSurvival === true);
      if (control) record('detachedControl', control);
    }
    if (name === 'scaffolding') scaffolds.set([x, y, z].join(','), [x, y, z]);
    if (
      (name === 'lantern' || name === 'soul_lantern') &&
      prop(grid, state, 'hanging') === 'true' &&
      nearby(grid, x, y - 3, z)?.name.endsWith('_stairs') &&
      !grid.get(x, y - 2, z) &&
      !grid.get(x, y - 1, z)
    ) {
      record('jump', '[' + [x, y, z].join(',') + '] ' + name + ' 下方台阶 y=' + String(y - 3));
    }
    // 实机原位消失的两类薄层。只看地面扇形珊瑚，不对墙扇、整块雪或上半砖套用。
    if (name === 'snow' || name.endsWith('_coral_fan')) {
      const under = nearby(grid, x, y - 1, z);
      const low = under?.name.endsWith('_slab') && prop(grid, under, 'type') === 'bottom';
      const lid = under?.name === 'chest' || under?.name === 'trapped_chest' || under?.name === 'ender_chest';
      if (!under || low || lid || (name === 'snow' && under.name === 'packed_ice')) {
        record(
          'attachment',
          '[' +
            [x, y, z].join(',') +
            '] ' +
            state.canonical +
            ' 下方为 ' +
            (under?.canonical ?? 'air') +
            '，更新后可能消失',
        );
      }
    }
    const flow = flowHint(grid, state, x, y, z);
    if (flow) record('flow', flow);
    if (liveCoral.test(name) && prop(grid, state, 'waterlogged') !== 'true' && !wetNeighbor(grid, x, y, z)) {
      record('coral', '[' + [x, y, z].join(',') + '] ' + state.canonical + ' → dead_' + name);
    }
    if (name.endsWith('_bed') || name.endsWith('_door') || tallPlants.has(name)) {
      const problem = brokenPair(grid, cell);
      if (problem) record('pair', pairExample(cell, problem));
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
    // 普通花草沿用原版蒲公英种植面实测表。仅将确定失去基底的根部提升为种植风险，
    // 不重复计入 plant。特殊品种与树苗沿用原有提醒，盆栽不依赖土壤。
    if (options?.checkPlants && kind === 'plant' && bush.has(name) && !name.endsWith('_sapling')) {
      record(
        'crop',
        `[${[x, y, z].join(',')}] ${state.canonical} 下方 [${[sx, sy, sz].join(',')}] 末态为 ${support?.canonical ?? 'air'}，直接种植需土壤（如 dirt、grass_block），台面可用对应的盆栽方块`,
      );
      continue;
    }
    if (name.endsWith('_concrete_powder') && support?.name === 'water') continue;
    const example =
      '[' +
      [x, y, z].join(',') +
      '] ' +
      state.canonical +
      (sy === y ? ' 背后 [' + [sx, sy, sz].join(',') + '] 为 ' : sy > y ? ' 上方为 ' : ' 下方为 ') +
      (support?.canonical ?? 'air');
    // 只提升背面为空气、朝向已知的壁挂件。薄块、邻接状态不确定和其余附件仍为提醒。
    if (
      options?.separateDetachedWalls &&
      sy === y &&
      !support &&
      kind === 'attachment' &&
      (walls.has(name) || name.endsWith('_wall_sign') || name.endsWith('_wall_banner'))
    )
      kind = 'detachedWall';
    record(kind, example);
  }
  if (scaffolds.size) {
    removeSupportedScaffolds(grid, scaffolds);
    for (const key of scaffolds.keys()) record('scaffold', '[' + key + '] scaffolding');
  }
  return [...risks.keys()].sort().map((kind) => ({ kind, ...(risks.get(kind) ?? { count: 0, examples: [] }) }));
}

export function placementHint(risks: readonly PlacementRisk[]): string {
  return risks
    .map((r) => label[r.kind] + '，共 ' + String(r.count) + ' 处，示例 ' + r.examples.join('、') + '。')
    .join('\n');
}

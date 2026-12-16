/**
 * Java 1.20.1 静态体素光场。坐标为原稿世界格，外部视为无地形的空气。
 * 两个 0–15 通道分别是方块光和未按时间压暗的天空光，不包含材质、曝光或色温。
 */
import type { BlockState } from '@pg/core/block-state';
import type { Bounds, Grid } from '@pg/core/grid';
import type { BlockRegistry } from './registry.ts';

export interface LightField {
  readonly status: 'ok' | 'empty' | 'too-large';
  /** 原稿闭包围盒，不含 14 格晕区。超过晕区按外部空气处理。 */
  readonly bounds: Bounds | undefined;
  /** 发光格数。仅 status 为 ok 表示已测量。 */
  readonly sources: number;
  block(x: number, y: number, z: number): number;
  sky(x: number, y: number, z: number): number;
  emission(x: number, y: number, z: number): number;
}

// 一圈哨兵阻止行末和下一行串光。最亮的 15 级灯最多照到第 14 格。
const HALO = 15;
const MAX_VOLUME = 16 * 1024 * 1024;
const FULL = 255;
const QUEUED = 16;
const DIM_SKY = 16;

// 校准基于本机原版全部 24135 个状态的只读回执。默认属性在规范化的 BlockState 中被省略。
const solid = new Set([
  'brown_mushroom_block',
  'red_mushroom_block',
  'mushroom_stem',
  'carved_pumpkin',
  'moss_block',
  'muddy_mangrove_roots',
  'chain_command_block',
  'command_block',
  'repeating_command_block',
  'jigsaw',
  'structure_block',
  'tinted_glass',
]);
const dim = new Set([
  'beacon',
  'bubble_column',
  'chorus_flower',
  'chorus_plant',
  'cobweb',
  'end_gateway',
  'frosted_ice',
  'honey_block',
  'ice',
  'kelp',
  'kelp_plant',
  'lava',
  'mangrove_roots',
  'powder_snow',
  'sculk_shrieker',
  'seagrass',
  'slime_block',
  'spawner',
  'tall_seagrass',
  'water',
]);
const partial = new Set(['sculk_shrieker', 'calibrated_sculk_sensor', 'sculk_sensor', 'stonecutter']);

function source(state: BlockState, fallback: number): number {
  const { name, props: p } = state;
  if (p['lit'] === 'false') return 0;
  if (p['lit'] === 'true') {
    if (name === 'redstone_lamp') return 15;
    if (name === 'deepslate_redstone_ore' || name === 'redstone_ore') return 9;
    if (name === 'furnace' || name === 'smoker' || name === 'blast_furnace') return 13;
    if (name.endsWith('candle') || name.endsWith('candle_cake')) return 3 * Number(p['candles'] ?? 1);
  }
  switch (name) {
    case 'light':
      return Number(p['level'] ?? 15);
    case 'sea_pickle':
      return p['waterlogged'] === 'false' ? 0 : 3 + 3 * Number(p['pickles'] ?? 1);
    case 'cave_vines':
    case 'cave_vines_plant':
      return p['berries'] === 'true' ? 14 : 0;
    case 'glow_lichen':
      return Object.entries(p).some(([k, v]) => k !== 'waterlogged' && v === 'true') ? 7 : 0;
    case 'respawn_anchor':
      return Math.max(0, 4 * Number(p['charges'] ?? 0) - 1);
    default:
      return fallback;
  }
}

// 八分体编码，x、z、y 从低位到高位。相邻两个半块的接面能合成整面。
// 普通半砖与楼梯编码从 15 或 31 起。其他形体用空闲码区分 1/4、1/2、3/4 面的互补关系。
const THIN = 1; // 底板厚度 < 1/4
const HEAD = 2,
  BODY = 8; // 活塞头及伸出底座各有六个方向
const LOW = 14,
  TALL = 16; // [1/4,1/2) 和 [3/4,1)
const directions = ['down', 'up', 'north', 'south', 'west', 'east'];
const masks = [15, 240, 51, 204, 85, 170];
const tall = new Set(['farmland', 'dirt_path', 'enchanting_table', 'end_portal_frame']);
const facingMask = [3, 10, 12, 5];
function silhouette(state: BlockState, opaque: boolean): number {
  const { name, props: p } = state;
  if (name.endsWith('_slab')) return p['type'] === 'double' ? FULL : p['type'] === 'top' ? 240 : 15;
  if (name.endsWith('_stairs')) {
    const dir = ['north', 'east', 'south', 'west'].indexOf(p['facing'] ?? 'north');
    const shape = p['shape'] ?? 'straight';
    let half = facingMask[dir] ?? 0;
    const other = facingMask[(dir + (shape.endsWith('left') ? 3 : 1)) % 4] ?? 0;
    if (shape.startsWith('inner')) half |= other;
    if (shape.startsWith('outer')) half &= other;
    return p['half'] === 'top' ? 240 | half : 15 | (half << 4);
  }
  if (partial.has(name)) return 15;
  if (tall.has(name)) return TALL;
  if (name === 'snow') {
    const layers = Number(p['layers'] ?? 1);
    if (layers === 8) return FULL;
    if (layers >= 6) return TALL;
    if (layers >= 4) return 15;
    return layers >= 2 ? LOW : THIN;
  }
  if (name === 'daylight_detector') return LOW;
  if (name === 'lectern') return THIN;
  if (name === 'cactus') return 0;
  if (name === 'piston' || name === 'sticky_piston' || name === 'piston_head') {
    const dir = directions.indexOf(p['facing'] ?? 'north');
    if (name === 'piston_head') return HEAD + dir;
    return p['extended'] === 'true' ? BODY + dir : FULL;
  }
  return opaque || solid.has(name) ? FULL : 0;
}

export interface OpticalState {
  readonly emission: number;
  /** 原版静态遮光级。额外的面遮挡由相邻关系决定。 */
  readonly loss: 0 | 1 | 15;
  /** 内部八分体或薄片掩码。 */
  readonly shape: number;
}

/** 用实际状态补足注册表的方块级发光值。 */
export function opticalState(state: BlockState, registry: BlockRegistry): OpticalState {
  const info = registry.info(state);
  const shape = silhouette(state, !info.transparent && (info.shape === 'cube' || info.shape === 'light'));
  const n = state.name;
  const waterlogged = state.props['waterlogged'] ?? registry.table.blocks.get(n)?.props.get('waterlogged')?.default;
  const loss =
    dim.has(n) ||
    (n === 'sculk_vein' && !Object.keys(state.props).length) ||
    n.endsWith('_leaves') ||
    n.endsWith('shulker_box') ||
    (n !== 'light' && waterlogged === 'true');
  return { emission: source(state, info.luminance), loss: shape === FULL ? 15 : loss ? 1 : 0, shape };
}

// 面只需判定两块的并集能否封严。对薄片和伸出活塞，按邻格厚度选择等价的半格掩码。
// 1/4 侧面只能和对侧至少 3/4 的面组合。轴向端面的遮挡不受侧面厚度影响。
function face(shape: number, neighbor: number, axis: number): number {
  if (!shape || shape > TALL || shape === 15) return shape;
  const oppositeBody = neighbor >= BODY && neighbor < LOW;
  if (shape === THIN || shape === LOW) return axis === 4 || (shape === LOW && oppositeBody) ? 15 : 0;
  if (shape === TALL) return 15;
  if (shape >= BODY) return FULL ^ (masks[shape - BODY] ?? 0);
  const dir = shape - HEAD;
  const end = axis === 4 >> (dir >> 1);
  return end || oppositeBody || neighbor === TALL ? (masks[dir] ?? 0) : 0;
}

function closed(a: number, b: number, axis: number): boolean {
  if ((a > 0 && a <= TALL) || (b > 0 && b <= TALL)) {
    const oldA = a;
    a = face(a, b, axis);
    b = face(b, oldA, axis);
  }
  if (axis === 4) return ((a >>> 4) | (b & 15)) === 15;
  const mask = axis === 1 ? 85 : 51;
  return (((a >>> axis) | b) & mask) === mask;
}

function solve(
  volume: number,
  width: number,
  plane: number,
  material: Uint8Array,
  emission: Uint8Array,
  block: Uint8Array,
  sky: Uint8Array,
): number {
  // 只在待处理队列中存一个该格的索引。多光源叠加按最强值，较晚到达的更强光可以继续传播。
  const queue = new Uint32Array(volume);
  let head = 0,
    tail = 0;
  function add(levels: Uint8Array, i: number, v: number) {
    const old = levels[i] ?? 0;
    if ((old & 15) >= v) return;
    levels[i] = v | QUEUED;
    if (!(old & QUEUED)) {
      queue[tail++] = i;
      if (tail === volume) tail = 0;
    }
  }
  function propagate(levels: Uint8Array) {
    function spread(from: number, i: number, v: number, axis: number, reverse: boolean) {
      if (((levels[i] ?? 0) & 15) >= v) return;
      const into = material[i] ?? FULL;
      if (into === FULL) return;
      if ((from | into) !== 0 && (reverse ? closed(into, from, axis) : closed(from, into, axis))) return;
      add(levels, i, v);
    }
    while (head !== tail) {
      const i = queue[head++] ?? 0;
      if (head === volume) head = 0;
      const value = (levels[i] ?? 0) & 15;
      levels[i] = value;
      if (value <= 1) continue;
      const shape = material[i] ?? 0;
      // 整格发光体能向邻格发光，自身仍遮断外来的光。
      const m = shape === FULL ? 0 : shape;
      const v = value - 1;
      spread(m, i - 1, v, 1, true);
      spread(m, i + 1, v, 1, false);
      spread(m, i - width, v, 2, true);
      spread(m, i + width, v, 2, false);
      spread(m, i - plane, v, 4, true);
      spread(m, i + plane, v, 4, false);
    }
  }
  let count = 0;
  for (let i = plane; i < volume - plane; i++) {
    const level = (emission[i] ?? 0) & 15;
    if (level) {
      add(block, i, level);
      count++;
    }
  }
  propagate(block);
  // 无遮挡的竖直天光恒为 15。只将直射边界入队，不将整片空域塞进队列。
  for (let col = width; col < plane - width; col++) {
    const x = col % width;
    if (!x || x === width - 1) continue;
    let upper = 0;
    for (let i = volume - 2 * plane + col; i >= plane; i -= plane) {
      const here = material[i] ?? 0;
      if (here === FULL || (emission[i] ?? 0) & DIM_SKY || closed(here, upper, 4)) break;
      sky[i] = 15;
      upper = here;
    }
  }
  for (let i = plane; i < volume - plane; i++) {
    if (!sky[i]) continue;
    if (!sky[i - 1] || !sky[i + 1] || !sky[i - width] || !sky[i + width] || !sky[i - plane]) {
      queue[tail++] = i;
      if (tail === volume) tail = 0;
    }
  }
  propagate(sky);
  return count;
}

/** 不修改原始 Grid。超限时明确标记未测，调用者应检查 status。 */
export function buildLightField(grid: Grid, registry: BlockRegistry): LightField {
  const bounds = grid.bounds();
  const empty = { bounds, sources: 0, block: () => 0, emission: () => 0, sky: () => 15 };
  if (!bounds) return { ...empty, status: 'empty' };
  const [x, y, z] = bounds.min,
    [xx, yy, zz] = bounds.max;
  const x0 = x - HALO,
    y0 = y - HALO,
    z0 = z - HALO;
  const width = xx - x0 + HALO + 1,
    depth = zz - z0 + HALO + 1,
    height = yy - y0 + HALO + 1;
  const plane = width * depth,
    volume = plane * height;
  // 四个字节数组与一个复用的 32 位队列，峰值至多 128 MiB。先验算稀疏包围盒，再分配。
  if (volume > MAX_VOLUME) return { ...empty, status: 'too-large' };
  const material = new Uint8Array(volume),
    emission = new Uint8Array(volume);
  const sky = new Uint8Array(volume),
    block = new Uint8Array(volume);
  material.fill(FULL, 0, plane);
  material.fill(FULL, volume - plane);
  for (let i = plane; i < volume - plane; i += plane) {
    material.fill(FULL, i, i + width);
    material.fill(FULL, i + plane - width, i + plane);
    for (let j = i + width; j < i + plane - width; j += width) {
      material[j] = FULL;
      material[j + width - 1] = FULL;
    }
  }
  const palette = new Map<BlockState, OpticalState>();
  for (const c of grid.cells()) {
    let signature = palette.get(c.state);
    if (signature === undefined) {
      signature = opticalState(c.state, registry);
      if (palette.size < 32768) palette.set(c.state, signature);
    }
    const i = (c.y - y0) * plane + (c.z - z0) * width + c.x - x0;
    material[i] = signature.shape;
    emission[i] = signature.emission | (signature.loss ? DIM_SKY : 0);
  }
  const sources = solve(volume, width, plane, material, emission, block, sky);
  function index(a: number, b: number, c: number) {
    if (
      !Number.isInteger(a) ||
      !Number.isInteger(b) ||
      !Number.isInteger(c) ||
      a <= x0 ||
      a >= xx + HALO ||
      b <= y0 ||
      b >= yy + HALO ||
      c <= z0 ||
      c >= zz + HALO
    )
      return -1;
    return (b - y0) * plane + (c - z0) * width + a - x0;
  }
  return {
    status: 'ok',
    bounds,
    sources,
    block: (a, b, c) => block[index(a, b, c)] ?? 0,
    sky: (a, b, c) => sky[index(a, b, c)] ?? 15,
    emission: (a, b, c) => (emission[index(a, b, c)] ?? 0) & 15,
  };
}

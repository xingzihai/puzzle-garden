import type { BlockRegistry } from '@pg/blocks/registry';
import { Y_MAX, Y_MIN } from '@pg/core/coord';
import type { Grid } from '@pg/core/grid';

// Mirror tools/field/game/Field.java Menus.sample. A pair only admits a
// station to native testing. Block shape, reach, sight and use are untested.
const MENU_KINDS = new Set([
  'barrel',
  'chest',
  'trapped_chest',
  'crafting_table',
  'furnace',
  'smoker',
  'blast_furnace',
  'loom',
  'stonecutter',
  'smithing_table',
  'brewing_stand',
  'grindstone',
  'cartography_table',
]);

type Station = readonly [number, number, number];

function indexStations(stations: readonly Station[]): Map<string, Station[]> {
  const buckets = new Map<string, Station[]>();
  for (const p of stations) {
    const key = [p[0] >> 3, p[1] >> 3, p[2] >> 3].join(',');
    const bucket = buckets.get(key);
    if (bucket) bucket.push(p);
    else buckets.set(key, [p]);
  }
  return buckets;
}

function hasPair(buckets: Map<string, Station[]>, x: number, y: number, z: number): boolean {
  // Search backwards from the target into buckets of measured foot positions.
  for (let i = (x - 6) >> 3; i <= (x + 6) >> 3; i++)
    for (let j = (y - 8) >> 3; j <= (y + 6) >> 3; j++)
      for (let k = (z - 6) >> 3; k <= (z + 6) >> 3; k++) {
        const bucket = buckets.get([i, j, k].join(','));
        if (!bucket) continue;
        for (const [sx, sy, sz] of bucket) {
          const dx = x - sx,
            dy = y - sy - 1.12,
            dz = z - sz;
          if (dx * dx + dy * dy + dz * dz <= 36) return true;
        }
      }
  return false;
}

/** 默认沿用距离预筛。新版明确启用视线估算，所有提示都不替代原版菜单测试。 */
export function routeAccessReview(
  grid: Grid,
  stations: readonly Station[],
  options?: { sight: true; registry: BlockRegistry; diagonal?: true },
): string | undefined {
  if (!stations.length) return;
  if (options?.sight) return sightReview(grid, stations, options.registry, options.diagonal === true);
  let buckets: Map<string, Station[]> | undefined;
  const covered = new Set<string>();
  const missing = new Map<string, string>();
  for (const { x, y, z, state } of grid.cells()) {
    const kind = state.name;
    if (!MENU_KINDS.has(kind) || covered.has(kind)) continue;
    buckets ??= indexStations(stations);
    if (hasPair(buckets, x, y, z)) {
      covered.add(kind);
      missing.delete(kind);
    } else if (!missing.has(kind)) {
      missing.set(kind, kind + '[' + [x, y, z].join(',') + ']');
    }
  }
  if (!missing.size) return;
  return (
    '导览采样提醒。往返全程与以下各类的所有设施均超出 6 格距离预筛范围（每类列一处）' +
    [...missing.values()].join('、') +
    '。若承诺可操作，请让路线经过能看清使用面的近旁站位并重测。仅作陈设无需调整。本次未验证菜单能否打开。'
  );
}

interface Pair {
  target: Station;
  station: Station;
  distance: number;
}

// Menus.sample 去返程站位去重，再按距离保留每种菜单最近 64 对。等距时保留先遇到的，
// 不保证与原版导出遍历的截断顺序相同。每类只需一处可触达，不要求打开全部同类设施。
function candidates(buckets: Map<string, Station[]>, target: Station, pairs: Pair[]): void {
  const [x, y, z] = target;
  for (let i = (x - 6) >> 3; i <= (x + 6) >> 3; i++)
    for (let j = (y - 8) >> 3; j <= (y + 6) >> 3; j++)
      for (let k = (z - 6) >> 3; k <= (z + 6) >> 3; k++) {
        const cells = buckets.get([i, j, k].join(','));
        if (!cells) continue;
        for (const station of cells) {
          const d = (x - station[0]) ** 2 + (y - station[1] - 1.12) ** 2 + (z - station[2]) ** 2;
          if (d > 36 || d >= (pairs[63]?.distance ?? Infinity)) continue;
          const index = pairs.findIndex((p) => p.distance > d);
          pairs.splice(index < 0 ? pairs.length : index, 0, { station, target, distance: d });
          if (pairs.length > 64) pairs.pop();
        }
      }
}

function eyeY(grid: Grid, [x, y, z]: Station) {
  const foot = grid.get(x, y, z)?.state;
  const support = y > Y_MIN ? grid.get(x, y - 1, z)?.state : undefined;
  if (foot?.name.endsWith('_carpet')) return y + 1.62 + 1 / 16;
  if (support?.name.endsWith('_slab') && (support.props['type'] ?? 'bottom') === 'bottom') return y + 1.12;
  if (support?.name === 'farmland' || support?.name === 'dirt_path') return y + 1.62 - 1 / 16;
  return y + 1.62;
}

// 精确穿过 XZ 对角时，两边的遮挡体即便只共享一条竖棱，也没有可用缝隙。
// 仅在两边都能确认覆盖该高度时提示。单边擦过、箱体缩进、顶底边界保留未知。
function coveredEdge(grid: Grid, registry: BlockRegistry, x: number, eye: number, z: number): string | undefined {
  const y = Math.floor(eye),
    h = eye - y;
  if (y < Y_MIN || y > Y_MAX || h < 1e-9 || h > 1 - 1e-9) return;
  const block = grid.get(x, y, z)?.state;
  if (!block) return;
  const shape = registry.get(block.name)?.shape;
  const half = shape === 'slab' ? block.props['type'] : block.props['half'];
  const covered =
    shape === 'cube' ||
    shape === 'glass' ||
    ((shape === 'slab' || shape === 'stairs') &&
      (half === 'double' || (half === 'top' ? h > 0.5 + 1e-9 : h < 0.5 - 1e-9))) ||
    ((block.name === 'cauldron' || block.name.endsWith('_cauldron')) && h > 0.5 + 1e-9);
  return covered ? block.name + '(' + [x, y, z].join(',') + ')' : undefined;
}

// 在穿越体素边界处拆线段，单边擦过不作遮挡。只估算确定占据的区域，
// 楼梯只看完整半层，玻璃能看穿但会截住准星。忽略栏杆、门扇等可变轮廓。
function obstruction(
  grid: Grid,
  registry: BlockRegistry,
  pair: Pair,
  height: number,
  diagonal: boolean,
  inspectOutline = false,
): string | undefined {
  const { station, target } = pair;
  const [sx, , sz] = station;
  const [tx, ty, tz] = target;
  const y0 = eyeY(grid, station);
  const dx = tx - sx,
    dy = ty + height - y0,
    dz = tz - sz;
  const cuts = [0, 1];
  function split(a: number, v: number) {
    const end = a + v;
    for (let i = Math.floor(Math.min(a, end)) + 1; i < Math.max(a, end); i++) cuts.push((i - a) / v);
  }
  split(sx + 0.5, dx);
  split(y0, dy);
  split(sz + 0.5, dz);
  cuts.sort((a, b) => a - b);
  let enter = 0;
  for (const exit of cuts) {
    if (exit - enter < 1e-9) continue;
    const mid = (enter + exit) / 2;
    const x = Math.floor(sx + 0.5 + dx * mid),
      y = Math.floor(y0 + dy * mid),
      z = Math.floor(sz + 0.5 + dz * mid);
    if (diagonal && enter > 0 && dx !== 0 && dz !== 0) {
      const cx = sx + 0.5 + dx * enter,
        cz = sz + 0.5 + dz * enter;
      if (Math.abs(cx - Math.round(cx)) < 1e-9 && Math.abs(cz - Math.round(cz)) < 1e-9) {
        const at = y0 + dy * enter;
        const a = coveredEdge(grid, registry, x - Math.sign(dx), at, z);
        const b = coveredEdge(grid, registry, x, at, z - Math.sign(dz));
        if (a && b) return '准星穿过' + a + '与' + b + '的共棱，无可用缝隙';
      }
    }
    if (x === tx && y === ty && z === tz) {
      // 与原版抽测相同，射线止于瞄准点。整段都高于轮廓时，穿过目标格不算命中。
      if (
        inspectOutline &&
        grid.get(tx, ty, tz)?.state.name === 'brewing_stand' &&
        Math.min(y0, ty + height) > ty + 14 / 16
      )
        return '瞄准线高于酿造台，需核对较低的操作面';
      // 命中点到目标格边界的距离是触及所需距离的下界。
      const reach = enter * Math.hypot(dx, dy, dz);
      return reach > 4.5 ? '距目标格约' + reach.toFixed(2) + '格，超过4.5格' : undefined;
    }
    const block = y <= Y_MAX ? grid.get(x, y, z)?.state : undefined;
    if (block) {
      const shape = registry.get(block.name)?.shape;
      let hit = shape === 'cube' || shape === 'glass';
      if (shape === 'slab' || shape === 'stairs') {
        const half = shape === 'slab' ? block.props['type'] : block.props['half'];
        const y1 = y0 + dy * enter,
          y2 = y0 + dy * exit;
        hit =
          half === 'double' || (half === 'top' ? Math.max(y1, y2) > y + 0.5 + 1e-9 : Math.min(y1, y2) < y + 0.5 - 1e-9);
      }
      const pot = inspectOutline && block.name === 'decorated_pot';
      if (pot || block.name === 'chest' || block.name === 'trapped_chest' || block.name === 'ender_chest') {
        // 箱体四边各缩进 1/16，顶部留空 2/16。双箱连接端的额外部分保守略过。
        let lo = enter,
          hi = exit;
        const clip = (a: number, v: number, min: number, max: number) => {
          if (v === 0) return a > min && a < max;
          const l = (min - a) / v,
            h = (max - a) / v;
          lo = Math.max(lo, Math.min(l, h));
          hi = Math.min(hi, Math.max(l, h));
          return hi - lo > 1e-9;
        };
        hit =
          clip(sx + 0.5 - x, dx, 1 / 16, 15 / 16) &&
          clip(sz + 0.5 - z, dz, 1 / 16, 15 / 16) &&
          clip(y0 - y, dy, 0, pot ? 1 : 14 / 16);
      }
      if (block.name === 'cauldron' || block.name.endsWith('_cauldron')) {
        // 只验上半圈 2/16 厚的锅沿，不把中空处或底脚间隙算作实心。
        const rim = (t: number) => Math.max(Math.abs(sx - x + dx * t), Math.abs(sz - z + dz * t)) > 6 / 16 + 1e-9;
        const lo = dy > 0 ? Math.max(enter, (y + 0.5 - y0) / dy) : enter;
        const hi = dy < 0 ? Math.min(exit, (y + 0.5 - y0) / dy) : exit;
        hit = hi - lo > 1e-9 && (dy !== 0 || y0 > y + 0.5) && (rim(lo) || rim(hi));
      }
      if (hit) return '准星可能先碰到' + block.name + '(' + [x, y, z].join(',') + ')';
    }
    enter = exit;
  }
  return;
}

function sightReview(
  grid: Grid,
  stations: readonly Station[],
  registry: BlockRegistry,
  diagonal: boolean,
): string | undefined {
  const groups = new Map<string, { first: Station; pairs: Pair[] }>();
  let buckets: Map<string, Station[]> | undefined;
  for (const { x, y, z, state } of grid.cells()) {
    if (!MENU_KINDS.has(state.name)) continue;
    buckets ??= indexStations([...new Map(stations.map((p) => [p.join(','), p])).values()]);
    const target: Station = [x, y, z];
    const group = groups.get(state.name) ?? { first: target, pairs: [] };
    groups.set(state.name, group);
    candidates(buckets, target, group.pairs);
  }
  const warnings: string[] = [];
  for (const [kind, { first, pairs }] of groups) {
    const near = pairs[0];
    if (!near) {
      warnings.push(kind + '[' + first.join(',') + '] 所有同类均超出6格距离预筛');
      continue;
    }
    let sample: string | undefined;
    const clear = pairs.some((pair) =>
      [0.98, 0.9, 0.75, 0.5, 0.25].some((height) => {
        const why = obstruction(grid, registry, pair, height, diagonal);
        if (why) sample ??= why;
        return !why;
      }),
    );
    if (!clear)
      warnings.push(
        kind + '[' + near.target.join(',') + '] 从脚点(' + near.station.join(',') + ')' + (sample ?? '视线待核'),
      );
  }
  if (!warnings.length) return;
  return (
    '导览采样提醒。' +
    warnings.join('；') +
    '。每类最多64对、每对5条视线均未找到可用候选。若承诺可操作，请让路线经过使用面前方1至3格的可站点，留出无遮挡视线再测。仅作陈设无需调整。仅按体素近似，未验证菜单。'
  );
}

// 新协议复用同一套抽测范围、射线和触及距离，旧协议保留原有回执。
export { MENU_KINDS, candidates, indexStations, obstruction, type Pair, type Station };

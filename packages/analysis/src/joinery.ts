/**
 * 稀疏扫描局部搭接。已有整层断面、悬空连通性分析，这里只找相邻格间的模型留空。
 * 只作看图提示，不判断设计意图、承重、可通行性或放置后会不会脱落。
 */
import type { BlockRegistry } from '@pg/blocks/registry';
import type { BlockState } from '@pg/core/block-state';
import { XZ_MAX, XZ_MIN, Y_MAX, Y_MIN } from '@pg/core/coord';
import type { Cell, Grid } from '@pg/core/grid';

const MAX_CELLS = 500_000;
const SIDES = [
  [1, 0, '东', 'south'],
  [-1, 0, '西', 'south'],
  [0, 1, '南', 'east'],
  [0, -1, '北', 'east'],
] as const;

function neighbor(grid: Grid, a: Cell, dx: number, dz: number): Cell | undefined {
  const x = a.x + dx;
  const z = a.z + dz;
  if (x < XZ_MIN || x > XZ_MAX || z < XZ_MIN || z > XZ_MAX) return;
  return grid.get(x, a.y, z);
}

// 1.20.1 原版模型，单位为 1/16 格。只取均匀横片，避开台阶、打开的活板门等局部接触。
// 规范状态省略了默认的 bottom 和 open=false。
function clearance(state: BlockState, above: boolean): number {
  const { name, props } = state;
  if (name.endsWith('_slab') && (props['type'] ?? 'bottom') === (above ? 'top' : 'bottom')) return 8;
  if (
    name.endsWith('_trapdoor') &&
    props['open'] !== 'true' &&
    (props['half'] ?? 'bottom') === (above ? 'top' : 'bottom')
  )
    return 13;
  if (!above && name.endsWith('_carpet')) return 15;
  return 0;
}

// 仅比较在格内从底到顶有连续实体的构件。墙和栅栏的碰撞高度不能代替可见模型高度。
function upright({ name, props }: BlockState): boolean {
  return (
    name.endsWith('_fence') ||
    name.endsWith('_log') ||
    name.endsWith('_pillar') ||
    (name === 'chain' && (props['axis'] ?? 'y') === 'y')
  );
}

function family(name: string): string | undefined {
  if (name === 'nether_brick_fence') return 'nether';
  if (name.endsWith('_fence')) return 'wood';
  if (name.endsWith('_wall')) return 'wall';
  if (name.endsWith('_pane') || name === 'iron_bars') return 'pane';
  if (name === 'chain' || name === 'end_rod') return name;
  return;
}

interface Sample {
  readonly a: Cell;
  readonly b: Cell;
  readonly side: string;
  readonly view: string;
}

function earlier(a: Cell, b: Cell): number {
  return b.y - a.y || a.z - b.z || a.x - b.x;
}

function at(cell: Cell): string {
  return `[${[cell.x, cell.y, cell.z].join(',')}] ${cell.state.canonical}`;
}

/** 同类只给一个实际接口和数量，最多两类。Grid.cells() 无序，同分按高度和坐标取样。 */
export function joineryHints(grid: Grid): string[] {
  if (grid.size < 2 || grid.size > MAX_CELLS) return [];
  const groups = new Map<string, { count: number; sample: Sample }>();
  function record(reason: string, a: Cell, b: Cell, side: string, view: string): void {
    const group = groups.get(reason);
    if (!group) {
      groups.set(reason, { count: 1, sample: { a, b, side, view } });
      return;
    }
    group.count++;
    if ((earlier(a, group.sample.a) || earlier(b, group.sample.b)) < 0) group.sample = { a, b, side, view };
  }

  for (const a of grid.cells()) {
    if (a.y < 1 || !upright(a.state)) continue;
    for (const dy of [-1, 1]) {
      if (a.y + dy > Y_MAX) continue;
      const b = grid.get(a.x, a.y + dy, a.z);
      if (!b) continue;
      const gap = clearance(b.state, dy > 0);
      if (gap) record(`两格模型竖向相隔 ${String(gap)}/16 格`, a, b, dy > 0 ? '上' : '下', 'south 或 east');
    }

    // 不从 PGAR 的方向位推断缺臂，原版会按邻居更新。栅栏同族、实心面和栅栏门一律略过。
    // 只查连续横排的接口，避免把两个并置的独立立柱当作横杆两端。
    if (!a.state.name.endsWith('_fence')) continue;
    const kind = family(a.state.name);
    for (const [dx, dz, side, view] of SIDES) {
      const b = neighbor(grid, a, dx, dz);
      if (!b) continue;
      const other = family(b.state.name);
      if (!other || other === kind) continue;
      if (b.state.name.endsWith('_fence') && earlier(a, b) > 0) continue;
      const left = neighbor(grid, a, -dx, -dz);
      const right = neighbor(grid, b, dx, dz);
      if (!(left && family(left.state.name) === kind) && !(right && family(right.state.name) === other)) continue;
      record('原版栅栏不会向该邻格伸出横臂', a, b, side, view);
    }
  }

  return [...groups]
    .sort(([, l], [, r]) => r.count - l.count || earlier(l.sample.a, r.sample.a) || earlier(l.sample.b, r.sample.b))
    .slice(0, 2)
    .map(([reason, { count, sample }]) => {
      const { a, b, side, view } = sample;
      return `搭接复核（同类 ${String(count)} 处）${at(a)} ${side}邻 ${at(b)}，${reason}。若需相连，请用 ${view} 核对。`;
    });
}

const SERVICES = new Set([
  'barrel',
  'chest',
  'trapped_chest',
  'ender_chest',
  'crafting_table',
  'smithing_table',
  'furnace',
  'blast_furnace',
  'smoker',
  'cartography_table',
  'loom',
  'stonecutter',
  'grindstone',
  'brewing_stand',
  'enchanting_table',
]);

/** 只提示相邻六面都被整格模型遮住的设施。既不能推断空面可用，也不替代游戏内交互。 */
export function interactionHints(grid: Grid, registry: BlockRegistry): string[] {
  if (grid.size < 7 || grid.size > MAX_CELLS) return [];
  let count = 0;
  let sample: Cell | undefined;
  const covered = (cell: Cell | undefined) => !!cell && registry.info(cell.state).shape === 'cube';
  for (const a of grid.cells()) {
    if (!SERVICES.has(a.state.name) || a.y === Y_MIN || a.y === Y_MAX) continue;
    if (!covered(grid.get(a.x, a.y - 1, a.z)) || !covered(grid.get(a.x, a.y + 1, a.z))) continue;
    if (!SIDES.every(([dx, dz]) => covered(neighbor(grid, a, dx, dz)))) continue;
    count++;
    if (!sample || earlier(a, sample) < 0) sample = a;
  }
  return sample
    ? [
        '使用面复核（同类 ' +
          String(count) +
          ' 处）' +
          at(sample) +
          ' 六面相邻格均为整块模型。若要操作，需露出可瞄准的面并留出站位，按实际路线核对。仅作装饰时不要声称已可用。',
      ]
    : [];
}

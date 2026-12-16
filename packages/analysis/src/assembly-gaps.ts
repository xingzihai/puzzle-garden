/**
 * 核对成品中的整层空隙、整层无共面交接、局部重复斜缝及半砖缝隙，
 * 不推断承重能力，也不判断独立漂浮是否符合设计。
 */
import { XZ_MAX, XZ_MIN, Y_MAX } from '@pg/core/coord';
import type { Grid } from '@pg/core/grid';

import { ALL26, FACE, compareCells, packer, type Cell } from './sample.ts';

type Point = readonly [number, number, number];

export interface AssemblyGap {
  /** 两侧实际存在的格，优先同列，其次共棱或共角。 */
  readonly lower: Point;
  readonly upper: Point;
  readonly emptyLayers: number;
  /** 整个场景在断面上下的可见高度范围内的方块数，并非连通分量大小。 */
  readonly cellsBelow: number;
  readonly cellsAbove: number;
  /** 与 view_building 相同的半开盒，包含上下两侧的实际格。 */
  readonly focus: { readonly min: Point; readonly max: Point };
}

// 逐格扫描一次，按层只存 x/z。主动跳过超大场景，不用抽样推断“整层为空”。
const MAX_CELLS = 500_000;
const MIN_SIDE = 32;
const MAX_HINTS = 2;

interface Layer {
  readonly y: number;
  readonly columns: number[];
  sumX: number;
  sumZ: number;
}

function count(layer: Layer): number {
  return layer.columns.length / 2;
}

/** 仅看两层较小一侧的投影及其八邻域。没有近邻证据时避免把横向相隔很远的建筑配对。 */
function seam(grid: Grid, lower: Layer, upper: Layer): readonly [Point, Point] | undefined {
  const [small, other] = count(lower) <= count(upper) ? [lower, upper] : [upper, lower];
  const adjacent = upper.y === lower.y + 1;
  const cx = small.sumX / count(small);
  const cz = small.sumZ / count(small);
  let best: readonly [Point, Point] | undefined;
  let offset = Infinity;
  let centerDistance = Infinity;
  for (let i = 0; i < small.columns.length; i += 2) {
    const x = small.columns[i];
    const z = small.columns[i + 1];
    if (x === undefined || z === undefined) continue;
    // 对相邻层，只要有一格上下相接，就不能声称整层断开。
    if (adjacent && grid.get(x, other.y, z)) return;
    const distance = Math.abs(x - cx) + Math.abs(z - cz);
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        const d = Math.abs(dx) + Math.abs(dz);
        if ((adjacent && d === 0) || d > offset || (d === offset && distance > centerDistance)) continue;
        const ox = x + dx;
        const oz = z + dz;
        if (ox < XZ_MIN || ox > XZ_MAX || oz < XZ_MIN || oz > XZ_MAX || !grid.get(ox, other.y, oz)) continue;
        const a: Point = [x, small.y, z];
        const b: Point = [ox, other.y, oz];
        const pair = small === lower ? ([a, b] as const) : ([b, a] as const);
        if (best && d === offset && distance === centerDistance && comparePair(pair, best) >= 0) continue;
        offset = d;
        centerDistance = distance;
        best = pair;
      }
    }
  }
  return best;
}

/** Grid.cells() 不保证顺序，等距时按下层、上层的 z/x 顺序选择。 */
function comparePair([a, b]: readonly [Point, Point], [c, d]: readonly [Point, Point]): number {
  return a[2] - c[2] || a[0] - c[0] || b[2] - d[2] || b[0] - d[0];
}

function focus(a: Point, b: Point): AssemblyGap['focus'] {
  return {
    min: [
      Math.max(XZ_MIN, Math.min(a[0], b[0]) - 10),
      Math.max(0, a[1] - 5),
      Math.max(XZ_MIN, Math.min(a[2], b[2]) - 10),
    ],
    max: [
      Math.min(XZ_MAX + 1, Math.max(a[0], b[0]) + 11),
      Math.min(Y_MAX + 1, b[1] + 6),
      Math.min(XZ_MAX + 1, Math.max(a[2], b[2]) + 11),
    ],
  };
}

/** 只提示两侧都有一定体量的断面。按空层、较小侧的格数、断面高度排序，最多两处。 */
export function measureAssemblyGaps(grid: Grid): readonly AssemblyGap[] {
  if (grid.size < MIN_SIDE * 2 || grid.size > MAX_CELLS) return [];
  const layers = new Map<number, Layer>();
  let total = 0;
  for (const { x, y, z } of grid.cells()) {
    if (y < 0) continue;
    let layer = layers.get(y);
    if (!layer) {
      layer = { y, columns: [], sumX: 0, sumZ: 0 };
      layers.set(y, layer);
    }
    layer.columns.push(x, z);
    layer.sumX += x;
    layer.sumZ += z;
    total++;
  }
  const ordered = [...layers.values()].sort((a, b) => a.y - b.y);
  const gaps: AssemblyGap[] = [];
  let cellsBelow = 0;
  for (const [index, lower] of ordered.entries()) {
    cellsBelow += count(lower);
    const cellsAbove = total - cellsBelow;
    const upper = ordered[index + 1];
    if (!upper || Math.min(cellsBelow, cellsAbove) < MIN_SIDE) continue;
    const pair = seam(grid, lower, upper);
    if (!pair) continue;
    gaps.push({
      lower: pair[0],
      upper: pair[1],
      emptyLayers: upper.y - lower.y - 1,
      cellsBelow,
      cellsAbove,
      focus: focus(...pair),
    });
  }
  return gaps
    .sort(
      (a, b) =>
        Number(b.emptyLayers > 0) - Number(a.emptyLayers > 0) ||
        Math.min(b.cellsBelow, b.cellsAbove) - Math.min(a.cellsBelow, a.cellsAbove) ||
        a.lower[1] - b.lower[1],
    )
    .slice(0, MAX_HINTS);
}

/** 可直接作为 Studio 的非阻断看图提示。 */
export function assemblyGapHint(grid: Grid): string | undefined {
  const gaps = measureAssemblyGaps(grid);
  if (!gaps.length) return;
  const lines = gaps.map(({ lower, upper, emptyLayers, cellsAbove, focus }) => {
    const lo = lower[1] + 1;
    const hi = upper[1] - 1;
    const evidence =
      emptyLayers > 0
        ? `y=${String(lo)}${lo === hi ? '' : '–' + String(hi)} 整层无方块`
        : `y=${String(lower[1])} 与 y=${String(upper[1])} 两层没有上下共面的方块`;
    const request = JSON.stringify({ views: ['south', 'east'], focus });
    return `${evidence}，上方共 ${String(cellsAbove)} 格。断面两侧 [${lower.join(',')}]、[${upper.join(',')}]。view_building ${request}`;
  });
  return ['上下接合复核（提示）。若设计要求相连，请用正立面核对，斜视可能遮住空隙。', ...lines].join('\n');
}

// 只看一个正向，避免重复计数。三轴同时变化为共角，两轴为共棱。
const diagonals = ALL26.filter(
  ([dx, dy, dz]) => (dy || dz || dx) > 0 && Math.abs(dx) + Math.abs(dy) + Math.abs(dz) >= 2,
);
const MIN_CHAIN = 5;

/** 离地细碎组的重复对角接触。只复述成品格，既不推断创作意图也不作提交门槛。 */
export function diagonalSeamHint(grid: Grid): string | undefined {
  if (grid.size < MIN_CHAIN || grid.size > MAX_CELLS) return;
  let pk;
  try {
    pk = packer(grid.bounds(), 1);
  } catch (error) {
    // 横跨整个世界的稀疏档不适合用数字键分析，宁可跳过也不能碰撞误报。
    if (error instanceof RangeError) return;
    throw error;
  }
  const rest = new Map<number, Cell>();
  for (const { x, y, z, state } of grid.cells()) {
    if (y > 0 && state.name !== 'water' && state.name !== 'lava') rest.set(pk.key(x, y, z), { x, y, z });
  }

  // 完整遍历六邻域。只保留 1–4 格、没有落地的组，任何共面旁路都会合并两组。
  const small = new Map<number, { cell: Cell; group: number }>();
  let groups = 0;
  for (const [key, start] of rest) {
    rest.delete(key);
    const queue = [start];
    for (const c of queue) {
      for (const [dx, dy, dz] of FACE) {
        const k = pk.key(c.x + dx, c.y + dy, c.z + dz);
        const next = rest.get(k);
        if (next) {
          rest.delete(k);
          queue.push(next);
        }
      }
    }
    if (queue.length > 4 || queue.some((c) => c.y <= 1)) continue;
    groups++;
    for (const cell of queue) small.set(pk.key(cell.x, cell.y, cell.z), { cell, group: groups });
  }
  if (groups < MIN_CHAIN) return;
  // 每个方向只从断链首格扫描，复杂度 O(格数 × 固定方向数)。
  // 隔步两点的曼哈顿距离至少 4，不可能同属一个至多 4 格的面连通组。
  let best: { first: Cell; last: Cell; step: Point; length: number } | undefined;
  for (const step of diagonals) {
    const [dx, dy, dz] = step;
    for (const start of small.values()) {
      const { x, y, z } = start.cell;
      const prior = small.get(pk.key(x - dx, y - dy, z - dz));
      if (prior && prior.group !== start.group) continue;
      let last = start,
        length = 1;
      for (;;) {
        const { cell } = last;
        const next = small.get(pk.key(cell.x + dx, cell.y + dy, cell.z + dz));
        if (!next || next.group === last.group) break;
        last = next;
        length++;
      }
      if (
        length >= MIN_CHAIN &&
        (!best || length > best.length || (length === best.length && compareCells(start.cell, best.first) < 0))
      )
        best = { first: start.cell, last: last.cell, step, length };
    }
  }
  if (!best) return;
  const pos = (p: Cell) => '[' + [p.x, p.y, p.z].join(',') + ']';
  const touch = best.step.every((d) => d !== 0) ? '共角' : '共棱';
  return (
    '斜向接缝复查（提示） ' +
    pos(best.first) +
    ' 至 ' +
    pos(best.last) +
    '，步向 [' +
    best.step.join(',') +
    '] 连续 ' +
    String(best.length) +
    ' 个离地微小组仅' +
    touch +
    '、无共面连接。若应连成一体，检查斜线取整，逐轴错步补齐面接触并复看正侧面。有意悬浮可保留。'
  );
}

/** 下格只占底半、上格只占顶半，实体表面相距一格。仅提示同一高度的连续条带。 */
export function slabSeamHint(grid: Grid): string | undefined {
  if (grid.size < 6 || grid.size > MAX_CELLS) return;
  const gapAt = (x: number, y: number, z: number) => {
    if (x < XZ_MIN || x > XZ_MAX || z < XZ_MIN || z > XZ_MAX || y >= Y_MAX) return false;
    const lower = grid.get(x, y, z)?.state;
    if (!lower?.name.endsWith('_slab') || (lower.props['type'] ?? 'bottom') !== 'bottom') return false;
    const upper = grid.get(x, y + 1, z)?.state;
    return upper?.name.endsWith('_slab') && upper.props['type'] === 'top';
  };
  let best: { start: Cell; end: Point; axis: string; length: number } | undefined;
  for (const { x, y, z, state } of grid.cells()) {
    if (!state.name.endsWith('_slab') || !gapAt(x, y, z)) continue;
    // 每个方向只从条带的首列向前扫描，避免长条被重复遍历。
    for (const [dx, dz] of [
      [1, 0],
      [0, 1],
    ] as const) {
      if (gapAt(x - dx, y, z - dz)) continue;
      let n = 1;
      while (gapAt(x + n * dx, y, z + n * dz)) n++;
      const start = { x, y, z };
      if (n >= 3 && (!best || n > best.length || (n === best.length && compareCells(start, best.start) < 0)))
        best = { start, end: [x + (n - 1) * dx, y, z + (n - 1) * dz], axis: dx ? 'x' : 'z', length: n };
    }
  }
  if (!best) return;
  const { x, y, z } = best.start;
  return (
    '半砖接缝复查（提示） 下格 [' +
    [x, y, z].join(',') +
    '] 至 [' +
    best.end.join(',') +
    '] 沿 ' +
    best.axis +
    ' 连续 ' +
    String(best.length) +
    ' 列为 bottom，正上方 y=' +
    String(y + 1) +
    ' 均为 top，两层实体间净空一格。请从侧面核实，若应贴合则下格用 top、上格用 bottom，有意留缝可保留。'
  );
}

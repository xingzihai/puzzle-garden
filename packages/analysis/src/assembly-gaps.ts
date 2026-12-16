/**
 * 按高度核对大体量的上下接合。只描述成品中实际存在的整层空隙或整层无共面交接，
 * 不推断承重能力，也不判断独立漂浮是否符合设计。
 */
import { XZ_MAX, XZ_MIN, Y_MAX } from '@pg/core/coord';
import type { Grid } from '@pg/core/grid';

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

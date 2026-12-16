/** 从四个正交方向找值得近看的位置。每条视线仅保留最近的非流体格。
 * 透明和非整格构件按占格估计。此结果用于选择复查机位，不用作评分或否决。 */
import type { Grid } from '@pg/core/grid';

type Facade = 'south' | 'north' | 'east' | 'west';

interface Repetition {
  readonly horizontal?: true;
  readonly period: number;
  readonly bottom: number;
  readonly top: number;
  readonly matched: number;
  readonly compared: number;
}

export interface Elevation {
  readonly view: Facade;
  readonly visible: number;
  readonly plane: number;
  readonly planeCells: number;
  readonly repetition?: Repetition;
}

interface Projection {
  view: Facade;
  width: number;
  depth: Int32Array;
  material: Int32Array;
}

function project(view: Facade, width: number, height: number): Projection {
  return { view, width, depth: new Int32Array(width * height), material: new Int32Array(width * height) };
}

function paint(p: Projection, u: number, row: number, depth: number, id: number): void {
  const i = row * p.width + u;
  if (!p.material[i] || (p.depth[i] ?? 0) < depth) {
    p.depth[i] = depth;
    p.material[i] = id;
  }
}

/** 同一朝向相隔 k 格的两行比较，忽略共同留白，开洞/错位计入差异。
 * 至少三段、每行至少六格，避免把稀疏旗杆、屋檐或双层对称看成重复楼层。 */
function repeatedBand(p: Projection, height: number, base: number, horizontal = false): Repetition | undefined {
  let best: Repetition | undefined;
  const w = p.width;
  for (let k = 1; k <= Math.min(16, Math.floor(height / 3)); k++) {
    let start = k,
      matched = 0,
      compared = 0;
    // 长的渐变立面可能跨过几道异形接缝。整面相邻列另记总比例，不声称每一列都相同。
    let globalMatched = 0,
      globalCompared = 0;
    for (let y = k; y < height; y++) {
      let same = 0,
        n = 0;
      for (let i = y * w; i < (y + 1) * w; i++) {
        const j = i - k * w;
        if (!p.material[i] && !p.material[j]) continue;
        n++;
        if (p.depth[i] === p.depth[j] && p.material[i] === p.material[j]) same++;
      }
      globalMatched += same;
      globalCompared += n;
      if (n < 6 || same * 100 < n * (horizontal ? 72 : 90)) {
        start = y + 1;
        matched = compared = 0;
        continue;
      }
      matched += same;
      compared += n;
      if (y - start + 1 + k < Math.max(horizontal ? 18 : 9, k * 3) || (best && matched <= best.matched)) continue;
      best = { period: k, bottom: base + start - k, top: base + y, matched, compared };
    }
    if (
      horizontal &&
      k === 1 &&
      height >= 32 &&
      globalCompared >= height * 6 &&
      globalMatched * 100 >= globalCompared * 64 &&
      globalMatched > (best?.matched ?? 0)
    ) {
      best = { period: k, bottom: base, top: base + height - 1, matched: globalMatched, compared: globalCompared };
    }
  }
  return best;
}

function inspect(p: Projection, height: number, base: number, origin: number): Elevation {
  let visible = 0,
    plane = 0,
    planeCells = 0;
  const tally = new Map<number, number>();
  for (let i = 0; i < p.material.length; i++) {
    if (!p.material[i]) continue;
    const depth = p.depth[i] ?? 0;
    const n = (tally.get(depth) ?? 0) + 1;
    tally.set(depth, n);
    if (n > planeCells || (n === planeCells && depth > plane)) {
      plane = depth;
      planeCells = n;
    }
    visible++;
  }
  const vertical = repeatedBand(p, height, base);
  const cross = project(p.view, height, p.width);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < p.width; x++) {
      const i = y * p.width + x,
        j = x * height + y;
      cross.material[j] = p.material[i] ?? 0;
      cross.depth[j] = p.depth[i] ?? 0;
    }
  const horizontal = repeatedBand(cross, p.width, origin, true);
  const repetition =
    horizontal && (!vertical || horizontal.matched > vertical.matched)
      ? { ...horizontal, horizontal: true as const }
      : vertical;
  const negative = p.view === 'north' || p.view === 'west';
  return {
    view: p.view,
    visible,
    plane: negative && plane !== 0 ? -plane : plane,
    planeCells,
    ...(repetition ? { repetition } : {}),
  };
}

export function measureElevations(grid: Grid): Elevation[] {
  const bounds = grid.bounds();
  if (!bounds || grid.size > 500_000) return [];
  const [x0, base, z0] = bounds.min;
  const width = bounds.max[0] - x0 + 1,
    height = bounds.max[1] - base + 1,
    depth = bounds.max[2] - z0 + 1;
  if ((width + depth) * height > 300_000) return [];
  const s = project('south', width, height),
    n = project('north', width, height);
  const e = project('east', depth, height),
    w = project('west', depth, height);
  const palette = new Map<string, number>();
  for (const { x, y, z, state } of grid.cells()) {
    if (state.name === 'water' || state.name === 'lava') continue;
    let id = palette.get(state.canonical);
    if (id === undefined) {
      id = palette.size + 1;
      palette.set(state.canonical, id);
    }
    paint(s, x - x0, y - base, z, id);
    paint(n, x - x0, y - base, -z, id);
    paint(e, z - z0, y - base, x, id);
    paint(w, z - z0, y - base, -x, id);
  }
  return [s, n, e, w].map((p) => inspect(p, height, base, p === s || p === n ? x0 : z0)).filter((p) => p.visible >= 16);
}

/** 优先复查重复范围大的可见面，其次看集中在同一深度的正投影。 */
export function elevationToReview(sides: readonly Elevation[]): Elevation | undefined {
  const priority = (p: Elevation) => (p.repetition?.matched ?? 0) + p.planeCells * (p.planeCells / p.visible);
  return sides.reduce<Elevation | undefined>(
    (best, p) => (!best || priority(p) > priority(best) ? p : best),
    undefined,
  );
}

/** 精修对照只裁剪渲染范围。原档不变，两稿共用一个半开盒和正交相机。 */
import { createHash } from 'node:crypto';
import { readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { loadRegistry } from '@pg/blocks/load';
import { readArchive } from '@pg/core/archive';
import { formatState } from '@pg/core/block-state';
import { XZ_MAX, XZ_MIN, Y_MAX } from '@pg/core/coord';
import type { Grid } from '@pg/core/grid';
import { createRenderer, type RenderRequest, type ViewFocus, type ViewName } from '@pg/render/render';

type Point = [number, number, number];
type Axis = 0 | 1 | 2;
interface Cluster {
  count: number;
  min: Point;
  max: Point;
}
interface Shot {
  view: ViewName;
  focus: ViewFocus;
  front: number;
  visible: number;
  depthOnly: number;
}
const axes = [0, 1, 2] as const;
const directions: readonly [ViewName, Axis, 1 | -1][] = [
  ['south', 2, 1],
  ['north', 2, -1],
  ['east', 0, 1],
  ['west', 0, -1],
  ['top', 1, 1],
];

/** 用错开半窗的 6³ 窗口计数，避免网格分界线把相邻变化拆开。只比较最终状态，不看施工顺序。 */
function densest(before: Grid, after: Grid) {
  const windows = new Map<string, Cluster>();
  let changedCells = 0;
  function add(p: Point): void {
    if (p[1] < 0) return;
    changedCells++;
    const [x, y, z] = p.map((n) => Math.floor(n / 3)) as Point;
    for (const i of [x - 1, x])
      for (const j of [y - 1, y])
        for (const k of [z - 1, z]) {
          const key = [i, j, k].join(',');
          const cluster = windows.get(key);
          if (!cluster) windows.set(key, { count: 1, min: [...p], max: [...p] });
          else {
            cluster.count++;
            for (const a of axes) {
              cluster.min[a] = Math.min(cluster.min[a], p[a]);
              cluster.max[a] = Math.max(cluster.max[a], p[a]);
            }
          }
        }
  }
  for (const { x, y, z, state } of before.cells()) {
    const other = after.get(x, y, z);
    if (!other || formatState(other.state) !== formatState(state)) add([x, y, z]);
  }
  for (const { x, y, z } of after.cells()) if (!before.get(x, y, z)) add([x, y, z]);
  let best: Cluster | undefined;
  for (const group of windows.values()) if (!best || group.count > best.count) best = group;
  return { changedCells, best };
}

/** 从相机沿每条正交射线找最前方的实格。用作选角估计，透材和局部模型以最终渲染为准。 */
function surface(grid: Grid, p: Point, focus: ViewFocus, axis: Axis, sign: number): string | null {
  p[axis] = sign > 0 ? focus.max[axis] - 1 : focus.min[axis];
  for (; p[axis] >= focus.min[axis] && p[axis] < focus.max[axis]; p[axis] -= sign) {
    const cell = grid.get(...p);
    if (cell) return formatState(cell.state);
  }
  return null;
}

export function planFocus(
  before: Grid,
  after: Grid,
): { changedCells: number; cluster: Cluster; shots: readonly Shot[] } | null {
  if (!before.size || !after.size) return null;
  const { changedCells, best } = densest(before, after);
  if (!best) return null;
  const candidates: Shot[] = [];
  for (const [view, axis, sign] of directions) {
    const u = axis === 0 ? 2 : 0;
    const v = axis === 1 ? 2 : 1;
    // 逐层剖去近侧遮挡。可见变化相同时保留更多上下文，远离变化的格不参与选角。
    for (let front = 3; front >= 0; front--) {
      const min: Point = [...best.min];
      const max: Point = [...best.max];
      for (const a of axes) {
        const margin = a === 1 ? 2 : 3;
        min[a] = Math.max(a === 1 ? 0 : XZ_MIN, min[a] - (a === axis && sign === -1 ? front : margin));
        max[a] = Math.min(a === 1 ? Y_MAX + 1 : XZ_MAX + 1, max[a] + 1 + (a === axis && sign === 1 ? front : margin));
      }
      const focus = { min, max };
      const p: Point = [...best.min];
      let visible = 0,
        depthOnly = 0;
      for (p[u] = best.min[u]; p[u] <= best.max[u]; p[u]++)
        for (p[v] = best.min[v]; p[v] <= best.max[v]; p[v]++) {
          const first = surface(before, p, focus, axis, sign);
          const depth = p[axis];
          const second = surface(after, p, focus, axis, sign);
          if (first !== second) visible++;
          else if (depth !== p[axis]) depthOnly++;
        }
      if (visible + depthOnly > 0) candidates.push({ view, focus, front, visible, depthOnly });
    }
  }
  candidates.sort((a, b) => b.visible - a.visible || b.depthOnly - a.depthOnly || b.front - a.front);
  // 同一方向只取最佳切面。若状态变化在贴图里完全相同，再尝试另一面。
  const shots = candidates.filter((shot, i) => candidates.findIndex((s) => s.view === shot.view) === i);
  return shots.length ? { changedCells, cluster: best, shots } : null;
}

function sha(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** 不可用时由上层保留原有全景评审，不把单侧图或错位图发给评委。 */
export async function focusPair(
  before: Uint8Array,
  after: Uint8Array,
  out: string,
): Promise<readonly [Uint8Array, Uint8Array] | null> {
  try {
    if (readdirSync(out).length) return null;
    const registry = loadRegistry();
    const plan = planFocus(readArchive(registry.table, before).grid, readArchive(registry.table, after).grid);
    if (!plan) return null;
    const renderer = createRenderer(registry);
    try {
      for (const shot of plan.shots) {
        const request: RenderRequest = { views: [shot.view], width: 768, height: 576, focus: shot.focus };
        const a = await renderer.render(before, request);
        if (a.kind === 'empty') continue;
        if (a.kind !== 'ok') return null;
        const b = await renderer.render(after, request);
        if (b.kind === 'empty') continue;
        if (b.kind !== 'ok') return null;
        const left = a.images[0],
          right = b.images[0];
        if (
          !left ||
          !right ||
          left.view !== shot.view ||
          right.view !== shot.view ||
          JSON.stringify(left.camera) !== JSON.stringify(right.camera) ||
          left.pixelsPerCell !== right.pixelsPerCell
        )
          return null;
        if (sha(left.png) === sha(right.png)) continue;
        const metadata = {
          request,
          view: shot.view,
          camera: left.camera,
          pixelsPerCell: left.pixelsPerCell,
          changedCells: plan.changedCells,
          clusterInclusive: plan.cluster,
          visibleRays: shot.visible,
          depthOnlyRays: shot.depthOnly,
          before: { archiveSha256: sha(before), pngSha256: sha(left.png) },
          after: { archiveSha256: sha(after), pngSha256: sha(right.png) },
          renderer: a.version,
        };
        const save = (name: string, data: Uint8Array | string): void => {
          writeFileSync(join(out, name), data, { flag: 'wx', mode: 0o600 });
        };
        save('before.png', left.png);
        save('after.png', right.png);
        save('focus.json', JSON.stringify(metadata, null, 2) + '\n');
        return [left.png, right.png];
      }
    } finally {
      await renderer.close();
    }
  } catch {
    return null;
  }
  return null;
}

/** 针对双向导览上的原版菜单抽测风险，给出可复查的操作脚点。只读诊断，不改稿或路线。 */
import { chestClear } from '@pg/analysis/placement';
import { measureRoute } from '@pg/analysis/reach';
import type { BlockRegistry } from '@pg/blocks/registry';
import { XZ_MAX, XZ_MIN, Y_MAX } from '@pg/core/coord';
import type { Grid } from '@pg/core/grid';

import { candidates, indexStations, MENU_KINDS, obstruction, type Pair, type Station } from './route-access.ts';

const vec = ([x, y, z]: Station) => ({ x, y, z });
const label = (p: Station) => '[' + p.join(',') + ']';
const inside = (x: number, z: number) => x >= XZ_MIN && x <= XZ_MAX && z >= XZ_MIN && z <= XZ_MAX;
const axes = [
  [1, 0],
  [0, 1],
  [-1, 0],
  [0, -1],
] as const;
const heights = [0.98, 0.9, 0.75, 0.5, 0.25];

interface Group {
  kind: string;
  pairs: Pair[];
  sample: Station[];
  lid?: Station;
}

function blockedLid(grid: Grid, target: Station): Station | undefined {
  const [x, y, z] = target;
  if (y >= Y_MAX) return;
  if (chestClear(grid, grid.get(x, y + 1, z)?.state) === false) return [x, y + 1, z];
  const state = grid.get(x, y, z)?.state;
  const side = state?.props['type'];
  if (!state || (side !== 'left' && side !== 'right')) return;
  // 面向正北时 left 的另一半在东边。只核对互为左右、同向同种的一对。
  const facing = state.props['facing'] ?? 'north';
  const clockwise = axes[['north', 'east', 'south', 'west'].indexOf(facing)];
  if (!clockwise) return;
  const sign = side === 'left' ? 1 : -1,
    tx = x + sign * clockwise[0],
    tz = z + sign * clockwise[1];
  if (!inside(tx, tz)) return;
  const other = grid.get(tx, y, tz)?.state;
  if (
    other?.name !== state.name ||
    other.props['type'] !== (side === 'left' ? 'right' : 'left') ||
    (other.props['facing'] ?? 'north') !== facing
  )
    return;
  if (chestClear(grid, grid.get(tx, y + 1, tz)?.state) === false) return [tx, y + 1, tz];
  return undefined;
}

function reason(grid: Grid, registry: BlockRegistry, pair: Pair, inspectOutline: boolean) {
  let first: string | undefined;
  for (const h of heights) {
    const why = obstruction(grid, registry, pair, h, true, inspectOutline);
    if (!why) return;
    first ??= why;
  }
  return first;
}

interface Issue {
  group: Group;
  text: string;
}
interface Alternative {
  issue: Issue;
  at: Station;
  target: Station;
  rank: number;
}

// 只建议靠近使用面、脚头两格均为空的操作位。不把陈设、隐含地面或隔墙误作可达证明。
// 限每类至多四个目标、四个备选脚点，全部候选共用一次严格寻路预算。
function choices(grid: Grid, registry: BlockRegistry, issue: Issue, inspectOutline: boolean): Alternative[] {
  const { sample, pairs } = issue.group;
  const targets = new Map<string, Station>();
  for (const t of [...pairs.map((p) => p.target), ...sample]) {
    if (targets.size === 4) break;
    if (issue.group.kind.endsWith('chest') && blockedLid(grid, t)) continue;
    targets.set(label(t), t);
  }
  const options: Alternative[] = [];
  for (const target of targets.values()) {
    const [x, y, z] = target;
    for (const delta of [0, -1, 1, -2])
      for (const [dx, dz] of axes)
        for (let d = 1; d <= 3; d++) {
          const a = x + dx * d,
            b = y + delta,
            c = z + dz * d;
          if (!inside(a, c) || b < 1 || b >= Y_MAX || grid.get(a, b, c) || grid.get(a, b + 1, c)) continue;
          const floor = grid.get(a, b - 1, c)?.state;
          if (!floor || MENU_KINDS.has(floor.name)) continue;
          const shape = registry.info(floor).shape;
          if (shape !== 'cube' && shape !== 'slab' && shape !== 'stairs' && shape !== 'glass') continue;
          const station: Station = [a, b, c];
          const distance = d * d + (-delta - 1.12) ** 2;
          if (distance >= (pairs[63]?.distance ?? Infinity)) continue;
          if (reason(grid, registry, { station, target, distance }, inspectOutline)) continue;
          options.push({ issue, at: station, target, rank: distance });
        }
  }
  return options.sort((a, b) => a.rank - b.rank).slice(0, 4);
}

function suggestions(grid: Grid, registry: BlockRegistry, start: Station, issues: Issue[], inspectOutline: boolean) {
  const result = new Map<Issue, Alternative>();
  const trials = issues.flatMap((issue) => choices(grid, registry, issue, inspectOutline));
  if (!trials.length) return result;
  const origin = vec(start);
  const points = [origin, ...trials.flatMap((trial) => [vec(trial.at), origin])];
  const legs = measureRoute(grid, registry, points, { builtOnly: true, clearPassage: inspectOutline ? 'v7' : 'v6' });
  for (const [i, trial] of trials.entries()) {
    if (legs[2 * i]?.kind === 'walk' && legs[2 * i + 1]?.kind === 'walk' && !result.has(trial.issue))
      result.set(trial.issue, trial);
  }
  return result;
}

/** 每类沿用最近 64 对、五个瞄准高度。距离预筛、遮挡估计和菜单打开分开表述。 */
export function accessReview(
  grid: Grid,
  registry: BlockRegistry,
  stations: readonly Station[],
  inspectOutline = false,
): string | undefined {
  const origin = stations[0];
  if (!origin) return;
  const groups = new Map<string, Group>();
  const buckets = indexStations([...new Map(stations.map((p) => [label(p), p])).values()]);
  for (const { x, y, z, state } of grid.cells()) {
    const kind = state.name;
    if (!MENU_KINDS.has(kind)) continue;
    const group: Group = groups.get(kind) ?? { kind, pairs: [], sample: [] };
    groups.set(kind, group);
    const target: Station = [x, y, z];
    candidates(buckets, target, group.pairs);
    if (group.sample.length >= 4) continue;
    const lid = kind.endsWith('chest') ? blockedLid(grid, target) : undefined;
    if (lid) group.lid ??= lid;
    else group.sample.push(target);
  }
  const issues: Issue[] = [];
  for (const group of groups.values()) {
    const { kind, pairs, sample } = group;
    let first: string | undefined;
    const clear = pairs.some((pair) => {
      const lid = kind.endsWith('chest') ? blockedLid(grid, pair.target) : undefined;
      const why = lid ? '箱盖受阻' + label(lid) : reason(grid, registry, pair, inspectOutline);
      if (!why) return true;
      first ??= label(pair.target) + ' 从' + label(pair.station) + why;
      return false;
    });
    if (clear) continue;
    const at = sample[0];
    let text = first ?? (at ? label(at) : '') + ' 所有同类均超出6格预筛';
    if (!at && group.lid) text = '箱盖受阻' + label(group.lid) + '，清空上方，双箱两侧都要检查';
    issues.push({ group, text: kind + text });
  }
  if (!issues.length) return;
  const repairs = suggestions(grid, registry, origin, issues, inspectOutline);
  const lines = issues.map((issue) => {
    const candidate = repairs.get(issue);
    if (candidate) return issue.text + '。试加必经脚点' + label(candidate.at) + ' 对准' + label(candidate.target);
    return issue.text + (issue.group.sample.length ? '。改到游线旁，留出近距离无遮挡操作位' : '');
  });
  return (
    '设施复查 ' +
    lines.join('。') +
    '。保留用途和原起终点，优先把操作位纳入 route 再测。建议脚点已从起点按实体支承往返寻路，视线为近似，未验证菜单。'
  );
}

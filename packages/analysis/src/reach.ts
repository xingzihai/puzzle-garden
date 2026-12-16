/**
 * 可达测量（docs/GEOMETRY-RENDERING.md §5）：按 MC 1.20.1 的近似行走规则，从场地外能走到哪些站立点。
 *
 * 负责：站立点、可达集合、最高可达高度、指定目标能否到达、"差一步"的阻挡原因与挡路方块。
 * 不负责：楼梯朝向、梯子与藤蔓、动态碰撞。仅严格动线按半砖表面校正高差。
 */

import type { BlockRegistry, Shape } from '@pg/blocks/registry';
import { XZ_MIN, XZ_MAX, Y_MAX } from '@pg/core/coord';
import type { Grid } from '@pg/core/grid';

import { MAX_SAMPLES, packer, samplesOf } from './sample.ts';
import type { Cell, Sample } from './sample.ts';

/** 下落不超过这么多格（MC 摔落 3 格以内不掉血）。 */
export const MAX_DROP = 3;

type Kind = 'pass' | 'tall' | 'solid' | 'decoration';
type Passage = boolean | 'v2' | 'v3' | 'v4' | 'v6' | 'v7';

/** 小摆件实际具有碰撞箱，保守地避开整格，既不穿过，也不把它们当通行楼板。 */
function occupiesPassage(name: string): boolean {
  return (
    name === 'flower_pot' ||
    name.startsWith('potted_') ||
    name === 'lantern' ||
    name === 'soul_lantern' ||
    name === 'candle' ||
    name.endsWith('_candle') ||
    name === 'candle_cake' ||
    name.endsWith('_candle_cake')
  );
}

// 原版 1.20.1 碰撞箱与外观分类不一致的情况。只在现行动线使用，旧回执仍按原规则重放。
// 坩埚和堆肥桶的边高 1，中心底仅高 4/16、2/16。不能穿过边壁，也不能按整格顶面落脚。
const NO_FOOTING = new Set([
  'cauldron',
  'composter',
  'hopper',
  'campfire',
  'soul_campfire',
  'end_rod',
  'lightning_rod',
  'chain',
  'bell',
  'brewing_stand',
  'lectern',
  'grindstone',
  'stonecutter',
  'amethyst_cluster',
  'pointed_dripstone',
  'cake',
]);

function collisionOverride(name: string): Kind | undefined {
  // 墙悬挂式告示牌另有横梁，不能从普通挂牌的空碰撞箱推断其净空。
  if (name.endsWith('_wall_hanging_sign')) return 'decoration';
  if (name.endsWith('_sign') || name.endsWith('_banner')) return 'pass';
  if (name === 'moss_block' || name === 'azalea' || name === 'flowering_azalea') return 'solid';
  if (NO_FOOTING.has(name) || name.endsWith('_cauldron')) return 'decoration';
  return undefined;
}

const PASS_SHAPES: ReadonlySet<Shape> = new Set([
  'plant',
  'carpet',
  'button',
  'pressure_plate',
  'sheet',
  'door',
  'fluid',
]);
const TALL_SHAPES: ReadonlySet<Shape> = new Set(['fence', 'fence_gate', 'wall']);
/** 脚下是这些形态时，上一格不用跳。 */
const STEP_SHAPES: ReadonlySet<Shape> = new Set(['stairs', 'slab']);

export type BlockerReason = 'too-high' | 'no-headroom' | 'too-far-down' | 'door-panel';

export interface Blocker {
  readonly from: Cell;
  readonly to: Cell;
  readonly reason: BlockerReason;
  /** 挡路的方块（no-headroom 时有）。 */
  readonly block?: Sample;
}

export interface ReachReport {
  readonly standable: number;
  readonly reached: number;
  /** 没有任何可达站立点时为 undefined。 */
  readonly maxReachedY: number | undefined;
  readonly maxStandableY: number | undefined;
  readonly targets: readonly { readonly cell: Cell; readonly reached: boolean }[];
  /** 按目标高度降序，最多 MAX_SAMPLES 个。 */
  readonly blockers: readonly Blocker[];
}

export interface ReachOptions {
  readonly targets?: readonly Cell[];
}

const DIRS: readonly (readonly [number, number])[] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

/** null 可站立。数字代表实际挡路方块的 y，可能低于站立点（栅栏等高障碍）。 */
type StandingFailure = number | 'below-ground' | 'missing-support' | null;

interface WalkModel {
  readonly pk: ReturnType<typeof packer>;
  readonly step: ReadonlySet<number>;
  /** v6 跨格时还要检查低侧上方净空。保留旧规则，不让新路径改变旧运行的回执。 */
  /** v7 开启的门板占据哪一侧边界。只有跨越该边时才会碰撞。 */
  readonly panels?: ReadonlyMap<number, readonly [number, number]>;
  readonly upperSlabs?: ReadonlySet<number>;
  readonly surface: (cell: Cell) => number;
  readonly blocks: (x: number, y: number, z: number) => boolean;
  readonly standable: (x: number, y: number, z: number) => boolean;
  readonly failure: (x: number, y: number, z: number) => StandingFailure;
}

/** 按 §5.1 给每个实体格分类，得到"挡不挡人""能不能站"。measureReach 与 standableTester 共用这一份规则。 */
function walkModel(
  grid: Grid,
  registry: BlockRegistry,
  implicitGround = true,
  clearPassage: Passage = false,
): WalkModel {
  // 外扩 3 格：包围盒外一圈的站立点、它们头顶两格与邻列都在打包范围内。
  const pk = packer(grid.bounds(), 3);
  const kind = new Map<number, Kind>();
  const step = new Set<number>();
  const lowerSlabs = new Set<number>();
  const panels = clearPassage === 'v7' ? new Map<number, readonly [number, number]>() : undefined;
  const upperSlabs = clearPassage === 'v6' || clearPassage === 'v7' ? new Set<number>() : undefined;
  const avoidPickles = clearPassage === true || upperSlabs !== undefined;
  const correctedShapes = avoidPickles || clearPassage === 'v4';
  for (const c of grid.cells()) {
    const info = registry.info(c.state);
    const k = pk.key(c.x, c.y, c.z);
    // 游戏实走会打开可手动操作的木门。铁门没有可验证的开启方式时不把整格当过道。
    if (panels && c.state.name.endsWith('_door')) {
      if (c.state.name === 'iron_door' && c.state.props['open'] !== 'true') {
        kind.set(k, 'decoration');
        continue;
      }
      const facing = c.state.props['facing'] ?? 'north';
      const sign = c.state.props['hinge'] === 'right' ? 1 : -1;
      panels.set(
        k,
        facing === 'south' ? [-sign, 0] : facing === 'north' ? [sign, 0] : facing === 'east' ? [0, sign] : [0, -sign],
      );
    }
    const override = correctedShapes ? collisionOverride(c.state.name) : undefined;
    if (override !== undefined) {
      kind.set(k, override);
      continue;
    }
    // 原版 sea_pickle 虽按植物渲染，玩家脚面会被抬高，不能按平地穿行或支承。
    if ((clearPassage && occupiesPassage(c.state.name)) || (avoidPickles && c.state.name === 'sea_pickle')) {
      kind.set(k, 'decoration');
      continue;
    }
    const passLight = info.shape === 'light' && info.transparent;
    kind.set(k, PASS_SHAPES.has(info.shape) || passLight ? 'pass' : TALL_SHAPES.has(info.shape) ? 'tall' : 'solid');
    if ((correctedShapes || clearPassage === 'v3') && info.shape === 'slab') {
      // 省略 type 时原版默认 bottom。上半砖与双层砖都在整格顶面落脚。
      if ((c.state.props['type'] ?? 'bottom') === 'bottom') lowerSlabs.add(k);
      if (c.state.props['type'] === 'top') upperSlabs?.add(k);
    } else if (STEP_SHAPES.has(info.shape)) step.add(k);
  }
  const at = (x: number, y: number, z: number): Kind | undefined =>
    pk.inside(x, y, z) ? kind.get(pk.key(x, y, z)) : undefined;
  /** 这一格挡人：本身不可穿过，或者正下方是高障碍（高 1.5，占住上一格）。 */
  const blockerY = (x: number, y: number, z: number): number | null => {
    const k = at(x, y, z);
    if (k !== undefined && k !== 'pass') return y;
    return at(x, y - 1, z) === 'tall' ? y - 1 : null;
  };
  const blocks = (x: number, y: number, z: number): boolean => blockerY(x, y, z) !== null;
  const floor = (x: number, y: number, z: number): boolean => {
    const below = at(x, y - 1, z);
    // 隐含地面只填空列，不能覆盖 y=0 已存在的非支承方块。
    return below === 'solid' || (implicitGround && y === 1 && (below === undefined || !correctedShapes));
  };
  const failure = (x: number, y: number, z: number): StandingFailure => {
    if (y < 1) return 'below-ground';
    return blockerY(x, y, z) ?? blockerY(x, y + 1, z) ?? (floor(x, y, z) ? null : 'missing-support');
  };
  const standable = (x: number, y: number, z: number): boolean => failure(x, y, z) === null;
  // 路点沿用整数脚部格。移动限制与落差统计取支承面的真实高度。
  const surface = ({ x, y, z }: Cell): number => (lowerSlabs.has(pk.key(x, y - 1, z)) ? y - 0.5 : y);
  return {
    pk,
    step,
    surface,
    blocks,
    standable,
    failure,
    ...(panels?.size ? { panels } : {}),
    ...(upperSlabs ? { upperSlabs } : {}),
  };
}

/** 与 standableTester 共享判定，额外区分脚下缺支承、标高过低和挡路的实际方块。 */
export function standingFailureTester(grid: Grid, registry: BlockRegistry): (cell: Cell) => StandingFailure {
  const { failure } = walkModel(grid, registry);
  return (c) => failure(c.x, c.y, c.z);
}

/** 判断任意格是不是站立点（§5.1 的同一规则），供可达目标推导使用。 */
export function standableTester(grid: Grid, registry: BlockRegistry): (cell: Cell) => boolean {
  const { standable } = walkModel(grid, registry);
  return (c) => standable(c.x, c.y, c.z);
}

function walkStep({ pk, step, upperSlabs, surface, blocks, panels }: WalkModel) {
  function panel(from: Cell, to: Cell): Cell | undefined {
    if (!panels) return;
    for (let y = from.y; y <= from.y + 1; y++) {
      const side = panels.get(pk.key(from.x, y, from.z));
      if (side && from.x + side[0] === to.x && from.z + side[1] === to.z) return { ...from, y };
    }
    return;
  }
  /** 从 a 能否一步走到水平相邻的站立点 b；不能时给出原因。 */
  const move = (a: Cell, b: Cell): { ok: true } | { ok: false; reason: BlockerReason; block?: Cell } => {
    if (panels) {
      const block = panel(a, b) ?? panel(b, a);
      if (block) return { ok: false, reason: 'door-panel', block };
    }
    const dy = b.y - a.y;
    if (dy === 0) return { ok: true };
    const rise = surface(b) - surface(a);
    if (rise > 1) return { ok: false, reason: 'too-high' };
    if (rise < -MAX_DROP) return { ok: false, reason: 'too-far-down' };
    if (dy === 1) {
      // 站在两格净高的低侧时，0.6 格宽的玩家还没离开低侧就要抬脚。
      // 楼梯、半级台阶也需要容下 1.8 格的身体。半格落脚面可从上半砖下通过。
      if (upperSlabs) {
        if (surface(b) < b.y && upperSlabs.has(pk.key(a.x, a.y + 2, a.z))) return { ok: true };
      } else if (rise <= 0.5 || step.has(pk.key(b.x, b.y - 1, b.z))) return { ok: true };
      return blocks(a.x, a.y + 2, a.z)
        ? { ok: false, reason: 'no-headroom', block: { x: a.x, y: a.y + 2, z: a.z } }
        : { ok: true };
    }
    // 下落时要先走到目标上方，那一列在起点头顶以下都不能挡人。
    for (let y = b.y + 1; y <= a.y + 1; y += 1) {
      if (upperSlabs && y === a.y + 1 && surface(a) < a.y && upperSlabs.has(pk.key(b.x, y, b.z))) continue;
      if (blocks(b.x, y, b.z)) return { ok: false, reason: 'no-headroom', block: { x: b.x, y, z: b.z } };
    }
    return { ok: true };
  };

  return move;
}

export type RouteLeg =
  | { readonly kind: 'walk'; readonly steps: number; readonly drops: number }
  | {
      readonly kind: 'invalid';
      readonly at: Cell;
      readonly nearbyY: readonly number[];
      readonly reason: Exclude<StandingFailure, null> | 'outside';
    }
  | { readonly kind: 'limit' | 'unreachable'; readonly closest: Cell };

export type RouteDiagnosis =
  | {
      readonly kind: 'candidate';
      readonly requested: Cell;
      readonly at: Cell;
      readonly path: readonly Cell[];
      readonly unconfirmedNext?: Cell;
    }
  | {
      readonly kind: 'break';
      readonly from: Cell;
      readonly to: Cell;
      readonly reason: BlockerReason | 'missing-support' | 'obstruction';
      readonly surfaceDelta?: number;
      readonly block?: Cell;
    };

interface Visit {
  readonly at: Cell;
  readonly steps: number;
  readonly previous?: Visit;
}

function trace(end: Visit): Cell[] {
  const path: Cell[] = [];
  for (let v: Visit | undefined = end; v !== undefined; v = v.previous) {
    const { x, y, z } = v.at;
    path.push({ x, y, z });
  }
  return path.reverse();
}

function distance(a: Cell, b: Cell): number {
  return Math.abs(a.x - b.x) + Math.abs(a.y - b.y) + Math.abs(a.z - b.z);
}

/** 诊断搜索与证明搜索共享移动判定。反查前驱时仍按前驱 → 当前点判断，不把单向落差当成双向。 */
function routeSearch(model: WalkModel, inside: (c: Cell) => boolean) {
  const { pk, standable } = model;
  const move = walkStep(model);
  const id = (c: Cell): number => pk.key(c.x, c.y, c.z);
  const valid = (c: Cell): boolean => inside(c) && standable(c.x, c.y, c.z);
  function* neighbours(
    current: Cell,
    seen: { has(key: number): boolean },
    reverse = false,
    test = move,
  ): Generator<Cell> {
    for (const [dx, dz] of DIRS) {
      for (let dy = 1; dy >= -MAX_DROP; dy--) {
        const next = { x: current.x + dx, y: current.y + (reverse ? -dy : dy), z: current.z + dz };
        if (!inside(next) || seen.has(id(next)) || !standable(next.x, next.y, next.z)) continue;
        if ((reverse ? test(next, current) : test(current, next)).ok) yield next;
      }
    }
  }

  /** 每次诊断搜索最多探查 16000 个站位，不消耗、更不增加正式证明的搜索额度。 */
  function explore(
    seeds: readonly Cell[],
    reverse: boolean,
    candidates: readonly Cell[],
    test = move,
  ): Map<number, Visit> {
    const found = new Map<number, Visit>();
    const pending = new Set(candidates.map(id));
    for (const seed of seeds) found.set(id(seed), { at: seed, steps: 0 });
    for (const current of found.values()) {
      if (pending.delete(id(current.at)) && !pending.size) break;
      for (const next of neighbours(current.at, found, reverse, test)) {
        found.set(id(next), { at: next, steps: current.steps + 1, previous: current });
        if (found.size >= 16_000) return found;
      }
    }
    return found;
  }

  /** 只尝试离原路点最多四格的站位；优先同一路线上改动少、绕行短的候选。 */
  function nearby(point: Cell): Cell[] {
    const cells: Cell[] = [];
    for (let x = point.x - 3; x <= point.x + 3; x++)
      for (let z = point.z - 3; z <= point.z + 3; z++)
        for (let y = point.y - 4; y <= point.y + 4; y++) {
          const c = { x, y, z };
          if (distance(c, point) <= 4 && valid(c)) cells.push(c);
        }
    return cells.sort((a, b) => distance(a, point) - distance(b, point));
  }

  function diagnose(points: readonly Cell[], index: number): RouteDiagnosis | undefined {
    const start = points[index];
    const goal = points[index + 1];
    if (!start || !goal) return;
    const from = valid(start) ? start : undefined;
    const to = points.slice(index + 1).find(valid);
    // 一条窄梯可能多次撞头，致使两端的可达区根本不相邻。只在诊断时
    // 沿旧净空重放，优先报告该路径首个卡头点。旧路径绝不进入成功回执。
    const { upperSlabs, ...legacy } = model;
    if (upperSlabs && from && to === goal) {
      const reached = explore([from], false, [to], walkStep(legacy)).get(id(to));
      if (reached) {
        const path = trace(reached);
        for (let i = 1; i < path.length; i++) {
          const a = path[i - 1],
            b = path[i];
          if (!a || !b) continue;
          const clash = move(a, b);
          if (!clash.ok && clash.reason === 'no-headroom' && clash.block) {
            const surfaceDelta = model.surface(b) - model.surface(a);
            return {
              kind: 'break',
              from: a,
              to: b,
              reason: clash.reason,
              block: clash.block,
              ...(surfaceDelta !== b.y - a.y ? { surfaceDelta } : {}),
            };
          }
        }
      }
    }
    const requested = from ? goal : start;
    const candidates = valid(requested) ? [] : nearby(requested);
    // 两端都无合法路点时，仅尝试从终点附近最近的可站格反查，仍须走出至少一步。
    const target = to ?? (from ? undefined : nearby(goal)[0]);
    if (!candidates.length && (!from || !to)) return;
    const left = from ? explore([from], false, candidates) : undefined;
    const right = target ? explore([target], true, candidates) : undefined;
    if (candidates.length && (left || right)) {
      let best: RouteDiagnosis | undefined;
      let rank = Infinity;
      for (const c of candidates) {
        const a = left?.get(id(c));
        const b = right?.get(id(c));
        if ((left && !a) || (right && !b) || a?.steps === 0 || b?.steps === 0) continue;
        const steps = (a?.steps ?? 0) + (b?.steps ?? 0);
        const score = distance(c, requested) * 100 + Math.min(steps, 99);
        if (score >= rank) continue;
        const path = a ? trace(a) : [c];
        if (b) path.push(...trace(b).reverse().slice(1));
        best = { kind: 'candidate', requested, at: c, path };
        rank = score;
      }
      if (best) return best;
    }
    if (!left || !right || !to || !from) return;
    // 两端已有通路但原始中间点选错时，不虚构障碍。
    for (const k of left.keys()) if (right.has(k)) return;
    const gap = boundary(left, right, model);
    if (gap) return gap;
    // 两端相隔过远，无法把理由归到单个方块。保留已走通的短段，明确下一段尚未接通。
    for (const c of candidates) {
      const visit = left.get(id(c));
      if (visit && visit.steps > 0)
        return { kind: 'candidate', requested, at: c, path: trace(visit), unconfirmedNext: to };
    }
    return undefined;
  }
  return { neighbours, diagnose };
}

/** 在起点可达域与能走到目标的反向域之间找相邻两列，或只隔一列的缺口。 */
function boundary(
  left: ReadonlyMap<number, Visit>,
  right: ReadonlyMap<number, Visit>,
  model: WalkModel,
): RouteDiagnosis | undefined {
  const columns = new Map<string, Visit[]>();
  const key = (x: number, z: number): string => String(x) + ',' + String(z);
  for (const visit of right.values()) {
    const k = key(visit.at.x, visit.at.z);
    const list = columns.get(k) ?? [];
    list.push(visit);
    columns.set(k, list);
  }
  const move = walkStep(model);
  let best: RouteDiagnosis | undefined;
  let rank = Infinity;
  for (const { at: from, steps } of left.values()) {
    if (steps > rank) continue;
    for (const [dx, dz] of DIRS) {
      for (const width of [1, 2]) {
        const targets = columns.get(key(from.x + dx * width, from.z + dz * width));
        if (!targets) continue;
        for (const { at: to, steps: after } of targets) {
          const dy = to.y - from.y;
          // 同一建筑可能同时有相叠的楼板和楼梯。优先检查高差较小的接驳处，避免把整层楼高当缺级。
          const score = steps + after + width + Math.abs(dy) * 9;
          if (score >= rank) continue;
          if (width === 1) {
            const result = move(from, to);
            if (result.ok) continue;
            const surfaceDelta = model.surface(to) - model.surface(from);
            best = {
              kind: 'break',
              from,
              to,
              reason: result.reason,
              ...(surfaceDelta !== dy ? { surfaceDelta } : {}),
              ...(result.block ? { block: result.block } : {}),
            };
          } else {
            if (dy > 2 || dy < -2 * MAX_DROP) continue;
            const x = from.x + dx,
              z = from.z + dz,
              y = from.y + Math.round(dy / 2);
            const failure = model.failure(x, y, z);
            if (failure === null || failure === 'below-ground') continue;
            const missing = failure === 'missing-support';
            best = {
              kind: 'break',
              from,
              to,
              reason: missing ? 'missing-support' : 'obstruction',
              block: { x, y: missing ? y - 1 : failure, z },
            };
          }
          rank = score;
        }
      }
    }
  }
  return best;
}

/** 指定脚部坐标逐段核实。只从前一个路点出发，有向搜索，不允许用地面等其他入口替代。
 * 上限对整条路线生效，避免稀疏大跨度上的地面枚举。 */
export function measureRoute(
  grid: Grid,
  registry: BlockRegistry,
  points: readonly Cell[],
  options: {
    readonly builtOnly?: boolean;
    /** true 保留 v5。v2 避让摆件，v3 校正半砖，v4 校正标牌等形体，v5 另避让海泡菜，v6 查跨级低侧净空，v7 增加开门后的侧向碰撞。 */
    readonly clearPassage?: Passage;
    /** 仅成功段回调，路径含两端的脚部坐标，段号从 0 开始。 */
    readonly onPath?: (path: readonly Cell[], legIndex: number) => void;
    /** 首个失败段的独立诊断，不影响逐段回执与搜索额度。 */
    readonly onDiagnosis?: (diagnosis: RouteDiagnosis) => void;
  } = {},
): readonly RouteLeg[] {
  const model = walkModel(grid, registry, !options.builtOnly, options.clearPassage);
  const { pk, failure, standable } = model;
  const bounds = grid.bounds();
  const inside = ({ x, y, z }: Cell): boolean =>
    bounds !== undefined &&
    x >= bounds.min[0] - 1 &&
    x <= bounds.max[0] + 1 &&
    z >= bounds.min[2] - 1 &&
    z <= bounds.max[2] + 1 &&
    y >= 1 &&
    y <= bounds.max[1] + 1 &&
    pk.inside(x, y, z);
  const { neighbours, diagnose } = routeSearch(model, inside);
  let remaining = 120_000;
  const leg = (from: Cell, to: Cell, index: number): RouteLeg => {
    for (const at of [from, to]) {
      const reason = inside(at) ? failure(at.x, at.y, at.z) : 'outside';
      if (reason !== null) {
        const nearbyY: number[] = [];
        for (const offset of [1, -1, 2, -2, 3, -3, 4, -4]) {
          const y = at.y + offset;
          if (inside({ x: at.x, y, z: at.z }) && standable(at.x, y, at.z)) nearbyY.push(y);
        }
        return { kind: 'invalid', at, reason, nearbyY };
      }
    }
    let closest = from;
    const queue: (Visit & { drops: number })[] = [{ at: from, steps: 0, drops: 0 }];
    const seen = new Set([pk.key(from.x, from.y, from.z)]);
    for (const current of queue) {
      if (distance(current.at, to) === 0) {
        options.onPath?.(trace(current), index);
        return { kind: 'walk', steps: current.steps, drops: current.drops };
      }
      if (remaining-- <= 0) return { kind: 'limit', closest };
      if (distance(current.at, to) < distance(closest, to)) closest = current.at;
      for (const next of neighbours(current.at, seen)) {
        seen.add(pk.key(next.x, next.y, next.z));
        queue.push({
          at: next,
          steps: current.steps + 1,
          drops: current.drops + Number(model.surface(next) < model.surface(current.at) - 1),
          previous: current,
        });
      }
    }
    return { kind: 'unreachable', closest };
  };
  const legs: RouteLeg[] = [];
  let prev = points[0];
  for (const point of points.slice(1)) {
    if (prev !== undefined) legs.push(leg(prev, point, legs.length));
    prev = point;
  }
  if (options.onDiagnosis) {
    const index = legs.findIndex((item) => item.kind !== 'walk');
    if (index >= 0 && legs[index]?.kind !== 'limit') {
      const hint = diagnose(points, index);
      if (hint) options.onDiagnosis(hint);
    }
  }
  return legs;
}

export function measureReach(grid: Grid, registry: BlockRegistry, options: ReachOptions = {}): ReachReport {
  const model = walkModel(grid, registry);
  const { pk, standable } = model;
  const move = walkStep(model);

  const bounds = grid.bounds();
  const empty: ReachReport = {
    standable: 0,
    reached: 0,
    maxReachedY: undefined,
    maxStandableY: undefined,
    targets: (options.targets ?? []).map((cell) => ({ cell, reached: false })),
    blockers: [],
  };
  if (bounds === undefined) return empty;
  const [x0, , z0] = [bounds.min[0] - 1, 0, bounds.min[2] - 1];
  const [x1, y1, z1] = [bounds.max[0] + 1, bounds.max[1] + 1, bounds.max[2] + 1];
  const inside = (x: number, y: number, z: number): boolean =>
    x >= x0 && x <= x1 && z >= z0 && z <= z1 && y >= 1 && y <= y1;

  // 全部站立点：只可能在实体格正上方，或 y = 1。
  const stands = new Map<number, Cell>();
  const consider = (x: number, y: number, z: number): void => {
    if (inside(x, y, z) && standable(x, y, z)) stands.set(pk.key(x, y, z), { x, y, z });
  };
  for (let x = x0; x <= x1; x += 1) for (let z = z0; z <= z1; z += 1) consider(x, 1, z);
  for (const c of grid.cells()) consider(c.x, c.y + 1, c.z);

  /** 按列索引站立点，找邻格时不用逐个高度试。 */
  const byColumn = new Map<number, number[]>();
  for (const c of stands.values()) {
    const col = pk.key(c.x, 1, c.z);
    const ys = byColumn.get(col);
    if (ys === undefined) byColumn.set(col, [c.y]);
    else ys.push(c.y);
  }
  /**
   * 水平相邻列里、高度差在 [−∞, +2] 内的站立点。行走只用到 [−MAX_DROP, +1]；
   * +2 和更深的下落只用来报阻挡原因（太高、落差太大）。
   */
  const neighbours = (c: Cell): Cell[] => {
    const out: Cell[] = [];
    for (const [dx, dz] of DIRS) {
      for (const y of byColumn.get(pk.key(c.x + dx, 1, c.z + dz)) ?? []) {
        if (y - c.y <= 2) out.push({ x: c.x + dx, y, z: c.z + dz });
      }
    }
    return out;
  };

  const reached = new Set<number>();
  const queue: Cell[] = [];
  for (const [k, c] of stands) {
    if (c.y === 1 && (c.x === x0 || c.x === x1 || c.z === z0 || c.z === z1)) {
      reached.add(k);
      queue.push(c);
    }
  }
  for (let c = queue.pop(); c !== undefined; c = queue.pop()) {
    for (const n of neighbours(c)) {
      const k = pk.key(n.x, n.y, n.z);
      if (reached.has(k) || !move(c, n).ok) continue;
      reached.add(k);
      queue.push(n);
    }
  }

  const blockers: { from: Cell; to: Cell; reason: BlockerReason; block?: Cell }[] = [];
  const blocked = new Set<number>();
  for (const k of reached) {
    const c = stands.get(k);
    if (c === undefined) continue;
    for (const n of neighbours(c)) {
      const nk = pk.key(n.x, n.y, n.z);
      if (reached.has(nk) || blocked.has(nk)) continue;
      const m = move(c, n);
      if (m.ok) continue;
      blocked.add(nk);
      blockers.push({ from: c, to: n, reason: m.reason, ...(m.block === undefined ? {} : { block: m.block }) });
    }
  }
  blockers.sort((a, b) => b.to.y - a.to.y || a.to.z - b.to.z || a.to.x - b.to.x || a.from.y - b.from.y);

  let maxReachedY: number | undefined;
  let maxStandableY: number | undefined;
  for (const [k, c] of stands) {
    if (maxStandableY === undefined || c.y > maxStandableY) maxStandableY = c.y;
    if (reached.has(k) && (maxReachedY === undefined || c.y > maxReachedY)) maxReachedY = c.y;
  }
  return {
    standable: stands.size,
    reached: reached.size,
    maxReachedY,
    maxStandableY,
    targets: (options.targets ?? []).map((cell) => ({
      cell,
      reached: pk.inside(cell.x, cell.y, cell.z) && reached.has(pk.key(cell.x, cell.y, cell.z)),
    })),
    blockers: blockers.slice(0, MAX_SAMPLES).map((b) => {
      const sample = b.block === undefined ? undefined : samplesOf(grid, [b.block])[0];
      return { from: b.from, to: b.to, reason: b.reason, ...(sample === undefined ? {} : { block: sample }) };
    }),
  };
}

/** 正前方视线、偏移射线可能超出可存储范围，即使脚步本身合法。 */
function viewSample(grid: Grid, x: number, y: number, z: number): string | undefined {
  return x < XZ_MIN || x > XZ_MAX || z < XZ_MIN || z > XZ_MAX || y > Y_MAX ? undefined : grid.get(x, y, z)?.state.name;
}

/** 只从已经通过的真实路径选相机，不新增路点。先找正前方两格无遮挡的最早一步。
 * 整条首段受阻时，保留中央视线最长的第一处，回执记下偏移，不能冒充起点。 */
export function walkingView(
  grid: Grid,
  path: readonly Cell[],
): { at: [number, number, number]; next: [number, number, number]; offset: number; clear: number } | undefined {
  let best: ReturnType<typeof walkingView>;
  for (let i = 0; i < Math.min(path.length - 1, 64); i++) {
    const a = path[i],
      b = path[i + 1];
    if (!a || !b || a.y < 1 || b.y < 1) continue;
    const dx = b.x - a.x,
      dz = b.z - a.z;
    if (Math.abs(dx) + Math.abs(dz) !== 1 || b.y - a.y > 1 || a.y - b.y > MAX_DROP) continue;
    let clear = 0;
    while (clear < 3 && !viewSample(grid, a.x + dx * clear, a.y + 1, a.z + dz * clear)) clear++;
    if (!best || clear > best.clear) best = { at: [a.x, a.y, a.z], next: [b.x, b.y, b.z], offset: i, clear };
    if (clear === 3) break;
  }
  return best;
}

/** 与 run.start 的 routeView 一同记录。未标记的历史实体路线使用首段机位。 */
export const CURRENT_ROOM_VIEW = 'room-v2';
export type RouteView = 'entry' | 'room-v1' | 'room-v2' | 'room-v3' | 'room-v4' | 'room-v5' | 'room-v6' | 'room-v7';

// 近似 4:3 评审镜头的 72° 纵视角。预先枚举每条射线穿越的体素，避免跳过
// 镜头边缘的贴脸墙。薄块与透明块仍按整格保守估计，不能视作真实像素或碰撞。
function roomRays(eye: number, rows = 3, columns = 4) {
  const half = Math.tan(Math.PI / 5);
  const rays = [];
  for (let row = -rows; row <= rows; row++) {
    for (let column = -columns; column <= columns; column++) {
      const horizontal = (half * 4 * column) / (3 * (columns + 0.5));
      const vertical = (half * row) / (rows + 0.5);
      const steps = [];
      let along = 0,
        side = 0,
        up = 1;
      for (;;) {
        // 沿相机正向的深度。零斜率永远不会跨过对应的格面。
        const a = along + 0.5,
          b = (Math.abs(side) + 0.5) / Math.abs(horizontal),
          c = vertical === 0 ? Infinity : (up + Number(vertical > 0) - eye) / vertical;
        const depth = Math.min(a, b, c);
        // 正平视的九条射线向远墙延伸。高大空间的纵深不能误判为大片空白。
        if (depth > (row === 0 ? 40 : 14)) break;
        if (a === depth) along++;
        if (b === depth) side += Math.sign(horizontal);
        if (c === depth) up += Math.sign(vertical);
        steps.push({ along, side, up, depth });
      }
      const horizon = Math.abs(row) <= rows / 3;
      rays.push({
        steps,
        horizon,
        working: Math.abs(column) <= columns / 2 && row >= -rows * 0.8 && row <= rows / 4,
        central: Math.abs(column) <= columns / 2 && horizon,
      });
    }
  }
  return rays;
}

const standingRays = roomRays(1.6);
const lowerRays = roomRays(1.1);

// v4 对 25 × 19 个方向取最近的可见格。场景允许开放式操作区，屋顶只作偏好。
const fullView = roomRays(1.6, 9, 12);
const slabView = roomRays(1.1, 9, 12);
const activityBlock =
  /^(?:barrel|(?:trapped_|ender_)?chest|(?:crafting|cartography|smithing|enchanting|fletching)_table|(?:blast_)?furnace|smoker|lectern|loom|grindstone|stonecutter|brewing_stand|.+_bed|(?:chiseled_)?bookshelf|jukebox|(?:chipped_|damaged_)?anvil|(?:water_|powder_snow_|lava_)?cauldron|composter|(?:soul_)?campfire|bell|beehive|bee_nest|decorated_pot)$/u;

function activityFraming(
  sample: (along: number, side: number, up: number) => string | undefined,
  lower: boolean,
  roof: boolean,
): number {
  const areas = new Map<string, number>();
  // 同一机位的相邻射线会反复穿过近处同一格。最远 40 格，三轴均落在 [-40, 40]。
  const seen = new Map<number, string | undefined>();
  let near = 0,
    blank = 0,
    dominant = 0,
    mid = 0;
  for (const ray of lower ? slabView : fullView) {
    let hit = false;
    for (const { along, side, up, depth } of ray.steps) {
      const key = (along * 81 + side) * 81 + up;
      if (!seen.has(key)) seen.set(key, sample(along, side, up));
      const block = seen.get(key);
      if (!block) continue;
      hit = true;
      if (depth < 1.5) near += ray.central ? 3 : 1;
      else {
        const area = (areas.get(block) ?? 0) + 1;
        areas.set(block, area);
        dominant = Math.max(dominant, area);
        if (depth <= 8) mid++;
      }
      break;
    }
    if (!hit) blank += ray.central ? 2 : 1;
  }
  // 让两种能辨认的实物比成排同种设施、仅露一角的碎片更有价值。
  let activity = 0;
  for (const [name, area] of areas) {
    if (activityBlock.test(name)) activity += Math.min(32, area * 4);
  }
  const openness = Math.min(mid, 250) / 16 - near / 8 - blank / 12;
  const variety = Math.min(areas.size, 8) * 2 - Math.max(0, dominant - 205) / 6;
  return Math.min(96, activity) + openness + variety + (roof ? 12 : 0);
}

// v5 只奖励视线第一次命中的活动线索，玻璃、门栅和栏杆不透视计分。
// 射线按原版评审相机视场均匀取样。每条射线只贡献一次，避免给栅格小孔后的设施加分。
const screenBlock = /(?:^iron_bars$|^glass$|_glass$|_pane$|_fence(?:_gate)?$|_wall$|_door$|_trapdoor$|_sign$)/u;

function useFraming(
  sample: (along: number, side: number, up: number) => string | undefined,
  lower: boolean,
  roof: boolean,
  framing: 'room-v5' | 'room-v6' | 'room-v7',
): number {
  // v6 优先考虑画面中央至手边高度。画框边缘的物件不能弥补中央空域。
  let emptyCentre = 0,
    usefulCentre = 0,
    clearCentre = 0,
    closeScreen = 0;
  const workKinds = new Set<string>();
  // v7 的工作区另计同材质遮满视野和可读进深。地板不能替代操作面。
  const centre = new Map<string, number>();
  const planes = new Map<number, number>();
  let solidCentre = 0,
    largestFace = 0;
  const frameWork = framing !== 'room-v5';
  const memo = new Map<number, string | undefined>();
  const materials = new Map<string, number>();
  const kinds = new Map<string, number>();
  let objects = 0;
  let near = 0,
    blocked = 0,
    dominant = 0,
    central = 0,
    blank = 0,
    mid = 0;
  for (const ray of lower ? slabView : fullView) {
    let hit = false;
    for (const { along, side, up, depth } of ray.steps) {
      const key = (along * 81 + side) * 81 + up;
      if (!memo.has(key)) memo.set(key, sample(along, side, up));
      const name = memo.get(key);
      if (!name) continue;
      hit = true;
      const weight = ray.central ? 3 : 1;
      const activity = activityBlock.test(name);
      if (frameWork && ray.working && depth >= 1.5 && depth <= 9) {
        if (screenBlock.test(name)) {
          if (depth <= 3) closeScreen++;
        } else {
          clearCentre++;
          if (framing === 'room-v7' && up >= 0) {
            solidCentre++;
            const count = (centre.get(name) ?? 0) + 1;
            centre.set(name, count);
            largestFace = Math.max(largestFace, count);
            planes.set(along, (planes.get(along) ?? 0) + 1);
          }
          if (activity || name.startsWith('potted_') || name === 'flower_pot' || name.endsWith('_candle')) {
            usefulCentre++;
            workKinds.add(name);
          }
        }
      }
      if (
        depth <= 6 &&
        (name.startsWith('potted_') || name === 'flower_pot' || name.endsWith('_candle') || name.endsWith('_head'))
      )
        objects++;
      if (depth < 1.5) {
        near += weight;
        break;
      }
      const area = (materials.get(name) ?? 0) + 1;
      materials.set(name, area);
      dominant = Math.max(dominant, area);
      if (depth <= 8) mid++;
      if (activity && depth <= 10) {
        kinds.set(name, (kinds.get(name) ?? 0) + 1);
        if (ray.central) central++;
      } else if (depth <= 4.5 && screenBlock.test(name)) blocked += weight;
      else if (depth <= 2.5 && up >= 0) blocked += weight / 2;
      break;
    }
    if (!hit) {
      blank += ray.central ? 2 : 1;
      if (ray.working) emptyCentre++;
    }
  }
  let activity = 0;
  for (const n of kinds.values()) if (n >= 3) activity += Math.min(35, 8 + n * 1.8);
  // 近处大块遮挡优先扣分，避免三种碎片压过唯一清楚的使用面。
  const penalty = near / 4 + blocked / 3 + blank / 12 + Math.max(0, dominant - 190) / 6;
  const use = Math.min(activity, 80) + Math.min(central * 2, 32) + Math.min(objects, 26);
  const legacy = use + Math.min(mid, 250) / 14 + Math.min(materials.size, 9) * 2 + (roof ? 10 : 0) - penalty;
  if (!frameWork) return legacy;
  // 低矮工作台和桌面小物允许占据中心，靠墙的小房间不应仅因墙近就输给空庭院。
  // 每个命中仍以首个实物截止，不把玻璃后潜在的设施计入。
  const focus = Math.min(usefulCentre, 22) * 2 + Math.min(workKinds.size, 3) * 10;
  const framed = legacy + focus + Math.min(100, clearCentre) / 3 - emptyCentre * 1.4 - closeScreen / 2;
  if (framing === 'room-v6') return framed;

  // 工作区共 130 束。单材质垄断前方时不要因为比门廊少了天空就选它。
  // 少数离散像素、重复同材和一个大平面不算多个有意义的空间层次。
  const wall = Math.max(0, largestFace - 52) + Math.max(0, dominant - 285) / 2;
  const relief = Math.min(36, solidCentre - largestFace) / 2;
  const layers = [...planes.values()].filter((n) => n >= 7).length;
  const distributed = [...materials.values()].filter((n) => n >= 12).length;
  return framed + relief + Math.min(layers, 4) * 5 + Math.min(distributed, 6) * 3 - wall;
}

function alongRouteView(
  grid: Grid,
  path: readonly [number, number, number][],
  framing: 'room-v5' | 'room-v6' | 'room-v7',
): ReturnType<typeof walkingView> {
  let best: ReturnType<typeof walkingView>,
    highest = -Infinity;
  // 在已实走的同层相邻步上允许回头。offset 始终指向站位，绝不把逆向观察当成返程验证。
  const count = Math.min(path.length - 1, 192);
  for (let k = 0; k < count; k++) {
    const i = Math.floor((k * (path.length - 2)) / Math.max(1, count - 1));
    const p = path[i],
      q = path[i + 1];
    if (!p || !q || p[1] < 1 || p[1] !== q[1] || Math.abs(p[0] - q[0]) + Math.abs(p[2] - q[2]) !== 1) continue;
    if (!grid.get(p[0], p[1] - 1, p[2]) || !grid.get(q[0], q[1] - 1, q[2])) continue;
    for (const reverse of [false, true]) {
      const at = reverse ? q : p,
        next = reverse ? p : q;
      const [x, y, z] = at,
        dx = next[0] - x,
        dz = next[2] - z;
      const sample = (a: number, b: number, c: number) =>
        y + c < 0 ? undefined : viewSample(grid, x + a * dx - b * dz, y + c, z + a * dz + b * dx);
      if (sample(0, 0, 1) || sample(1, 0, 1)) continue;
      const foot = sample(1, 0, 0);
      if (foot && !foot.endsWith('_carpet')) continue;
      const clear = sample(2, 0, 1) ? 2 : 3;
      let roof = false;
      for (let h = 2; h <= 64; h++)
        if (sample(0, 0, h) && sample(1, 0, h)) {
          roof = true;
          break;
        }
      const support = grid.get(x, y - 1, z)?.state;
      const lower = !!support?.name.endsWith('_slab') && (support.props['type'] ?? 'bottom') === 'bottom';
      const merit = useFraming(sample, lower, roof, framing) - (clear === 2 ? (framing === 'room-v5' ? 60 : 26) : 0);
      if (merit > highest) {
        best = { at, next, offset: reverse ? i + 1 : i, clear };
        highest = merit;
      }
    }
  }
  return best;
}

/** 视窗可读性，只奖励首先可见的使用线索。近处遮挡、迎面大色块和望向空域的视线扣分。 */
function roomFraming(
  sample: (along: number, side: number, up: number) => string | undefined,
  lower: boolean,
  uses: RegExp,
): number {
  const materials = new Map<string, number>();
  const fixtures = new Set<string>();
  let visible = 0,
    horizon = 0,
    near = 0,
    dominant = 0,
    useArea = 0;
  for (const ray of lower ? lowerRays : standingRays) {
    for (const { along, side, up, depth } of ray.steps) {
      const block = sample(along, side, up);
      if (!block) continue;
      if (depth < 1.75) {
        near += ray.central ? 3 : 1;
        break;
      }
      visible++;
      if (ray.horizon) horizon++;
      const area = (materials.get(block) ?? 0) + 1;
      materials.set(block, area);
      dominant = Math.max(dominant, area);
      if (uses.test(block)) {
        fixtures.add(block);
        useArea++;
      }
      break;
    }
  }
  const activity = Math.min(3, fixtures.size) * 14 + Math.min(6, useArea) * 2;
  const variety = Math.min(8, materials.size) * 2 - Math.max(0, dominant - 25);
  // 让狭窄但有真实活动线索的房间保有机会。达到约三分之二覆盖后，
  // 更封闭不再加分，避免把大空间尽端的一扇门选成主视图。
  return activity + variety + Math.min(42, visible) / 4 + Math.min(18, horizon) - (near * 3) / 5;
}

/** 只从已验证的相邻脚步中选机位。沿线均匀采样，偏好看得见使用设施的开阔室内。
 * 室外路线和遮挡严重的路径保留入口机位。观察值只影响镜头，不参与方案评分。 */
export function interiorWalkingView(
  grid: Grid,
  path: readonly [number, number, number][],
  version: Exclude<RouteView, 'entry'> = CURRENT_ROOM_VIEW,
): ReturnType<typeof walkingView> {
  if (version === 'room-v5' || version === 'room-v6' || version === 'room-v7')
    return alongRouteView(grid, path, version);
  const fallback = walkingView(
    grid,
    path.slice(0, 65).map(([x, y, z]) => ({ x, y, z })),
  );
  // 等距取相邻步的起点，长路线同样覆盖最后一步，最多核对 384 个视场。
  const count = Math.min(path.length - 1, 384);
  const uses =
    /^(?:barrel|(?:trapped_)?chest|(?:crafting|cartography|smithing|enchanting|fletching)_table|(?:blast_)?furnace|smoker|lectern|loom|grindstone|stonecutter|brewing_stand|.+_bed|(?:chiseled_)?bookshelf|jukebox|anvil|flower_pot|potted_.+)$/u;
  let best = fallback,
    highest = version === 'room-v3' || version === 'room-v4' ? -Infinity : -1;
  for (let k = 0; k < count; k++) {
    const i = Math.floor((k * (path.length - 2)) / Math.max(1, count - 1));
    const at = path[i],
      next = path[i + 1];
    if (!at || at[1] !== next?.[1] || at[1] < 1) continue;
    const [x, y, z] = at;
    const dx = next[0] - x,
      dz = next[2] - z;
    if (Math.abs(dx) + Math.abs(dz) !== 1) continue;
    const sample = (along: number, side: number, up: number) => {
      const u = x + along * dx - side * dz,
        v = z + along * dz + side * dx;
      return viewSample(grid, u, y + up, v);
    };
    let depth = 0;
    while (depth < 8 && !sample(depth, 0, 1)) depth++;
    // 只允许在已核实可走的下一个脚点铺地毯。门、灯、迎面遮挡仍按原规则排除。
    const foot = sample(1, 0, 0);
    if (depth < 3 || (foot && (version === 'room-v1' || !foot.endsWith('_carpet')))) continue;
    let roof = false;
    for (let h = 2; h <= 64; h++) {
      if (sample(0, 0, h) && sample(1, 0, h)) {
        roof = true;
        break;
      }
    }
    if (!roof && version !== 'room-v4') continue;
    if (version === 'room-v3' || version === 'room-v4') {
      const support = grid.get(x, y - 1, z)?.state;
      const lower = !!support?.name.endsWith('_slab') && (support.props['type'] ?? 'bottom') === 'bottom';
      // 与网格渲染一致，普通沿线镜头不显示 y < 0 的地下格。
      const inFrame = (a: number, b: number, c: number) => (y + c < 0 ? undefined : sample(a, b, c));
      const merit =
        version === 'room-v4'
          ? activityFraming(inFrame, lower, roof)
          : roomFraming(inFrame, lower, uses) + Math.min(depth, 6) * 2;
      if (merit > highest) {
        highest = merit;
        best = { at, next, offset: i, clear: 3 };
      }
      continue;
    }
    // 视场内的近景。仅统计射线首次遇到的实物，控制单一材料和成排设施的影响。
    const fixtures = new Set<string>(),
      states = new Set<string>();
    let rays = 0;
    for (const side of [-3, -2, -1, 0, 1, 2, 3]) {
      for (const vert of [-1, 0, 1]) {
        for (let d = 1; d <= 8; d++) {
          const block = sample(d, Math.round((side * d) / 5), Math.max(0, 1 + Math.round((vert * d) / 4)));
          if (!block) continue;
          states.add(block);
          if (uses.test(block)) fixtures.add(block);
          rays++;
          break;
        }
      }
    }
    const merit =
      Math.min(3, fixtures.size) * 8 + Math.min(7, states.size) * 2 + Math.min(12, rays) / 3 + Math.min(6, depth);
    if (merit > highest) {
      highest = merit;
      best = { at, next, offset: i, clear: 3 };
    }
  }
  return best;
}

/**
 * 可达测量（docs/GEOMETRY-RENDERING.md §5）：按 MC 1.20.1 的近似行走规则，从场地外能走到哪些站立点。
 *
 * 负责：站立点、可达集合、最高可达高度、指定目标能否到达、"差一步"的阻挡原因与挡路方块。
 * 不负责：楼梯朝向、梯子与藤蔓、动态碰撞。仅严格动线按半砖表面校正高差。
 */

import type { BlockRegistry, Shape } from '@pg/blocks/registry';
import type { Grid } from '@pg/core/grid';

import { MAX_SAMPLES, packer, samplesOf } from './sample.ts';
import type { Cell, Sample } from './sample.ts';

/** 下落不超过这么多格（MC 摔落 3 格以内不掉血）。 */
export const MAX_DROP = 3;

type Kind = 'pass' | 'tall' | 'solid' | 'decoration';
type Passage = boolean | 'v2' | 'v3';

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

export type BlockerReason = 'too-high' | 'no-headroom' | 'too-far-down';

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
  for (const c of grid.cells()) {
    const info = registry.info(c.state);
    const k = pk.key(c.x, c.y, c.z);
    const override = clearPassage === true ? collisionOverride(c.state.name) : undefined;
    if (override !== undefined) {
      kind.set(k, override);
      continue;
    }
    if (clearPassage && occupiesPassage(c.state.name)) {
      kind.set(k, 'decoration');
      continue;
    }
    const passLight = info.shape === 'light' && info.transparent;
    kind.set(k, PASS_SHAPES.has(info.shape) || passLight ? 'pass' : TALL_SHAPES.has(info.shape) ? 'tall' : 'solid');
    if ((clearPassage === true || clearPassage === 'v3') && info.shape === 'slab') {
      // 省略 type 时原版默认 bottom。上半砖与双层砖都在整格顶面落脚。
      if ((c.state.props['type'] ?? 'bottom') === 'bottom') lowerSlabs.add(k);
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
    return below === 'solid' || (implicitGround && y === 1 && (below === undefined || clearPassage !== true));
  };
  const failure = (x: number, y: number, z: number): StandingFailure => {
    if (y < 1) return 'below-ground';
    return blockerY(x, y, z) ?? blockerY(x, y + 1, z) ?? (floor(x, y, z) ? null : 'missing-support');
  };
  const standable = (x: number, y: number, z: number): boolean => failure(x, y, z) === null;
  // 路点沿用整数脚部格。移动限制与落差统计取支承面的真实高度。
  const surface = ({ x, y, z }: Cell): number => (lowerSlabs.has(pk.key(x, y - 1, z)) ? y - 0.5 : y);
  return { pk, step, surface, blocks, standable, failure };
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

function walkStep({ pk, step, surface, blocks }: WalkModel) {
  /** 从 a 能否一步走到水平相邻的站立点 b；不能时给出原因。 */
  const move = (a: Cell, b: Cell): { ok: true } | { ok: false; reason: BlockerReason; block?: Cell } => {
    const dy = b.y - a.y;
    if (dy === 0) return { ok: true };
    const rise = surface(b) - surface(a);
    if (rise > 1) return { ok: false, reason: 'too-high' };
    if (rise < -MAX_DROP) return { ok: false, reason: 'too-far-down' };
    if (dy === 1) {
      if (rise <= 0.5 || step.has(pk.key(b.x, b.y - 1, b.z))) return { ok: true };
      return blocks(a.x, a.y + 2, a.z)
        ? { ok: false, reason: 'no-headroom', block: { x: a.x, y: a.y + 2, z: a.z } }
        : { ok: true };
    }
    // 下落时要先走到目标上方，那一列在起点头顶以下都不能挡人。
    for (let y = b.y + 1; y <= a.y + 1; y += 1) {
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
  function* neighbours(current: Cell, seen: { has(key: number): boolean }, reverse = false): Generator<Cell> {
    for (const [dx, dz] of DIRS) {
      for (let dy = 1; dy >= -MAX_DROP; dy--) {
        const next = { x: current.x + dx, y: current.y + (reverse ? -dy : dy), z: current.z + dz };
        if (!inside(next) || seen.has(id(next)) || !standable(next.x, next.y, next.z)) continue;
        if ((reverse ? move(next, current) : move(current, next)).ok) yield next;
      }
    }
  }

  /** 诊断最多探查两端各 16000 个站位，不消耗、更不增加正式证明的搜索额度。 */
  function explore(seeds: readonly Cell[], reverse: boolean, candidates: readonly Cell[]): Map<number, Visit> {
    const found = new Map<number, Visit>();
    const pending = new Set(candidates.map(id));
    for (const seed of seeds) found.set(id(seed), { at: seed, steps: 0 });
    for (const current of found.values()) {
      if (pending.delete(id(current.at)) && !pending.size) break;
      for (const next of neighbours(current.at, found, reverse)) {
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
    /** true 使用现行碰撞规则。'v2' 复现避开摆件的旧回执，'v3' 另含下半砖高差校正。 */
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
    while (clear < 3 && !grid.get(a.x + dx * clear, a.y + 1, a.z + dz * clear)) clear++;
    if (!best || clear > best.clear) best = { at: [a.x, a.y, a.z], next: [b.x, b.y, b.z], offset: i, clear };
    if (clear === 3) break;
  }
  return best;
}

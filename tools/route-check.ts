/** 在实际存档上核对方案声明的站立点。只展开同高、沿单轴的直线，不代替寻路或无障碍验收。 */
import { standingFailureTester } from '@pg/analysis/reach';
import type { BlockRegistry } from '@pg/blocks/registry';
import type { CallDef, Grid } from '@pg/core/grid';
import type { BuildSpec } from '@pg/interaction/schema';

type Point = BuildSpec['routes'][number]['points'][number];

interface WrittenBlock {
  readonly point: Point;
  readonly block: string;
  readonly call: number;
  readonly api?: string;
  readonly line?: number;
  readonly box?: { readonly from: Point; readonly to: Point };
  readonly doorSpan?: { readonly axis: 0 | 2; readonly start: number; readonly end: number };
}

export interface RouteCheck {
  readonly id: string;
  readonly name: string;
  readonly checked: number;
  readonly blocked: number;
  readonly firstBlocked: Point | null;
  readonly cause?: WrittenBlock | 'below-ground' | 'missing-support';
  readonly uncertainSegments: number;
}

export interface StandingPlan {
  readonly x: number;
  readonly z: number;
  readonly y: number;
  /** 北向上。空地、显式铺面、不可站立、路线点、路线阻挡分别为 . + # o !。 */
  readonly rows: readonly string[];
}

export interface RouteAudit {
  readonly routes: readonly RouteCheck[];
  readonly plan: StandingPlan | null;
}

/** 调用参数在存档中可能被截断。只引用完整且覆盖实测格的 box 端点，不回显任意参数。 */
function writtenBox(args: string, point: Point): WrittenBlock['box'] {
  const isPoint = (p: unknown): p is Point => Array.isArray(p) && p.length === 3 && p.every(Number.isSafeInteger);
  try {
    const data = JSON.parse(args) as { from?: unknown; to?: unknown } | null;
    const from = data?.from;
    const to = data?.to;
    if (!isPoint(from) || !isPoint(to)) return undefined;
    for (const i of [0, 1, 2] as const) {
      if (point[i] < Math.min(from[i], to[i]) || point[i] > Math.max(from[i], to[i])) return undefined;
    }
    return { from, to };
  } catch {
    return undefined;
  }
}

/** 路线只测中心点。堵在门外一格时按方案门宽留出完整通道，避免只挪开一格。 */
function doorSpan(spec: BuildSpec, point: Point): WrittenBlock['doorSpan'] {
  for (const {
    kind,
    side,
    bounds: { min, max },
  } of spec.openings) {
    if (kind !== 'door' || point[1] !== min[1]) continue;
    const axis = side === 'north' || side === 'south' ? 0 : 2;
    const depth = axis === 0 ? 2 : 0;
    const outside = side === 'north' || side === 'west' ? min[depth] - 1 : max[depth];
    if (point[depth] === outside && point[axis] >= min[axis] && point[axis] < max[axis])
      return { axis, start: min[axis], end: max[axis] - 1 };
  }
  return undefined;
}

function explainBlocker(cause: WrittenBlock, standing: Point): string {
  const { point, block, call, line, api, box, doorSpan: span } = cause;
  const level = point[1] === standing[1] ? '脚部' : point[1] > standing[1] ? '头顶' : '脚下高障碍';
  const range = box ? `([${box.from.join(', ')}], [${box.to.join(', ')}], …)（含两端）` : '';
  const source = [
    call ? `调用 #${String(call)}` : '',
    line ? `第 ${String(line)} 行` : '',
    api ? `w.${api}${range}` : '',
  ]
    .filter(Boolean)
    .join(' ');
  const location = point[1] === standing[1] ? level : `${level} [${point.join(', ')}]`;
  const detail = `${location}被 ${block} 阻挡${source ? `，来自${source}` : ''}`;
  const fix = box ? '拆分或移开这次写入' : '调整挡路构件';
  if (!span) return `${detail}。请${fix}，避开路线脚部和头顶，保留站立标高`;
  const axis = span.axis === 0 ? 'x' : 'z';
  return `${detail}。请${fix}，为门外 ${axis}=${String(span.start)}..${String(span.end)}（含两端）留出两格净高，勿改标高或加宽门洞`;
}

export function routeWarning(route: RouteCheck): string | null {
  const notes: string[] = [];
  if (route.firstBlocked) {
    notes.push(`${String(route.blocked)} 处无法站立，首处 [${route.firstBlocked.join(', ')}]`);
    if (route.cause === 'below-ground') notes.push('站立标高低于默认地表 y=1，请核对路线标高');
    else if (route.cause === 'missing-support') {
      const [x, y, z] = route.firstBlocked;
      notes.push(`脚下 [${[x, y - 1, z].join(', ')}] 缺少有效支承，请核对楼板或平台`);
    } else if (route.cause) notes.push(explainBlocker(route.cause, route.firstBlocked));
  }
  if (route.uncertainSegments) notes.push(`${String(route.uncertainSegments)} 段未逐格核对`);
  return notes.length ? `路线 ${route.id}：${notes.join('，')}。` : null;
}

/** 单条路线至多补测 4096 个中间点，始终核对原始点。超长、斜向、跨层段明确保留为未核实。 */
export function auditRoutes(spec: BuildSpec, grid: Grid, registry: BlockRegistry, withPlan = false): RouteAudit {
  if (!withPlan && !spec.routes.length) return { routes: [], plan: null };
  const failureAt = standingFailureTester(grid, registry);
  let calls: Map<number, CallDef> | undefined;
  const { min, max } = spec.siteBounds;
  const width = max[0] - min[0];
  const depth = max[2] - min[2];
  const floor = Math.min(...spec.levels.map((l) => l.elevation));
  const draw = withPlan && floor >= 1 && width > 0 && depth > 0 && width <= 120 && depth <= 120;
  const marked = new Set<number>();
  const inside = (x: number, z: number): boolean => x >= min[0] && x < max[0] && z >= min[2] && z < max[2];
  const key = (x: number, z: number): number => (z - min[2]) * width + x - min[0];
  const routes = spec.routes.map((route): RouteCheck => {
    let checked = 0;
    let remaining = 4096;
    let blocked = 0;
    let uncertainSegments = 0;
    let firstBlocked: Point | null = null;
    let cause: RouteCheck['cause'];
    const check = (p: Point): void => {
      checked++;
      const [x, y, z] = p;
      if (draw && y === floor && inside(x, z)) marked.add(key(x, z));
      const failure = failureAt({ x, y, z });
      if (failure === null) return;
      blocked++;
      if (firstBlocked !== null) return;
      firstBlocked = p;
      if (typeof failure !== 'number') {
        cause = failure;
        return;
      }
      const cell = grid.get(x, failure, z);
      if (!cell) return;
      const point: Point = [x, failure, z];
      if (cell.call) calls ??= new Map(grid.calls().map((call) => [call.id, call]));
      const call = calls?.get(cell.call);
      const box = call?.api === 'box' ? writtenBox(call.args, point) : undefined;
      const span = doorSpan(spec, p);
      cause = {
        point,
        block: cell.state.name,
        call: cell.call,
        ...(call && /^[a-zA-Z][a-zA-Z0-9_]{0,50}$/.test(call.api) ? { api: call.api } : {}),
        ...(call?.line ? { line: call.line } : {}),
        ...(box ? { box } : {}),
        ...(span ? { doorSpan: span } : {}),
      };
    };
    let from: Point | undefined;
    for (const point of route.points) {
      if (from) {
        const [x, y, z] = from;
        const dx = point[0] - x;
        const dz = point[2] - z;
        const distance = Math.abs(dx) + Math.abs(dz);
        if (point[1] !== y || (dx !== 0 && dz !== 0) || distance - 1 > remaining) {
          uncertainSegments++;
        } else {
          for (let i = 1; i < distance; i++) {
            check([x + Math.sign(dx) * i, y, z + Math.sign(dz) * i]);
            remaining--;
          }
        }
      }
      check(point);
      from = point;
    }
    return {
      id: route.id,
      name: route.name,
      checked,
      blocked,
      firstBlocked,
      uncertainSegments,
      ...(cause ? { cause } : {}),
    };
  });

  if (!draw) return { routes, plan: null };
  const rows: string[] = [];
  const bounds = grid.bounds();
  for (let z = min[2]; z < max[2]; z++) {
    let row = '';
    for (let x = min[0]; x < max[0]; x++) {
      const ok = failureAt({ x, y: floor, z }) === null;
      const explicit =
        bounds &&
        x >= bounds.min[0] &&
        x <= bounds.max[0] &&
        z >= bounds.min[2] &&
        z <= bounds.max[2] &&
        floor - 1 >= bounds.min[1] &&
        floor - 1 <= bounds.max[1] &&
        grid.get(x, floor - 1, z);
      row += marked.has(key(x, z)) ? (ok ? 'o' : '!') : !ok ? '#' : explicit ? '+' : '.';
    }
    rows.push(row);
  }
  return { routes, plan: { x: min[0], z: min[2], y: floor, rows } };
}

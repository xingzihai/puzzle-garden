/** 原稿末态的构件留存检查。只读，不替建筑脚本补块、改向或移动。 */
import { XZ_MAX, XZ_MIN, Y_MAX, Y_MIN } from '@pg/core/coord';
import type { Cell, Grid } from '@pg/core/grid';
import { brokenPair, supportsDoor, type PairMismatch } from './placement.ts';

type Point = readonly [number, number, number];
export interface RetentionReport {
  /** 违例原稿格数。同一格同时失配和失托只计一次。 */
  readonly count: number;
  readonly examples: readonly string[];
  readonly detachedBell?: true;
}

interface Problem {
  cell: Cell;
  pair: PairMismatch | undefined;
  weak: boolean;
  reverse: Cell | undefined;
}

function inside([x, y, z]: Point): boolean {
  return x >= XZ_MIN && x <= XZ_MAX && z >= XZ_MIN && z <= XZ_MAX && y >= Y_MIN && y <= Y_MAX;
}

function position({ x, y, z }: Cell): Point {
  return [x, y, z];
}

// 只在反向的另一半本身也失配、同色同向且部位互补时提示。不能把旁边合法床的头部借来。
function reversedBed(grid: Grid, c: Cell, pair: PairMismatch): Cell | undefined {
  if (pair.required !== 'head' && pair.required !== 'foot') return;
  const reverse: Point = [2 * c.x - pair.coords[0], c.y, 2 * c.z - pair.coords[2]];
  if (!inside(reverse)) return;
  const o = grid.get(...reverse);
  if (o?.state.name !== c.state.name || o.state.props['facing'] !== c.state.props['facing']) return;
  const issue = brokenPair(grid, o);
  if (issue && issue.required !== pair.required) return o;
  return;
}

function compare(a: Problem, b: Problem) {
  return a.cell.x - b.cell.x || a.cell.y - b.cell.y || a.cell.z - b.cell.z;
}

function line(n: number | undefined) {
  return n ? '（第' + String(n) + '行）' : '';
}

function describe(grid: Grid, lines: ReadonlyMap<number, number>, { cell: c, pair, weak, reverse }: Problem) {
  const origin = JSON.stringify(position(c)) + ' ' + c.state.canonical + line(lines.get(c.call));
  function at(point: Point) {
    const p = JSON.stringify(point);
    if (!inside(point)) return p + ' 超出坐标范围';
    const n = grid.get(...point);
    if (n) return p + ' 实为 ' + n.state.canonical + line(lines.get(n.call));
    const carve = grid.carvedBy(...point);
    return p + (carve ? ' 被写为空气' + line(carve.line) + '，检查开洞范围和写入层顺序' : ' 为空气');
  }
  const details: string[] = [];
  if (pair) {
    if (reverse) {
      const facing = reverse.x > c.x ? 'east' : reverse.x < c.x ? 'west' : reverse.z > c.z ? 'south' : 'north';
      details.push(
        '从 foot 到 head ' +
          JSON.stringify(position(reverse)) +
          ' 的方向与 facing 相反，若保留这对位置，两半都应 facing=' +
          facing,
      );
    } else {
      const bed = pair.required === 'head' || pair.required === 'foot';
      const rule = bed ? '床从 foot 沿 facing 到同色同向 head，' : '';
      details.push(rule + '需同种 ' + pair.required + '，' + at(pair.coords));
    }
  }
  if (weak && c.state.name === 'bell' && c.state.props['attachment'] === 'single_wall') {
    const [a, b] = bellAxis(grid, c);
    details.push('单墙钟沿朝向轴两侧都没有固定面，' + at(a) + '，' + at(b) + '。先核对朝向及挂靠墙体。');
  } else if (weak) {
    const rule = c.state.name === 'bell' ? '落地钟需要稳固顶面，正下方 ' : '门下半需要稳固顶面，正下方 ';
    details.push(rule + at([c.x, c.y - 1, c.z]));
  }
  return origin + ' ' + details.join('。');
}

// 1.20.1 实测落地钟在下半砖上消失。只拦截支承位置完全为空或顶面隔半格的情况。
// 不把门的承托表套到钟上，也不将墙钟、吊钟或存档外未知地面算作失托。
function detachedFloorBell(grid: Grid, { state, x, y, z }: Cell): boolean {
  if (state.name !== 'bell' || y === Y_MIN) return false;
  const attachment = state.props['attachment'] ?? grid.table.blocks.get(state.name)?.props.get('attachment')?.default;
  if (attachment !== 'floor') return false;
  const below = grid.get(x, y - 1, z)?.state;
  if (!below) return true;
  if (!below.name.endsWith('_slab')) return false;
  return (below.props['type'] ?? grid.table.blocks.get(below.name)?.props.get('type')?.default) === 'bottom';
}

function bellAxis(grid: Grid, { x, y, z, state }: Cell): [Point, Point] {
  const facing = state.props['facing'] ?? grid.table.blocks.get('bell')?.props.get('facing')?.default;
  return facing === 'east' || facing === 'west'
    ? [
        [x - 1, y, z],
        [x + 1, y, z],
      ]
    : [
        [x, y, z - 1],
        [x, y, z + 1],
      ];
}

// 原版实测单墙钟两侧都悬空时脱落。只覆盖两侧均可核实为空的情况。
function detachedWallBell(grid: Grid, cell: Cell): boolean {
  return (
    cell.state.name === 'bell' &&
    cell.state.props['attachment'] === 'single_wall' &&
    bellAxis(grid, cell).every((p) => inside(p) && !grid.get(...p))
  );
}
export function measureRetention(grid: Grid, strictBell = false, wallBell = false): RetentionReport {
  let count = 0;
  let detachedBell = false;
  const samples: Problem[] = [];
  for (const c of grid.cells()) {
    const pair = brokenPair(grid, c);
    const bell = (strictBell && detachedFloorBell(grid, c)) || (wallBell && detachedWallBell(grid, c));
    if (bell) detachedBell = true;
    const weak =
      bell ||
      (c.state.name.endsWith('_door') &&
        c.state.props['half'] !== 'upper' &&
        supportsDoor(grid, c.y > Y_MIN ? grid.get(c.x, c.y - 1, c.z)?.state : undefined) === false);
    if (!pair && !weak) continue;
    count++;
    const reverse = pair ? reversedBed(grid, c, pair) : undefined;
    // 反床计两格，只从 foot 给出一条定位。
    if (reverse && pair?.required === 'foot') continue;
    samples.push({ cell: c, pair, weak, reverse });
    samples.sort(compare);
    if (samples.length > 4) samples.pop();
  }
  if (!count) return { count, examples: [] };
  const lines = new Map(grid.calls().map((c) => [c.id, c.line]));
  const examples = samples.map((p) => describe(grid, lines, p));
  return detachedBell ? { count, examples, detachedBell: true } : { count, examples };
}

export function retentionHint(report: RetentionReport): string {
  return report.count
    ? '原稿末态有 ' +
        String(report.count) +
        (report.detachedBell ? ' 格构件' : ' 格多格构件') +
        '失配或失托，原版更新后可能整件消失。请修复同类写入并重新检查。\n' +
        report.examples.join('\n')
    : '';
}

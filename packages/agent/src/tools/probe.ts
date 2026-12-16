/**
 * probe 的执行（OPTIMIZATION-ROADMAP Phase 3C；R4 §2.2 / Leak 3、AGENT-CAPABILITY-GAP §3.11.4）：
 * 读取最近一次执行成功的存档，回答“这一格最终是什么、是谁写的 / 这一块有多少实体格 / 这一刀剖面长什么样”。
 *
 * 负责：points（≤32 个点）、box（半开盒，≤4096 格）与 section（固定宽度 ASCII 剖面，≤1200 格）的确定性文本；
 *   box / section 超过上限时按比例裁剪到上限，并明确写出裁剪结果与原请求范围。
 * 不负责：当前稿 / 存档版本（调用方维护）、渲染图片（view_building）、写事件（turn-tools）。
 * 仅使用纯测量、光场和归档入口，无浏览器依赖。
 *
 * 确定性约定：
 * - points 按输入顺序输出。
 * - box 按 y 降序、z 升序、x 升序列出非空气格；最多列 40 格。
 * - box / section 裁剪时锚定 min 角（section 为最小 y 与最小横向坐标），各轴按同一比例缩小并向下取整，
 *   保证裁剪后体积不超过上限；同一请求总是得到同一裁剪框。
 * - section 行按 y 降序，横向按 z（axis=x）或 x（axis=z）升序；符号按方块规范名码点升序分配，
 *   图例里的“首次来源”取同一扫描顺序下第一次出现该方块的格。
 */

import { interiorWalkingView, measureRoute, walkingView } from '@pg/analysis/reach';
import type { RouteDiagnosis, RouteView } from '@pg/analysis/reach';
import type { BlockRegistry } from '@pg/blocks/registry';
import { readArchive } from '@pg/core/archive';
import { formatState } from '@pg/core/block-state';
import { CoreError, XZ_MAX, XZ_MIN, Y_MAX, Y_MIN } from '@pg/core/coord';
import type { Grid } from '@pg/core/grid';

import { lightingFeedback } from './lighting.ts';
import { accessReview } from './access-review.ts';
import { routeAccessReview } from './route-access.ts';

/** 一个格坐标；三个分量都是整数。 */
export type ProbePoint = readonly [number, number, number];

/** 半开盒：min 含、max 不含。 */
export interface ProbeBox {
  readonly min: ProbePoint;
  readonly max: ProbePoint;
}

/** 剖面：axis=x 固定 x=at、横向扫 z；axis=z 固定 z=at、横向扫 x。y 为闭区间。 */
export interface ProbeSection {
  readonly axis: 'x' | 'z';
  readonly at: number;
  readonly y?: readonly [number, number];
}

export const PREFLIGHT_PROMPT =
  '先单独用 probe({route:[[x,y,z],…]}) 预排 2–8 个必经脚点，包含入口、各使用处和终点，y 为站立高度。由你决定位置和通行方式，下一轮收到高差估算后再写代码。';

/** 空稿无世界可查。按双向正交步行、每步最多抬升一格，给出每段必要步数，不假设可通行。 */
export function routePreflight(points: readonly ProbePoint[]): string | undefined {
  if (
    points.length < 2 ||
    points.length > 8 ||
    !points.every(isCoordInRange) ||
    new Set(points.map((p) => p.join(','))).size < 2
  )
    return;
  const rows: string[] = [];
  for (const [i, end] of points.entries()) {
    const start = points[i - 1];
    if (!start) continue;
    const span = Math.abs(end[0] - start[0]) + Math.abs(end[2] - start[2]);
    const rise = Math.abs(end[1] - start[1]);
    if (!rise) continue;
    // 水平网格上的任意两条路径长度同奇偶，因此最少绕行步数为偶数。
    const extra = Math.max(0, Math.ceil((rise - span) / 2) * 2);
    rows.push(
      `第${String(i)}段高差${String(rise)}格，水平最短${String(span)}步，往返共用通道单程至少${String(span + extra)}步。` +
        (extra ? `至少多绕${String(extra)}步，需预留折返空间或调整标高。` : ''),
    );
  }
  return [
    '开工前估算，尚无方块，不作走通证明。脚点 ' + JSON.stringify(points),
    ...rows,
    '把支承面和脚点标高分开。每次上升一格，低侧从脚部起留出三格净空。先规划连续通行带和转折平台，后续体量、屋面、陈设避开它。优先把可同层的功能连在同层，题目要求的高差必须保留。施工后按实际用途整段复测。',
  ].join('\n');
}

export interface ProbeInput {
  /** 最近一次执行成功的存档字节。 */
  readonly archive: Uint8Array;
  /** 存档对应的当前稿版本。 */
  readonly archiveVersion: number;
  /** 当前稿版本；0 表示还没有代码。 */
  readonly draftVersion: number | null;
  /** points / box / section / route 恰好给一个（由 tools/schemas.ts 的 ProbeArgs 保证）。 */
  readonly points?: readonly ProbePoint[];
  readonly route?: readonly ProbePoint[];
  readonly builtOnly?: boolean;
  /** 旧版本号仅供独立回放早期净空回执。 */
  readonly firstStepReceipt?: boolean;
  /** 新运行缺省采用现行版本，旧记录回放时显式指定原版本。 */
  readonly routeView?: RouteView;
  /** 只在启用新回执的运行中，提示往返实测路径未覆盖的菜单采样范围。 */
  readonly reviewAccess?: boolean;
  readonly diagonal?: boolean;
  readonly illumination?: boolean;
  readonly nightReview?: boolean;
  readonly focusLight?: boolean;
  readonly waypointLight?: boolean;
  readonly identityReview?: boolean;
  readonly inspectOutline?: boolean;
  readonly refill?: boolean;
  readonly requireRoundTrip?: boolean;
  readonly clearPassage?: boolean | 'v2' | 'v3' | 'v4' | 'v6' | 'v7';
  readonly box?: ProbeBox;
  readonly section?: ProbeSection;
}

export interface ProbeDeps {
  readonly registry: BlockRegistry;
  /** 外部取消/墙钟合并信号；已中止时以 AbortError 拒绝，不返回正常结果。 */
  readonly signal?: AbortSignal;
}

function probeAbortError(): Error {
  const error = new Error('探查已中止');
  error.name = 'AbortError';
  return error;
}

function throwIfProbeAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw probeAbortError();
}

export type ProbeStatus = 'ok' | 'invalid-input' | 'invalid-archive';

export interface ProbeResult {
  readonly status: ProbeStatus;
  readonly routePassed?: boolean;
  readonly returnPassed?: boolean;
  readonly walk?: { at: ProbePoint; next: ProbePoint };
  /** 失败时在下一轮事实行附局部来源，原始探查回执保持可重算。 */
  readonly routeHint?: string;
  readonly text: string;
}

/** 一次 points 查询的点数上限。 */
export const PROBE_MAX_POINTS = 32;
/** box 的格子总数上限（半开盒体积）。 */
export const PROBE_MAX_BOX_CELLS = 4096;
/** box 最多列出的非空气格数。 */
export const PROBE_MAX_LISTED_CELLS = 40;
/** section 的宽度 × 高度上限。 */
export const PROBE_MAX_SECTION_CELLS = 1200;
/** section 的前 10 个符号；第 11 种及以后的方块统一用 `?`。 */
export const SECTION_SYMBOLS = ['#', '=', '+', '*', 'o', 'x', '%', '@', '~', '^'] as const;

function header(input: ProbeInput): string {
  const draft = input.draftVersion === null ? '无' : `v${String(input.draftVersion)}`;
  return `存档 v${String(input.archiveVersion)} · 当前稿 ${draft}`;
}

function isSafePoint(p: ProbePoint): boolean {
  const [x, y, z] = p;
  return (
    Number.isSafeInteger(x) &&
    Number.isSafeInteger(y) &&
    Number.isSafeInteger(z) &&
    x >= XZ_MIN &&
    x <= XZ_MAX &&
    z >= XZ_MIN &&
    z <= XZ_MAX &&
    y >= Y_MIN &&
    y <= Y_MAX
  );
}

// 用真实机位前方三个平行剖面复核常见的“物件都在头顶”或“镜头里只有墙”。
// 这是几何取样，透明块也记录，不能证明物品在图片里清晰可见。
function workSurface(grid: Grid, at: ProbePoint, next: ProbePoint): string {
  const [x, y, z] = at;
  const dx = next[0] - x,
    dz = next[2] - z;
  const names = new Set<string>();
  const strips = [-1, 0, 1].map((side) => {
    const rows = [0, 1, 2].map((up) => {
      for (let d = 1; d <= 5; d++) {
        const p: ProbePoint = [x + d * dx - side * dz, y + up, z + d * dz + side * dx];
        if (!isSafePoint(p)) break;
        const name = grid.get(...p)?.state.name;
        if (!name) continue;
        if (up < 2) names.add(name);
        return name + '@' + String(d);
      }
      return '空';
    });
    return rows.join('/');
  });
  const risk =
    names.size <= 1
      ? '脚眼两层合计不足两种实物。核对是否空房、正对单墙或工作面过高。'
      : '对照近读承诺，缺项先核实末态与遮挡。';
  return (
    '近景剖面 ' +
    at.join(',') +
    ' 朝 ' +
    next.join(',') +
    '，左中右三列，脚/眼/头顶（y=' +
    String(y) +
    '起），首块@前距≤5，玻璃也计。' +
    strips.join(' ｜ ') +
    '。' +
    risk
  );
}

/** 方块来源的模型文本；调用 id 为 0 或查不到时写“无”。 */
function sourceOf(call: number, byId: ReadonlyMap<number, string>): string {
  if (call === 0) return '无';
  const api = byId.get(call);
  return api === undefined ? '无' : `${api}#${String(call)}`;
}

function callsById(grid: Grid): ReadonlyMap<number, string> {
  return new Map(grid.calls().map((c) => [c.id, c.api]));
}

const carveAdvice =
  '若此处应保留实体，请排除挖空范围里的目标格。opening 层的空气优先于 structure，调整写入先后无法回填。';

const refillAdvice =
  '按上面的挖空行号查实际执行次序。普通结构层即使后写，也盖不过 opening 的空气。若应有路面或实物，先排除这些坐标，或在全部清空完成后仅对回填格用 set/box 的末参数 "opening"。同层以最后一次写入为准，检查下一步或下一楼层是否又把它清掉。';
function carveSource(call: { readonly api: string; readonly id: number; readonly line: number }): string {
  return '挖空 ' + call.api + '#' + String(call.id) + (call.line > 0 ? '（第 ' + String(call.line) + ' 行）' : '');
}

function pointsText(
  grid: Grid,
  points: readonly ProbePoint[],
  byId: ReadonlyMap<number, string>,
  refill = false,
): string {
  const lines: string[] = ['points：'];
  let carved = false;
  for (const p of points) {
    const [x, y, z] = p;
    const cell = grid.get(x, y, z);
    if (cell === undefined) {
      const call = grid.carvedBy(x, y, z);
      if (call) carved = true;
      lines.push(`(${String(x)},${String(y)},${String(z)}) air ← ${call ? carveSource(call) : '无'}`);
    } else {
      lines.push(`(${String(x)},${String(y)},${String(z)}) ${formatState(cell.state)} ← ${sourceOf(cell.call, byId)}`);
    }
  }
  if (carved) lines.push(refill ? refillAdvice : carveAdvice);
  return lines.join('\n');
}

function boxVolume(box: ProbeBox): number {
  let volume = 1;
  for (let axis = 0; axis < 3; axis += 1) {
    const size = (box.max[axis] ?? 0) - (box.min[axis] ?? 0);
    if (size <= 0) return 0;
    volume *= size;
    if (!Number.isSafeInteger(volume)) return Number.MAX_SAFE_INTEGER;
  }
  return volume;
}

function boxRange(box: ProbeBox): string {
  return `x[${String(box.min[0])},${String(box.max[0])}) y[${String(box.min[1])},${String(box.max[1])}) z[${String(box.min[2])},${String(box.max[2])})`;
}

/** 各轴尺寸乘积是否不超过 limit（提前退出，避免大坐标乘积溢出）。 */
function productWithin(dims: readonly number[], limit: number): boolean {
  let product = 1;
  for (const dim of dims) {
    if (dim <= 0) return true;
    if (product > Math.floor(limit / dim)) return false;
    product *= dim;
  }
  return product <= limit;
}

/**
 * 把尺寸按同一比例缩小到乘积 ≤ limit；每轴至少 1，锚定 min 角（只缩 max）。
 * 二分查找缩放比例，结果确定；原本就 ≤ limit 时原样返回。
 */
function fitDims(dims: readonly number[], limit: number): number[] {
  if (productWithin(dims, limit)) return [...dims];
  let low = 0;
  let high = 1;
  let best = dims.map(() => 1);
  for (let i = 0; i < 60; i += 1) {
    const mid = (low + high) / 2;
    const scaled = dims.map((dim) => Math.max(1, Math.floor(dim * mid)));
    if (productWithin(scaled, limit)) {
      low = mid;
      best = scaled;
    } else {
      high = mid;
    }
  }
  // 极端情况下 max(1, …) 可能让乘积略高于上限：继续收缩最大轴直到满足。
  let guard = 0;
  while (!productWithin(best, limit) && guard < 16) {
    guard += 1;
    let axis = 0;
    for (let i = 1; i < best.length; i += 1) {
      if ((best[i] ?? 0) > (best[axis] ?? 0)) axis = i;
    }
    let others = 1;
    for (let i = 0; i < best.length; i += 1) {
      if (i !== axis) others *= best[i] ?? 1;
    }
    const capped = Math.max(1, Math.floor(limit / others));
    if (capped >= (best[axis] ?? 1)) break;
    best[axis] = capped;
  }
  return best;
}

function boxText(
  grid: Grid,
  requestedBox: ProbeBox,
  byId: ReadonlyMap<number, string>,
  signal?: AbortSignal,
  refill = false,
): ProbeResult {
  const requestedVolume = boxVolume(requestedBox);
  let box = requestedBox;
  let cropLine: string | null = null;
  if (requestedVolume > PROBE_MAX_BOX_CELLS) {
    const dims = [
      requestedBox.max[0] - requestedBox.min[0],
      requestedBox.max[1] - requestedBox.min[1],
      requestedBox.max[2] - requestedBox.min[2],
    ];
    const fitted = fitDims(dims, PROBE_MAX_BOX_CELLS);
    box = {
      min: requestedBox.min,
      max: [
        requestedBox.min[0] + (fitted[0] ?? 1),
        requestedBox.min[1] + (fitted[1] ?? 1),
        requestedBox.min[2] + (fitted[2] ?? 1),
      ],
    };
    const fittedVolume = boxVolume(box);
    cropLine =
      `已裁剪到上限 ${String(PROBE_MAX_BOX_CELLS)} 格：裁剪后 ${boxRange(box)}（共 ${String(fittedVolume)} 格）；` +
      `原请求 ${boxRange(requestedBox)} 共 ${String(requestedVolume)} 格。`;
  }
  const total = boxVolume(box);
  if (total === 0) {
    const emptyLines = cropLine === null ? [] : [cropLine];
    return { status: 'ok', text: [...emptyLines, `box ${boxRange(box)}：共 0 格，非空气 0 格。`].join('\n') };
  }

  const lines: string[] = [];
  let nonAir = 0;
  let carved = 0;
  const examples = new Set<string>();
  // 固定顺序：y 降序，再 z 升序，再 x 升序。
  for (let y = box.max[1] - 1; y >= box.min[1]; y -= 1) {
    throwIfProbeAborted(signal);
    for (let z = box.min[2]; z < box.max[2]; z += 1) {
      for (let x = box.min[0]; x < box.max[0]; x += 1) {
        const cell = grid.get(x, y, z);
        if (cell === undefined) {
          const call = grid.carvedBy(x, y, z);
          if (call) {
            carved++;
            if (examples.size < 3) examples.add(carveSource(call));
          }
          continue;
        }
        nonAir += 1;
        if (lines.length < PROBE_MAX_LISTED_CELLS) {
          lines.push(
            `(${String(x)},${String(y)},${String(z)}) ${formatState(cell.state)} ← ${sourceOf(cell.call, byId)}`,
          );
        }
      }
    }
  }

  const summary = `box ${boxRange(box)}：共 ${String(total)} 格，非空气 ${String(nonAir)} 格。`;
  const head = cropLine === null ? [] : [cropLine];
  if (carved)
    head.push(
      '其中 ' +
        String(carved) +
        ' 格有挖空记录，如 ' +
        [...examples].join('、') +
        '。' +
        (refill ? refillAdvice : carveAdvice),
    );
  if (lines.length === 0) return { status: 'ok', text: [...head, summary, '（没有非空气格。）'].join('\n') };
  const omitted = nonAir - lines.length;
  const tail = omitted > 0 ? [`…另有 ${String(omitted)} 格未列出`] : [];
  return { status: 'ok', text: [...head, summary, ...lines, ...tail].join('\n') };
}

function sectionText(
  grid: Grid,
  section: ProbeSection,
  byId: ReadonlyMap<number, string>,
  signal?: AbortSignal,
): ProbeResult {
  const bounds = grid.bounds();
  if (bounds === undefined) {
    return { status: 'ok', text: `剖面 ${section.axis}=${String(section.at)}：存档没有实体格，剖面为空。` };
  }

  const fullHorizontalMin = section.axis === 'x' ? bounds.min[2] : bounds.min[0];
  const fullHorizontalMax = section.axis === 'x' ? bounds.max[2] : bounds.max[0];
  const fullWidth = fullHorizontalMax - fullHorizontalMin + 1;
  const fullYMin = section.y?.[0] ?? bounds.min[1];
  const fullYMax = section.y?.[1] ?? bounds.max[1];
  const fullHeight = fullYMax - fullYMin + 1;
  if (fullHeight <= 0) {
    return {
      status: 'invalid-input',
      text: `剖面 y 范围 [${String(fullYMin)}, ${String(fullYMax)}] 为空；y 是闭区间，要求下限不大于上限。`,
    };
  }
  const horizontalMin = fullHorizontalMin;
  let horizontalMax = fullHorizontalMax;
  const yMin = fullYMin;
  let yMax = fullYMax;
  const cropLines: string[] = [];
  if (fullWidth * fullHeight > PROBE_MAX_SECTION_CELLS) {
    const fitted = fitDims([fullWidth, fullHeight], PROBE_MAX_SECTION_CELLS);
    const width = fitted[0] ?? 1;
    const height = fitted[1] ?? 1;
    horizontalMax = fullHorizontalMin + width - 1;
    yMax = fullYMin + height - 1;
    const horizontalAxis = section.axis === 'x' ? 'z' : 'x';
    cropLines.push(
      `已裁剪到上限 ${String(PROBE_MAX_SECTION_CELLS)} 格：裁剪后横向 ${horizontalAxis} ${String(horizontalMin)}–${String(horizontalMax)}、` +
        `y ${String(yMin)}–${String(yMax)}（${String(width)}×${String(height)} = ${String(width * height)} 格）；` +
        `原请求横向 ${horizontalAxis} ${String(fullHorizontalMin)}–${String(fullHorizontalMax)}、` +
        `y ${String(fullYMin)}–${String(fullYMax)}（${String(fullWidth)}×${String(fullHeight)} = ${String(fullWidth * fullHeight)} 格）。`,
    );
  }

  // 先收集本剖面出现的方块规范名，按码点升序分配符号（保证跨调用稳定）。
  const names = new Set<string>();
  for (let y = yMax; y >= yMin; y -= 1) {
    throwIfProbeAborted(signal);
    for (let h = horizontalMin; h <= horizontalMax; h += 1) {
      const x = section.axis === 'x' ? section.at : h;
      const z = section.axis === 'x' ? h : section.at;
      const cell = grid.get(x, y, z);
      if (cell !== undefined) names.add(formatState(cell.state));
    }
  }
  const sorted = [...names].sort();
  const symbolOf = new Map<string, string>();
  for (const [index, name] of sorted.entries()) {
    if (index < SECTION_SYMBOLS.length) symbolOf.set(name, SECTION_SYMBOLS[index] ?? '?');
  }

  const firstSource = new Map<string, string>();
  const labelWidth = Math.max(String(yMin).length, String(yMax).length);
  const rows: string[] = [];
  for (let y = yMax; y >= yMin; y -= 1) {
    throwIfProbeAborted(signal);
    let row = '';
    for (let h = horizontalMin; h <= horizontalMax; h += 1) {
      const x = section.axis === 'x' ? section.at : h;
      const z = section.axis === 'x' ? h : section.at;
      const cell = grid.get(x, y, z);
      if (cell === undefined) {
        row += '.';
        continue;
      }
      const name = formatState(cell.state);
      row += symbolOf.get(name) ?? '?';
      if (!firstSource.has(name)) firstSource.set(name, sourceOf(cell.call, byId));
    }
    rows.push(`y=${String(y).padStart(labelWidth, ' ')} |${row}|`);
  }

  const horizontalAxis = section.axis === 'x' ? 'z' : 'x';
  const described =
    `剖面 ${section.axis}=${String(section.at)}：横向 ${horizontalAxis} ${String(horizontalMin)}–${String(horizontalMax)}（左→右），` +
    `y ${String(yMin)}–${String(yMax)}（行按 y 降序）。`;
  const legend: string[] = ['图例：', '. 空气'];
  for (const [index, name] of sorted.entries()) {
    if (index >= SECTION_SYMBOLS.length) break;
    const symbol = SECTION_SYMBOLS[index] ?? '?';
    legend.push(`${symbol} ${name} ← ${firstSource.get(name) ?? '无'}`);
  }
  const overflow = sorted.slice(SECTION_SYMBOLS.length);
  if (overflow.length > 0) {
    legend.push(`? 其余 ${String(overflow.length)} 种方块：${overflow.join('、')}`);
  }
  return { status: 'ok', text: [...cropLines, described, ...rows, ...legend].join('\n') };
}

function isCoordInRange(p: ProbePoint): boolean {
  return isSafePoint(p);
}

function pos({ x, y, z }: { x: number; y: number; z: number }): string {
  return '(' + [x, y, z].join(',') + ')';
}

/** 只供下一轮修正，不能拼入用作验收证明的原始回执。 */
function diagnosticText(diagnosis: RouteDiagnosis): string {
  if (diagnosis.kind === 'candidate') {
    const { at, requested, path } = diagnosis;
    const index = path.findIndex((p) => p.x === at.x && p.y === at.y && p.z === at.z);
    const lo = Math.max(0, index - 3);
    const hi = Math.min(path.length, index + 4);
    const sample = [
      ...(lo > 0 ? [pos(path[0] ?? at), ...(lo > 1 ? ['…'] : [])] : []),
      ...path.slice(lo, hi).map(pos),
      ...(hi < path.length ? [...(hi < path.length - 1 ? ['…'] : []), pos(path.at(-1) ?? at)] : []),
    ];
    const pending = diagnosis.unconfirmedNext ? `未接通后续路点 ${pos(diagnosis.unconfirmedNext)}。` : '';
    return `原路点 ${pos(requested)} 不能站。候选脚位 ${pos(at)}，实测可走 ${String(path.length - 1)} 步：${sample.join(' → ')}。${pending}原路线仍失败，确认用途后重新 probe。`;
  }
  const { from, to, reason, block } = diagnosis;
  const rise = diagnosis.surfaceDelta ?? to.y - from.y;
  const detail =
    reason === 'door-panel'
      ? '开启的门板挡住侧向移动，请先直穿门洞再转弯，核对门轴位置'
      : reason === 'too-high'
        ? `上升 ${String(rise)} 格，超过 1 格。检查 ${pos({ ...to, y: to.y - 1 })} 前缺少的过渡台阶`
        : reason === 'too-far-down'
          ? `下落 ${String(-rise)} 格，超过 3 格，需中间落脚点`
          : `${reason === 'missing-support' ? '缺少脚下支承' : reason === 'no-headroom' ? '跳跃或下落净空受阻' : '脚部或头部受阻'}${block ? ' ' + pos(block) : ''}`;
  return `从前一有效路点可走到 ${pos(from)}，从 ${pos(to)} 可走到后续有效路点。两侧之间${detail}。修正后按原路点重测。`;
}

/** 半开盒的上界允许等于坐标上限 + 1（那一格本身不会被查询）。 */
function isBoxInRange(box: ProbeBox): boolean {
  const [minX, minY, minZ] = box.min;
  const [maxX, maxY, maxZ] = box.max;
  return (
    Number.isSafeInteger(minX) &&
    Number.isSafeInteger(minY) &&
    Number.isSafeInteger(minZ) &&
    Number.isSafeInteger(maxX) &&
    Number.isSafeInteger(maxY) &&
    Number.isSafeInteger(maxZ) &&
    minX >= XZ_MIN &&
    minZ >= XZ_MIN &&
    minY >= Y_MIN &&
    maxX >= minX &&
    maxY >= minY &&
    maxZ >= minZ &&
    maxX <= XZ_MAX + 1 &&
    maxZ <= XZ_MAX + 1 &&
    maxY <= Y_MAX + 1
  );
}

export const FIRST_STEP_RECEIPT =
  '本版可用 view_building 的 interior 从动线起点沿第一步看，检查迎面构图、遮挡和使用线索。';
export const PASSAGE_RULE_V7 =
  '净空复核 v7。保留跨级、半砖和摆件检查。开启的门板仍有侧面碰撞，先直穿门洞再转弯。菜单与实际通行仍须在游戏实测。';
export const PASSAGE_RULE_V6 =
  '净空复核 v6。跨级检查低侧头顶的扫掠空间，保留半砖实际高度，避开有碰撞的摆件。菜单视线仅估算，须在游戏实测。';
export const PASSAGE_RULE_V2 = '净空复核 v2。避开花盆、灯笼和蜡烛，不以摆件作落脚点。';
export const PASSAGE_RULE =
  '净空复核 v5。标牌和旗帜不承重，避开海泡菜、摆件、坩埚和堆肥桶。下半砖落脚面低半格，向上高差最多一格。';
export const PASSAGE_RULE_V4 =
  '净空复核 v4。标牌和旗帜不承重，避开摆件、坩埚和堆肥桶。下半砖落脚面低半格，向上高差最多一格。';
export const PASSAGE_RULE_V3 = '净空复核 v3。避开花盆、灯笼和蜡烛。下半砖落脚面低半格，向上高差最多一格。';

/** 水不改变几何可达性。先查所有脚点，再抽查同层无阻挡且沿途有承托的水面。 */
function routeWaterReview(grid: Grid, path: readonly ProbePoint[]): string | undefined {
  for (const p of path) {
    const state = grid.get(...p)?.state;
    if (state?.name === 'water' || state?.props['waterlogged'] === 'true')
      return '涉水提醒。步行站位 [' + p.join(',') + '] 含水。几何可达不保证干燥，若承诺干路请调整后重测。';
  }
  const n = Math.min(512, path.length);
  for (let i = 0; i < n; i++) {
    const p = path[Math.floor((i * (path.length - 1)) / Math.max(1, n - 1))];
    if (!p || grid.get(...p)) continue;
    for (const [dx, dz] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ] as const) {
      for (let d = 1; d <= 7; d++) {
        const q: ProbePoint = [p[0] + d * dx, p[1], p[2] + d * dz];
        if (!isCoordInRange(q)) break;
        const block = grid.get(...q);
        if (block?.state.name === 'water')
          return (
            '涉水提醒。水体 [' +
            q.join(',') +
            '] 与步行站位 [' +
            p.join(',') +
            '] 之间同层无阻隔，有漫水风险。未模拟流体更新，若承诺干路请检查挡水边界并复测。'
          );
        if (block || !grid.get(q[0], q[1] - 1, q[2])) break;
      }
    }
  }
  return;
}

/**
 * 读取存档并执行一次 probe。points / box / section / route 恰好一个；参数已由 ProbeArgs 校验，
 * 这里仍做输入自检，避免纯函数在坏输入上抛异常。
 */
export function probeBuilding(input: ProbeInput, deps: ProbeDeps): ProbeResult {
  throwIfProbeAborted(deps.signal);
  let grid: Grid;
  try {
    grid = readArchive(deps.registry.table, input.archive).grid;
  } catch (error) {
    if (error instanceof CoreError && error.code === 'invalid-archive') {
      return { status: 'invalid-archive', text: `${header(input)}\n存档读不回：${error.message}` };
    }
    throw error;
  }
  throwIfProbeAborted(deps.signal);

  const provided = [input.points, input.box, input.section, input.route].filter((value) => value !== undefined).length;
  if (provided !== 1) {
    return {
      status: 'invalid-input',
      text: 'probe 需要且只需要 points / box / section / route 之一，没有执行。',
    };
  }

  if (input.route !== undefined) {
    const route = input.route;
    if (
      route.length < 2 ||
      route.length > 8 ||
      !route.every(isCoordInRange) ||
      new Set(route.map((p) => p.join(','))).size < 2
    ) {
      return { status: 'invalid-input', text: 'route 需要 2–8 个合法脚部坐标，至少两个不同的位置。' };
    }
    let diagnosis: RouteDiagnosis | undefined;
    let walk: ProbeResult['walk'];
    const itinerary: [number, number, number][] = [];
    const legs = measureRoute(
      grid,
      deps.registry,
      route.map(([x, y, z]) => ({ x, y, z })),
      {
        builtOnly: input.builtOnly === true,
        clearPassage: input.clearPassage ?? false,
        ...(input.builtOnly &&
        (input.clearPassage === true ||
          input.clearPassage === 'v4' ||
          input.clearPassage === 'v6' ||
          input.clearPassage === 'v7')
          ? {
              onPath: (path, leg) => {
                if (!input.firstStepReceipt && input.routeView !== 'entry') {
                  // 后续各段起点已是上一段终点。仅保留实测路径，不能跨过中间节点取景。
                  for (let i = leg === 0 ? 0 : 1; i < path.length; i++) {
                    const cell = path[i];
                    if (cell) itinerary.push([cell.x, cell.y, cell.z]);
                  }
                  return;
                }
                if (walk) return;
                const step = walkingView(grid, input.firstStepReceipt ? path.slice(0, 2) : path);
                if (step) walk = { at: step.at, next: step.next };
              },
            }
          : {}),
        onDiagnosis: (value) => {
          diagnosis = value;
        },
      },
    );
    const lines = legs.map((leg, i) => {
      const prefix = '(' + (route[i]?.join(',') ?? '') + ') → (' + (route[i + 1]?.join(',') ?? '') + ') ';
      if (leg.kind === 'walk')
        return prefix + '可达，最短 ' + String(leg.steps) + ' 步，其中落差大于 1 格 ' + String(leg.drops) + ' 次。';
      if (leg.kind === 'invalid') {
        const reason =
          typeof leg.reason === 'number'
            ? '被 y=' + String(leg.reason) + ' 的方块阻挡'
            : leg.reason === 'outside'
              ? '超出场景或高度范围'
              : '脚下没有可站支承';
        return prefix + pos(leg.at) + reason + '。';
      }
      return (
        prefix +
        (leg.kind === 'limit' ? '达到搜索上限，未核实' : '不可达') +
        '，搜索中最接近目标的站立点 ' +
        pos(leg.closest) +
        '。'
      );
    });
    throwIfProbeAborted(deps.signal);
    let routePassed = legs.every((leg) => leg.kind === 'walk');
    if (routePassed && itinerary.length && input.routeView !== 'entry') {
      const step = interiorWalkingView(grid, itinerary, input.routeView);
      if (step) walk = { at: step.at, next: step.next };
    }
    // 必须在返程复核追加站位之前取样。只有走通的正程才能用于光照建议。
    if (
      (input.routeView === 'room-v5' || input.routeView === 'room-v6' || input.routeView === 'room-v7') &&
      routePassed &&
      !walk
    )
      lines.push(
        '没有可用的近景。让使用面前至少两格同层水平相邻、头脚无遮挡且有实际地面支承。将相邻的两个格子连续列入去程再复测。',
      );
    if (input.routeView === 'room-v7' && routePassed && walk) lines.push(workSurface(grid, walk.at, walk.next));
    if (input.illumination && routePassed && itinerary.length)
      lines.push(
        lightingFeedback(
          grid,
          deps.registry,
          itinerary,
          input.nightReview ? walk?.at : undefined,
          input.waypointLight ? route : undefined,
          input.focusLight,
        ),
      );
    let failedLegs = legs;
    let checkedPoints = route;
    let returnPassed: boolean | undefined;
    if ((input.clearPassage || input.requireRoundTrip) && routePassed) {
      const reverse = [...route].reverse().map(([x, y, z]) => ({ x, y, z }));
      const review = input.reviewAccess === true && itinerary.length > 0;
      const back = measureRoute(grid, deps.registry, reverse, {
        builtOnly: input.builtOnly === true,
        clearPassage: input.clearPassage ?? false,
        onDiagnosis: (value) => {
          if (input.requireRoundTrip) diagnosis = value;
        },
        ...(review
          ? {
              onPath: (path) => {
                // 导出导览会独立寻返程。取景已完成，这里合并两程的实测站位。
                for (const { x, y, z } of path) itinerary.push([x, y, z]);
              },
            }
          : {}),
      });
      const i = back.findIndex((leg) => leg.kind !== 'walk');
      returnPassed = i === -1;
      if (input.requireRoundTrip && !returnPassed) {
        routePassed = false;
        failedLegs = back;
        checkedPoints = route.toReversed();
      }
      const start = reverse[i],
        end = reverse[i + 1];
      lines.push(
        start && end
          ? '返程复核未通过。' +
              pos(start) +
              ' → ' +
              pos(end) +
              (input.requireRoundTrip
                ? ' 未证实可达。此稿暂不满足往返要求。请检查反向抬升、落脚和头部净空，修通后按原先去程顺序复测所有必经点。'
                : ' 未证实可达。请检查落差和净空，普通游线需让玩家能走回去。如设计为单程请明确说明。')
          : '返程按反向路点逐段复核通过。',
      );
      if (review && i === -1) {
        const reminder = input.identityReview
          ? accessReview(grid, deps.registry, itinerary, input.inspectOutline)
          : routeAccessReview(
              grid,
              itinerary,
              input.clearPassage === 'v6' || input.clearPassage === 'v7'
                ? { sight: true, registry: deps.registry, ...(input.diagonal ? { diagonal: true as const } : {}) }
                : undefined,
            );
        if (reminder) lines.push(reminder);
        if (input.clearPassage === true || input.clearPassage === 'v6' || input.clearPassage === 'v7') {
          const water = routeWaterReview(grid, itinerary);
          if (water) lines.push(water);
        }
      }
    }
    const index = failedLegs.findIndex((leg) => leg.kind === 'invalid' || leg.kind === 'unreachable');
    const broken = failedLegs[index];
    let routeHint: string | undefined;
    if (broken && (broken.kind === 'invalid' || broken.kind === 'unreachable')) {
      const at = broken.kind === 'invalid' ? broken.at : broken.closest;
      const goal = checkedPoints[index + 1];
      const samples: ProbePoint[] = [];
      const sampleColumn = (x: number, z: number, y = at.y): void => {
        for (const dy of [-1, 0, 1, 2]) {
          const point: ProbePoint = [x, y + dy, z];
          if (isCoordInRange(point)) samples.push(point);
        }
      };
      if (diagnosis?.kind === 'break') {
        for (const edge of [diagnosis.from, diagnosis.to]) sampleColumn(edge.x, edge.z, edge.y);
        if (diagnosis.block) {
          const { x, y, z } = diagnosis.block;
          if (isCoordInRange([x, y, z]) && !samples.some(([sx, sy, sz]) => sx === x && sy === y && sz === z))
            samples.unshift([x, y, z]);
        }
      } else {
        sampleColumn(at.x, at.z);
        if (goal && broken.kind === 'unreachable') {
          if (goal[0] !== at.x) sampleColumn(at.x + Math.sign(goal[0] - at.x), at.z);
          if (goal[2] !== at.z) sampleColumn(at.x, at.z + Math.sign(goal[2] - at.z));
        }
      }
      if (samples.length)
        routeHint =
          (diagnosis ? diagnosticText(diagnosis) + '\n' : '') +
          '首个断点附近的最终格（支承、脚、头、跳跃净空）。先核对站位，再查邻列；用真实起点和目的地重新验证，不必把推测的每级台阶都列进 route。\n' +
          pointsText(grid, samples, callsById(grid), input.refill);
      const heights = new Set<string>();
      for (const leg of failedLegs) {
        if (leg.kind === 'invalid' && leg.nearbyY.length > 0) {
          heights.add(pos(leg.at) + ' 同列可站 y=' + leg.nearbyY.join('/'));
        }
      }
      if (heights.size > 0)
        routeHint = (routeHint ?? '') + '\n' + [...heights].join('，') + '。此处只核实可站，路线仍须按原用途重测。';
    }
    if (input.requireRoundTrip && returnPassed === false && routeHint)
      routeHint = '仅去程可达，以下按返程方向定位。\n' + routeHint;
    return {
      status: 'ok',
      routePassed,
      ...(returnPassed === undefined ? {} : { returnPassed }),
      ...(routePassed && walk ? { walk } : {}),
      ...(routeHint === undefined ? {} : { routeHint }),
      text: [
        header(input),
        ...(input.builtOnly ? ['仅允许实际方块支承，已禁用隐含地表。'] : []),
        ...(input.clearPassage
          ? [
              input.clearPassage === 'v2'
                ? PASSAGE_RULE_V2
                : input.clearPassage === 'v3'
                  ? PASSAGE_RULE_V3
                  : input.clearPassage === 'v4'
                    ? PASSAGE_RULE_V4
                    : input.clearPassage === 'v7'
                      ? PASSAGE_RULE_V7
                      : input.clearPassage === 'v6'
                        ? PASSAGE_RULE_V6
                        : PASSAGE_RULE,
            ]
          : []),
        '动线逐段核对（脚部坐标，有向，近似行走，可跳上 1 格、下落 3 格，忽略楼梯朝向，不模拟梯子）：',
        ...lines,
        ...(routePassed && walk
          ? [
              input.firstStepReceipt
                ? FIRST_STEP_RECEIPT
                : '本版 view_building 选 interior 可从沿线 [' +
                  walk.at.join(',') +
                  '] 朝 [' +
                  walk.next.join(',') +
                  '] 看。检查迎面构图、遮挡与活动线索。',
            ]
          : []),
      ].join('\n'),
    };
  }
  const byId = callsById(grid);
  if (input.points !== undefined) {
    if (input.points.length < 1 || input.points.length > PROBE_MAX_POINTS) {
      return {
        status: 'invalid-input',
        text: `points 需要 1–${String(PROBE_MAX_POINTS)} 个点，实际 ${String(input.points.length)} 个，没有执行。`,
      };
    }
    if (!input.points.every(isCoordInRange)) {
      return { status: 'invalid-input', text: 'points 里有坐标不是合法整数或越界，没有执行。' };
    }
    const text = pointsText(grid, input.points, byId, input.refill);
    throwIfProbeAborted(deps.signal);
    return { status: 'ok', text: [header(input), text].join('\n') };
  }

  if (input.box !== undefined) {
    if (!isBoxInRange(input.box)) {
      return { status: 'invalid-input', text: 'box 的 min / max 不是合法整数或越界，没有执行。' };
    }
    const result = boxText(grid, input.box, byId, deps.signal, input.refill);
    return { status: result.status, text: [header(input), result.text].join('\n') };
  }

  const section = input.section;
  if (section === undefined) {
    return { status: 'invalid-input', text: 'probe 缺少 points / box / section / route，没有执行。' };
  }
  if (!Number.isSafeInteger(section.at) || section.at < XZ_MIN || section.at > XZ_MAX) {
    return { status: 'invalid-input', text: 'section.at 不是合法整数或越界，没有执行。' };
  }
  if (section.y !== undefined) {
    const [min, max] = section.y;
    if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || min < Y_MIN || max > Y_MAX) {
      return { status: 'invalid-input', text: 'section.y 不是合法整数或越界，没有执行。' };
    }
  }
  const result = sectionText(grid, section, byId, deps.signal);
  throwIfProbeAborted(deps.signal);
  return { status: result.status, text: [header(input), result.text].join('\n') };
}

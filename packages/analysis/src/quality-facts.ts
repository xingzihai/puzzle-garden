/* 项质量事实的采集口径、类型与紧凑格式化同属一个纯模块，拆开反而共享大量内部状态。 */
/**
 * 确定性建筑质量事实（纯函数，只报数字与位置，不判合格、不入 gates、不阻断 submit）。
 *
 * 负责：从最终网格与方块注册表提取保守的明度档分布、最大同材质平墙 Top 3、洞口对齐/间距、
 * 每 roof 调用顶面高度范围与平面范围、以及剔除 roof 调用后的体量 footprint/高度/连通体计数。
 * 不负责：悬空/可达（facts.ts 已有 floating/reach 定位）；判定合格；I/O、时间、随机。
 *
 * 口径（全部是近似事实，字段注释里同步说明）：
 * - 明度档：取 BlockRegistry 的 color.rgb（source 非 none），用 sRGB 加权亮度
 *   L = (299·R + 587·G + 114·B) / 255000 分 4 档：暗 < 0.25 ≤ 中 < 0.5 ≤ 浅 < 0.75 ≤ 亮；
 *   没有颜色的实体格计入 unclassifiedCells，占比分母始终是实体格总数。
 * - 平墙：候选格为不透明 cube/wall 形状、且来源调用不是 roof / floorPlate / plinth / paving；
 *   只统计沿法向至少一侧邻格为空气 / 透明 / 非实体的暴露竖直面，实心或厚体量内部切片不入选。
 *   分别按“沿 x（法向 z=plane）”和“沿 z（法向 x=plane）”两个朝向，按 (平面, 材质) 分组后取 4-连通
 *   实体格分量；只保留宽、高都 ≥ 2 的竖直面，按实体格数降序取前 3（同数按面积为宽×高再排序）。
 * - 洞口：只从 call.api === 'opening' 的格与 grid.carved() 提取实际洞口气/填充格。call.args 仅在
 *   可完整 JSON.parse 时采信（Grid 会截断到 200 码元）；截断或缺失时由洞口周围实体墙的切向邻接推断
 *   朝向与墙厚切片，排除墙外框/雨棚空气。同一次调用里的多个洞口按 6-连通分成独立样例；无法可靠
 *   判断朝向/尺寸时计入 unresolvedCount 而不报错误数字。窗台 = 洞口最低格 y，窗顶 = 最高格 y + 1
 *   （半开）。窗台/窗顶只比较同一立面且有公共高度的窗；间距按朝向、平面与竖向重叠楼层带分组，
 *   重叠区间按并集保守处理并计入 overlapGroups。
 * - 屋面：按每个 roof 调用的格逐 (x,z) 列取最高格，报该调用顶面的最低/最高 y 与高度范围。
 *   高度范围可能包含女儿墙/山墙/装饰，不写檐口→屋脊；form 仅在完整 args 的 kind 可确认或顶面
 *   等高的平顶时给 flat/pitched，其余为 unknown（不凭高差推断坡型）。
 * - 体量：剔除来源 call.api === 'roof' 的全部格（避免外挑檐计入 footprint），统计剩余实体格的
 *   x/z 跨度、y 高度范围、不同 (x,z) 列数、6-面连通体数量；同时附存档部件表项数。
 * - 主体：地上（y>0）非流体格中按六面连通的最大一组，含屋面。不推断多栋、悬浮或重复构造的意图。
 */

import { supportsLight } from './placement.ts';
import type { BlockInfo, BlockRegistry } from '@pg/blocks/registry';
import type { Cell as GridCell, Grid } from '@pg/core/grid';

/** 质量事实输出最多行数（facts/check 文本共用）。 */
export const QUALITY_FACTS_MAX_LINES = 5;

const BAND_IDS = ['dark', 'mid', 'light', 'bright'] as const;
export type LuminanceBandId = (typeof BAND_IDS)[number];

const BAND_LABEL: Readonly<Record<LuminanceBandId, string>> = {
  dark: '暗',
  mid: '中',
  light: '浅',
  bright: '亮',
};

/** 0xRRGGBB 的加权 sRGB 亮度档（阈值 0.25 / 0.5 / 0.75，整数比较无浮点误差）。 */
export function luminanceBandOfRgb(rgb: number): LuminanceBandId {
  const r = (rgb >> 16) & 0xff;
  const g = (rgb >> 8) & 0xff;
  const b = rgb & 0xff;
  const luma = r * 299 + g * 587 + b * 114; // 0..255000
  if (luma < 63_750) return 'dark';
  if (luma < 127_500) return 'mid';
  if (luma < 191_250) return 'light';
  return 'bright';
}

export interface LuminanceBandFact {
  readonly band: LuminanceBandId;
  readonly cells: number;
  /** cells / totalCells（含无颜色格的占比分母）。 */
  readonly ratio: number;
}

export interface LuminanceFacts {
  /** 全部实体格数。 */
  readonly totalCells: number;
  /** 固定顺序：dark、mid、light、bright。 */
  readonly bands: readonly LuminanceBandFact[];
  readonly unclassifiedCells: number;
}

export interface QualityBox {
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
}

export interface FlatWallFact {
  /** 'x'：墙面沿 x 延伸、位于 z=plane；'z'：沿 z 延伸、位于 x=plane。 */
  readonly axis: 'x' | 'z';
  readonly plane: number;
  /** 沿墙方向的闭区间（axis='x' 为 x 范围，axis='z' 为 z 范围）。 */
  readonly uMin: number;
  readonly uMax: number;
  readonly yMin: number;
  readonly yMax: number;
  readonly material: string;
  /** 该连通平面内的实体格数。 */
  readonly cells: number;
  readonly widthCells: number;
  readonly heightCells: number;
  readonly bounds: QualityBox;
}

export interface WallsFacts {
  /** 按实体格数降序（同数按面积、位置、材质），最多 3 项。 */
  readonly top: readonly FlatWallFact[];
}

export type OpeningSubtype = 'window' | 'door' | 'opening';

export interface OpeningFact {
  readonly callId: number;
  readonly subtype: OpeningSubtype;
  readonly widthCells: number;
  readonly heightCells: number;
  /** 最低洞格 y。 */
  readonly sillY: number;
  /** 半开上界：最高洞格 y + 1。 */
  readonly headY: number;
  /** 'x'：洞在 z=plane 的立面；'z'：洞在 x=plane 的立面。 */
  readonly axis: 'x' | 'z';
  readonly plane: number;
  readonly bounds: QualityBox;
  readonly fill: string | null;
}

export interface OpeningAlignmentFacts {
  readonly count: number;
  readonly sillAligned: boolean;
  readonly headAligned: boolean;
  readonly sillMin: number;
  readonly sillMax: number;
  readonly sillDistinct: readonly number[];
  readonly headMin: number;
  readonly headMax: number;
  readonly headDistinct: readonly number[];
}

/** 同一立面且有公共高度的窗，至少两扇才比较；只保留第一组高差的定位，独立于 items 数量限制。 */
export interface WindowBands {
  readonly count: number;
  readonly varied: number;
  readonly example?: {
    readonly axis: 'x' | 'z';
    readonly plane: number;
    readonly alignment: OpeningAlignmentFacts;
  };
}

export interface OpeningsFacts {
  readonly count: number;
  readonly windowCount: number;
  readonly doorCount: number;
  readonly otherCount: number;
  readonly widthCells: { readonly min: number; readonly max: number; readonly distinct: readonly number[] };
  readonly heightCells: { readonly min: number; readonly max: number };
  /** 全楼窗台/窗顶原始统计，保留历史数据口径；跨立面、楼层的高差不作为不齐反馈。 */
  readonly windows: OpeningAlignmentFacts;
  /** 仅窗数 ≥ 2 时提供。 */
  readonly windowBands?: WindowBands;
  /** 同一朝向平面、同一竖向楼层带内相邻洞口净距，升序；至少 2 洞才有值。 */
  readonly spacings: readonly number[];
  /** 按位置确定性排序，最多 20 项；其余进 omitted。 */
  readonly items: readonly OpeningFact[];
  readonly omitted: number;
  /** 朝向/尺寸无法由完整参数或网格几何可靠识别的洞口调用数（计入 count/otherCount，不进宽度统计）。 */
  readonly unresolvedCount?: number;
  /** 同层同面存在沿墙方向重叠的洞口区间组数；这些区间按并集处理，内部净距不报。 */
  readonly overlapGroups?: number;
}

export type RoofForm = 'flat' | 'pitched' | 'unknown';

export interface RoofFact {
  readonly callId: number;
  readonly line: number;
  /** 顶面 (x,z) 列数。 */
  readonly topCells: number;
  /** 顶面列顶最低 y；保留旧字段名，语义等同 topMinY（不保证是檐口）。 */
  readonly eaveY: number;
  /** 顶面列顶最高 y；保留旧字段名，语义等同 topMaxY（可能含女儿墙/山墙/装饰，不保证是屋脊）。 */
  readonly ridgeY: number;
  /** 顶面高度范围差 ridgeY - eaveY（可能含女儿墙/山墙/装饰）。 */
  readonly riseCells: number;
  /** 完整参数 kind 可确认时给 flat/pitched；否则仅顶面等高时给 flat，其余 unknown（不凭高差推断坡型）。 */
  readonly form: RoofForm;
  /** 中性口径的顶面最低 y（等价于 eaveY，保留用于新调用方）。 */
  readonly topMinY?: number;
  /** 中性口径的顶面最高 y（等价于 ridgeY，可能含女儿墙/山墙/装饰）。 */
  readonly topMaxY?: number;
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
}

export interface RoofsFacts {
  /** 按调用编号升序；没有实体格的 roof 调用跳过。 */
  readonly items: readonly RoofFact[];
}

export interface MassingFacts {
  /** 参与统计的实体格数（已排除 roof 调用格）。 */
  readonly cells: number;
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
  readonly spanX: number;
  readonly spanZ: number;
  readonly minY: number;
  readonly maxY: number;
  readonly heightCells: number;
  readonly footprintColumns: number;
  readonly connectedComponents: number;
  /** grid.parts().length（存档部件表项数，不是几何连通体数）。 */
  readonly gridParts: number;
}

export interface BodyFacts {
  /** 地上非流体格总数、6-连通体数与全组闭区间外包范围。 */
  readonly totalCells: number;
  readonly connectedComponents: number;
  readonly boundsAll: QualityBox;
  /** 最大一组的实际格数与闭区间外包范围。 */
  readonly cells: number;
  readonly bounds: QualityBox;
  readonly spanX: number;
  readonly spanZ: number;
  readonly heightCells: number;
  readonly secondCells: number;
  /** 次大组内的最低实格，用于定位与主楼分离的较大构件。 */
  readonly secondAnchor?: readonly [number, number, number];
  /** 最大一组以外，最低格 y>1 且仅占 1–4 格的独立组。坐标取组内实际存在的格。 */
  readonly smallDetachedCount: number;
  readonly smallDetachedExamples: readonly (readonly [number, number, number])[];
  /** 主体中连续至少 4 片、每片至少 8 格的相同截面，按覆盖格数取最大项。 */
  readonly repeat?: {
    readonly axis: 'x' | 'y' | 'z';
    readonly start: number;
    readonly end: number;
    readonly cellsPerSlice: number;
  };
}

export interface QualityFacts {
  readonly totalCells: number;
  readonly luminance: LuminanceFacts;
  /** 花盆按脚下最终格核对，包含与下半砖之间的半格间隙。 */
  readonly potSupport?: { readonly count: number; readonly examples: readonly string[] };
  /** 吊灯检查上方，座灯检查下方。侧向接触或半砖朝向错误均不能证明承托。 */
  readonly lanternSupport?: { readonly count: number; readonly examples: readonly string[] };
  readonly walls?: WallsFacts | undefined;
  readonly openings?: OpeningsFacts | undefined;
  readonly roofs?: RoofsFacts | undefined;
  readonly massing?: MassingFacts | undefined;
  readonly body?: BodyFacts;
}

const MAX_OPENING_ITEMS = 20;
const MAT_STRIDE = 1_000_000;
const EXCLUDED_WALL_APIS: ReadonlySet<string> = new Set(['roof', 'floorPlate', 'plinth', 'paving']);
const HORIZONTAL_NEIGHBORS: readonly (readonly [number, number, number])[] = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1],
];

interface Point3 {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** 仅当 call.args 是完整可解析的 JSON 对象时返回；Grid 截断后的 `…` 一律视为不可信。 */
function parseCompleteArgs(args: string): Record<string, unknown> | undefined {
  if (args.endsWith('…')) return undefined;
  try {
    const value: unknown = JSON.parse(args);
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
    return value as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === 'string' ? value : undefined;
}

type SideName = 'north' | 'south' | 'east' | 'west';

function sideNameOf(value: string | undefined): SideName | undefined {
  return value === 'north' || value === 'south' || value === 'east' || value === 'west' ? value : undefined;
}

/** 立面 side（真实 World 放在 args.in.side；手工 defineCall 可能放在顶层 side）。 */
function openingSideOf(record: Record<string, unknown>): SideName | undefined {
  const direct = sideNameOf(stringField(record, 'side'));
  if (direct !== undefined) return direct;
  const inValue = record['in'];
  if (typeof inValue !== 'object' || inValue === null || Array.isArray(inValue)) return undefined;
  return sideNameOf(stringField(inValue as Record<string, unknown>, 'side'));
}

interface OpeningCallMeta {
  readonly complete: boolean;
  readonly fill: string | undefined;
  readonly kind: string | undefined;
  readonly side: SideName | undefined;
}

function openingMetaOf(args: string): OpeningCallMeta {
  const record = parseCompleteArgs(args);
  if (record === undefined) return { complete: false, fill: undefined, kind: undefined, side: undefined };
  return {
    complete: true,
    fill: stringField(record, 'fill'),
    kind: stringField(record, 'kind'),
    side: openingSideOf(record),
  };
}

interface CollectedOpening {
  readonly callId: number;
  readonly subtype: OpeningSubtype;
  readonly widthCells: number;
  readonly heightCells: number;
  readonly sillY: number;
  readonly headY: number;
  readonly axis: 'x' | 'z';
  readonly plane: number;
  readonly uStart: number;
  readonly uEnd: number;
  readonly bounds: QualityBox;
  readonly fill: string | null;
}

function classifyOpening(kind: string | undefined, fill: string | null): OpeningSubtype {
  if (kind === 'window') return 'window';
  if (kind === 'door' || kind === 'gate') return 'door';
  const name = fill ?? '';
  if (name.includes('glass')) return 'window';
  if (name.endsWith('_door') || name.endsWith('_fence_gate')) return 'door';
  return 'opening';
}

function axisOfSide(side: SideName): 'x' | 'z' {
  return side === 'north' || side === 'south' ? 'x' : 'z';
}

function isOpaqueWallInfo(info: BlockInfo | undefined): boolean {
  return info !== undefined && (info.shape === 'cube' || info.shape === 'wall') && !info.transparent;
}

function isFillLikeState(name: string, info: BlockInfo | undefined): boolean {
  return (
    info?.shape === 'glass' ||
    info?.shape === 'pane' ||
    info?.shape === 'door' ||
    info?.shape === 'fence_gate' ||
    name.includes('glass') ||
    name.endsWith('_door') ||
    name.endsWith('_fence_gate')
  );
}

type BlockingLookup = (x: number, y: number, z: number) => boolean;
type CellIndex = (x: number, y: number, z: number) => number;
type Extent = Pick<MassingFacts, 'minX' | 'maxX' | 'minY' | 'maxY' | 'minZ' | 'maxZ'>;

/** 平墙、连通与截面共用一个索引。四周补一格空气，六邻查找不会跨行。 */
function buildCellIndex(cells: readonly GridCell[], bounds: Extent): CellIndex {
  const { minX, minY, minZ, maxX, maxY, maxZ } = bounds;
  const x0 = minX - 1,
    y0 = minY - 1,
    z0 = minZ - 1;
  const dy = maxZ - minZ + 3;
  const dx = (maxY - minY + 3) * dy;
  const volume = (maxX - minX + 3) * dx;
  const Store = cells.length <= 65535 ? Uint16Array : Uint32Array;
  if (volume * Store.BYTES_PER_ELEMENT <= 24_000_000) {
    const data = new Store(volume);
    let id = 0;
    for (const c of cells) data[(c.x - x0) * dx + (c.y - y0) * dy + c.z - z0] = ++id;
    return (x, y, z) => (data[(x - x0) * dx + (y - y0) * dy + z - z0] ?? 0) - 1;
  }
  const key = pointKeyer(minX, maxX, minY, maxY, minZ, maxZ);
  const index = new Map<PointKey, number>();
  let id = 0;
  for (const c of cells) index.set(key(c.x, c.y, c.z), id++);
  return (x, y, z) => index.get(key(x, y, z)) ?? -1;
}

function measureLuminance(cells: readonly GridCell[], infos: readonly (BlockInfo | undefined)[]): LuminanceFacts {
  const counts: Record<LuminanceBandId, number> = { dark: 0, mid: 0, light: 0, bright: 0 };
  let unclassified = 0;
  for (let i = 0; i < cells.length; i += 1) {
    const info = infos[i];
    if (info !== undefined && info.color.source !== 'none') {
      counts[luminanceBandOfRgb(info.color.rgb)] += 1;
    } else {
      unclassified += 1;
    }
  }
  const total = cells.length;
  const bands = BAND_IDS.map((band) => ({ band, cells: counts[band], ratio: counts[band] / total }));
  return { totalCells: total, bands, unclassifiedCells: unclassified };
}

type WallComponent = FlatWallFact;

function measureWalls(
  cells: readonly GridCell[],
  infos: readonly (BlockInfo | undefined)[],
  apiById: ReadonlyMap<number, string>,
  bounds: {
    readonly minX: number;
    readonly maxX: number;
    readonly minY: number;
    readonly maxY: number;
    readonly minZ: number;
    readonly maxZ: number;
  },
  blocking: BlockingLookup,
): WallsFacts | undefined {
  const materialIds = new Map<string, number>();
  const materialNames: string[] = [];
  const groups = new Map<number, number[]>();
  const ySpan = bounds.maxY - bounds.minY + 1;
  const planeBase = Math.min(bounds.minX, bounds.minZ);
  const add = (axisIdx: 0 | 1, plane: number, u: number, y: number, matId: number): void => {
    const groupKey = ((plane - planeBase) * 2 + axisIdx) * MAT_STRIDE + matId;
    const pointKey = (u - (axisIdx === 0 ? bounds.minX : bounds.minZ)) * ySpan + (y - bounds.minY);
    const list = groups.get(groupKey);
    if (list === undefined) groups.set(groupKey, [pointKey]);
    else list.push(pointKey);
  };

  for (let i = 0; i < cells.length; i += 1) {
    const c = cells[i];
    const info = infos[i];
    if (c === undefined || info === undefined) continue;
    if (!(info.shape === 'cube' || info.shape === 'wall') || info.transparent) continue;
    const api = apiById.get(c.call);
    if (api !== undefined && EXCLUDED_WALL_APIS.has(api)) continue;
    const exposedZ = !blocking(c.x, c.y, c.z - 1) || !blocking(c.x, c.y, c.z + 1);
    const exposedX = !blocking(c.x - 1, c.y, c.z) || !blocking(c.x + 1, c.y, c.z);
    if (!exposedZ && !exposedX) continue;
    let matId = materialIds.get(c.state.name);
    if (matId === undefined) {
      matId = materialNames.length;
      materialIds.set(c.state.name, matId);
      materialNames.push(c.state.name);
    }
    // axis='x'：墙面沿 x 延伸、法向 z；axis='z'：沿 z 延伸、法向 x。
    if (exposedZ) add(0, c.z, c.x, c.y, matId);
    if (exposedX) add(1, c.x, c.z, c.y, matId);
  }

  const components: WallComponent[] = [];
  for (const [groupKey, points] of groups) {
    const matId = groupKey % MAT_STRIDE;
    const rest = Math.floor(groupKey / MAT_STRIDE);
    const axisIdx = rest % 2;
    const axis: 'x' | 'z' = axisIdx === 0 ? 'x' : 'z';
    const plane = planeBase + Math.floor(rest / 2);
    const uBase = axis === 'x' ? bounds.minX : bounds.minZ;
    const material = materialNames[matId];
    if (material === undefined) continue;
    const remaining = new Set<number>(points);
    for (const seed of points) {
      if (!remaining.has(seed)) continue;
      remaining.delete(seed);
      const queue: number[] = [seed];
      let cellCount = 0;
      let minU = Infinity;
      let maxUComp = -Infinity;
      let minYComp = Infinity;
      let maxYComp = -Infinity;
      for (const key of queue) {
        cellCount += 1;
        const u = Math.floor(key / ySpan) + uBase;
        const y = (key % ySpan) + bounds.minY;
        if (u < minU) minU = u;
        if (u > maxUComp) maxUComp = u;
        if (y < minYComp) minYComp = y;
        if (y > maxYComp) maxYComp = y;
        const neighbors = [key + ySpan, key - ySpan];
        if (y < bounds.maxY) neighbors.push(key + 1);
        if (y > bounds.minY) neighbors.push(key - 1);
        for (const nk of neighbors) {
          if (!remaining.has(nk)) continue;
          remaining.delete(nk);
          queue.push(nk);
        }
      }
      const widthCells = maxUComp - minU + 1;
      const heightCells = maxYComp - minYComp + 1;
      if (widthCells < 2 || heightCells < 2) continue;
      const min = axis === 'x' ? [minU, minYComp, plane] : [plane, minYComp, minU];
      const max = axis === 'x' ? [maxUComp, maxYComp, plane] : [plane, maxYComp, maxUComp];
      components.push({
        axis,
        plane,
        uMin: minU,
        uMax: maxUComp,
        yMin: minYComp,
        yMax: maxYComp,
        material,
        cells: cellCount,
        widthCells,
        heightCells,
        bounds: {
          min: [min[0] ?? 0, min[1] ?? 0, min[2] ?? 0],
          max: [max[0] ?? 0, max[1] ?? 0, max[2] ?? 0],
        },
      });
    }
  }
  if (components.length === 0) return undefined;
  components.sort(
    (a, b) =>
      b.cells - a.cells ||
      b.widthCells * b.heightCells - a.widthCells * a.heightCells ||
      (a.axis === b.axis ? 0 : a.axis === 'x' ? -1 : 1) ||
      a.plane - b.plane ||
      compareText(a.material, b.material) ||
      a.uMin - b.uMin ||
      a.yMin - b.yMin,
  );
  return { top: components.slice(0, 3) };
}

interface OpeningPoint extends Point3 {
  readonly stateName?: string;
}

type PointKey = number | string;

function pointKeyer(
  minX: number,
  maxX: number,
  minY: number,
  maxY: number,
  minZ: number,
  maxZ: number,
): (x: number, y: number, z: number) => PointKey {
  const x0 = minX - 1;
  const y0 = minY - 1;
  const z0 = minZ - 1;
  const sx = maxX - minX + 3;
  const sy = maxY - minY + 3;
  const sz = maxZ - minZ + 3;
  const volume = sx * sy * sz;
  if (Number.isSafeInteger(volume)) {
    return (x, y, z) => (x - x0) * sy * sz + (y - y0) * sz + (z - z0);
  }
  return (x, y, z) => `${String(x)},${String(y)},${String(z)}`;
}

function componentOpening(
  component: readonly OpeningPoint[],
  callId: number,
  meta: OpeningCallMeta,
  axis: 'x' | 'z',
  infoOf: (name: string) => BlockInfo | undefined,
): CollectedOpening {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  const solidNames = new Set<string>();
  for (const p of component) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
    if (p.z < minZ) minZ = p.z;
    if (p.z > maxZ) maxZ = p.z;
    if (p.stateName !== undefined) solidNames.add(p.stateName);
  }
  let fill: string | null;
  if (meta.fill !== undefined) {
    fill = meta.fill;
  } else if (solidNames.size === 0) {
    // 只有 carved 空气格：可确认洞内为空气（subtype 仍需 kind 才能区分门/窗）。
    fill = 'air';
  } else {
    const names = [...solidNames].sort(compareText);
    const fillLike = names.find((name) => isFillLikeState(name, infoOf(name)));
    fill = fillLike ?? (names.length === 1 ? (names[0] ?? null) : null);
  }
  const subtype = classifyOpening(meta.kind, fill);
  const widthX = maxX - minX + 1;
  const widthZ = maxZ - minZ + 1;
  const widthCells = axis === 'x' ? widthX : widthZ;
  const plane = axis === 'x' ? minZ : minX;
  const uStart = axis === 'x' ? minX : minZ;
  const uEnd = axis === 'x' ? maxX : maxZ;
  return {
    callId,
    subtype,
    widthCells,
    heightCells: maxY - minY + 1,
    sillY: minY,
    headY: maxY + 1,
    axis,
    plane,
    uStart,
    uEnd,
    bounds: { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] },
    fill,
  };
}

function windowAlignment(windowItems: readonly CollectedOpening[]): OpeningAlignmentFacts {
  const sills = [...new Set(windowItems.map((o) => o.sillY))].sort((a, b) => a - b);
  const heads = [...new Set(windowItems.map((o) => o.headY))].sort((a, b) => a - b);
  return {
    count: windowItems.length,
    sillAligned: windowItems.length >= 2 && sills.length === 1,
    headAligned: windowItems.length >= 2 && heads.length === 1,
    sillMin: sills[0] ?? 0,
    sillMax: sills[sills.length - 1] ?? 0,
    sillDistinct: sills,
    headMin: heads[0] ?? 0,
    headMax: heads[heads.length - 1] ?? 0,
    headDistinct: heads,
  };
}

/** 输入已按窗台高度排序。组内须至少共享一层 y，避免通高洞口把上下两排窗串到一起。 */
function measureWindowBands(byY: readonly CollectedOpening[]): WindowBands {
  let count = 0;
  let varied = 0;
  let example: WindowBands['example'];
  let band: CollectedOpening[] = [];
  let minHead = Infinity;
  const finish = (): void => {
    const first = band[0];
    if (first === undefined || band.length < 2) return;
    count += 1;
    if (band.every((o) => o.sillY === first.sillY && o.headY === first.headY)) return;
    varied += 1;
    example ??= { axis: first.axis, plane: first.plane, alignment: windowAlignment(band) };
  };
  for (const o of byY) {
    if (o.subtype !== 'window') continue;
    if (o.sillY >= minHead) {
      finish();
      band = [];
      minHead = Infinity;
    }
    band.push(o);
    minHead = Math.min(minHead, o.headY);
  }
  finish();
  return { count, varied, ...(example === undefined ? {} : { example }) };
}

function measureOpenings(
  grid: Grid,
  cells: readonly GridCell[],
  calls: readonly { readonly id: number; readonly api: string; readonly args: string }[],
  infoOf: (name: string) => BlockInfo | undefined,
): OpeningsFacts | undefined {
  const metas = new Map<number, OpeningCallMeta>();
  for (const call of calls) {
    if (call.api !== 'opening') continue;
    metas.set(call.id, openingMetaOf(call.args));
  }
  if (metas.size === 0) return undefined;

  const rawByCall = new Map<number, OpeningPoint[]>();
  const pushPoint = (callId: number, point: OpeningPoint): void => {
    const list = rawByCall.get(callId);
    if (list === undefined) rawByCall.set(callId, [point]);
    else list.push(point);
  };
  for (const c of cells) {
    if (!metas.has(c.call)) continue;
    pushPoint(c.call, { x: c.x, y: c.y, z: c.z, stateName: c.state.name });
  }
  for (const carved of grid.carved()) {
    if (metas.has(carved.call)) pushPoint(carved.call, { x: carved.x, y: carved.y, z: carved.z });
  }

  const neighborCell = (x: number, y: number, z: number): GridCell | undefined => {
    try {
      return grid.get(x, y, z);
    } catch {
      return undefined;
    }
  };
  const hostWallAt = (callId: number, x: number, y: number, z: number): boolean => {
    const cell = neighborCell(x, y, z);
    if (cell === undefined || cell.call === callId) return false;
    return isOpaqueWallInfo(infoOf(cell.state.name));
  };
  const horizontalContacts = (
    callId: number,
    points: readonly OpeningPoint[],
  ): { readonly x: number; readonly z: number } => {
    let x = 0;
    let z = 0;
    for (const p of points) {
      if (hostWallAt(callId, p.x - 1, p.y, p.z)) x += 1;
      if (hostWallAt(callId, p.x + 1, p.y, p.z)) x += 1;
      if (hostWallAt(callId, p.x, p.y, p.z - 1)) z += 1;
      if (hostWallAt(callId, p.x, p.y, p.z + 1)) z += 1;
    }
    return { x, z };
  };

  const collected: CollectedOpening[] = [];
  let unresolved = 0;
  for (const [callId, raw] of rawByCall) {
    const meta = metas.get(callId);
    if (meta === undefined || raw.length === 0) continue;
    const solidPoints = raw.filter((p) => p.stateName !== undefined);
    const carvedPoints = raw.filter((p) => p.stateName === undefined);
    const fillBase = meta.fill === undefined ? undefined : meta.fill.split('[')[0];
    const fillLikePoints = (): OpeningPoint[] =>
      solidPoints.filter((p) => p.stateName !== undefined && isFillLikeState(p.stateName, infoOf(p.stateName)));

    // 1) 朝向：完整 args 的 side 直接可用（镜像不改变立面轴向）；否则用洞内填充/空气格的
    //    切向实体墙邻接判断：法向两侧是空气/洞，墙只在切向一侧邻接洞的边界格。
    let axis: 'x' | 'z' | undefined;
    if (meta.side !== undefined) axis = axisOfSide(meta.side);
    if (axis === undefined) {
      let anchors: OpeningPoint[] = [];
      if (meta.fill !== undefined && meta.fill !== 'air' && fillBase !== undefined) {
        anchors = solidPoints.filter((p) => p.stateName === fillBase);
      }
      if (anchors.length === 0) anchors = fillLikePoints();
      if (anchors.length === 0) anchors = carvedPoints;
      if (anchors.length > 0) {
        const contacts = horizontalContacts(callId, anchors);
        if (contacts.x > contacts.z) axis = 'x';
        else if (contacts.z > contacts.x) axis = 'z';
      }
    }
    if (axis === undefined) {
      unresolved += 1;
      continue;
    }

    // 2) 墙厚切片：沿切向邻接实体墙的格所在法向坐标即墙身切片；墙外的框/雨棚/净空空气
    //    所在法向坐标没有实体墙切向邻接，因而不会扩大洞口 bounds/plane。
    const slabCoords = new Set<number>();
    for (const p of raw) {
      const hasWall =
        axis === 'x'
          ? hostWallAt(callId, p.x - 1, p.y, p.z) || hostWallAt(callId, p.x + 1, p.y, p.z)
          : hostWallAt(callId, p.x, p.y, p.z - 1) || hostWallAt(callId, p.x, p.y, p.z + 1);
      if (hasWall) slabCoords.add(axis === 'x' ? p.z : p.x);
    }
    let filtered: OpeningPoint[];
    if (slabCoords.size > 0) {
      filtered = raw.filter((p) => slabCoords.has(axis === 'x' ? p.z : p.x));
    } else if (meta.complete) {
      // 手工/无墙夹具：完整参数可确认 fill 时只取实际填充或挖空格；不把框/雨棚当洞。
      if (meta.fill !== undefined && meta.fill !== 'air') {
        const matched = fillBase === undefined ? [] : solidPoints.filter((p) => p.stateName === fillBase);
        filtered = matched.length > 0 ? matched : fillLikePoints();
      } else if (meta.fill === 'air') {
        filtered = carvedPoints;
      } else {
        const fillLike = fillLikePoints();
        filtered = fillLike.length > 0 ? fillLike : carvedPoints;
      }
    } else {
      const fillLike = fillLikePoints();
      if (fillLike.length > 0) {
        filtered = fillLike;
      } else {
        unresolved += 1;
        continue;
      }
    }
    if (filtered.length === 0) {
      unresolved += 1;
      continue;
    }

    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const p of filtered) {
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
      if (p.z < minZ) minZ = p.z;
      if (p.z > maxZ) maxZ = p.z;
    }
    const keyOf = pointKeyer(minX, maxX, minY, maxY, minZ, maxZ);
    const at = new Map<PointKey, OpeningPoint>();
    for (const p of filtered) {
      const k = keyOf(p.x, p.y, p.z);
      if (!at.has(k)) at.set(k, p);
    }
    const remaining = new Set<PointKey>(at.keys());
    for (const startKey of [...at.keys()]) {
      if (!remaining.has(startKey)) continue;
      remaining.delete(startKey);
      const start = at.get(startKey);
      if (start === undefined) continue;
      const queue: OpeningPoint[] = [start];
      const component: OpeningPoint[] = [];
      for (const current of queue) {
        component.push(current);
        for (const [dx, dy, dz] of HORIZONTAL_NEIGHBORS) {
          const nk = keyOf(current.x + dx, current.y + dy, current.z + dz);
          if (!remaining.has(nk)) continue;
          remaining.delete(nk);
          const next = at.get(nk);
          if (next !== undefined) queue.push(next);
        }
      }
      if (component.length > 0) collected.push(componentOpening(component, callId, meta, axis, infoOf));
    }
  }
  if (collected.length === 0 && unresolved === 0) return undefined;

  collected.sort(
    (a, b) =>
      (a.axis === b.axis ? 0 : a.axis === 'x' ? -1 : 1) ||
      a.plane - b.plane ||
      a.uStart - b.uStart ||
      a.sillY - b.sillY ||
      a.uEnd - b.uEnd ||
      a.callId - b.callId ||
      compareText(a.subtype, b.subtype),
  );

  const windowItems = collected.filter((o) => o.subtype === 'window');
  const doorCount = collected.filter((o) => o.subtype === 'door').length;
  const windows = windowAlignment(windowItems);

  const widths = [...new Set(collected.map((o) => o.widthCells))].sort((a, b) => a - b);
  let heightMin = 0;
  let heightMax = 0;
  if (collected.length > 0) {
    heightMin = Infinity;
    heightMax = -Infinity;
    for (const o of collected) {
      if (o.heightCells < heightMin) heightMin = o.heightCells;
      if (o.heightCells > heightMax) heightMax = o.heightCells;
    }
  }

  const spacingGroups = new Map<string, CollectedOpening[]>();
  for (const o of collected) {
    const key = `${o.axis}|${String(o.plane)}`;
    const list = spacingGroups.get(key);
    if (list === undefined) spacingGroups.set(key, [o]);
    else list.push(o);
  }
  const spacings: number[] = [];
  let overlapGroups = 0;
  let comparedBands = 0;
  let variedBands = 0;
  let example: WindowBands['example'];
  for (const list of spacingGroups.values()) {
    if (list.length < 2) continue;
    // 按竖向区间重叠聚成楼层带，避免把上下层洞口用 uStart 相邻错配净距。
    const byY = [...list].sort(
      (a, b) => a.sillY - b.sillY || a.headY - b.headY || a.uStart - b.uStart || a.uEnd - b.uEnd || a.callId - b.callId,
    );
    const bands = measureWindowBands(byY);
    comparedBands += bands.count;
    variedBands += bands.varied;
    example ??= bands.example;
    const floors: CollectedOpening[][] = [];
    let floor: CollectedOpening[] = [];
    let floorMaxHead = -Infinity;
    for (const o of byY) {
      if (floor.length === 0) {
        floor = [o];
        floorMaxHead = o.headY;
      } else if (o.sillY < floorMaxHead) {
        floor.push(o);
        if (o.headY > floorMaxHead) floorMaxHead = o.headY;
      } else {
        floors.push(floor);
        floor = [o];
        floorMaxHead = o.headY;
      }
    }
    if (floor.length > 0) floors.push(floor);
    for (const band of floors) {
      if (band.length < 2) continue;
      const sorted = [...band].sort(
        (a, b) => a.uStart - b.uStart || a.uEnd - b.uEnd || a.sillY - b.sillY || a.callId - b.callId,
      );
      // 重叠区间保守按并集合并，跳过内部配对并计数；只报不同并集簇之间的净距。
      const merged: { start: number; end: number }[] = [];
      let hadOverlap = false;
      for (const o of sorted) {
        const last = merged[merged.length - 1];
        if (last !== undefined && o.uStart <= last.end) {
          if (o.uEnd > last.end) last.end = o.uEnd;
          hadOverlap = true;
        } else {
          merged.push({ start: o.uStart, end: o.uEnd });
        }
      }
      if (hadOverlap) overlapGroups += 1;
      for (let i = 1; i < merged.length; i += 1) {
        const prev = merged[i - 1];
        const next = merged[i];
        if (prev === undefined || next === undefined) continue;
        const gap = next.start - prev.end - 1;
        if (gap >= 0) spacings.push(gap);
      }
    }
  }
  spacings.sort((a, b) => a - b);

  const items: OpeningFact[] = collected.slice(0, MAX_OPENING_ITEMS).map((o) => ({
    callId: o.callId,
    subtype: o.subtype,
    widthCells: o.widthCells,
    heightCells: o.heightCells,
    sillY: o.sillY,
    headY: o.headY,
    axis: o.axis,
    plane: o.plane,
    bounds: o.bounds,
    fill: o.fill,
  }));
  return {
    count: collected.length + unresolved,
    windowCount: windowItems.length,
    doorCount,
    otherCount: collected.length - windowItems.length - doorCount + unresolved,
    widthCells: {
      min: widths[0] ?? 0,
      max: widths[widths.length - 1] ?? 0,
      distinct: widths,
    },
    heightCells: { min: heightMin, max: heightMax },
    windows,
    ...(windows.count < 2
      ? {}
      : {
          windowBands: { count: comparedBands, varied: variedBands, ...(example === undefined ? {} : { example }) },
        }),
    spacings,
    items,
    omitted: Math.max(0, collected.length - items.length),
    ...(unresolved > 0 ? { unresolvedCount: unresolved } : {}),
    ...(overlapGroups > 0 ? { overlapGroups } : {}),
  };
}

function measuredRoofForm(kind: string | undefined, topMinY: number, topMaxY: number): RoofForm {
  if (kind === 'flat') return 'flat';
  if (kind === 'gable' || kind === 'hip' || kind === 'pyramid' || kind === 'shed') return 'pitched';
  // 截断/缺参数时不从高差推断坡型：只有顶面等高才给 flat，其余保守标 unknown。
  return topMinY === topMaxY ? 'flat' : 'unknown';
}

function measureRoofs(
  cells: readonly GridCell[],
  calls: readonly { readonly id: number; readonly api: string; readonly line: number; readonly args: string }[],
  bounds: { readonly minX: number; readonly maxX: number; readonly minZ: number; readonly maxZ: number },
): RoofsFacts | undefined {
  const roofCalls = calls.filter((call) => call.api === 'roof');
  if (roofCalls.length === 0) return undefined;
  const roofIds = new Set(roofCalls.map((call) => call.id));
  const zSpan = bounds.maxZ - bounds.minZ + 1;
  const topByCall = new Map<number, Map<number, number>>();
  for (const c of cells) {
    if (!roofIds.has(c.call)) continue;
    const colKey = (c.x - bounds.minX) * zSpan + (c.z - bounds.minZ);
    let columns = topByCall.get(c.call);
    if (columns === undefined) {
      columns = new Map();
      topByCall.set(c.call, columns);
    }
    const previous = columns.get(colKey);
    if (previous === undefined || c.y > previous) columns.set(colKey, c.y);
  }
  const items: RoofFact[] = [];
  for (const call of roofCalls) {
    const columns = topByCall.get(call.id);
    if (columns === undefined || columns.size === 0) continue;
    let eaveY = Infinity;
    let ridgeY = -Infinity;
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const [colKey, y] of columns) {
      if (y < eaveY) eaveY = y;
      if (y > ridgeY) ridgeY = y;
      const x = bounds.minX + Math.floor(colKey / zSpan);
      const z = bounds.minZ + (colKey % zSpan);
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
    const args = parseCompleteArgs(call.args);
    const kind = args === undefined ? undefined : stringField(args, 'kind');
    items.push({
      callId: call.id,
      line: call.line,
      topCells: columns.size,
      eaveY,
      ridgeY,
      riseCells: ridgeY - eaveY,
      form: measuredRoofForm(kind, eaveY, ridgeY),
      topMinY: eaveY,
      topMaxY: ridgeY,
      minX,
      maxX,
      minZ,
      maxZ,
    });
  }
  if (items.length === 0) return undefined;
  items.sort((a, b) => a.callId - b.callId);
  return { items };
}

/** 下标 0 也可以是根，父下标存成正数 i+1。0 是未参与，负数是根的格数取反。 */
function rootOf(roots: Int32Array, i: number): number {
  let next = (roots[i] ?? 0) - 1;
  while (next >= 0) {
    const up = roots[next] ?? 0;
    if (up <= 0) return next;
    roots[i] = up;
    i = next;
    next = up - 1;
  }
  return i;
}

/** 以组内最低的格作定位点，同高取 x、z 最小格。结果不依赖区块写入顺序。 */
function comparePoint(a: Point3, b: Point3): number {
  return a.y - b.y || a.x - b.x || a.z - b.z;
}

function joinGroups(roots: Int32Array, cells: readonly GridCell[], i: number, j: number): void {
  if (!roots[i] || !roots[j]) return;
  let a = rootOf(roots, i);
  let b = rootOf(roots, j);
  if (a === b) return;
  const first = cells[a],
    second = cells[b];
  if (!first || !second) return;
  if (comparePoint(first, second) > 0) {
    const swap = a;
    a = b;
    b = swap;
  }
  roots[a] = (roots[a] ?? 0) + (roots[b] ?? 0);
  roots[b] = a + 1;
}

/** 相邻片格数相等且前片每一格都在后片同位置找到相同状态。只按实际连通体跨度分配。 */
function repeatedSlices(cells: readonly GridCell[], links: Uint8Array, bounds: QualityBox): BodyFacts['repeat'] {
  const { min, max } = bounds;
  const xLen = max[0] - min[0] + 1,
    yLen = max[1] - min[1] + 1,
    zLen = max[2] - min[2] + 1;
  const sizes = new Int32Array(xLen + yLen + zLen);
  const matches = new Int32Array(sizes.length);
  for (let i = 0; i < cells.length; i++) {
    const flags = links[i] ?? 0;
    if (!(flags & 8)) continue;
    const c = cells[i];
    if (!c) continue;
    const x = c.x - min[0],
      y = c.y - min[1] + xLen,
      z = c.z - min[2] + xLen + yLen;
    sizes[x] = (sizes[x] ?? 0) + 1;
    sizes[y] = (sizes[y] ?? 0) + 1;
    sizes[z] = (sizes[z] ?? 0) + 1;
    if (flags & 1) matches[x] = (matches[x] ?? 0) + 1;
    if (flags & 2) matches[y] = (matches[y] ?? 0) + 1;
    if (flags & 4) matches[z] = (matches[z] ?? 0) + 1;
  }
  let best = 0;
  let repeat: BodyFacts['repeat'];
  for (const [axis, offset, span, origin] of [
    ['y', xLen, yLen, min[1]],
    ['x', 0, xLen, min[0]],
    ['z', xLen + yLen, zLen, min[2]],
  ] as const) {
    let start = 0;
    for (let end = 0; end < span; end++) {
      const k = offset + end;
      const n = sizes[k] ?? 0;
      if (end + 1 < span && matches[k] === n && sizes[k + 1] === n) continue;
      const length = end - start + 1;
      if (n >= 8 && length >= 4 && n * length > best) {
        best = n * length;
        repeat = { axis, start: start + origin, end: end + origin, cellsPerSlice: n };
      }
      start = end + 1;
    }
  }
  return repeat;
}

/** 只对实体格建并查集，正向三邻各查一次，同时统计原体量与地上主连通体。 */
function measureMassing(
  grid: Grid,
  cells: readonly GridCell[],
  infos: readonly (BlockInfo | undefined)[],
  apiById: ReadonlyMap<number, string>,
  at: CellIndex,
  extent: Extent,
) {
  const mass = new Int32Array(cells.length);
  const above = new Int32Array(cells.length);
  // 低三位记录 x、y、z 正方向相邻格是否同状态，第四位标记是否属于最大组。
  const links = new Uint8Array(cells.length);
  const footprint = new Set<number>();
  let minX = Infinity,
    minY = Infinity,
    minZ = Infinity,
    maxX = -Infinity,
    maxY = -Infinity,
    maxZ = -Infinity;
  let massCells = 0,
    totalCells = 0,
    same = true;
  for (let i = 0; i < cells.length; i++) {
    const c = cells[i];
    if (!c) continue;
    const include = apiById.get(c.call) !== 'roof';
    const body = c.y > 0 && infos[i]?.shape !== 'fluid';
    if (include !== body) same = false;
    if (body) {
      above[i] = -1;
      totalCells++;
    }
    if (!include) continue;
    mass[i] = -1;
    massCells++;
    minX = Math.min(minX, c.x);
    maxX = Math.max(maxX, c.x);
    minY = Math.min(minY, c.y);
    maxY = Math.max(maxY, c.y);
    minZ = Math.min(minZ, c.z);
    maxZ = Math.max(maxZ, c.z);
    footprint.add((c.x - extent.minX) * (extent.maxZ - extent.minZ + 1) + c.z - extent.minZ);
  }
  const join = (i: number, j: number, bit: number): number => {
    if (j < 0) return 0;
    if (!same) joinGroups(mass, cells, i, j);
    joinGroups(above, cells, i, j);
    // Grid 的状态由同一调色板按 canonical 去重，朝向等属性不同也不会判成同一格。
    return cells[i]?.state === cells[j]?.state ? bit : 0;
  };
  for (let i = 0; i < cells.length; i++) {
    const c = cells[i];
    if (!c) continue;
    const { x, y, z } = c;
    links[i] = join(i, at(x + 1, y, z), 1) | join(i, at(x, y + 1, z), 2) | join(i, at(x, y, z + 1), 4);
  }
  let connectedComponents = 0,
    massGroups = 0,
    main = -1,
    largest = 0,
    secondCells = 0,
    small = 0;
  const examples: GridCell[] = [];
  let second: GridCell | undefined;
  for (let i = 0; i < cells.length; i++) {
    if ((mass[i] ?? 0) < 0) massGroups++;
    const size = -(above[i] ?? 0);
    if (size <= 0) continue;
    connectedComponents++;
    const c = cells[i];
    if (!c) continue;
    if (size <= 4 && c.y > 1) {
      small++;
      if (!examples[2] || comparePoint(c, examples[2]) < 0) {
        examples.push(c);
        examples.sort(comparePoint);
        if (examples.length > 3) examples.pop();
      }
    }
    const earlier = cells[main];
    if (size > largest || (size === largest && earlier && comparePoint(c, earlier) < 0)) {
      second = earlier;
      main = i;
      secondCells = largest;
      largest = size;
    } else if (size > secondCells || (size === secondCells && second && comparePoint(c, second) < 0)) {
      secondCells = size;
      second = c;
    }
  }
  const massing: MassingFacts | undefined = massCells
    ? {
        cells: massCells,
        minX,
        maxX,
        minZ,
        maxZ,
        spanX: maxX - minX + 1,
        spanZ: maxZ - minZ + 1,
        minY,
        maxY,
        heightCells: maxY - minY + 1,
        footprintColumns: footprint.size,
        connectedComponents: same ? connectedComponents : massGroups,
        gridParts: grid.parts().length,
      }
    : undefined;
  const anchor = cells[main];
  if (!anchor) return { massing };
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  const allMin: [number, number, number] = [...min];
  const allMax: [number, number, number] = [...max];
  for (let i = 0; i < cells.length; i++) {
    if (!above[i]) continue;
    const c = cells[i];
    if (!c) continue;
    const primary = connectedComponents === 1 || rootOf(above, i) === main;
    if (primary) links[i] = (links[i] ?? 0) | 8;
    const low = primary ? min : allMin;
    const high = primary ? max : allMax;
    low[0] = Math.min(low[0], c.x);
    high[0] = Math.max(high[0], c.x);
    low[1] = Math.min(low[1], c.y);
    high[1] = Math.max(high[1], c.y);
    low[2] = Math.min(low[2], c.z);
    high[2] = Math.max(high[2], c.z);
  }
  for (const k of [0, 1, 2] as const) {
    allMin[k] = Math.min(min[k], allMin[k]);
    allMax[k] = Math.max(max[k], allMax[k]);
  }
  const bounds = { min, max };
  const repeat = largest >= 32 ? repeatedSlices(cells, links, bounds) : undefined;
  const body: BodyFacts = {
    totalCells,
    connectedComponents,
    boundsAll: { min: allMin, max: allMax },
    cells: largest,
    secondCells,
    ...(second ? { secondAnchor: [second.x, second.y, second.z] as const } : {}),
    bounds,
    spanX: max[0] - min[0] + 1,
    heightCells: max[1] - min[1] + 1,
    spanZ: max[2] - min[2] + 1,
    smallDetachedCount: small - Number(largest <= 4 && anchor.y > 1),
    smallDetachedExamples: examples
      .filter((c) => c !== anchor)
      .slice(0, 2)
      .map(({ x, y, z }) => [x, y, z]),
    ...(repeat ? { repeat } : {}),
  };
  return { massing, body };
}

/**
 * 计算确定性质量事实。空网格返回 undefined；无法识别的方块在对应统计里跳过，不抛给调用方
 * （调用方注入的 registry 方法自身异常除外，由 check.ts 的独立 try/catch 降级）。
 */
export function measureQualityFacts(grid: Grid, registry: BlockRegistry): QualityFacts | undefined {
  const cells = [...grid.cells()];
  if (cells.length === 0) return undefined;
  const calls = grid.calls();
  const apiById = new Map<number, string>();
  for (const call of calls) apiById.set(call.id, call.api);

  const infoCache = new Map<string, BlockInfo | null>();
  const infoOf = (name: string): BlockInfo | undefined => {
    let cached = infoCache.get(name);
    if (cached === undefined) {
      cached = registry.get(name) ?? null;
      infoCache.set(name, cached);
    }
    return cached ?? undefined;
  };
  const infos: (BlockInfo | undefined)[] = new Array<BlockInfo | undefined>(cells.length);
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < cells.length; i += 1) {
    const c = cells[i];
    if (c === undefined) continue;
    infos[i] = infoOf(c.state.name);
    if (c.x < minX) minX = c.x;
    if (c.x > maxX) maxX = c.x;
    if (c.y < minY) minY = c.y;
    if (c.y > maxY) maxY = c.y;
    if (c.z < minZ) minZ = c.z;
    if (c.z > maxZ) maxZ = c.z;
  }
  const bounds = { minX, maxX, minY, maxY, minZ, maxZ };
  const lamps = { count: 0, examples: [] as string[] };
  const pots = { count: 0, examples: [] as string[] };
  for (const { state, x, y, z } of cells) {
    const isPot = state.name === 'flower_pot' || state.name.startsWith('potted_') || state.name === 'decorated_pot';
    if (!isPot && state.name !== 'lantern' && state.name !== 'soul_lantern') continue;
    const hanging = state.props['hanging'] === 'true';
    const supportY = y + (hanging ? 1 : -1);
    const neighbour = supportY < minY || supportY > maxY ? undefined : grid.get(x, supportY, z)?.state;
    const name = neighbour?.name;
    // 规范状态会省略默认属性。座灯和花盆要接触下格顶面，吊灯要接触上格底面。
    const slab =
      neighbour && infoOf(neighbour.name)?.shape === 'slab'
        ? (neighbour.props['type'] ?? registry.table.blocks.get(neighbour.name)?.props.get('type')?.default)
        : undefined;
    const gap = slab === (hanging ? 'top' : 'bottom');
    // 花盆按视觉接触检查。灯笼按真实状态上的中心支点检查，栅栏、锁链和楼梯的方向可能影响承托。
    if (!isPot && supportsLight(grid, neighbour, hanging) === true) continue;
    if (
      isPot &&
      !gap &&
      name &&
      name !== 'water' &&
      name !== 'lava' &&
      name !== 'flower_pot' &&
      !name.startsWith('potted_') &&
      name !== 'lantern' &&
      name !== 'soul_lantern'
    )
      continue;
    const support = isPot ? pots : lamps;
    support.count++;
    const examples = support.examples;
    const base = `[${[x, y, z].join(',')}] ${hanging ? '上' : '下'}方为 ${name ?? 'air'}`;
    const sample = gap ? `${base}[type=${slab}]，相隔 0.5 格` : base;
    // 不依赖 chunk 的插入顺序，只保留前三个定位点。
    examples.push(sample);
    examples.sort();
    if (examples.length > 3) examples.pop();
  }

  const luminance = measureLuminance(cells, infos);
  const at = buildCellIndex(cells, bounds);
  const blocking: BlockingLookup = (x, y, z) => {
    const i = at(x, y, z);
    return i >= 0 && (infos[i] === undefined || isOpaqueWallInfo(infos[i]));
  };
  const walls = measureWalls(cells, infos, apiById, bounds, blocking);
  const openings = measureOpenings(grid, cells, calls, infoOf);
  const roofs = measureRoofs(cells, calls, bounds);
  const { massing, body } = measureMassing(grid, cells, infos, apiById, at, bounds);
  return {
    totalCells: cells.length,
    luminance,
    ...(lamps.count ? { lanternSupport: lamps } : {}),
    ...(pots.count ? { potSupport: pots } : {}),
    ...(walls === undefined ? {} : { walls }),
    ...(openings === undefined ? {} : { openings }),
    ...(roofs === undefined ? {} : { roofs }),
    ...(massing === undefined ? {} : { massing }),
    ...(body === undefined ? {} : { body }),
  };
}

const pct = (part: number, total: number): string => `${((part / total) * 100).toFixed(1)}%`;

function bodyText(body: BodyFacts): string {
  const { spanX, spanZ, heightCells, bounds, repeat } = body;
  const result = [
    `地上主连通体（y>0 非流体，含屋面）${String(body.cells)}/${String(body.totalCells)} 格，` +
      `x×y×z=${[spanX, heightCells, spanZ].join('×')}，[${bounds.min.join(',')}]–[${bounds.max.join(',')}]`,
  ];
  if (body.connectedComponents > 1) {
    const { min, max } = body.boundsAll;
    const outer = ([0, 1, 2] as const).some((k) => min[k] !== bounds.min[k] || max[k] !== bounds.max[k])
      ? `（合计范围 [${min.join(',')}]–[${max.join(',')}]）`
      : '';
    const point = body.secondAnchor && body.secondCells > 4 ? `，最低格 [${body.secondAnchor.join(',')}]` : '';
    result.push(`地上共 ${String(body.connectedComponents)} 组${outer}，次大 ${String(body.secondCells)} 格${point}`);
  }
  if (body.smallDetachedCount) {
    const samples = body.smallDetachedExamples.map((p) => `[${p.join(',')}]`).join('、');
    result.push(`主组外 y>1 的 1–4 格独立组 ${String(body.smallDetachedCount)} 个，例 ${samples}`);
  }
  if (repeat)
    result.push(
      `主连通体 ${repeat.axis}=${String(repeat.start)}–${String(repeat.end)} 截面连续相同，每片 ${String(repeat.cellsPerSlice)} 格`,
    );
  return result.join('，') + '。';
}

function windowAlignmentText(w: OpeningAlignmentFacts): string {
  const sill = w.sillAligned
    ? `窗台对齐 y=${String(w.sillMin)}`
    : `窗台不齐 y ${String(w.sillMin)}–${String(w.sillMax)}（${String(w.sillDistinct.length)} 个值）`;
  const head = w.headAligned
    ? `窗顶对齐 y=${String(w.headMax)}`
    : `窗顶不齐 y ${String(w.headMin)}–${String(w.headMax)}（${String(w.headDistinct.length)} 个值）`;
  return `${sill}，${head}`;
}

/** 质量事实的紧凑文本行：最多 {@link QUALITY_FACTS_MAX_LINES} 行，只写数字与位置，不判合格。 */
export function qualityFactLines(facts: QualityFacts): readonly string[] {
  const lines: string[] = [];
  const lb = facts.luminance;
  const total = lb.totalCells;
  const bandText = lb.bands
    .map((band) => `${BAND_LABEL[band.band]} ${String(band.cells)}（${pct(band.cells, total)}）`)
    .join('、');
  const unknown =
    lb.unclassifiedCells > 0 ? `、无颜色 ${String(lb.unclassifiedCells)}（${pct(lb.unclassifiedCells, total)}）` : '';
  const support = facts.lanternSupport;
  const lights = support ? `灯笼承托需复核 ${String(support.count)} 处，${support.examples.join('、')}。` : '';
  const pots = facts.potSupport;
  const display = pots ? '花盆承托需复核 ' + String(pots.count) + ' 处，' + pots.examples.join('、') + '。' : '';
  lines.push(`质量·明度：总格 ${String(total)}；${bandText}${unknown}。${lights}${display}`);

  const walls = facts.walls;
  if (walls !== undefined && walls.top.length > 0) {
    const entries = walls.top.map((w) => {
      const dir = w.axis === 'x' ? `沿x z=${String(w.plane)}` : `沿z x=${String(w.plane)}`;
      const span = w.axis === 'x' ? `x ${String(w.uMin)}–${String(w.uMax)}` : `z ${String(w.uMin)}–${String(w.uMax)}`;
      return (
        `${w.material} ${dir}（${span}，y ${String(w.yMin)}–${String(w.yMax)}，` +
        `${String(w.cells)} 格，${String(w.widthCells)}×${String(w.heightCells)}）`
      );
    });
    lines.push(`质量·平墙 Top3：${entries.join('；')}。`);
  }

  const o = facts.openings;
  if (o !== undefined) {
    const sub: string[] = [];
    if (o.windowCount > 0) sub.push(`窗 ${String(o.windowCount)}`);
    if (o.doorCount > 0) sub.push(`门 ${String(o.doorCount)}`);
    if (o.otherCount > 0) sub.push(`其他 ${String(o.otherCount)}`);
    const parts: string[] = [];
    const w = o.windows;
    if (w.count >= 2) {
      const bands = o.windowBands;
      if (bands === undefined) {
        parts.push(windowAlignmentText(w));
      } else if (bands.count === 0) {
        parts.push(
          `窗台 y ${String(w.sillMin)}–${String(w.sillMax)}，窗顶 y ${String(w.headMin)}–${String(w.headMax)}（无同面竖向重叠的窗对）`,
        );
      } else if (bands.example !== undefined) {
        const { axis, plane, alignment } = bands.example;
        const at = `${axis === 'x' ? 'z' : 'x'}=${String(plane)}`;
        parts.push(
          `同面竖向重叠的窗共 ${String(bands.count)} 组，${String(bands.varied)} 组有高差（例 ${at}，${windowAlignmentText(alignment)}）`,
        );
      } else if (w.sillAligned && w.headAligned) {
        parts.push(windowAlignmentText(w));
      } else {
        parts.push(`同面竖向重叠的窗共 ${String(bands.count)} 组，组内窗台和窗顶均对齐`);
      }
    } else if (w.count === 1) {
      parts.push(`窗台 y=${String(w.sillMin)}，窗顶 y=${String(w.headMax)}`);
    }
    if (o.widthCells.distinct.length > 0) {
      const widthText =
        o.widthCells.min === o.widthCells.max
          ? `宽 ${String(o.widthCells.min)} 格`
          : `宽 ${String(o.widthCells.min)}–${String(o.widthCells.max)} 格`;
      parts.push(widthText);
    }
    if (o.spacings.length > 0) {
      const min = o.spacings[0] ?? 0;
      const max = o.spacings[o.spacings.length - 1] ?? min;
      parts.push(min === max ? `同面净距 ${String(min)} 格` : `同面净距 ${String(min)}–${String(max)} 格`);
    }
    if ((o.overlapGroups ?? 0) > 0) parts.push(`重叠区间 ${String(o.overlapGroups)} 组已保守跳过`);
    if ((o.unresolvedCount ?? 0) > 0) parts.push(`其中 ${String(o.unresolvedCount)} 处未识别朝向/尺寸`);
    const kindText = sub.length > 0 ? `（${sub.join('、')}）` : '';
    const detail = parts.length > 0 ? `；${parts.join('，')}` : '';
    lines.push(`质量·洞口：共 ${String(o.count)} 处${kindText}${detail}。`);
  }

  const roofs = facts.roofs;
  if (roofs !== undefined && roofs.items.length > 0) {
    const shown = roofs.items.slice(0, 3);
    const entries = shown.map((r) => {
      const minY = r.topMinY ?? r.eaveY;
      const maxY = r.topMaxY ?? r.ridgeY;
      const heightSpan = maxY - minY;
      const form =
        r.form === 'flat'
          ? heightSpan === 0
            ? `平顶 y=${String(minY)}`
            : `平顶（顶面 y ${String(minY)}–${String(maxY)}，高差 ${String(heightSpan)}，含女儿墙/装饰）`
          : r.form === 'pitched'
            ? `坡顶（顶面 y ${String(minY)}–${String(maxY)}，高差 ${String(heightSpan)}）`
            : heightSpan === 0
              ? `顶面 y=${String(minY)}`
              : `顶面 y ${String(minY)}–${String(maxY)}（高差 ${String(heightSpan)}，可能含女儿墙/山墙/装饰）`;
      return (
        `roof#${String(r.callId)} ${form}（x ${String(r.minX)}–${String(r.maxX)}，` +
        `z ${String(r.minZ)}–${String(r.maxZ)}，${String(r.topCells)} 列）`
      );
    });
    const rest = roofs.items.length > shown.length ? `；…另 ${String(roofs.items.length - shown.length)} 个屋面` : '';
    lines.push(`质量·屋面：${entries.join('；')}${rest}。`);
  }

  const m = facts.massing;
  const body = facts.body ? bodyText(facts.body) : '';
  if (m !== undefined) {
    lines.push(
      `质量·体量（口径：剔除 roof 调用格）：footprint x ${String(m.spanX)} × z ${String(m.spanZ)} 格` +
        `（x ${String(m.minX)}–${String(m.maxX)}，z ${String(m.minZ)}–${String(m.maxZ)}），` +
        `高 ${String(m.heightCells)} 格（y ${String(m.minY)}–${String(m.maxY)}），` +
        `6-连通体 ${String(m.connectedComponents)} 个，部件表 ${String(m.gridParts)} 项。${body}`,
    );
  } else if (body) lines.push(`质量·体量：${body}`);
  return lines.slice(0, QUALITY_FACTS_MAX_LINES);
}

/** 质量事实紧凑文本（≤ 5 行）。 */
export function formatQualityFacts(facts: QualityFacts): string {
  return qualityFactLines(facts).join('\n');
}

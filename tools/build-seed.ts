/* 纯生成器把输入校验、四类构件生成与跳过注释放在同一文件，便于逐字节确定性审查。 */
/**
 * BuildSheet → World API 施工骨架代码（design:build 的 initialDraft 种子）。
 *
 * 负责：从 BuildSheet 的确定性机器合同生成一份可直接通过预检的 `export default function build(w: World): void`
 *   骨架：floorPlate（楼板）、walls（外墙）、opening（洞口）与 roof（屋面）走高层 World API，
 *   把 BuildSheet 的半开 bounds 严格转换为 World API 的闭区间 / 锚点参数；按已声明的墙板分区换材；
 *   已确认齐平的主入口向外续铺一格，并恢复有准确空间边界的贴地平台和墙内异材质门窗框。
 * 不负责：调用 World 执行几何、读取文件 / 环境、生成复杂家具 / 台阶 / 栏杆 / 外凸线脚 / 植栽；
 *   若某个对象信息不足、bounds 与字段冲突、带 unverifiedReason、墙体重叠、hostId 无法可靠映射、
 *   屋面方向既无 BuildSheet ridge/high 也无法由 bounds 内部矩形确定性推导或屋面形式 World 不支持，
 *   跳过该对象并写注释，整份代码始终是合法 TS。
 * 可选上下文：`spec` 用于 opening.hostId 映射与多段屋面识别；已确认的 `scheme` 用于恢复墙厚（仅当
 *   scheme 外墙元素唯一或四侧外墙一致时采用，否则保守回退 1 并注释）以及校验/匹配单段或多段屋面段。
 *   多段屋面（scheme/spec 带 roof.segments 或多个 roof 元素）只有在 BuildSheet 屋面 bounds/属性唯一
 *   对应某个屋面段时才按该段 rect 推导方向，否则跳过并注释，不按折叠后的整体 bbox 猜方向。
 *
 * 纯函数：无 I/O、无随机、无时间戳；同一 BuildSheet（以及可选的同一 BuildSpec / DesignScheme 上下文）
 * 输出逐字节一致的代码。
 * 函数自身不抛异常：输入形状无法读取、没有任何可用结构对象或生成代码超过 MAX_CODE_BYTES 时返回 null，
 * 由调用方决定不注入 initialDraft。
 */

import { XZ_MAX, XZ_MIN, Y_MAX, Y_MIN } from '@pg/core/coord';
import { MAX_CODE_BYTES } from '@pg/sandbox/run';

import { selectEntranceOpening, type BuildSpec, type DesignScheme } from '@pg/interaction/schema';

import type { BuildSheet } from './build-sheet.ts';

type Vec3 = readonly [number, number, number];
type Side = 'north' | 'south' | 'east' | 'west';
type RoofKind = 'flat' | 'gable' | 'hip' | 'shed' | 'pyramid';
type OpeningSubtype = 'door' | 'window';

interface HalfOpenBounds {
  readonly min: Vec3;
  readonly max: Vec3;
}

interface BuiltWall {
  readonly id: string;
  readonly variable: string;
  readonly bounds: HalfOpenBounds;
  readonly minX: number;
  readonly maxXIncl: number;
  readonly minZ: number;
  readonly maxZIncl: number;
  readonly wallY: number;
  /** 墙顶站立面标高 = 墙 bounds 的半开上界。 */
  readonly topY: number;
  readonly thickness: number;
}

interface WallCandidate {
  readonly id: string;
  readonly bounds: HalfOpenBounds;
  readonly material: string;
  readonly thickness: number;
  readonly thicknessNote: string;
  readonly minX: number;
  readonly maxXIncl: number;
  readonly minZ: number;
  readonly maxZIncl: number;
  readonly height: number;
  readonly materialRegions: unknown;
}

interface SchemeWall {
  readonly bounds: HalfOpenBounds;
  readonly level: string | null;
  readonly thickness: number | null;
}

interface SchemeRoofInfo {
  readonly form: string;
  readonly eaveHeight: number;
  readonly ridgeHeight: number;
  readonly overhang: number;
}

interface SchemeRoofSegmentInfo {
  readonly id: string;
  readonly form: string;
  readonly eaveHeight: number;
  readonly ridgeHeight: number;
  readonly overhang: number;
  readonly bounds: HalfOpenBounds;
}

type RoofSegmentsRead =
  | { readonly kind: 'absent' }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'present'; readonly segments: readonly SchemeRoofSegmentInfo[] };

interface RoofElementsRead {
  readonly count: number;
  readonly bounds: HalfOpenBounds | null;
}

type RidgeAxis = 'x' | 'z';

type SchemeWallThickness =
  { readonly thickness: number } | { readonly thickness: null; readonly reason: string | null };

interface RoofDirection {
  /** World roof 参数名：gable 用 ridge；shed 用 high 或 ridge（二者互斥）。 */
  readonly field: 'ridge' | 'high';
  readonly value: string;
  readonly comment: string;
}

type WallSlot =
  { readonly kind: 'skip'; readonly line: string } | { readonly kind: 'candidate'; readonly candidate: WallCandidate };

interface SeedCounts {
  slab: number;
  wall: number;
  opening: number;
  roof: number;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function asArray(value: unknown): readonly unknown[] | null {
  if (!Array.isArray(value)) return null;
  return value as readonly unknown[];
}

function toInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : null;
}

function toPositiveInt(value: unknown): number | null {
  const n = toInt(value);
  return n !== null && n > 0 ? n : null;
}

function toFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function oneLine(value: unknown, fallback = ''): string {
  const text = typeof value === 'string' ? value : '';
  const compact = text
    .replace(/[\r\n\u2028\u2029]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return compact === '' ? fallback : compact;
}

function shortText(value: unknown, fallback = '', max = 160): string {
  const text = oneLine(value, fallback);
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function numberText(value: number): string {
  return String(value);
}

function scalarText(value: unknown, fallback = '?'): string {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return oneLine(value, fallback);
}

function vecText(value: Vec3): string {
  return value.map((n) => numberText(n)).join(', ');
}

function formatBounds(bounds: HalfOpenBounds): string {
  return `[${vecText(bounds.min)}]..[${vecText(bounds.max)})`;
}

function stringLiteral(value: string): string {
  const escaped = value
    .replaceAll('\\', '\\\\')
    .replaceAll("'", "\\'")
    .replaceAll('\r', '\\r')
    .replaceAll('\n', '\\n')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');
  return `'${escaped}'`;
}

/** 只接受可编译为 World Material 的方块 id / 带状态 id；结构材不接受空气或占位符。 */
function readMaterial(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (/^(?:air|cave_air|void_air)(?:\[|$)/.test(value)) return null;
  if (!/^[a-z0-9_]+(?:\[[a-z0-9_]+=[a-z0-9_]+(?:,[a-z0-9_]+=[a-z0-9_]+)*\])?$/.test(value)) return null;
  return value;
}

function readHalfOpenBounds(value: unknown): HalfOpenBounds | null {
  const rec = asRecord(value);
  if (rec === null) return null;
  const minRaw = asArray(rec['min']);
  const maxRaw = asArray(rec['max']);
  if (minRaw === null || maxRaw === null || minRaw.length !== 3 || maxRaw.length !== 3) return null;
  const minX = toInt(minRaw[0]);
  const minY = toInt(minRaw[1]);
  const minZ = toInt(minRaw[2]);
  const maxX = toInt(maxRaw[0]);
  const maxY = toInt(maxRaw[1]);
  const maxZ = toInt(maxRaw[2]);
  if (minX === null || minY === null || minZ === null || maxX === null || maxY === null || maxZ === null) {
    return null;
  }
  const validAxis = (min: number, max: number, low: number, high: number): boolean =>
    min >= low && max > min && max - 1 <= high;
  if (
    !validAxis(minX, maxX, XZ_MIN, XZ_MAX) ||
    !validAxis(minY, maxY, Y_MIN, Y_MAX) ||
    !validAxis(minZ, maxZ, XZ_MIN, XZ_MAX)
  ) {
    return null;
  }
  return { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] };
}

function readSide(value: unknown): Side | null {
  switch (value) {
    case 'north':
    case 'south':
    case 'east':
    case 'west':
      return value;
    default:
      return null;
  }
}

function readOpeningSubtype(value: unknown): OpeningSubtype | null {
  switch (value) {
    case 'door':
    case 'window':
      return value;
    default:
      return null;
  }
}

function readRoofKind(value: unknown): RoofKind | null {
  switch (value) {
    case 'flat':
    case 'gable':
    case 'hip':
    case 'shed':
    case 'pyramid':
      return value;
    default:
      return null;
  }
}

/** 任何非 null 的 unverifiedReason 都表示投影不可信；返回可用于注释的紧凑原因。 */
function readUnverifiedReason(rec: Record<string, unknown>): string | null {
  const raw = rec['unverifiedReason'];
  if (raw === null || raw === undefined) return null;
  return shortText(raw, '未注明原因', 120);
}

function safeNameSegment(value: string): string {
  const cleaned = value
    .replace(/^[a-z]+:/i, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  const base = cleaned === '' ? 'part' : cleaned;
  return /^[0-9]/.test(base) ? `p_${base}` : base;
}

function uniqueVariable(base: string, used: Set<string>): string {
  let name = base;
  let suffix = 2;
  while (used.has(name)) {
    name = `${base}_${String(suffix)}`;
    suffix += 1;
  }
  used.add(name);
  return name;
}

function trimTrailingBlank(lines: readonly string[]): readonly string[] {
  const out = [...lines];
  while (out.length > 0 && out[out.length - 1] === '') out.pop();
  return out;
}

function wallContainsOpening(wall: BuiltWall, bounds: HalfOpenBounds, side: Side): boolean {
  if (bounds.min[0] < wall.minX || bounds.max[0] - 1 > wall.maxXIncl) return false;
  if (bounds.min[2] < wall.minZ || bounds.max[2] - 1 > wall.maxZIncl) return false;
  if (bounds.min[1] < wall.wallY || bounds.max[1] > wall.topY) return false;
  return side === 'north'
    ? bounds.min[2] === wall.minZ
    : side === 'south'
      ? bounds.max[2] - 1 === wall.maxZIncl
      : side === 'west'
        ? bounds.min[0] === wall.minX
        : bounds.max[0] - 1 === wall.maxXIncl;
}

function sameFootprint(wall: BuiltWall, minX: number, maxXIncl: number, minZ: number, maxZIncl: number): boolean {
  return wall.minX === minX && wall.maxXIncl === maxXIncl && wall.minZ === minZ && wall.maxZIncl === maxZIncl;
}

function boundsOverlap(a: HalfOpenBounds, b: HalfOpenBounds): boolean {
  return (
    a.min[0] < b.max[0] &&
    b.min[0] < a.max[0] &&
    a.min[1] < b.max[1] &&
    b.min[1] < a.max[1] &&
    a.min[2] < b.max[2] &&
    b.min[2] < a.max[2]
  );
}

function boundsContain(outer: HalfOpenBounds, inner: HalfOpenBounds): boolean {
  return (
    inner.min[0] >= outer.min[0] &&
    inner.max[0] <= outer.max[0] &&
    inner.min[1] >= outer.min[1] &&
    inner.max[1] <= outer.max[1] &&
    inner.min[2] >= outer.min[2] &&
    inner.max[2] <= outer.max[2]
  );
}

function boundsEqual(a: HalfOpenBounds, b: HalfOpenBounds): boolean {
  return (
    a.min[0] === b.min[0] &&
    a.min[1] === b.min[1] &&
    a.min[2] === b.min[2] &&
    a.max[0] === b.max[0] &&
    a.max[1] === b.max[1] &&
    a.max[2] === b.max[2]
  );
}

/** 转角处常有两面墙声明同一批格。仅在能从一端完整切除交集时缩短分区，其他歧义交给 agent。 */
function trimSharedEnd(region: HalfOpenBounds, other: HalfOpenBounds): HalfOpenBounds | null {
  if (!boundsOverlap(region, other)) return region;
  const min: [number, number, number] = [...region.min];
  const max: [number, number, number] = [...region.max];
  const axes = [0, 1, 2] as const;
  for (const axis of axes) {
    if (axes.some((i) => i !== axis && (other.min[i] > min[i] || other.max[i] < max[i]))) continue;
    if (other.min[axis] <= min[axis] && other.max[axis] < max[axis]) {
      min[axis] = other.max[axis];
      return { min, max };
    }
    if (other.max[axis] >= max[axis] && other.min[axis] > min[axis]) {
      max[axis] = other.min[axis];
      return { min, max };
    }
  }
  return null;
}

/** 仅替换已建结构格。墙体内腔不能刷成实心，后续洞口仍由 opening 层优先贯穿。 */
function regionLines(raw: unknown, bounds: HalfOpenBounds, primary: string, wallThickness?: number): string[] {
  const items = asArray(raw);
  if (items === null || items.length === 0) return [];
  const regions = [];
  for (const item of items) {
    const rec = asRecord(item);
    const box = readHalfOpenBounds(rec?.['bounds']);
    if (box === null) return ['  // 材质分区 bounds 非法，保留主材，请核对设计。'];
    regions.push({ id: oneLine(rec?.['elementId'], '?'), box, block: readMaterial(rec?.['materialBlock']) });
  }
  const inner: HalfOpenBounds | null =
    wallThickness === undefined
      ? null
      : {
          min: [bounds.min[0] + wallThickness, bounds.min[1], bounds.min[2] + wallThickness],
          max: [bounds.max[0] - wallThickness, bounds.max[1], bounds.max[2] - wallThickness],
        };
  const lines: string[] = [];
  for (const region of regions) {
    if (region.block === primary) continue;
    if (
      region.block === null ||
      !boundsContain(bounds, region.box) ||
      (inner !== null && boundsOverlap(inner, region.box))
    ) {
      lines.push(`  // 跳过材质分区 ${region.id}：材质缺失或超出已建结构，留给 agent。`);
      continue;
    }
    let box: HalfOpenBounds | null = region.box;
    for (const other of regions) {
      if (other.block === region.block) continue;
      box = trimSharedEnd(box, other.box);
      if (box === null) break;
    }
    if (box === null) {
      lines.push(`  // 跳过材质分区 ${region.id}：与其他材质重叠，保留主材，请核对设计。`);
      continue;
    }
    const last: Vec3 = [box.max[0] - 1, box.max[1] - 1, box.max[2] - 1];
    const note = box === region.box ? '' : '（重叠端保留主材）';
    lines.push(`  // 材质分区 ${region.id}${note}`);
    lines.push(`  w.box([${vecText(box.min)}], [${vecText(last)}], ${stringLiteral(region.block)}, 'structure');`);
  }
  return lines;
}

/** 只续接实际生成的首层楼板。在场地边界、已有构件或标高冲突处不猜做法。 */
function flushLanding(
  sheet: BuildSheet,
  spec: BuildSpec,
  host: BuiltWall,
  door: HalfOpenBounds,
  side: Side,
  slab: { readonly bounds: HalfOpenBounds; readonly material: string },
): string | null {
  const datum = asRecord(sheet.datum);
  const site = readHalfOpenBounds(sheet.siteBounds);
  const y = door.min[1] - 1;
  if (
    site === null ||
    asArray(sheet.conflicts)?.length !== 0 ||
    datum?.['entryTransition'] !== 'flush' ||
    datum['entryThresholdY'] !== door.min[1] ||
    datum['standingY'] !== door.min[1] ||
    datum['gradeY'] !== door.min[1] ||
    slab.bounds.max[1] !== door.min[1] ||
    !sameFootprint(host, slab.bounds.min[0], slab.bounds.max[0] - 1, slab.bounds.min[2], slab.bounds.max[2] - 1)
  )
    return null;

  const x = side === 'east' ? door.max[0] : side === 'west' ? door.min[0] - 1 : null;
  const z = side === 'south' ? door.max[2] : side === 'north' ? door.min[2] - 1 : null;
  const pad: HalfOpenBounds = {
    min: [x ?? door.min[0], y, z ?? door.min[2]],
    max: [x === null ? door.max[0] : x + 1, y + 1, z === null ? door.max[2] : z + 1],
  };
  if (!boundsContain(site, pad) || !boundsContain(spec.siteBounds, pad)) return null;
  if (spec.elements.some((element) => boundsOverlap(element.bounds, pad))) return null;
  const last: Vec3 = [pad.max[0] - 1, y, pad.max[2] - 1];
  return `  w.box([${vecText(pad.min)}], [${vecText(last)}], ${stringLiteral(slab.material)}, 'decoration');`;
}

/** 只铺与首层楼板共边且同标高的贴地平台。花坛、水池或仅凭名称推断的室外区不铺。 */
function platformLines(sheet: BuildSheet, spec: BuildSpec, slab: HalfOpenBounds): string[] {
  const site = readHalfOpenBounds(sheet.siteBounds);
  if (
    site === null ||
    !boundsEqual(site, spec.siteBounds) ||
    sheet.conflicts.length > 0 ||
    sheet.datum.gradeY !== slab.max[1] ||
    sheet.datum.standingY !== slab.max[1] ||
    sheet.forbiddenRules.some((rule) =>
      rule.checkIds.some((id) => id === 'check:absence:eave-platform' || id === 'check:absence:base-platform'),
    )
  )
    return [];
  const lines: string[] = [];
  for (const element of spec.elements) {
    if (element.kind !== 'landscape' || element.spaceId === null) continue;
    const b = readHalfOpenBounds(element.bounds);
    if (
      b?.min[1] !== site.min[1] ||
      b.max[1] !== slab.max[1] ||
      b.max[1] - b.min[1] !== 1 ||
      !boundsContain(site, b) ||
      boundsOverlap(slab, b)
    )
      continue;
    const sharesEdge = (axis: 0 | 2, along: 0 | 2): boolean =>
      (b.min[axis] === slab.max[axis] || b.max[axis] === slab.min[axis]) &&
      b.min[along] < slab.max[along] &&
      slab.min[along] < b.max[along];
    if (!sharesEdge(0, 2) && !sharesEdge(2, 0)) continue;
    const space = spec.spaces.find((item) => item.id === element.spaceId && item.level === element.level);
    if (space?.kind !== 'outdoor' || !boundsEqual(space.bounds, b)) continue;
    if (spec.elements.some((item) => item !== element && boundsOverlap(item.bounds, b))) continue;
    const palette = spec.materials.find((item) => item.id === element.material);
    if (palette?.role !== 'floor' && palette?.role !== 'structure') continue;
    const material = readMaterial(palette.block);
    if (material === null || !sheet.objects.some((item) => item.kind === 'slab' && item.materialBlock === material))
      continue;
    const last: Vec3 = [b.max[0] - 1, b.min[1], b.max[2] - 1];
    lines.push(`  // 贴地平台 ${oneLine(element.id)} · ${formatBounds(b)}，已铺满，勿再整片覆盖楼板。`);
    lines.push(`  w.box([${vecText(b.min)}], [${vecText(last)}], ${stringLiteral(material)}, 'decoration');`);
  }
  return lines;
}

/** 洞外一格与洞口等宽等高，檐口、窗台、灯和饰条都应避开这一列。 */
function outerClearance(b: HalfOpenBounds, side: Side): HalfOpenBounds {
  const axis = side === 'north' || side === 'south' ? 2 : 0;
  const min: [number, number, number] = [...b.min];
  const max: [number, number, number] = [...b.max];
  min[axis] = side === 'north' || side === 'west' ? b.min[axis] - 1 : b.max[axis];
  max[axis] = min[axis] + 1;
  return { min, max };
}

/** 框嵌在立面最外一层的现有实墙内。只采用已作为墙材使用的异色框，不加厚墙体或挤占洞口。 */
function insetFrameLines(
  spec: BuildSpec,
  id: string,
  bounds: HalfOpenBounds,
  side: Side,
  wall: BuiltWall,
  material: string,
  used: HalfOpenBounds[],
): string[] {
  const opening = spec.openings.find(
    (item) => `opening:${item.id}` === id && item.side === side && boundsEqual(item.bounds, bounds),
  );
  if (!opening?.frameMaterial) return [];
  const host = spec.elements.find((item) => item.kind === 'wall' && item.id === opening.host);
  if (host === undefined || spec.materials.find((item) => item.id === host.material)?.block === material) return [];
  if (
    !spec.materials.some((item) => item.id === opening.frameMaterial && item.block === material) ||
    !spec.elements.some((item) => item.kind === 'wall' && item.material === opening.frameMaterial)
  )
    return [];
  const horizontal = side === 'north' || side === 'south';
  const along = horizontal ? 0 : 2;
  const depth = horizontal ? 2 : 0;
  const face = side === 'north' || side === 'west' ? wall.bounds.min[depth] : wall.bounds.max[depth] - 1;
  const point = (u: number, y: number): Vec3 => (horizontal ? [u, y, face] : [face, y, u]);
  const left = bounds.min[along] - 1;
  const right = bounds.max[along];
  const bottom = bounds.min[1];
  const top = bounds.max[1];
  const window = opening.kind === 'window';
  if (left < wall.bounds.min[along] + wall.thickness || right >= wall.bounds.max[along] - wall.thickness) return [];
  const max = point(right, top);
  const rim: HalfOpenBounds = { min: point(left, bottom - (window ? 1 : 0)), max: [max[0] + 1, top + 1, max[2] + 1] };
  if (
    !boundsContain(host.bounds, rim) ||
    !boundsContain(wall.bounds, rim) ||
    spec.openings.some((item) => item !== opening && boundsOverlap(item.bounds, rim)) ||
    used.some((item) => boundsOverlap(item, rim))
  )
    return [];
  used.push(rim);
  const band = (a: Vec3, b: Vec3): string =>
    `  w.box([${vecText(a)}], [${vecText(b)}], ${stringLiteral(material)}, 'structure');`;
  return [
    `  // ${id} 嵌框：仅替换洞口周边实墙，不写玻璃、门槛或洞外净空。`,
    band(point(left, bottom), point(left, top - 1)),
    band(point(right, bottom), point(right, top - 1)),
    band(point(left, top), point(right, top)),
    ...(window ? [band(point(left, bottom - 1), point(right, bottom - 1))] : []),
  ];
}

/** 木构建筑的外贴窗套。仅在挑檐内用薄件，不替换主体墙色、不占窗的正前方或平台的站立层。 */
function timberTrim(
  spec: BuildSpec,
  host: BuiltWall,
  id: string,
  side: Side,
  b: HalfOpenBounds,
  material: string,
  used: HalfOpenBounds[],
): string[] {
  if (
    host.thickness !== 1 ||
    spec.structure.system !== 'post-and-beam' ||
    spec.roof.overhang < 1 ||
    spec.levels.length !== 1
  )
    return [];
  const open = spec.openings.find((o) => 'opening:' + o.id === id && o.side === side && boundsEqual(o.bounds, b));
  if (
    open?.kind !== 'window' ||
    !open.frameMaterial ||
    open.frameMaterial !== spec.structure.material ||
    !spec.materials.some((m) => m.id === open.frameMaterial && m.block === material)
  )
    return [];
  const wood = /^(oak|dark_oak|spruce|acacia|birch|jungle|cherry|mangrove)_planks$/.exec(material)?.[1];
  if (!wood) return [];
  const horizontal = side === 'north' || side === 'south';
  const axis = horizontal ? 0 : 2;
  const plane = outerClearance(b, side).min[horizontal ? 2 : 0];
  const p = (u: number, y: number): Vec3 => (horizontal ? [u, y, plane] : [plane, y, u]);
  const a = b.min[axis] - 1,
    c = b.max[axis];
  if (a < host.bounds.min[axis] || c >= host.bounds.max[axis]) return [];
  const low = b.min[1],
    high = b.max[1];
  const last = p(c, Math.min(host.topY - 1, high));
  const rim: HalfOpenBounds = {
    min: p(a, Math.max(host.wallY, low - 1)),
    max: [last[0] + 1, last[1] + 1, last[2] + 1],
  };
  if (
    !boundsContain(spec.siteBounds, rim) ||
    used.some((box) => boundsOverlap(box, rim)) ||
    spec.openings.some((o) => o !== open && boundsOverlap(outerClearance(o.bounds, o.side), rim)) ||
    spec.elements.some((e) => boundsOverlap(e.bounds, rim))
  )
    return [];
  used.push(rim);
  const facing = { north: 'south', south: 'north', east: 'west', west: 'east' }[side];
  const jamb = `${wood}_trapdoor[facing=${facing},open=true]`;
  const cap = `${wood}_slab[type=top]`;
  const box = (from: Vec3, to: Vec3, block: string) =>
    `  w.box([${vecText(from)}], [${vecText(to)}], ${stringLiteral(block)}, 'decoration');`;
  return [
    `  // ${id} 外贴木窗套，洞口前保持通透。`,
    box(p(a, low), p(a, high - 1), jamb),
    box(p(c, low), p(c, high - 1), jamb),
    ...(low - 1 > host.wallY ? [box(p(a, low - 1), p(c, low - 1), cap)] : []),
    ...(high < host.topY ? [box(p(a, high), p(c, high), cap)] : []),
  ];
}

function readRidgeAxis(value: unknown): RidgeAxis | null {
  return value === 'x' || value === 'z' ? value : null;
}

/** 只读取 scheme.elements 中 kind=wall 且 bounds 合法的元素；缺 thickness / 非正整数记为 null。 */
function readSchemeWalls(scheme: DesignScheme | null | undefined): readonly SchemeWall[] {
  const root = asRecord(scheme);
  if (root === null) return [];
  const elements = asArray(root['elements']);
  if (elements === null) return [];
  const walls: SchemeWall[] = [];
  for (const raw of elements) {
    const rec = asRecord(raw);
    if (rec?.['kind'] !== 'wall') continue;
    const bounds = readHalfOpenBounds(rec['bounds']);
    if (bounds === null) continue;
    const level = typeof rec['level'] === 'string' && rec['level'] !== '' ? rec['level'] : null;
    const thickness = toPositiveInt(rec['thickness']);
    walls.push({ bounds, level, thickness });
  }
  return walls;
}

function readSchemeRoof(value: unknown): SchemeRoofInfo | null {
  const rec = asRecord(value);
  if (rec === null) return null;
  const form = typeof rec['form'] === 'string' ? oneLine(rec['form']) : '';
  const eaveHeight = toInt(rec['eaveHeight']);
  const ridgeHeight = toInt(rec['ridgeHeight']);
  const overhang = toInt(rec['overhang']);
  if (form === '' || eaveHeight === null || ridgeHeight === null || overhang === null || overhang < 0) return null;
  return { form, eaveHeight, ridgeHeight, overhang };
}

/** 读取 root.roof.segments；字段存在但形状非法时返回 invalid（保守跳过，不回退整体 bbox）。 */
function readRoofSegments(root: Record<string, unknown> | null): RoofSegmentsRead {
  if (root === null) return { kind: 'absent' };
  const roofRec = asRecord(root['roof']);
  if (roofRec === null || !Object.hasOwn(roofRec, 'segments') || roofRec['segments'] === undefined) {
    return { kind: 'absent' };
  }
  const raw = asArray(roofRec['segments']);
  if (raw === null || raw.length === 0) return { kind: 'invalid' };
  const segments: SchemeRoofSegmentInfo[] = [];
  for (const item of raw) {
    const rec = asRecord(item);
    if (rec === null) return { kind: 'invalid' };
    const id = oneLine(rec['id'], '?');
    const form = typeof rec['form'] === 'string' ? oneLine(rec['form']) : '';
    const bounds = readHalfOpenBounds(rec['bounds']);
    const eaveHeight = toInt(rec['eaveHeight']);
    const ridgeHeight = toInt(rec['ridgeHeight']);
    const overhang = toInt(rec['overhang']);
    if (
      form === '' ||
      bounds === null ||
      eaveHeight === null ||
      ridgeHeight === null ||
      overhang === null ||
      overhang < 0
    ) {
      return { kind: 'invalid' };
    }
    segments.push({ id, form, eaveHeight, ridgeHeight, overhang, bounds });
  }
  return { kind: 'present', segments };
}

function readRoofElements(root: Record<string, unknown> | null): RoofElementsRead {
  if (root === null) return { count: 0, bounds: null };
  const elements = asArray(root['elements']);
  if (elements === null) return { count: 0, bounds: null };
  let count = 0;
  let bounds: HalfOpenBounds | null = null;
  for (const raw of elements) {
    const rec = asRecord(raw);
    if (rec?.['kind'] !== 'roof') continue;
    count += 1;
    if (count === 1) bounds = readHalfOpenBounds(rec['bounds']);
    else bounds = null;
  }
  return { count, bounds: count === 1 ? bounds : null };
}

type RoofRectResolution =
  | { readonly kind: 'buildsheet' }
  | { readonly kind: 'rect'; readonly width: number; readonly depth: number }
  | { readonly kind: 'skip'; readonly reason: string };

/**
 * 校验/选择屋面方向推导所用的矩形：
 * - 多段屋面（scheme/spec 有 roof.segments 或多个 roof 元素）：只有 BuildSheet 屋面 bounds/属性
 *   唯一对应某个屋面段时用该段 rect（bounds 扣掉自身 overhang）推导，否则跳过交给 agent；
 * - 单段 scheme：核对顶层 roof 字段与唯一 roof 元素 bounds 是否与 BuildSheet 一致，无法核对则跳过；
 * - 无 scheme 上下文时沿用 BuildSheet 内部矩形。
 */
function resolveRoofRect(
  rec: Record<string, unknown>,
  bounds: HalfOpenBounds,
  supportW: number,
  supportD: number,
  eaveY: number,
  ridgeY: number,
  overhang: number,
  scheme: DesignScheme | null | undefined,
  spec: BuildSpec | undefined,
): RoofRectResolution {
  const schemeRec = asRecord(scheme);
  const specRec = asRecord(spec);
  const schemeSegments = readRoofSegments(schemeRec);
  const specSegments = readRoofSegments(specRec);
  const schemeRoofElements = readRoofElements(schemeRec);
  const specRoofElements = readRoofElements(specRec);
  const segmented =
    schemeSegments.kind !== 'absent' ||
    specSegments.kind !== 'absent' ||
    schemeRoofElements.count > 1 ||
    specRoofElements.count > 1;
  if (segmented) {
    if (schemeSegments.kind === 'invalid') {
      return { kind: 'skip', reason: '多段屋面，留给 agent（scheme roof.segments 无法解析）' };
    }
    if (schemeSegments.kind === 'absent' && specSegments.kind === 'invalid') {
      return { kind: 'skip', reason: '多段屋面，留给 agent（spec roof.segments 无法解析）' };
    }
    const segments =
      schemeSegments.kind === 'present'
        ? schemeSegments.segments
        : specSegments.kind === 'present'
          ? specSegments.segments
          : null;
    if (segments === null) {
      return { kind: 'skip', reason: '多段屋面，留给 agent（存在多个 roof 元素但缺少 segments 信息）' };
    }
    const sheetForm = oneLine(rec['form'], '');
    const matches: { readonly id: string; readonly width: number; readonly depth: number }[] = [];
    for (const segment of segments) {
      if (segment.form !== sheetForm) continue;
      if (segment.eaveHeight !== eaveY || segment.ridgeHeight !== ridgeY || segment.overhang !== overhang) {
        continue;
      }
      const expected: HalfOpenBounds = {
        min: [segment.bounds.min[0], segment.eaveHeight, segment.bounds.min[2]],
        max: [segment.bounds.max[0], segment.ridgeHeight + 1, segment.bounds.max[2]],
      };
      if (!boundsEqual(expected, bounds)) continue;
      const width = segment.bounds.max[0] - segment.bounds.min[0] - 2 * segment.overhang;
      const depth = segment.bounds.max[2] - segment.bounds.min[2] - 2 * segment.overhang;
      if (width <= 0 || depth <= 0) continue;
      if (width !== supportW || depth !== supportD) continue;
      matches.push({ id: segment.id, width, depth });
    }
    if (matches.length === 1) {
      const matched = matches[0];
      if (matched !== undefined) return { kind: 'rect', width: matched.width, depth: matched.depth };
    }
    return {
      kind: 'skip',
      reason:
        matches.length > 1
          ? '多段屋面，留给 agent（BuildSheet 屋面可对应多个 scheme 屋面段，不猜测）'
          : '多段屋面，留给 agent（BuildSheet 屋面 bounds/属性无法唯一对应 scheme 屋面段，不按整体 bbox 猜屋脊方向）',
    };
  }
  // 无 scheme（或 scheme 根对象不可读）时保持既有 BuildSheet 推导。
  if (schemeRec === null) return { kind: 'buildsheet' };
  const schemeRoofRaw = asRecord(schemeRec['roof']);
  const schemeRoof = readSchemeRoof(schemeRoofRaw);
  if (schemeRoof === null) return { kind: 'buildsheet' };
  const sheetForm = oneLine(rec['form'], '');
  if (
    schemeRoof.form !== sheetForm ||
    schemeRoof.eaveHeight !== eaveY ||
    schemeRoof.ridgeHeight !== ridgeY ||
    schemeRoof.overhang !== overhang
  ) {
    return { kind: 'skip', reason: 'scheme 单段屋面与 BuildSheet 屋面不一致，留给 agent' };
  }
  if (schemeRoofElements.count === 0) return { kind: 'buildsheet' };
  const elementBounds = schemeRoofElements.bounds;
  if (elementBounds === null) {
    return { kind: 'skip', reason: 'scheme 单段屋面元素 bounds 无法唯一读取，留给 agent' };
  }
  if (
    elementBounds.min[0] !== bounds.min[0] ||
    elementBounds.max[0] !== bounds.max[0] ||
    elementBounds.min[2] !== bounds.min[2] ||
    elementBounds.max[2] !== bounds.max[2]
  ) {
    return { kind: 'skip', reason: 'scheme 单段屋面元素 bounds 与 BuildSheet 屋面不一致，留给 agent' };
  }
  const width = elementBounds.max[0] - elementBounds.min[0] - 2 * overhang;
  const depth = elementBounds.max[2] - elementBounds.min[2] - 2 * overhang;
  if (width <= 0 || depth <= 0 || width !== supportW || depth !== supportD) {
    return { kind: 'skip', reason: 'scheme 单段屋面 rect 与 BuildSheet 内部矩形不一致，留给 agent' };
  }
  return { kind: 'rect', width, depth };
}

function unionBounds(boundsList: readonly HalfOpenBounds[]): HalfOpenBounds | null {
  const first = boundsList[0];
  if (first === undefined) return null;
  let minX = first.min[0];
  let minY = first.min[1];
  let minZ = first.min[2];
  let maxX = first.max[0];
  let maxY = first.max[1];
  let maxZ = first.max[2];
  for (const bounds of boundsList.slice(1)) {
    minX = Math.min(minX, bounds.min[0]);
    minY = Math.min(minY, bounds.min[1]);
    minZ = Math.min(minZ, bounds.min[2]);
    maxX = Math.max(maxX, bounds.max[0]);
    maxY = Math.max(maxY, bounds.max[1]);
    maxZ = Math.max(maxZ, bounds.max[2]);
  }
  return { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] };
}

/**
 * 从已确认 DesignScheme 的 wall 元素恢复统一外墙厚度：
 * 1) 单个 scheme 墙元素 bounds 与 BuildSheet wall 完全一致 → 取它的 thickness；
 * 2) 否则按 wall:<level> 过滤同层墙元素，要求它们的包围盒恰等于 BuildSheet wall，且四侧外墙元素都存在、
 *    thickness 均为同一正整数（内部隔墙不参与）。任何歧义 / 缺省都返回 reason，由调用方回退 thickness 1。
 */
function resolveSchemeWallThickness(
  wallId: string,
  bounds: HalfOpenBounds,
  wallElements: readonly SchemeWall[],
): SchemeWallThickness {
  if (wallElements.length === 0) return { thickness: null, reason: null };
  const exact = wallElements.filter((element) => boundsEqual(element.bounds, bounds));
  if (exact.length > 1) {
    return { thickness: null, reason: `匹配到 ${numberText(exact.length)} 个同 bounds 的 scheme 墙元素` };
  }
  const exactOne = exact[0];
  if (exactOne !== undefined) {
    return exactOne.thickness === null
      ? { thickness: null, reason: '同 bounds 的 scheme 墙元素缺少正整数 thickness' }
      : { thickness: exactOne.thickness };
  }
  const levelId = wallId.startsWith('wall:') ? wallId.slice('wall:'.length) : null;
  const hasLevelInfo = wallElements.some((element) => element.level !== null);
  const byLevel =
    levelId !== null && levelId !== '' && hasLevelInfo
      ? wallElements.filter((element) => element.level === levelId)
      : wallElements;
  const schemeLevels = new Set(wallElements.flatMap((element) => (element.level === null ? [] : [element.level])));
  let candidates: readonly SchemeWall[];
  if (byLevel.length > 0) {
    candidates = byLevel;
  } else if (levelId !== null && levelId !== '' && hasLevelInfo && schemeLevels.size > 1) {
    // 多层 scheme 中 wall:<level> 找不到对应层墙段时不能跨层混用。
    return { thickness: null, reason: `scheme 没有 ${levelId} 层墙元素` };
  } else {
    // 单层 scheme 的 level 标签可能与 BuildSheet id 不同（如 lv-ground vs wall:f1），仍按 bounds 包围盒匹配。
    candidates = wallElements;
  }
  if (candidates.length === 0) {
    return { thickness: null, reason: 'scheme 没有墙元素' };
  }
  if (!candidates.every((element) => boundsContain(bounds, element.bounds))) {
    return { thickness: null, reason: 'scheme 墙元素 bounds 超出 BuildSheet wall bounds' };
  }
  const union = unionBounds(candidates.map((element) => element.bounds));
  if (union === null || !boundsEqual(union, bounds)) {
    return { thickness: null, reason: 'scheme 墙元素包围盒与 BuildSheet wall bounds 不一致' };
  }
  const sides = { north: false, south: false, east: false, west: false };
  const thicknesses = new Set<number>();
  let missingThickness = false;
  for (const element of candidates) {
    const xSpan = element.bounds.max[0] - element.bounds.min[0];
    const zSpan = element.bounds.max[2] - element.bounds.min[2];
    const hitSides: ('north' | 'south' | 'east' | 'west')[] = [];
    if (element.thickness !== null) {
      const t = element.thickness;
      // 以“贴在哪条外边界 + 墙体厚度带”判侧，避免极短墙段因长 < 厚被轴比较误记到别的侧。
      if (element.bounds.min[2] === bounds.min[2] && element.bounds.max[2] <= bounds.min[2] + t) hitSides.push('north');
      if (element.bounds.max[2] === bounds.max[2] && element.bounds.min[2] >= bounds.max[2] - t) hitSides.push('south');
      if (element.bounds.min[0] === bounds.min[0] && element.bounds.max[0] <= bounds.min[0] + t) hitSides.push('west');
      if (element.bounds.max[0] === bounds.max[0] && element.bounds.min[0] >= bounds.max[0] - t) hitSides.push('east');
    } else {
      const alongX = xSpan >= zSpan;
      if (alongX && element.bounds.min[2] === bounds.min[2]) hitSides.push('north');
      if (alongX && element.bounds.max[2] === bounds.max[2]) hitSides.push('south');
      if (!alongX && element.bounds.min[0] === bounds.min[0]) hitSides.push('west');
      if (!alongX && element.bounds.max[0] === bounds.max[0]) hitSides.push('east');
    }
    // 角部极短方段可能同时贴合两条外边界，无法唯一定侧时不猜测（漏侧会回退 thickness 1 并注释）。
    if (hitSides.length !== 1) continue;
    const side = hitSides[0];
    if (side === undefined) continue;
    sides[side] = true;
    if (element.thickness === null) missingThickness = true;
    else thicknesses.add(element.thickness);
  }
  if (!sides.north || !sides.south || !sides.east || !sides.west) {
    return { thickness: null, reason: 'scheme 墙元素未覆盖四侧外墙' };
  }
  if (missingThickness || thicknesses.size !== 1) {
    return {
      thickness: null,
      reason:
        thicknesses.size === 0
          ? 'scheme 外墙缺少正整数 thickness'
          : missingThickness
            ? 'scheme 外墙厚度缺失'
            : 'scheme 多侧外墙厚度不一致',
    };
  }
  const thickness = [...thicknesses][0];
  if (thickness === undefined) return { thickness: null, reason: 'scheme 外墙缺少正整数 thickness' };
  return { thickness };
}

/**
 * BuildSheet 的 wall 对象 id 是 BuildSheet 投影 id（如 `wall:f1`），而 opening.hostId 来自
 * BuildSpec 墙元素 id（如 `wall-f1-x-...` / `wall-envelope`）。优先直接匹配已生成 wall id；
 * 找不到时才用调用方传入的 spec 墙元素 bounds 做唯一包含关系映射，绝不按洞口位置猜宿主。
 */
function specWallElementBounds(spec: BuildSpec | undefined, hostId: string): HalfOpenBounds | null {
  if (spec === undefined) return null;
  const root = asRecord(spec);
  const elements = root === null ? null : asArray(root['elements']);
  if (elements === null) return null;
  const matches: HalfOpenBounds[] = [];
  for (const raw of elements) {
    const rec = asRecord(raw);
    if (rec?.['kind'] !== 'wall' || rec['id'] !== hostId) continue;
    const bounds = readHalfOpenBounds(rec['bounds']);
    if (bounds === null) return null;
    matches.push(bounds);
  }
  return matches.length === 1 ? (matches[0] ?? null) : null;
}

type HostResolution = { readonly ok: true; readonly wall: BuiltWall } | { readonly ok: false; readonly reason: string };

function resolveOpeningHost(
  walls: readonly BuiltWall[],
  bounds: HalfOpenBounds,
  side: Side,
  hostId: string | null,
  spec: BuildSpec | undefined,
): HostResolution {
  if (hostId === null) {
    const candidates = walls.filter((wall) => wallContainsOpening(wall, bounds, side));
    if (candidates.length === 1) {
      const found = candidates[0];
      if (found !== undefined) return { ok: true, wall: found };
    }
    return {
      ok: false,
      reason:
        candidates.length === 0
          ? '缺少 hostId 且找不到包含该洞口的已生成外墙'
          : '缺少 hostId 且多个外墙都可容纳该洞口，不猜测宿主',
    };
  }
  const direct = walls.filter((wall) => wall.id === hostId);
  if (direct.length > 1) {
    return { ok: false, reason: `hostId=${hostId} 对应多个已生成外墙，无法唯一确定宿主` };
  }
  let host: BuiltWall | null = direct[0] ?? null;
  if (host === null) {
    const hostBounds = specWallElementBounds(spec, hostId);
    if (hostBounds === null) {
      return { ok: false, reason: `hostId=${hostId} 找不到对应的已生成外墙（不按位置猜测）` };
    }
    if (!boundsContain(hostBounds, bounds)) {
      return { ok: false, reason: `洞口 bounds 越出 hostId=${hostId} 的 spec 墙元素 bounds` };
    }
    const mapped = walls.filter((wall) => boundsContain(wall.bounds, hostBounds));
    if (mapped.length !== 1) {
      return { ok: false, reason: `hostId=${hostId} 的 spec 墙元素无法唯一对应已生成外墙` };
    }
    host = mapped[0] ?? null;
  }
  if (host === null) return { ok: false, reason: `hostId=${hostId} 找不到对应的已生成外墙` };
  if (!wallContainsOpening(host, bounds, side)) {
    return { ok: false, reason: `洞口 bounds / side 与 hostId=${hostId} 对应的外墙不匹配` };
  }
  return { ok: true, wall: host };
}

/**
 * 屋面方向：flat / hip / pyramid 无方向歧义（返回 direction=null）；
 * gable / shed 优先用 BuildSheet 自带 ridge / high，否则按 design-expand 的确定性规则
 * 以内部矩形 width = boundsXspan - 2*overhang、depth = boundsZspan - 2*overhang 推导：
 * ridge = width >= depth ? 'x' : 'z'；shed 默认高侧 ridge x → south、ridge z → east。
 */
function resolveRoofDirection(
  kind: RoofKind,
  rec: Record<string, unknown>,
  supportW: number,
  supportD: number,
  overhang: number,
): { readonly ok: true; readonly direction: RoofDirection | null } | { readonly ok: false; readonly reason: string } {
  if (kind !== 'gable' && kind !== 'shed') return { ok: true, direction: null };
  const rawRidge = rec['ridge'];
  const rawHigh = rec['high'];
  const hasRidge = rawRidge !== undefined && rawRidge !== null;
  const hasHigh = rawHigh !== undefined && rawHigh !== null;
  const ridgeField = hasRidge ? readRidgeAxis(rawRidge) : null;
  if (hasRidge && ridgeField === null) {
    return { ok: false, reason: `ridge=${scalarText(rawRidge)} 不是 'x' / 'z'` };
  }
  let highField: Side | null = null;
  if (kind === 'shed' && hasHigh) {
    highField = readSide(rawHigh);
    if (highField === null) {
      return { ok: false, reason: `high=${scalarText(rawHigh)} 不是 north / south / east / west` };
    }
  }
  let ridge: RidgeAxis;
  let source: 'sheet-ridge' | 'sheet-high' | 'derived';
  if (kind === 'shed' && highField !== null) {
    const axisFromHigh: RidgeAxis = highField === 'north' || highField === 'south' ? 'x' : 'z';
    if (ridgeField !== null && ridgeField !== axisFromHigh) {
      return { ok: false, reason: `ridge=${ridgeField} 与 high=${highField} 方向冲突` };
    }
    if (overhang > 0) {
      return {
        ok: false,
        reason:
          `显式 high=${highField} 与 overhang=${numberText(overhang)} 冲突：` +
          `World 显式 high 会取消高侧出檐，与 BuildSheet 均匀挑檐 bounds 不一致`,
      };
    }
    ridge = axisFromHigh;
    source = 'sheet-high';
  } else if (ridgeField !== null) {
    ridge = ridgeField;
    source = 'sheet-ridge';
  } else {
    ridge = supportW >= supportD ? 'x' : 'z';
    source = 'derived';
  }
  const defaultHigh: Side = ridge === 'x' ? 'south' : 'east';
  const dimensions = `${numberText(supportW)}×${numberText(supportD)}`;
  if (kind === 'gable') {
    const comment =
      source === 'derived'
        ? `ridge ${ridge}（由内部矩形 ${dimensions} 按 design-expand width>=depth 规则推导）`
        : `ridge ${ridge}（BuildSheet 提供）`;
    return { ok: true, direction: { field: 'ridge', value: ridge, comment } };
  }
  // 单坡：显式 BuildSheet high 直接保留；由边界推导且 overhang=0 时显式写 high（与 ridge 等价）；
  // overhang>0 时 World 的显式 high 会取消高侧出檐（与 BuildSheet 均匀 overhang bounds 不一致），
  // 因此写 ridge 让高侧沿用同一默认（ridge x→high south，ridge z→high east）。
  const emitHigh = highField !== null || (source === 'derived' && overhang === 0);
  if (emitHigh) {
    const high = highField ?? defaultHigh;
    const comment =
      source === 'sheet-high'
        ? `high ${high}（BuildSheet 提供；单坡高侧）`
        : `high ${high}（由内部矩形 ${dimensions} 推导 ridge ${ridge}，高侧取 design-expand 默认）`;
    return { ok: true, direction: { field: 'high', value: high, comment } };
  }
  const comment =
    source === 'sheet-ridge'
      ? `ridge ${ridge}（BuildSheet 提供；单坡默认高侧 ${defaultHigh}）`
      : `ridge ${ridge}（由内部矩形 ${dimensions} 推导；单坡默认高侧 ${defaultHigh}；` +
        `显式 high 会取消高侧出檐，为与 BuildSheet overhang 一致不传）`;
  return { ok: true, direction: { field: 'ridge', value: ridge, comment } };
}

/**
 * 与 packages/geometry/src/roof.ts 对齐的 World 最大坡面水平进深（maxInset）：
 * gable 只看 ridge 法向轴；shed 显式 high 只看高侧法向，未显式 high（走 ridge 默认高侧）含檐口偏移；
 * hip / pyramid 取两轴 floor 后的较小值。返回 null 表示 flat 无坡面检查。
 */
function worldRoofMaxInset(
  kind: RoofKind,
  direction: RoofDirection | null,
  supportW: number,
  supportD: number,
  overhang: number,
): number | null {
  if (kind === 'flat') return null;
  if (kind === 'gable') {
    const ridge = direction?.value === 'z' ? 'z' : 'x';
    return ridge === 'z' ? Math.floor((supportW - 1) / 2) : Math.floor((supportD - 1) / 2);
  }
  if (kind === 'hip' || kind === 'pyramid') {
    return Math.min(Math.floor((supportW - 1) / 2), Math.floor((supportD - 1) / 2));
  }
  if (direction?.field === 'high') {
    return direction.value === 'north' || direction.value === 'south' ? supportD - 1 : supportW - 1;
  }
  const ridge = direction?.value === 'z' ? 'z' : 'x';
  return ridge === 'z' ? supportW - 1 + overhang : supportD - 1 + overhang;
}

/** 单层、单围护内可唯一放置的实心家具和落地薄件。多层、离地、冲突或需要造型的对象仅留定位注释。 */
function fixtureLines(
  spec: BuildSpec,
  wall: BuiltWall,
  slab: HalfOpenBounds,
  sheet: BuildSheet,
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const floor = slab.max[1];
  const inset = wall.thickness;
  const inner: HalfOpenBounds = {
    min: [wall.minX + inset, floor, wall.minZ + inset],
    max: [wall.maxXIncl + 1 - inset, wall.topY, wall.maxZIncl + 1 - inset],
  };
  if (floor !== wall.wallY || !sameFootprint(wall, slab.min[0], slab.max[0] - 1, slab.min[2], slab.max[2] - 1))
    return out;
  const reserved: HalfOpenBounds[] = spec.routes.flatMap((route) =>
    route.points.map((p, i) => {
      const q = route.points[i + 1] ?? p;
      return {
        min: [Math.min(p[0], q[0]), Math.min(p[1], q[1]), Math.min(p[2], q[2])] as Vec3,
        max: [Math.max(p[0], q[0]) + 1, Math.max(p[1], q[1]) + 2, Math.max(p[2], q[2]) + 1] as Vec3,
      };
    }),
  );
  for (const opening of spec.openings) {
    const { min, max } = opening.bounds;
    const depth = 1;
    reserved.push({ min: [min[0] - depth, min[1], min[2] - depth], max: [max[0] + depth, max[1], max[2] + depth] });
  }
  const objects = sheet.furnitureObjects;
  const timber = spec.materials
    .find((m) => m.role === 'structure' && m.block.endsWith('_planks'))
    ?.block.replace(/^(oak|birch|dark_oak|spruce|jungle|acacia|cherry|mangrove)_planks$/, '$1_log[axis=z]');
  const beams: HalfOpenBounds[] = [];
  for (const item of objects) {
    const b = readHalfOpenBounds(item.bounds);
    const material = readMaterial(item.materialBlock);
    if (
      !b ||
      !material ||
      item.unverifiedReason ||
      !boundsContain(inner, b) ||
      reserved.some((r) => boundsOverlap(r, b))
    )
      continue;
    const design = spec.interiors.flatMap((room) => room.furnitureSpecs).find((f) => 'furniture:' + f.id === item.id);
    if (
      !design ||
      !boundsEqual(b, design.bounds) ||
      design.kind !== item.furnitureKind ||
      !spec.materials.some((m) => m.id === design.materialId && m.block === material)
    )
      continue;
    if (objects.some((other) => other !== item && boundsOverlap(other.bounds, b))) continue;
    const [x, y, z] = b.min;
    const [w, h, d] = [b.max[0] - x, b.max[1] - y, b.max[2] - z];
    const lines: string[] = [];
    const kind = item.furnitureKind;
    if (
      kind === 'light' &&
      material === 'lantern[hanging=true]' &&
      w * h * d === 1 &&
      y >= floor + 2 &&
      y + 2 === wall.topY &&
      timber &&
      readMaterial(timber)
    ) {
      // 横梁顶齐墙顶，两端靠在对向墙上，绝不让横梁穿过灯具、洞口或另一件家具。
      const beam: HalfOpenBounds = { min: [x, y + 1, inner.min[2]], max: [x + 1, y + 2, inner.max[2]] };
      if (
        objects.some((other) => boundsOverlap(other.bounds, beam)) ||
        spec.openings.some(
          (o) => o.bounds.min[0] <= x && x < o.bounds.max[0] && o.bounds.min[1] <= y + 1 && y + 1 < o.bounds.max[1],
        )
      )
        continue;
      if (!beams.some((existing) => boundsEqual(existing, beam))) {
        lines.push(
          `  w.box([${vecText(beam.min)}], [${numberText(x)}, ${numberText(y + 1)}, ${numberText(beam.max[2] - 1)}], ${stringLiteral(timber)}, 'decoration');`,
        );
        beams.push(beam);
      }
    } else {
      if (y !== floor || w * d > 24) continue;
      const solid =
        (kind === 'table' || kind === 'counter') && h === 1 && Math.min(w, d) <= 2 && material.endsWith('_planks');
      const seat = kind === 'bench' && h === 1 && Math.min(w, d) === 1 && /_slab(?:\[type=bottom\])?$/.test(material);
      const rug = kind === 'rug' && h === 1 && material.endsWith('_carpet');
      const shelf = kind === 'shelf' && h <= 4 && Math.min(w, d) === 1 && material === 'bookshelf';
      const lamp =
        kind === 'light' && w * h * d === 1 && (material === 'lantern' || material === 'lantern[hanging=false]');
      if (!solid && !seat && !rug && !shelf && !lamp) continue;
    }
    lines.push(
      `  w.box([${vecText(b.min)}], [${vecText([b.max[0] - 1, b.max[1] - 1, b.max[2] - 1])}], ${stringLiteral(material)}, 'decoration');`,
    );
    out.set(item.id, lines);
  }
  return out;
}

function generateSeed(
  sheet: BuildSheet,
  spec: BuildSpec | undefined,
  scheme: DesignScheme | null | undefined,
): string | null {
  const root = asRecord(sheet);
  if (root === null) return null;
  const rawObjects = asArray(root['objects']);
  if (rawObjects === null || rawObjects.length === 0) return null;
  const schemeWalls = readSchemeWalls(scheme);

  const slabs: Record<string, unknown>[] = [];
  const wallRecords: Record<string, unknown>[] = [];
  const roofRecords: Record<string, unknown>[] = [];
  const openingRecords: Record<string, unknown>[] = [];
  const unverifiedSkips: { readonly id: string; readonly reason: string }[] = [];
  for (const raw of rawObjects) {
    const rec = asRecord(raw);
    if (rec === null) continue;
    const kind = rec['kind'];
    if (kind === 'slab' || kind === 'wall' || kind === 'roof' || kind === 'opening') {
      const reason = readUnverifiedReason(rec);
      if (reason !== null) {
        unverifiedSkips.push({ id: oneLine(rec['id'], kind), reason });
      }
    }
    switch (kind) {
      case 'slab':
        slabs.push(rec);
        break;
      case 'wall':
        wallRecords.push(rec);
        break;
      case 'roof':
        roofRecords.push(rec);
        break;
      case 'opening':
        openingRecords.push(rec);
        break;
      default:
        break;
    }
  }

  const usedNames = new Set<string>();
  const counts: SeedCounts = { slab: 0, wall: 0, opening: 0, roof: 0 };
  const slabLines: string[] = [];
  const wallLines: string[] = [];
  const materialLines: string[] = [];
  const openingLines: string[] = [];
  const roofLines: string[] = [];
  const furnitureLines: string[] = [];
  const builtWalls: BuiltWall[] = [];
  const builtSlabs: { bounds: HalfOpenBounds; material: string }[] = [];

  // 1) 楼板：half-open bounds → rect(闭区间) + y + thickness。
  for (const rec of slabs) {
    const id = oneLine(rec['id'], 'slab');
    const unverified = readUnverifiedReason(rec);
    if (unverified !== null) {
      slabLines.push(`  // 跳过 ${id}：带 unverifiedReason（${unverified}），投影不可信，不生成骨架。`);
      continue;
    }
    const bounds = readHalfOpenBounds(rec['bounds']);
    if (bounds === null) {
      slabLines.push(`  // 跳过 ${id}：bounds 缺失或非法（需要整数且 min < max）。`);
      continue;
    }
    const material = readMaterial(rec['materialBlock']);
    if (material === null) {
      slabLines.push(`  // 跳过 ${id}：materialBlock ${oneLine(rec['materialBlock'], '（缺失）')} 不是有效结构材质。`);
      continue;
    }
    const thickness = bounds.max[1] - bounds.min[1];
    const variable = uniqueVariable(`slab_${safeNameSegment(id)}`, usedNames);
    slabLines.push(`  // ${id} · bounds ${formatBounds(bounds)} · material ${material}`);
    slabLines.push(`  const ${variable} = w.floorPlate({`);
    slabLines.push(
      `    footprint: rect(${numberText(bounds.min[0])}, ${numberText(bounds.min[2])}, ${numberText(bounds.max[0] - 1)}, ${numberText(bounds.max[2] - 1)}),`,
    );
    slabLines.push(`    y: ${numberText(bounds.min[1])},`);
    slabLines.push(`    thickness: ${numberText(thickness)},`);
    slabLines.push(`    material: ${stringLiteral(material)},`);
    slabLines.push('  });');
    materialLines.push(...regionLines(rec['materialRegions'], bounds, material));
    slabLines.push('');
    builtSlabs.push({ bounds, material });
    counts.slab += 1;
  }

  // 2) 外墙：先校验并按 3D 包络检测重叠/重复墙，再按 y/height/thickness 生成。
  const wallSlots: WallSlot[] = [];
  for (const rec of wallRecords) {
    const id = oneLine(rec['id'], 'wall');
    const unverified = readUnverifiedReason(rec);
    if (unverified !== null) {
      wallSlots.push({
        kind: 'skip',
        line: `  // 跳过 ${id}：带 unverifiedReason（${unverified}），投影不可信，不生成骨架。`,
      });
      continue;
    }
    const bounds = readHalfOpenBounds(rec['bounds']);
    if (bounds === null) {
      wallSlots.push({
        kind: 'skip',
        line: `  // 跳过 ${id}：bounds 缺失或非法（需要整数且 min < max）。`,
      });
      continue;
    }
    const material = readMaterial(rec['materialBlock']);
    if (material === null) {
      wallSlots.push({
        kind: 'skip',
        line: `  // 跳过 ${id}：materialBlock ${oneLine(rec['materialBlock'], '（缺失）')} 不是有效结构材质。`,
      });
      continue;
    }
    const widthCells = bounds.max[0] - bounds.min[0];
    const depthCells = bounds.max[2] - bounds.min[2];
    if (widthCells < 3 || depthCells < 3) {
      wallSlots.push({
        kind: 'skip',
        line:
          `  // 跳过 ${id}：墙占地 ${numberText(widthCells)}×${numberText(depthCells)} 过小，` +
          `w.walls 需要至少 3×3 才能保留内部空间。`,
      });
      continue;
    }
    const rawThickness = rec['thickness'];
    let thickness = 1;
    let thicknessNote = 'thickness 1（BuildSheet 未给墙厚）';
    if (rawThickness !== undefined && rawThickness !== null) {
      const parsedThickness = toPositiveInt(rawThickness);
      if (parsedThickness === null) {
        wallSlots.push({
          kind: 'skip',
          line: `  // 跳过 ${id}：thickness=${scalarText(rawThickness)} 不是正整数。`,
        });
        continue;
      }
      thickness = parsedThickness;
      thicknessNote = `thickness ${numberText(thickness)}（BuildSheet 提供）`;
    } else {
      const fromScheme = resolveSchemeWallThickness(id, bounds, schemeWalls);
      if (fromScheme.thickness !== null) {
        thickness = fromScheme.thickness;
        thicknessNote = `thickness ${numberText(thickness)}（来自 scheme）`;
      } else if (fromScheme.reason !== null) {
        thicknessNote = `thickness 1（BuildSheet 未给墙厚；scheme 未采用：${shortText(fromScheme.reason, '', 100)}）`;
      }
    }
    if (widthCells - 2 * thickness < 1 || depthCells - 2 * thickness < 1) {
      wallSlots.push({
        kind: 'skip',
        line:
          `  // 跳过 ${id}：墙厚 thickness=${numberText(thickness)} 相对占地 ` +
          `${numberText(widthCells)}×${numberText(depthCells)} 过大，` +
          `w.walls 要求两方向各去掉两侧墙厚后至少保留 1 格内部空间。`,
      });
      continue;
    }
    const height = bounds.max[1] - bounds.min[1];
    wallSlots.push({
      kind: 'candidate',
      candidate: {
        id,
        bounds,
        material,
        thickness,
        thicknessNote,
        minX: bounds.min[0],
        maxXIncl: bounds.max[0] - 1,
        minZ: bounds.min[2],
        maxZIncl: bounds.max[2] - 1,
        height,
        materialRegions: rec['materialRegions'],
      },
    });
  }

  const wallCandidates = wallSlots.flatMap((slot) => (slot.kind === 'candidate' ? [slot.candidate] : []));
  const wallConflicts = new Map<WallCandidate, string[]>();
  for (let i = 0; i < wallCandidates.length; i += 1) {
    const a = wallCandidates[i];
    if (a === undefined) continue;
    for (let j = i + 1; j < wallCandidates.length; j += 1) {
      const b = wallCandidates[j];
      if (b === undefined || !boundsOverlap(a.bounds, b.bounds)) continue;
      const listA = wallConflicts.get(a) ?? [];
      listA.push(b.id);
      wallConflicts.set(a, listA);
      const listB = wallConflicts.get(b) ?? [];
      listB.push(a.id);
      wallConflicts.set(b, listB);
    }
  }

  for (const slot of wallSlots) {
    if (slot.kind === 'skip') {
      wallLines.push(slot.line);
      continue;
    }
    const candidate = slot.candidate;
    const conflicts = wallConflicts.get(candidate);
    if (conflicts !== undefined && conflicts.length > 0) {
      wallLines.push(
        `  // 跳过 ${candidate.id}：墙体包络与 ${conflicts.join('、')} 重叠（可能来自多层投影或重复墙），` +
          `无法确定是否为同一承重墙，留给 agent。`,
      );
      continue;
    }
    const variable = uniqueVariable(`walls_${safeNameSegment(candidate.id)}`, usedNames);
    wallLines.push(
      `  // ${candidate.id} · bounds ${formatBounds(candidate.bounds)} · material ${candidate.material} · ${candidate.thicknessNote}`,
    );
    wallLines.push(`  const ${variable} = w.walls({`);
    wallLines.push(
      `    footprint: rect(${numberText(candidate.minX)}, ${numberText(candidate.minZ)}, ${numberText(candidate.maxXIncl)}, ${numberText(candidate.maxZIncl)}),`,
    );
    wallLines.push(`    y: ${numberText(candidate.bounds.min[1])},`);
    wallLines.push(`    height: ${numberText(candidate.height)},`);
    wallLines.push(`    thickness: ${numberText(candidate.thickness)},`);
    wallLines.push(`    material: ${stringLiteral(candidate.material)},`);
    wallLines.push('  });');
    materialLines.push(
      ...regionLines(candidate.materialRegions, candidate.bounds, candidate.material, candidate.thickness),
    );
    wallLines.push('');
    builtWalls.push({
      id: candidate.id,
      variable,
      bounds: candidate.bounds,
      minX: candidate.minX,
      maxXIncl: candidate.maxXIncl,
      minZ: candidate.minZ,
      maxZIncl: candidate.maxZIncl,
      wallY: candidate.bounds.min[1],
      topY: candidate.bounds.max[1],
      thickness: candidate.thickness,
    });
    counts.wall += 1;
  }

  // 3) 洞口：按 hostId 映射外墙；hostId 无法可靠映射时跳过，不按位置猜宿主。
  const entrance = spec && Array.isArray(spec.openings) ? selectEntranceOpening(spec) : undefined;
  const frames: HalfOpenBounds[] = [];
  const matchingSpec =
    spec?.schemeId === sheet.schemeId && spec.schemeRevision === sheet.schemeRevision ? spec : undefined;
  if (matchingSpec !== undefined && builtSlabs.length === 1 && builtSlabs[0] !== undefined) {
    materialLines.push(...platformLines(sheet, matchingSpec, builtSlabs[0].bounds));
  }
  // intent 展开的方案可仅有 outdoorZones + spaces，不一定另有 landscape 元素。
  // 在两侧定义与材质均可复核时补齐贴地铺装，保留已有 landscape 的优先级。
  const paving: string[] = [];
  const site = readHalfOpenBounds(sheet.siteBounds);
  const bottom = builtSlabs[0]?.bounds;
  if (
    matchingSpec &&
    scheme?.meta.id === sheet.schemeId &&
    scheme.meta.revision === sheet.schemeRevision &&
    site &&
    boundsEqual(site, matchingSpec.siteBounds) &&
    !sheet.conflicts.length &&
    builtSlabs.length === 1 &&
    sheet.datum.gradeY === bottom?.max[1] &&
    sheet.datum.standingY === bottom.max[1] &&
    sheet.datum.entryTransition === 'flush'
  ) {
    for (const zone of scheme.site.outdoorZones) {
      const b = zone.bounds;
      const material = readMaterial(matchingSpec.materials.find((m) => m.id === zone.material)?.block);
      if (
        !material ||
        !boundsContain(site, b) ||
        b.min[1] !== bottom.min[1] ||
        b.max[1] !== bottom.max[1] ||
        b.max[1] - b.min[1] !== 1 ||
        boundsOverlap(bottom, b)
      )
        continue;
      if (
        !matchingSpec.spaces.some((s) => s.kind === 'outdoor' && s.id === zone.id && boundsEqual(s.bounds, b)) ||
        matchingSpec.elements.some((e) => boundsOverlap(e.bounds, b)) ||
        scheme.site.outdoorZones.some((z) => z !== zone && boundsOverlap(z.bounds, b))
      )
        continue;
      if (
        zone.kind === 'terrace' &&
        sheet.forbiddenRules.some((r) =>
          r.checkIds.some((id) => id === 'check:absence:eave-platform' || id === 'check:absence:base-platform'),
        )
      )
        continue;
      const lawn = zone.kind === 'garden' && ['grass_block', 'moss_block'].includes(material);
      const path =
        (zone.kind === 'terrace' || zone.kind === 'path') &&
        /^(?:[a-z_]+_planks|stone|stone_bricks|polished_andesite|cobblestone|gravel|smooth_stone)$/.test(material);
      if (!path && !lawn) continue;
      paving.push(`  // 场地 ${oneLine(zone.id)} · 已铺底面，保留通行和窗景，按方案补齐绿植与收边。`);
      paving.push(
        `  w.box([${vecText(b.min)}], [${vecText([b.max[0] - 1, b.min[1], b.max[2] - 1])}], ${stringLiteral(material)}, 'decoration');`,
      );
    }
  }
  for (const rec of openingRecords) {
    const id = oneLine(rec['id'], 'opening');
    const unverified = readUnverifiedReason(rec);
    if (unverified !== null) {
      openingLines.push(`  // 跳过 ${id}：带 unverifiedReason（${unverified}），投影不可信，不生成骨架。`);
      continue;
    }
    const bounds = readHalfOpenBounds(rec['bounds']);
    if (bounds === null) {
      openingLines.push(`  // 跳过 ${id}：bounds 缺失或非法（需要整数且 min < max）。`);
      continue;
    }
    const side = readSide(rec['side']);
    const subtype = readOpeningSubtype(rec['subtype']);
    if (side === null || subtype === null) {
      openingLines.push(`  // 跳过 ${id}：side / subtype 缺失或不受支持。`);
      continue;
    }
    const width = toPositiveInt(rec['width']);
    const height = toPositiveInt(rec['height']);
    const horizontal = side === 'north' || side === 'south';
    const boundsWidth = horizontal ? bounds.max[0] - bounds.min[0] : bounds.max[2] - bounds.min[2];
    const boundsHeight = bounds.max[1] - bounds.min[1];
    if (width === null || height === null || width !== boundsWidth || height !== boundsHeight) {
      openingLines.push(
        `  // 跳过 ${id}：BuildSheet width=${scalarText(rec['width'])}、height=${scalarText(rec['height'])} ` +
          `与 bounds 沿立面尺寸 ${numberText(boundsWidth)}×${numberText(boundsHeight)} 不一致。`,
      );
      continue;
    }
    const sillY = toInt(rec['sillY']);
    const headY = toInt(rec['headY']);
    if (sillY === null || headY === null || sillY !== bounds.min[1] || headY !== bounds.max[1]) {
      openingLines.push(`  // 跳过 ${id}：sillY / headY 与 bounds 的 y 区间不一致。`);
      continue;
    }
    const rawHostId = rec['hostId'];
    let hostId: string | null = null;
    if (rawHostId !== null && rawHostId !== undefined) {
      if (typeof rawHostId !== 'string' || rawHostId.trim() === '') {
        openingLines.push(`  // 跳过 ${id}：hostId ${scalarText(rawHostId, '（空）')} 缺失或非法。`);
        continue;
      }
      hostId = oneLine(rawHostId);
    }
    const resolution = resolveOpeningHost(builtWalls, bounds, side, hostId, spec);
    if (!resolution.ok) {
      openingLines.push(`  // 跳过 ${id}：${resolution.reason}。`);
      continue;
    }
    const host = resolution.wall;
    const wallMinH = horizontal ? host.minX : host.minZ;
    const wallMaxHExclusive = horizontal ? host.bounds.max[0] : host.bounds.max[2];
    const span = wallMaxHExclusive - wallMinH;
    const startH = horizontal ? bounds.min[0] : bounds.min[2];
    const centeredStart = wallMinH + Math.floor((span - width) / 2);
    const at = startH - centeredStart;
    if (startH < wallMinH + host.thickness || startH + width > wallMaxHExclusive - host.thickness) {
      openingLines.push(
        `  // 跳过 ${id}：洞口范围沿立面 [${numberText(startH)}, ${numberText(startH + width)}) ` +
          `越出外墙可用墙身（两端各让 ${numberText(host.thickness)} 格转角）。`,
      );
      continue;
    }
    const sill = bounds.min[1] - host.wallY;
    if (sill < 0 || bounds.max[1] > host.topY) {
      openingLines.push(`  // 跳过 ${id}：洞口 y 区间越出外墙 ${host.id} 的高度范围。`);
      continue;
    }
    let fill: string | null = null;
    if (subtype === 'window') {
      fill = readMaterial(rec['materialBlock']);
      if (fill === null) {
        openingLines.push(
          `  // 跳过 ${id}：窗填充 materialBlock ${oneLine(rec['materialBlock'], '（缺失）')} 不是有效材质。`,
        );
        continue;
      }
    }
    const frameText = oneLine(rec['frameMaterialBlock'], '');
    const material = readMaterial(frameText);
    const frame =
      matchingSpec !== undefined && material !== null
        ? insetFrameLines(matchingSpec, id, bounds, side, host, material, frames)
        : [];
    materialLines.push(...frame);
    const trim =
      frame.length === 0 &&
      material &&
      matchingSpec &&
      !sheet.conflicts.length &&
      builtWalls.length === 1 &&
      boundsEqual(sheet.siteBounds, matchingSpec.siteBounds)
        ? timberTrim(matchingSpec, host, id, side, bounds, material, frames)
        : [];
    materialLines.push(...trim);
    const frameNote =
      frameText === '' || frameText === '—'
        ? ''
        : ` · frame ${frameText}${frame.length + trim.length === 0 ? ' 留给 agent' : ' 已完成'}`;
    openingLines.push(
      `  // ${id} · ${subtype} · ${side} · ${numberText(width)}×${numberText(height)} · sill y${numberText(bounds.min[1])} · at ${numberText(at)}${frameNote}`,
    );
    openingLines.push(`  // 洞外净空 ${formatBounds(outerClearance(bounds, side))}，檐口与装饰须在此断开。`);
    openingLines.push(`  w.opening({`);
    openingLines.push(`    in: ${host.variable}.facade(${stringLiteral(side)}),`);
    openingLines.push(`    kind: ${stringLiteral(subtype)},`);
    openingLines.push(`    width: ${numberText(width)},`);
    openingLines.push(`    height: ${numberText(height)},`);
    openingLines.push(`    sill: ${numberText(sill)},`);
    openingLines.push(`    at: ${numberText(at)},`);
    if (fill !== null) openingLines.push(`    fill: ${stringLiteral(fill)},`);
    openingLines.push('  });');
    if (
      subtype === 'door' &&
      spec !== undefined &&
      entrance !== undefined &&
      side === spec.entranceSide &&
      side === entrance.side &&
      id === `opening:${entrance.id}` &&
      boundsEqual(bounds, entrance.bounds) &&
      builtSlabs.length === 1 &&
      builtSlabs[0] !== undefined
    ) {
      const landing = flushLanding(sheet, spec, host, bounds, side, builtSlabs[0]);
      if (landing !== null) openingLines.push('  // 齐平主入口：仅在门外续铺一格，保留通行净空。', landing);
    }
    openingLines.push('');
    counts.opening += 1;
  }

  // 4) 屋面：flat / hip / pyramid 直接生成；gable / shed 由 BuildSheet ridge/high 或内部矩形推导方向。
  for (const rec of roofRecords) {
    const id = oneLine(rec['id'], 'roof');
    const unverified = readUnverifiedReason(rec);
    if (unverified !== null) {
      roofLines.push(`  // 跳过 ${id}：带 unverifiedReason（${unverified}），投影不可信，不生成骨架。`);
      continue;
    }
    const formText = oneLine(rec['form'], '（缺失）');
    const kind = readRoofKind(rec['form']);
    if (kind === null) {
      roofLines.push(
        `  // 跳过 ${id}：屋面形式 ${formText} 不受 World roof API 支持（仅 flat / gable / hip / shed / pyramid）。`,
      );
      continue;
    }
    const bounds = readHalfOpenBounds(rec['bounds']);
    if (bounds === null) {
      roofLines.push(`  // 跳过 ${id}：bounds 缺失或非法（需要整数且 min < max）。`);
      continue;
    }
    const material = readMaterial(rec['materialBlock']);
    if (material === null) {
      roofLines.push(`  // 跳过 ${id}：materialBlock ${oneLine(rec['materialBlock'], '（缺失）')} 不是有效结构材质。`);
      continue;
    }
    const eaveY = toInt(rec['eaveY']);
    const ridgeY = toInt(rec['ridgeY']);
    const overhang = toInt(rec['overhang']);
    if (eaveY === null || ridgeY === null || overhang === null) {
      roofLines.push(`  // 跳过 ${id}：eaveY / ridgeY / overhang 缺失或不是整数。`);
      continue;
    }
    if (overhang < 0) {
      roofLines.push(`  // 跳过 ${id}：overhang=${numberText(overhang)} 不能为负。`);
      continue;
    }
    if (eaveY < Y_MIN || eaveY > Y_MAX || ridgeY < Y_MIN || ridgeY > Y_MAX) {
      roofLines.push(`  // 跳过 ${id}：eaveY / ridgeY 越出 World 的 y 合法范围。`);
      continue;
    }
    if (bounds.min[1] !== eaveY || bounds.max[1] !== ridgeY + 1) {
      roofLines.push(
        `  // 跳过 ${id}：bounds y [${numberText(bounds.min[1])}, ${numberText(bounds.max[1])}) 与 eaveY=${numberText(eaveY)} / ridgeY=${numberText(ridgeY)} 不一致。`,
      );
      continue;
    }
    const internalW = bounds.max[0] - bounds.min[0] - 2 * overhang;
    const internalD = bounds.max[2] - bounds.min[2] - 2 * overhang;
    const supportMinX = bounds.min[0] + overhang;
    const supportMaxX = bounds.max[0] - overhang - 1;
    const supportMinZ = bounds.min[2] + overhang;
    const supportMaxZ = bounds.max[2] - overhang - 1;
    if (internalW <= 0 || internalD <= 0 || supportMinX > supportMaxX || supportMinZ > supportMaxZ) {
      roofLines.push(
        `  // 跳过 ${id}：屋面 bounds 扣掉 overhang=${numberText(overhang)} 后内部矩形 ` +
          `${numberText(internalW)}×${numberText(internalD)} 没有承托占地，无法确定屋脊方向。`,
      );
      continue;
    }
    const supportW = supportMaxX - supportMinX + 1;
    const supportD = supportMaxZ - supportMinZ + 1;
    const rectResolution = resolveRoofRect(rec, bounds, supportW, supportD, eaveY, ridgeY, overhang, scheme, spec);
    if (rectResolution.kind === 'skip') {
      roofLines.push(`  // 跳过 ${id}：${rectResolution.reason}。`);
      continue;
    }
    const directionW = rectResolution.kind === 'rect' ? rectResolution.width : supportW;
    const directionD = rectResolution.kind === 'rect' ? rectResolution.depth : supportD;
    const directionResult = resolveRoofDirection(kind, rec, directionW, directionD, overhang);
    if (!directionResult.ok) {
      roofLines.push(`  // 跳过 ${id}：屋面方向字段无效（${directionResult.reason}），不猜测方向。`);
      continue;
    }
    const direction = directionResult.direction;
    if (kind === 'flat') {
      if (ridgeY !== eaveY) {
        roofLines.push(`  // 跳过 ${id}：平屋面 ridgeY=${numberText(ridgeY)} 与 eaveY=${numberText(eaveY)} 不一致。`);
        continue;
      }
    } else {
      const rise = ridgeY - eaveY;
      if (rise < 1) {
        roofLines.push(
          `  // 跳过 ${id}：屋脊 ridgeY=${numberText(ridgeY)} 不高于檐口 eaveY=${numberText(eaveY)}，无法生成坡面。`,
        );
        continue;
      }
      const maxInset = worldRoofMaxInset(kind, direction, supportW, supportD, overhang);
      if (maxInset === null || maxInset < 1) {
        roofLines.push(
          `  // 跳过 ${id}：承托占地 ${numberText(supportW)}×${numberText(supportD)} 太小，放不下 ${formText} 坡面。`,
        );
        continue;
      }
      if (rise > 8 * maxInset) {
        roofLines.push(
          `  // 跳过 ${id}：${formText} 屋脊过高（rise=${numberText(rise)} > ${numberText(8 * maxInset)}），World roof 会拒绝。`,
        );
        continue;
      }
    }
    const hostWall =
      builtWalls.find(
        (wall) => sameFootprint(wall, supportMinX, supportMaxX, supportMinZ, supportMaxZ) && wall.topY === eaveY,
      ) ?? null;
    const sameFootprintWall =
      builtWalls.find((wall) => sameFootprint(wall, supportMinX, supportMaxX, supportMinZ, supportMaxZ)) ?? null;
    const variable = uniqueVariable(id === 'roof' ? 'roof' : `roof_${safeNameSegment(id)}`, usedNames);
    const pitch = toFiniteNumber(rec['pitchDegrees']);
    const pitchNote = pitch === null ? '' : ` · pitch ${numberText(pitch)}°`;
    const directionNote = direction === null ? '' : ` · ${direction.comment}`;
    roofLines.push(
      `  // ${id} · ${formText}${directionNote}${pitchNote} · eave y${numberText(eaveY)} · ridge y${numberText(ridgeY)} · overhang ${numberText(overhang)} · material ${material}`,
    );
    if (hostWall !== null) {
      roofLines.push(`  // 锚点：on ${hostWall.variable}（外墙顶面 y=${numberText(eaveY)} 与 roof.eaveY 一致）。`);
    } else if (sameFootprintWall !== null) {
      roofLines.push(
        `  // 外墙 ${sameFootprintWall.id} 顶面 y=${numberText(sameFootprintWall.topY)} 与 roof.eaveY y=${numberText(eaveY)} 不一致，改用独立 footprint + y。`,
      );
    } else {
      roofLines.push('  // 未找到同占地且墙顶等于 eaveY 的外墙锚点，改用独立 footprint + y。');
    }
    roofLines.push(`  const ${variable} = w.roof({`);
    if (hostWall !== null) {
      roofLines.push(`    on: ${hostWall.variable},`);
    } else {
      roofLines.push(
        `    footprint: rect(${numberText(supportMinX)}, ${numberText(supportMinZ)}, ${numberText(supportMaxX)}, ${numberText(supportMaxZ)}),`,
      );
      roofLines.push(`    y: ${numberText(eaveY)},`);
    }
    roofLines.push(`    kind: ${stringLiteral(kind)},`);
    if (direction !== null) {
      roofLines.push(`    ${direction.field}: ${stringLiteral(direction.value)},`);
    }
    if (kind !== 'flat') roofLines.push(`    peakY: ${numberText(ridgeY)},`);
    roofLines.push(`    overhang: ${numberText(overhang)},`);
    roofLines.push('    thickness: 1,');
    roofLines.push(`    material: ${stringLiteral(material)},`);
    roofLines.push('  });');
    roofLines.push('');
    counts.roof += 1;
  }

  // 5) 只对确定可落位的家具生成实体。其他家具保留说明，避免覆盖门窗或占用走道。
  const fixtures =
    matchingSpec &&
    sheet.conflicts.length === 0 &&
    builtWalls.length === 1 &&
    builtWalls[0] &&
    builtSlabs.length === 1 &&
    builtSlabs[0]
      ? fixtureLines(matchingSpec, builtWalls[0], builtSlabs[0].bounds, sheet)
      : new Map<string, string[]>();
  const rawFurniture = asArray(root['furnitureObjects']);
  if (rawFurniture !== null) {
    for (const raw of rawFurniture) {
      const rec = asRecord(raw);
      if (rec === null) continue;
      const id = oneLine(rec['id'], 'furniture');
      const kind = oneLine(rec['furnitureKind'], '—');
      const bounds = readHalfOpenBounds(rec['bounds']);
      const material = oneLine(rec['materialBlock'], '—');
      const seats = toInt(rec['seatCapacity']);
      const unverified = readUnverifiedReason(rec);
      const boundsText = bounds === null ? 'bounds ?' : `bounds ${formatBounds(bounds)}`;
      const seatsText = seats === null ? '' : ` · ${numberText(seats)} 座`;
      const unverifiedText = unverified === null ? '' : ` · unverifiedReason: ${unverified}`;
      furnitureLines.push(`  // - ${id}（${kind}）· ${boundsText} · material ${material}${seatsText}${unverifiedText}`);
      furnitureLines.push(...(fixtures.get(id) ?? []));
    }
  }

  const structuralCount = counts.slab + counts.wall + counts.opening + counts.roof;
  if (structuralCount === 0) return null;

  const schemeId = oneLine(root['schemeId'], 'unknown');
  const revision = toInt(root['schemeRevision']);
  const title = oneLine(root['title'], '未命名方案');
  const bounds = readHalfOpenBounds(root['bounds']);
  const siteBounds = readHalfOpenBounds(root['siteBounds']);
  const datumRec = asRecord(root['datum']);
  const datumSummary = datumRec === null ? '' : oneLine(datumRec['summary']);
  const conflicts = asArray(root['conflicts']);

  const header: string[] = [];
  header.push('// 由 BuildSheet 确定性预生成的施工骨架（纯函数生成；不含随机与时间戳）。');
  header.push(`// scheme: ${schemeId}${revision === null ? '' : ` rev ${numberText(revision)}`} · ${title}`);
  if (bounds !== null) header.push(`// bounds: ${formatBounds(bounds)}（半开）`);
  if (siteBounds !== null) header.push(`// siteBounds: ${formatBounds(siteBounds)}（半开）`);
  if (datumSummary !== '') header.push(`// 基准面：${datumSummary}`);
  if (conflicts !== null && conflicts.length > 0) {
    header.push(
      `// 注意：BuildSheet 有 ${numberText(conflicts.length)} 条未解决冲突（见 build-sheet.md）；种子只按可用对象 bounds 保守生成。`,
    );
  }
  if (unverifiedSkips.length > 0) {
    const listed = unverifiedSkips.map((item) => `${item.id}（${item.reason}）`).join('；');
    header.push(
      `// 注意：已跳过 ${numberText(unverifiedSkips.length)} 个带 unverifiedReason 的对象（投影不可信，可能重叠或几何错误）：${listed}。`,
    );
  }
  header.push(
    `// 已生成：楼板 ×${numberText(counts.slab)}、外墙 ×${numberText(counts.wall)}、洞口 ×${numberText(counts.opening)}、屋面 ×${numberText(counts.roof)}。`,
  );
  header.push(
    '// 保留已对齐的家具、洞口和齐平地面。补齐剩余家具、场地、门窗套、雨棚、檐口和细部。不要用整圈基脚挡门或用横梁覆盖灯。',
  );
  if (
    bottom &&
    site &&
    builtSlabs.length === 1 &&
    sheet.datum.gradeY === bottom.max[1] &&
    sheet.datum.entryTransition === 'flush'
  ) {
    const y = numberText(bottom.max[1] - 1);
    header.push(
      `// 地坪补空：先完成步道，最后只在方案允许的空格补地。用 if (w.get(x, ${y}, z) === 'air') 判断，保留既有铺装。`,
    );
  }

  function assemble(regions: readonly string[]): string {
    const body: string[] = [];
    const sections: readonly (readonly [string, readonly string[]])[] = [
      ['楼板', trimTrailingBlank(slabLines)],
      ['外墙', trimTrailingBlank(wallLines)],
      ['材质分区、平台与嵌框', regions],
      ['洞口', trimTrailingBlank(openingLines)],
      ['室外铺地', paving],
      ['屋面', trimTrailingBlank(roofLines)],
      ['家具（缺少对应代码的注释需补做）', trimTrailingBlank(furnitureLines)],
    ];
    for (const [label, lines] of sections) {
      if (lines.length === 0) continue;
      if (body.length > 0) body.push('');
      body.push(`  // ── ${label} ──`);
      body.push(...lines);
    }

    return [
      ...header,
      'export default function build(w: World): void {',
      ...body,
      '  // 追加建筑细节与场地（保留此行作为 edit_code 定位点）',
      '}',
      '',
    ].join('\n');
  }
  let code = assemble(materialLines);
  if (materialLines.length > 0 && Buffer.byteLength(code, 'utf8') > MAX_CODE_BYTES) {
    code = assemble(['  // 材质分区超出代码上限，请按 BuildSheet 分区补齐。']);
  }
  if (Buffer.byteLength(code, 'utf8') > MAX_CODE_BYTES) return null;
  return code;
}

/**
 * BuildSheet → 可编译 World 代码；无可用结构对象、生成代码超过 MAX_CODE_BYTES 或输入异常时返回 null（不抛异常）。
 * 可选 `spec` 用于把 opening.hostId（BuildSpec 墙元素 id）唯一映射到已生成的 BuildSheet 外墙；
 * 可选 `scheme`（已确认 DesignScheme）用于恢复墙厚；gable / shed 方向优先取 BuildSheet 自带
 * ridge/high，否则按 design-expand 规则由屋面 bounds 内部矩形推导，无法确定时保守跳过。
 */
export function buildSeedCode(sheet: BuildSheet, spec?: BuildSpec, scheme?: DesignScheme | null): string | null {
  try {
    return generateSeed(sheet, spec, scheme);
  } catch {
    return null;
  }
}

/**
 * 设计自检事实摘要：把 DesignScheme 压成最多 4 行数字 / 位置事实，供 CLI、网页与修订提示共用。
 *
 * 负责：体量与层高、屋面坡度 / 挑檐比、立面开间 / 窗墙比、洞口标高与入口门底、室内空房 / 家具、
 *   未决项 / 冲突数；只报事实，不判合格、不设门槛。
 * 不负责：修改方案、运行几何检查、I/O 或时间 / 随机；本文件是纯函数，字段缺失或空方案也安全返回。
 */
import { boundsOverlap } from './primitives.ts';
import type { DesignScheme } from './scheme.ts';

export const DESIGN_SELF_CHECK_MAX_LINES = 4;

export interface DesignSelfCheckOptions {
  /** 当前仍未解决的冲突数（可选，由会话层传入；缺省时不在摘要里报冲突行）。 */
  readonly openConflicts?: number;
}

type UnknownRecord = Readonly<Record<string, unknown>>;
type BoundsTriple = readonly [number, number, number];

interface SchemeBounds {
  readonly min: BoundsTriple;
  readonly max: BoundsTriple;
}

const SIDE_LABELS: readonly (readonly [string, string])[] = [
  ['north', '北'],
  ['east', '东'],
  ['south', '南'],
  ['west', '西'],
];

const OPENING_KIND_LABELS: readonly (readonly [string, string])[] = [
  ['door', '门'],
  ['window', '窗'],
  ['opening', '洞口'],
  ['gate', '院门'],
];

const MAX_LINE_CHARS = 300;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function recordsOf(value: unknown): readonly UnknownRecord[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function recordOf(value: unknown): UnknownRecord | null {
  return isRecord(value) ? value : null;
}

function tripleOf(value: unknown): BoundsTriple | null {
  if (!Array.isArray(value)) return null;
  const list: readonly unknown[] = value;
  if (list.length !== 3) return null;
  const x = numberOrNull(list[0]);
  const y = numberOrNull(list[1]);
  const z = numberOrNull(list[2]);
  if (x === null || y === null || z === null) return null;
  return [x, y, z];
}

function boundsOf(value: unknown): SchemeBounds | null {
  const record = recordOf(value);
  if (record === null) return null;
  const min = tripleOf(record['min']);
  const max = tripleOf(record['max']);
  if (min === null || max === null) return null;
  return { min, max };
}

function shortNumber(value: number): string {
  const rounded = Math.round(value * 100) / 100;
  return Object.is(rounded, -0) ? '0' : String(rounded);
}

function compareText(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function sideRank(side: string): number {
  const index = SIDE_LABELS.findIndex(([key]) => key === side);
  return index < 0 ? SIDE_LABELS.length : index;
}

function sideLabel(side: string): string {
  return SIDE_LABELS.find(([key]) => key === side)?.[1] ?? side;
}

interface VerticalRange {
  readonly min: number;
  readonly max: number;
}

function wallRangeOf(root: UnknownRecord | null): VerticalRange | null {
  if (root === null) return null;
  const levels = recordsOf(root['levels']);
  let lowest: number | null = null;
  let highest: number | null = null;
  for (const level of levels) {
    const elevation = numberOrNull(level['elevation']);
    const height = numberOrNull(level['height']);
    if (elevation === null || height === null || height <= 0) continue;
    lowest = lowest === null ? elevation : Math.min(lowest, elevation);
    const top = elevation + height;
    highest = highest === null ? top : Math.max(highest, top);
  }
  if (lowest !== null && highest !== null && highest > lowest) {
    return { min: lowest, max: highest };
  }
  const site = recordOf(root['site']);
  const building = site === null ? null : boundsOf(site['buildingBounds']);
  if (building === null || building.max[1] <= building.min[1]) return null;
  return { min: building.min[1], max: building.max[1] };
}

function wallHeightOf(root: UnknownRecord | null): number | null {
  const range = wallRangeOf(root);
  return range === null ? null : range.max - range.min;
}

function volumeLine(root: UnknownRecord | null): string {
  if (root === null) return '体量：未提供';
  const parts: string[] = [];
  const site = recordOf(root['site']);
  const building = site === null ? null : boundsOf(site['buildingBounds']);
  if (building !== null) {
    const width = building.max[0] - building.min[0];
    const depth = building.max[2] - building.min[2];
    if (width > 0 && depth > 0) parts.push(`占地 ${shortNumber(width)}×${shortNumber(depth)}m`);
  }
  const levels = recordsOf(root['levels']);
  if (levels.length > 0) {
    parts.push(`${String(levels.length)} 层`);
    const heights = levels
      .map((level) => numberOrNull(level['height']))
      .filter((height): height is number => height !== null && height > 0);
    if (heights.length > 0) parts.push(`层高 ${heights.map((height) => shortNumber(height)).join('m/')}m`);
  }
  const wall = wallHeightOf(root);
  if (wall !== null) parts.push(`墙高 ${shortNumber(wall)}m`);
  return parts.length === 0 ? '体量：未提供' : `体量：${parts.join('，')}`;
}

function roofLine(root: UnknownRecord | null): string {
  const roof = root === null ? null : recordOf(root['roof']);
  if (roof === null) return '屋面：未提供';
  const parts: string[] = [];
  const form = stringOrNull(roof['form']);
  const pitch = numberOrNull(roof['pitchDegrees']);
  if (form !== null && pitch !== null) parts.push(`${form} ${shortNumber(pitch)}°`);
  else if (form !== null) parts.push(form);
  else if (pitch !== null) parts.push(`${shortNumber(pitch)}°`);
  const segments = recordsOf(roof['segments']);
  if (segments.length > 1) parts.push(`多段 ${String(segments.length)}`);

  const eave = numberOrNull(roof['eaveHeight']);
  const ridge = numberOrNull(roof['ridgeHeight']);
  const overhang = numberOrNull(roof['overhang']);
  const heights: string[] = [];
  if (eave !== null) heights.push(`檐口 ${shortNumber(eave)}m`);
  if (ridge !== null) heights.push(`屋脊 ${shortNumber(ridge)}m`);
  if (overhang !== null) {
    const detail: string[] = [];
    if (heights.length > 0) detail.push(heights.join(' / '));
    const wall = wallHeightOf(root);
    if (wall !== null && wall > 0) detail.push(`挑檐/墙高 ${String(Math.round((overhang / wall) * 100))}%`);
    const parenthetical = detail.length === 0 ? '' : `（${detail.join('，')}）`;
    parts.push(`挑檐 ${shortNumber(overhang)}m${parenthetical}`);
  } else if (heights.length > 0) {
    parts.push(heights.join(' / '));
  }
  return parts.length === 0 ? '屋面：未提供' : `屋面：${parts.join('，')}`;
}

interface SideWindowFacts {
  readonly area: number;
  readonly overlapping: boolean;
  readonly outOfBounds: boolean;
}

interface WindowExtent {
  readonly minH: number;
  readonly maxH: number;
  readonly minY: number;
  readonly maxY: number;
}

function sideWindowFacts(root: UnknownRecord, side: string): SideWindowFacts {
  const site = recordOf(root['site']);
  const building = site === null ? null : boundsOf(site['buildingBounds']);
  const wallRange = wallRangeOf(root);
  const horizontalAxis: 0 | 2 = side === 'north' || side === 'south' ? 0 : 2;
  const windows: WindowExtent[] = [];
  let area = 0;
  let outOfBounds = false;
  for (const opening of recordsOf(root['openings'])) {
    if (stringOrNull(opening['kind']) !== 'window' || stringOrNull(opening['side']) !== side) continue;
    const bounds = boundsOf(opening['bounds']);
    if (bounds === null) continue;
    const minH = bounds.min[horizontalAxis];
    const maxH = bounds.max[horizontalAxis];
    const minY = bounds.min[1];
    const maxY = bounds.max[1];
    const width = maxH - minH;
    const height = maxY - minY;
    if (width <= 0 || height <= 0) continue;
    area += width * height;
    if (building !== null) {
      if (minH < building.min[horizontalAxis] || maxH > building.max[horizontalAxis]) outOfBounds = true;
    }
    if (wallRange !== null && (minY < wallRange.min || maxY > wallRange.max)) outOfBounds = true;
    windows.push({ minH, maxH, minY, maxY });
  }
  let overlapping = false;
  for (const [index, first] of windows.entries()) {
    for (const second of windows.slice(index + 1)) {
      if (
        first.minH < second.maxH &&
        second.minH < first.maxH &&
        first.minY < second.maxY &&
        second.minY < first.maxY
      ) {
        overlapping = true;
        break;
      }
    }
    if (overlapping) break;
  }
  return { area, overlapping, outOfBounds };
}

function derivedWindowWallRatio(root: UnknownRecord, side: string, facts: SideWindowFacts): number | null {
  const site = recordOf(root['site']);
  const building = site === null ? null : boundsOf(site['buildingBounds']);
  if (building === null) return null;
  const sideLength =
    side === 'north' || side === 'south' ? building.max[0] - building.min[0] : building.max[2] - building.min[2];
  const wallHeight = wallHeightOf(root);
  if (sideLength <= 0 || wallHeight === null || wallHeight <= 0) return null;
  if (facts.area <= 0) return 0;
  return facts.area / (sideLength * wallHeight);
}

interface EntranceCandidate {
  readonly kind: 'door' | 'gate' | 'opening';
  readonly explicit: boolean;
  readonly floor: number;
  readonly sill: number;
  readonly bounds: SchemeBounds;
  readonly id: string;
  readonly name: string;
}

function isEntranceMarked(opening: UnknownRecord): boolean {
  if (stringOrNull(opening['role']) === 'entrance') return true;
  return opening['isEntrance'] === true || opening['entrance'] === true;
}

function compareEntranceCandidates(a: EntranceCandidate, b: EntranceCandidate): number {
  if (a.explicit !== b.explicit) return a.explicit ? -1 : 1;
  if (a.floor !== b.floor) return a.floor - b.floor;
  if (a.sill !== b.sill) return a.sill - b.sill;
  for (const [left, right] of [
    [a.bounds.min[0], b.bounds.min[0]],
    [a.bounds.min[2], b.bounds.min[2]],
    [a.bounds.max[0], b.bounds.max[0]],
    [a.bounds.max[2], b.bounds.max[2]],
  ] as const) {
    if (left !== right) return left - right;
  }
  const byId = compareText(a.id, b.id);
  return byId !== 0 ? byId : compareText(a.name, b.name);
}

function entranceElevationText(root: UnknownRecord): string | null {
  const site = recordOf(root['site']);
  const entranceSide = site === null ? null : stringOrNull(site['entranceSide']);
  if (entranceSide === null) return null;
  let floor: number | null = null;
  const levelElevations = new Map<string, number>();
  for (const level of recordsOf(root['levels'])) {
    const elevation = numberOrNull(level['elevation']);
    if (elevation === null) continue;
    floor = floor === null ? elevation : Math.min(floor, elevation);
    const id = stringOrNull(level['id']);
    if (id !== null) levelElevations.set(id, elevation);
  }
  let selected: EntranceCandidate | null = null;
  for (const opening of recordsOf(root['openings'])) {
    const kind = stringOrNull(opening['kind']);
    if ((kind !== 'door' && kind !== 'gate' && kind !== 'opening') || stringOrNull(opening['side']) !== entranceSide)
      continue;
    const bounds = boundsOf(opening['bounds']);
    if (bounds === null) continue;
    const sill = bounds.min[1];
    const levelId = stringOrNull(opening['level']);
    const levelElevation = levelId === null ? null : (levelElevations.get(levelId) ?? null);
    const candidate: EntranceCandidate = {
      kind,
      explicit: isEntranceMarked(opening),
      floor: levelElevation ?? sill,
      sill,
      bounds,
      id: stringOrNull(opening['id']) ?? '',
      name: stringOrNull(opening['name']) ?? '',
    };
    if (selected === null || compareEntranceCandidates(candidate, selected) < 0) selected = candidate;
  }
  if (selected === null) return null;
  const label = selected.kind === 'door' ? '入口门' : selected.kind === 'gate' ? '入口院门' : '入口洞口';
  const position = `${label} ${sideLabel(entranceSide)} y${shortNumber(selected.sill)}`;
  return floor === null ? position : `${position}/首层 y${shortNumber(floor)}`;
}

interface WindowGroup {
  readonly side: string;
  readonly level: string;
  readonly sills: Set<number>;
  readonly heads: Set<number>;
}

function facadeOpeningLine(root: UnknownRecord | null): string {
  const facades = root === null ? [] : recordsOf(root['facades']);
  const bySide = new Map<string, UnknownRecord>();
  for (const facade of facades) {
    const side = stringOrNull(facade['side']);
    if (side !== null && !bySide.has(side)) bySide.set(side, facade);
  }
  const bays: string[] = [];
  const ratios: string[] = [];
  const ratioAnomalies: string[] = [];
  for (const [side, label] of SIDE_LABELS) {
    const facade = bySide.get(side);
    if (facade === undefined) continue;
    const bayCount = numberOrNull(facade['bays']);
    bays.push(`${label}${bayCount === null ? '—' : shortNumber(bayCount)}`);
    const declared = numberOrNull(facade['windowWallRatio']);
    const facts = root === null ? null : sideWindowFacts(root, side);
    const derived = root === null || facts === null ? null : derivedWindowWallRatio(root, side, facts);
    const ratio = declared ?? derived;
    ratios.push(`${label}${ratio === null ? '—' : shortNumber(ratio)}`);
    if (facts !== null) {
      const anomalies: string[] = [];
      if (facts.overlapping) anomalies.push('窗口重叠');
      if (facts.outOfBounds) anomalies.push('窗口越界');
      if (ratio !== null && ratio > 1) anomalies.push('比值>1');
      if (anomalies.length > 0) ratioAnomalies.push(`${label}：${anomalies.join('/')}`);
    }
  }
  const anomalyText = ratioAnomalies.length === 0 ? '' : `（${ratioAnomalies.join('；')}）`;
  const facadeText = `立面：开间 ${bays.length === 0 ? '未提供' : bays.join('/')}，窗墙比 ${
    ratios.length === 0 ? '未提供' : ratios.join('/')
  }${anomalyText}`;
  if (root === null) return `${facadeText}；洞口 0；窗标高 —`;

  const openings = recordsOf(root['openings']);
  const counts = new Map<string, number>(OPENING_KIND_LABELS.map(([kind]) => [kind, 0]));
  let otherCount = 0;
  const windowGroups = new Map<string, WindowGroup>();
  for (const opening of openings) {
    const kind = stringOrNull(opening['kind']);
    if (kind !== null && counts.has(kind)) counts.set(kind, (counts.get(kind) ?? 0) + 1);
    else otherCount += 1;
    if (kind !== 'window') continue;
    const bounds = boundsOf(opening['bounds']);
    if (bounds === null) continue;
    const side = stringOrNull(opening['side']) ?? '?';
    const level = stringOrNull(opening['level']) ?? '?';
    const key = `${side}\u0000${level}`;
    const group = windowGroups.get(key);
    if (group === undefined) {
      windowGroups.set(key, {
        side,
        level,
        sills: new Set([bounds.min[1]]),
        heads: new Set([bounds.max[1]]),
      });
    } else {
      group.sills.add(bounds.min[1]);
      group.heads.add(bounds.max[1]);
    }
  }

  const openingParts: string[] = [];
  if (openings.length === 0) {
    openingParts.push('洞口 0');
  } else {
    const countText = OPENING_KIND_LABELS.filter(([kind]) => (counts.get(kind) ?? 0) > 0).map(
      ([kind, label]) => `${label}${String(counts.get(kind) ?? 0)}`,
    );
    if (otherCount > 0) countText.push(`其他${String(otherCount)}`);
    openingParts.push(`洞口 ${countText.length === 0 ? '0' : countText.join('/')}`);
  }

  const groups = [...windowGroups.values()].sort(
    (a, b) => sideRank(a.side) - sideRank(b.side) || compareText(a.level, b.level),
  );
  if (groups.length === 0) {
    openingParts.push('窗标高 —');
  } else {
    const mismatched = groups.filter((group) => group.sills.size > 1 || group.heads.size > 1);
    if (mismatched.length === 0) {
      openingParts.push('窗标高 同层同侧 1 档');
    } else {
      const shown = mismatched.slice(0, 2).map((group) => {
        const sills = [...group.sills].sort((a, b) => a - b).map((value) => shortNumber(value));
        const heads = [...group.heads].sort((a, b) => a - b).map((value) => shortNumber(value));
        return `${sideLabel(group.side)}/${group.level} 窗台[${sills.join(',')}]/窗顶[${heads.join(',')}]`;
      });
      const more = mismatched.length > 2 ? ` 等${String(mismatched.length)}组` : '';
      openingParts.push(`窗标高 ${shown.join('、')}${more}`);
    }
  }
  const entrance = entranceElevationText(root);
  if (entrance !== null) openingParts.push(entrance);
  return `${facadeText}；${openingParts.join('；')}`;
}

/** 仅报告几何事实。开放分区、墙段信息不足的房间不据此推断可达性。 */
function layoutFacts(
  root: UnknownRecord,
  rooms: readonly UnknownRecord[],
  interiors: readonly UnknownRecord[],
): string {
  const walls = recordsOf(root['elements']).flatMap((element) => {
    const bounds = boundsOf(element['bounds']);
    const id = stringOrNull(element['id']);
    return element['kind'] === 'wall' && bounds !== null && id !== null ? [{ bounds, id }] : [];
  });
  if (walls.length === 0) return '';
  const hits: string[] = [];
  for (const interior of interiors) {
    if (interior['included'] === false) continue;
    for (const item of recordsOf(interior['furnitureSpecs'])) {
      if (item['kind'] === 'light' || item['kind'] === 'rug') continue;
      const bounds = boundsOf(item['bounds']);
      if (bounds === null) continue;
      const wall = walls.find((entry) => boundsOverlap(entry.bounds, bounds));
      if (wall !== undefined) hits.push(`${stringOrNull(item['id']) ?? '?'} / ${wall.id}`);
    }
  }
  const passageHosts = new Set(
    recordsOf(root['openings'])
      .filter((opening) => opening['kind'] === 'door' || opening['kind'] === 'opening' || opening['kind'] === 'gate')
      .map((opening) => opening['host']),
  );
  const enclosed: string[] = [];
  for (const room of rooms) {
    const box = boundsOf(room['bounds']);
    if (box === null) continue;
    // 只计四边均有整段墙覆盖且整段都没有门洞的房间。不能从 adjacency 推断已开门。
    const covered = (axis: 0 | 2, edge: number): boolean => {
      const along = axis === 0 ? 2 : 0;
      return walls.some(
        ({ bounds: wall, id }) =>
          !passageHosts.has(id) &&
          wall.min[1] <= box.min[1] &&
          wall.max[1] >= box.max[1] &&
          wall.min[axis] <= edge &&
          wall.max[axis] >= edge &&
          wall.min[along] <= box.min[along] &&
          wall.max[along] >= box.max[along],
      );
    };
    if (covered(0, box.min[0]) && covered(0, box.max[0]) && covered(2, box.min[2]) && covered(2, box.max[2])) {
      enclosed.push(stringOrNull(room['name']) ?? stringOrNull(room['id']) ?? '?');
    }
  }
  const text = (label: string, values: readonly string[]): string =>
    values.length === 0 ? '' : `；${label} ${String(values.length)}（${values.slice(0, 2).join('、')}）`;
  return text('硬家具与墙体包围盒相交', hits) + text('四面有墙且无门洞', enclosed);
}

function interiorPendingLine(root: UnknownRecord | null, options: DesignSelfCheckOptions): string {
  const interiors = root === null ? [] : recordsOf(root['interiors']);
  const spaces = root === null ? [] : recordsOf(root['spaces']);
  const rooms = spaces.filter((space) => {
    const kind = stringOrNull(space['kind']);
    return kind === 'room' || kind === 'service';
  });
  const roomIds = new Set<string>();
  for (const room of rooms) {
    const id = stringOrNull(room['id']);
    if (id !== null) roomIds.add(id);
  }

  const interiorBySpace = new Map<string, { includedAny: boolean; furniture: number }>();
  const orphanEmpties: string[] = [];
  let totalFurniture = 0;
  for (const interior of interiors) {
    const specCount = Array.isArray(interior['furnitureSpecs']) ? interior['furnitureSpecs'].length : 0;
    totalFurniture += specCount;
    const included = interior['included'] !== false;
    const spaceId = stringOrNull(interior['spaceId']);
    if (spaceId !== null) {
      const previous = interiorBySpace.get(spaceId) ?? { includedAny: false, furniture: 0 };
      interiorBySpace.set(spaceId, {
        includedAny: previous.includedAny || included,
        furniture: previous.furniture + specCount,
      });
    }
    if ((spaceId === null || !roomIds.has(spaceId)) && (!included || specCount === 0)) {
      const name = stringOrNull(interior['name']) ?? spaceId ?? '未命名';
      if (!orphanEmpties.includes(name)) orphanEmpties.push(name);
    }
  }

  const empties: string[] = [];
  for (const room of rooms) {
    const id = stringOrNull(room['id']);
    const name = stringOrNull(room['name']) ?? id ?? '未命名';
    const record = id === null ? undefined : interiorBySpace.get(id);
    if (record === undefined || !record.includedAny || record.furniture === 0) empties.push(name);
  }
  for (const name of orphanEmpties) {
    if (!empties.includes(name)) empties.push(name);
  }
  const emptyDetail =
    empties.length === 0
      ? ''
      : `（${empties.slice(0, 3).join('、')}${empties.length > 3 ? ` 等${String(empties.length)}处` : ''}）`;
  const interiorText = `室内：记录 ${String(interiors.length)}，家具 ${String(totalFurniture)} 件，空房/无家具 ${String(
    empties.length,
  )}${emptyDetail}`;

  const openItems = root === null ? [] : recordsOf(root['open']);
  let openCount = 0;
  let deferredCount = 0;
  for (const item of openItems) {
    if (stringOrNull(item['status']) === 'deferred') deferredCount += 1;
    else openCount += 1;
  }
  const pendingParts: string[] = [
    deferredCount > 0 ? `open ${String(openCount)}（deferred ${String(deferredCount)}）` : `open ${String(openCount)}`,
  ];
  const conflicts = numberOrNull(options.openConflicts);
  if (conflicts !== null && conflicts >= 0) pendingParts.push(`冲突 ${shortNumber(Math.trunc(conflicts))}`);
  const layout = root === null ? '' : layoutFacts(root, rooms, interiors);
  return `${interiorText}；未决：${pendingParts.join('，')}${layout}`;
}

/** 最多 4 行事实摘要；空方案 / 字段缺失 / 异常值不抛错，只报「未提供 / 0」。 */
export function designSelfCheck(
  scheme: DesignScheme | null | undefined,
  options: DesignSelfCheckOptions = {},
): readonly string[] {
  const root: unknown = scheme;
  const record = isRecord(root) ? root : null;
  const lines = [volumeLine(record), roofLine(record), facadeOpeningLine(record), interiorPendingLine(record, options)];
  return lines
    .slice(0, DESIGN_SELF_CHECK_MAX_LINES)
    .map((line) => (line.length <= MAX_LINE_CHARS ? line : `${line.slice(0, MAX_LINE_CHARS - 1)}…`));
}

/** 与 designSelfCheck 同口径的换行文本；固定 4 行（不判合格，只报事实）。 */
export function designSelfCheckSummary(
  scheme: DesignScheme | null | undefined,
  options: DesignSelfCheckOptions = {},
): string {
  return designSelfCheck(scheme, options).join('\n');
}

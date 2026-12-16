/** 对照实验只移除方块光项，不删除、替换或重建任何发光方块。中性曝光不是屏幕像素或照度。 */
import { buildLightField } from '@pg/blocks/optics';
import type { BlockRegistry } from '@pg/blocks/registry';
import type { Grid } from '@pg/core/grid';
import { lightExposure } from '@pg/render/exposure';

type Point = readonly [number, number, number];
type Field = ReturnType<typeof buildLightField>;
export const SKIES = ['day', 'dusk', 'night'] as const;
export const FACADES = ['north', 'east', 'south', 'west'] as const;
export function constructionLight(view: string): 'day' | 'night' {
  return ['iso-nw', 'iso-ne', 'north', 'west', 'interior'].includes(view) ? 'night' : 'day';
}

export interface LightZone {
  count: number;
  histogram: number[];
  illuminated: number;
  meanBlock: number;
  peak: number;
  /** 三种天光分别开、关灯。fraction 为曝光增量占开灯曝光总和的比例。 */
  exposure: Record<(typeof SKIES)[number], { on: number; off: number; fraction: number }>;
}

const round = (n: number) => Math.round(n * 10000) / 10000;
function samples() {
  const hist = new Uint32Array(256);
  function add(sky: number, block: number) {
    const key = sky * 16 + block;
    hist[key] = (hist[key] ?? 0) + 1;
  }
  function finish(): LightZone {
    const histogram = Array<number>(16).fill(0);
    const exposure = {
      day: { on: 0, off: 0, fraction: 0 },
      dusk: { on: 0, off: 0, fraction: 0 },
      night: { on: 0, off: 0, fraction: 0 },
    };
    let count = 0,
      sum = 0,
      peak = 0;
    for (const [idx, n] of hist.entries()) {
      if (!n) continue;
      const sky = idx >> 4,
        b = idx & 15;
      histogram[b] = (histogram[b] ?? 0) + n;
      count += n;
      sum += b * n;
      peak = Math.max(peak, b);
      for (const mode of SKIES) {
        exposure[mode].on += lightExposure(mode, sky, b) * n;
        exposure[mode].off += lightExposure(mode, sky, 0) * n;
      }
    }
    if (count)
      for (const mode of SKIES) {
        const u = exposure[mode];
        u.fraction = round(1 - u.off / u.on);
        u.on = round(u.on / count);
        u.off = round(u.off / count);
      }
    return {
      count,
      histogram,
      illuminated: count - (histogram[0] ?? 0),
      meanBlock: count ? round(sum / count) : 0,
      peak,
      exposure,
    };
  }
  return { add, finish };
}

export interface LightingStudy {
  status: 'ok';
  sources: number;
  y: number;
  spillReach: number;
  exterior: Record<(typeof FACADES)[number], LightZone>;
  perimeter: LightZone;
  route: LightZone;
  entry?: { at: Point; sky: number; block: number };
  longestDim?: { start: Point; end: Point; length: number };
}

/** 各向投影的第一层实体外侧。每条射线只记一次，防止内部夹层挤占外墙统计量。 */
export function measureLighting(
  grid: Grid,
  field: Field,
  path: readonly Point[],
  height?: number,
): LightingStudy | { status: 'empty' | 'too-large' } {
  if (field.status !== 'ok') return { status: field.status };
  const b = field.bounds;
  if (!b) return { status: 'empty' };
  const [x0, y0, z0] = b.min,
    [x1, y1, z1] = b.max;
  const w = x1 - x0 + 1,
    h = y1 - y0 + 1,
    d = z1 - z0 + 1;
  const y = height ?? path[0]?.[1] ?? Math.min(y1, y0 + 1);
  if (!Number.isSafeInteger(y)) throw new RangeError('采样高度必须为整数');
  // 高度稀疏的输入直接退出。禁止按任意坐标差分配内存。
  if ((w + d) * h > 4000000 || w + d > 50000) return { status: 'too-large' };
  const north = new Int32Array(w * h).fill(z1 + 1),
    south = new Int32Array(w * h).fill(z0 - 1);
  const east = new Int32Array(d * h).fill(x0 - 1),
    west = new Int32Array(d * h).fill(x1 + 1);
  for (const { x, y, z } of grid.cells()) {
    const u = (y - y0) * w + x - x0,
      v = (y - y0) * d + z - z0;
    if (z < (north[u] ?? Infinity)) north[u] = z;
    if (z > (south[u] ?? -Infinity)) south[u] = z;
    if (x < (west[v] ?? Infinity)) west[v] = x;
    if (x > (east[v] ?? -Infinity)) east[v] = x;
  }
  function face(dx: number, dz: number, edge: Int32Array, missing: number) {
    const bag = samples(),
      stride = dx ? d : w;
    for (const [i, a] of edge.entries()) {
      if (a === missing) continue;
      const x = dx ? a : x0 + (i % stride),
        z = dz ? a : z0 + (i % stride),
        py = y0 + Math.floor(i / stride);
      bag.add(field.sky(x + dx, py, z + dz), field.block(x + dx, py, z + dz));
    }
    return bag.finish();
  }
  const exterior = {
    north: face(0, -1, north, z1 + 1),
    east: face(1, 0, east, x0 - 1),
    south: face(0, 1, south, z0 - 1),
    west: face(-1, 0, west, x1 + 1),
  };
  const border = samples();
  let spillReach = 0;
  function outside(x: number, z: number) {
    const energy = field.block(x, y, z);
    border.add(field.sky(x, y, z), energy);
    if (energy) spillReach = Math.max(spillReach, Math.max(0, x - x1, x0 - x) + Math.max(0, z - z1, z0 - z));
  }
  for (let step = 1; step <= 14; step++) {
    for (let x = x0; x <= x1; x++) {
      outside(x, z0 - step);
      outside(x, z1 + step);
    }
    for (let z = z0; z <= z1; z++) {
      outside(x0 - step, z);
      outside(x1 + step, z);
    }
    for (let offset = 1; offset < step; offset++) {
      for (const x of [x0 - offset, x1 + offset]) {
        outside(x, z0 - step + offset);
        outside(x, z1 + step - offset);
      }
    }
  }
  const route = samples();
  let longestDim: LightingStudy['longestDim'], entry: LightingStudy['entry'];
  let consecutive = 0,
    start: Point | undefined;
  for (const at of path) {
    const sky = field.sky(...at),
      block = field.block(...at);
    entry ??= { at, sky, block };
    route.add(sky, block);
    if (block <= 3) {
      start ??= at;
      consecutive++;
      if (!longestDim || consecutive > longestDim.length) longestDim = { start, end: at, length: consecutive };
    } else {
      start = undefined;
      consecutive = 0;
    }
  }
  return {
    status: 'ok',
    sources: field.sources,
    y,
    spillReach,
    exterior,
    perimeter: border.finish(),
    route: route.finish(),
    ...(entry ? { entry } : {}),
    ...(longestDim ? { longestDim } : {}),
  };
}

function percent(v: number) {
  return String(Math.round(v * 1000) / 10) + '%';
}
export function mentionsNight(content: string): boolean {
  return content
    .split('\n')
    .some(
      (line) =>
        line.includes('【近读】') &&
        /夜景|受光|照明|灯光|光线|光照|亮处|暗处|明暗|昏暗|漆黑|光源|光斑|照亮|暗部|背光|亮部|亮面|暗面/u.test(line),
    );
}
// 坐标来源仅为实际走通的去程。选择最长低光段内的高差，其次为转弯，其余取中点。
function inspectWalk(field: Field, path: readonly Point[], stops: readonly Point[]) {
  const at = ([x, y, z]: Point) => field.block(x, y, z);
  const readings = stops.map((p) => JSON.stringify(p) + '=' + String(at(p)));
  let lo = 0,
    len = 0,
    run = 0;
  for (const [i, p] of path.entries()) {
    run = at(p) <= 3 ? run + 1 : 0;
    if (run > len) {
      lo = i + 1 - run;
      len = run;
    }
  }
  let weight = -1,
    chosen = lo;
  const mid = lo + (len - 1) / 2;
  for (let i = lo; i < lo + len; i++) {
    const l = path[i - 1],
      p = path[i],
      r = path[i + 1];
    if (!p) continue;
    const step = (l !== undefined && l[1] !== p[1]) || (r !== undefined && p[1] !== r[1]);
    const turn = l && r && (p[0] - l[0] !== r[0] - p[0] || p[2] - l[2] !== r[2] - p[2]);
    const rank = step ? 2 : turn ? 1 : 0;
    if (rank > weight || (rank === weight && Math.abs(i - mid) < Math.abs(chosen - mid))) {
      chosen = i;
      weight = rank;
    }
  }
  const p = path[chosen];
  const issue =
    len && p
      ? '最长低光段共 ' +
        String(len) +
        ' 点，检查' +
        (weight === 2 ? '高差' : weight === 1 ? '转弯' : '中段') +
        JSON.stringify(p) +
        '，脚/视高方块光 ' +
        String(at(p)) +
        '/' +
        String(at([p[0], p[1] + 1, p[2]])) +
        '。'
      : '';
  return (
    '沿途复查 必经点脚部方块光 ' +
    readings.join('、') +
    '。' +
    issue +
    (len >= 6 || stops.some((p) => at(p) <= 3)
      ? '先看入口、转折和操作面是否被暗部吞没。若有意留暗要看得见下一处引导，否则定点调整遮挡或光源后重测。'
      : '检查重点是否比周边更醒目，保留暗部。')
  );
}
export function lightingFeedback(
  grid: Grid,
  registry: BlockRegistry,
  path: readonly Point[],
  eye?: Point,
  stops?: readonly Point[],
): string {
  const field = buildLightField(grid, registry);
  const study = measureLighting(grid, field, path);
  if (study.status !== 'ok' || !study.entry) return '光照未测得（空路径或光场超限），请保留待核。';
  const { exterior, route, entry, longestDim } = study;
  const names = { north: '北', east: '东', south: '南', west: '西' };
  const row = FACADES.map((k) => names[k] + percent(exterior[k].exposure.night.fraction)).join('、');
  return [
    '光场实测（静态近似） ' +
      String(study.sources) +
      ' 格发光。入口 ' +
      JSON.stringify(entry.at) +
      ' 方块光 ' +
      String(entry.block) +
      '/15。沿去程灯光对中性曝光占比（昼/暮/夜）' +
      SKIES.map((mode) => percent(route.exposure[mode].fraction)).join('/') +
      '。四面外侧夜间占比 ' +
      row +
      '。入口层光越出外框最远 ' +
      String(study.spillReach) +
      ' 格。',
    ...(longestDim
      ? [
          '去程连续低方块光（≤3）最长 ' +
            String(longestDim.length) +
            ' 个脚点，从 ' +
            JSON.stringify(longestDim.start) +
            ' 至 ' +
            JSON.stringify(longestDim.end) +
            '。',
        ]
      : []),
    ...(eye
      ? [
          '夜景复查 ' +
            JSON.stringify(eye) +
            ' 站位视高方块光 ' +
            String(field.block(eye[0], eye[1] + 1, eye[2])) +
            '/15，天光通道 ' +
            String(field.sky(eye[0], eye[1] + 1, eye[2])) +
            '/15。' +
            (study.sources === 0
              ? '全稿无有效发光格。除非题意要求全暗，否则在可见活动旁设置真实发光构件并核实受光面，亮色材料本身不发光。'
              : route.peak <= 3
                ? '灯光没有有效抵达路线。检查遮挡和灯源高度，照亮使用对象而非仅让灯具自己发亮。'
                : field.block(eye[0], eye[1] + 1, eye[2]) <= 3
                  ? '这个站位很少受到方块光，检查视野中是否能读出工作面与下一步。'
                  : '核对亮面是否支持主题，避免强光淹没深浅层次。'),
        ]
      : []),
    ...(stops?.length ? [inspectWalk(field, path, stops)] : []),
    '看实图辨认入口、主要动作和背面层次。保留有意的暗部，不要靠均匀堆灯提高数字。',
  ].join('\n');
}

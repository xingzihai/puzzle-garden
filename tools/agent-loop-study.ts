/**
 * Agent 循环轮次行为与最终成品质量的可复现分析 CLI（研究线 1）。
 *
 * 只读本地历史 run / fixture 与 .work 产物；不调用模型、不联网、不修改生产代码。
 * 输出到 .work/research/（或 --out）：run/turn/check 数据、最终存档质量指标、统计摘要与图表素材 CSV。
 *
 * 用法：
 *   node tools/agent-loop-study.ts [--out .work/research] [--filter <子串>] [--skip-archives]
 *                                  [--quality-trajectory] [--no-cache]
 *
 * 口径：轮次 = v0.4 的 `turn.start` / `turn` 事件；check 指标优先取每轮 `facts.measures` blob
 * （edit_code 自动检查也落 check.result），缺失时诚实留空。最终质量用当前仓库 @pg/analysis 纯函数
 * 对交付 `building.pgar` 重算，并在报告里与历史运行期测量分开标注。
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { measureFloating } from '@pg/analysis/floating';
import { measureQualityFacts } from '@pg/analysis/quality-facts';
import type { QualityFacts } from '@pg/analysis/quality-facts';
import { measureReach } from '@pg/analysis/reach';
import { measureSeams } from '@pg/analysis/seams';
import { measureSymmetry } from '@pg/analysis/symmetry';
import { loadRegistry } from '@pg/blocks/load';
import type { BlockRegistry } from '@pg/blocks/registry';
import { readArchive } from '@pg/core/archive';
import { formatState } from '@pg/core/block-state';
import type { Grid } from '@pg/core/grid';

export const USAGE =
  'node tools/agent-loop-study.ts [--out .work/research] [--filter <子串>] [--skip-archives] [--quality-trajectory] [--no-cache]';

type JsonObj = Record<string, unknown>;

function isObj(value: unknown): value is JsonObj {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function objAt(value: unknown, key: string): JsonObj | null {
  if (!isObj(value)) return null;
  const v = value[key];
  return isObj(v) ? v : null;
}

function arrAt(value: unknown, key: string): unknown[] {
  if (!isObj(value)) return [];
  const v = value[key];
  return Array.isArray(v) ? v : [];
}

function numAt(value: unknown, key: string): number | null {
  if (!isObj(value)) return null;
  const v = value[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function strAt(value: unknown, key: string): string | null {
  if (!isObj(value)) return null;
  const v = value[key];
  return typeof v === 'string' ? v : null;
}

function boolAt(value: unknown, key: string): boolean | null {
  if (!isObj(value)) return null;
  const v = value[key];
  return typeof v === 'boolean' ? v : null;
}

function round(value: number, digits = 4): number {
  if (!Number.isFinite(value)) return value;
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

function relPath(root: string, path: string): string {
  return relative(root, path).replaceAll('\\', '/');
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function safeReadText(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

function safeReadJson(path: string): unknown {
  const text = safeReadText(path);
  if (text === null) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

export interface JsonlParseResult {
  readonly events: JsonObj[];
  readonly badLines: number;
}

/** 解析 JSONL；坏行计数但不静默丢数据（返回 badLines）。 */
export function parseJsonlText(text: string): JsonlParseResult {
  const events: JsonObj[] = [];
  let badLines = 0;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '') continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (isObj(parsed)) events.push(parsed);
      else badLines += 1;
    } catch {
      badLines += 1;
    }
  }
  return { events, badLines };
}

// ───────────────────────────── 统计纯函数 ─────────────────────────────

export interface DescribeStats {
  readonly n: number;
  readonly min: number | null;
  readonly p25: number | null;
  readonly median: number | null;
  readonly p75: number | null;
  readonly max: number | null;
  readonly mean: number | null;
  readonly sum: number | null;
}

/** 线性插值分位数（type 7）。空数组给 n=0 + null。 */
export function quantile(values: readonly number[], p: number): number | null {
  const xs = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (xs.length === 0) return null;
  const pos = (xs.length - 1) * Math.min(1, Math.max(0, p));
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const a = xs[lo] ?? 0;
  const b = xs[hi] ?? a;
  return a + (b - a) * (pos - lo);
}

export function median(values: readonly number[]): number | null {
  return quantile(values, 0.5);
}

export function describe(values: readonly number[]): DescribeStats {
  const xs = values.filter((v) => Number.isFinite(v));
  if (xs.length === 0) return { n: 0, min: null, p25: null, median: null, p75: null, max: null, mean: null, sum: null };
  const sum = xs.reduce((a, b) => a + b, 0);
  return {
    n: xs.length,
    min: Math.min(...xs),
    p25: quantile(xs, 0.25),
    median: quantile(xs, 0.5),
    p75: quantile(xs, 0.75),
    max: Math.max(...xs),
    mean: sum / xs.length,
    sum,
  };
}

function averageRanks(values: readonly number[]): number[] {
  const indexed = values.map((v, i) => ({ v, i })).sort((a, b) => a.v - b.v);
  const ranks = new Array<number>(values.length).fill(0);
  let start = 0;
  while (start < indexed.length) {
    let end = start;
    while (end + 1 < indexed.length && indexed[end + 1]?.v === indexed[start]?.v) end += 1;
    const rank = (start + end) / 2 + 1;
    for (let k = start; k <= end; k += 1) {
      const idx = indexed[k]?.i;
      if (idx !== undefined) ranks[idx] = rank;
    }
    start = end + 1;
  }
  return ranks;
}

export function pearson(xs: readonly number[], ys: readonly number[]): number | null {
  const n = Math.min(xs.length, ys.length);
  if (n < 2) return null;
  let sx = 0;
  let sy = 0;
  for (let i = 0; i < n; i += 1) {
    sx += xs[i] ?? 0;
    sy += ys[i] ?? 0;
  }
  const mx = sx / n;
  const my = sy / n;
  let num = 0;
  let dx2 = 0;
  let dy2 = 0;
  for (let i = 0; i < n; i += 1) {
    const dx = (xs[i] ?? 0) - mx;
    const dy = (ys[i] ?? 0) - my;
    num += dx * dy;
    dx2 += dx * dx;
    dy2 += dy * dy;
  }
  if (dx2 <= 0 || dy2 <= 0) return null;
  return num / Math.sqrt(dx2 * dy2);
}

export function spearman(xs: readonly number[], ys: readonly number[]): number | null {
  const n = Math.min(xs.length, ys.length);
  if (n < 2) return null;
  const x = xs.slice(0, n);
  const y = ys.slice(0, n);
  if (x.some((v) => !Number.isFinite(v)) || y.some((v) => !Number.isFinite(v))) return null;
  const ranked = pearson(averageRanks(x), averageRanks(y));
  return ranked === null ? null : round(ranked, 4);
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface CorrelationResult {
  readonly n: number;
  readonly spearman: number | null;
  readonly pearson: number | null;
  readonly ciLow: number | null;
  readonly ciHigh: number | null;
  readonly bootstrapIterations: number;
}

/** Spearman + Pearson + 确定性 bootstrap 95% CI（仅探索性，不报显著性）。 */
export function correlate(
  xs: readonly number[],
  ys: readonly number[],
  iterations = 2000,
  seed = 20261215,
): CorrelationResult {
  const pairs = xs
    .map((x, i) => ({ x, y: ys[i] }))
    .filter((p): p is { x: number; y: number } => p.y !== undefined && Number.isFinite(p.x) && Number.isFinite(p.y));
  const px = pairs.map((p) => p.x);
  const py = pairs.map((p) => p.y);
  const rho = spearman(px, py);
  const r = pearson(px, py);
  if (pairs.length < 4 || rho === null) {
    return {
      n: pairs.length,
      spearman: rho,
      pearson: r === null ? null : round(r, 4),
      ciLow: null,
      ciHigh: null,
      bootstrapIterations: 0,
    };
  }
  const rng = mulberry32(seed);
  const samples: number[] = [];
  for (let iter = 0; iter < iterations; iter += 1) {
    const bx: number[] = [];
    const by: number[] = [];
    let k = 0;
    while (k < pairs.length) {
      const idx = Math.floor(rng() * pairs.length);
      const p = pairs[idx];
      if (p !== undefined) {
        bx.push(p.x);
        by.push(p.y);
      }
      k += 1;
    }
    const val = spearman(bx, by);
    if (val !== null) samples.push(val);
  }
  const lo = quantile(samples, 0.025);
  const hi = quantile(samples, 0.975);
  return {
    n: pairs.length,
    spearman: rho,
    pearson: r === null ? null : round(r, 4),
    ciLow: lo === null ? null : round(lo, 4),
    ciHigh: hi === null ? null : round(hi, 4),
    bootstrapIterations: samples.length,
  };
}

// ───────────────────────────── 解析纯函数 ─────────────────────────────

export interface ParsedFacts {
  readonly round: number | null;
  readonly totalRounds: number | null;
  readonly spentCny: number | null;
  readonly costLimitCny: number | null;
  readonly elapsedMin: number | null;
  readonly wallLimitMin: number | null;
  readonly draftVersion: number | null;
  readonly lastCheckVersion: number | null;
  readonly lastCheckOutcome: string | null;
  readonly lastCheckHash: string | null;
  readonly lastViewVersion: number | null;
  readonly planPhase: string | null;
  readonly planDone: number | null;
  readonly planTotal: number | null;
  readonly mustVerified: number | null;
  readonly mustFailed: number | null;
  readonly conflicts: number | null;
  readonly windowRemaining: number | null;
  readonly submitReady: boolean;
}

/** 解析 v0.4 每轮 facts 文本（只抽结构化事实，不判语义）。 */
export function parseFactsText(text: string): ParsedFacts {
  const header =
    /^\[第 (\d+) 轮(?: \/ 共 (\d+) 轮)?｜已花 ¥([\d.]+) \/ 上限 ¥([\d.]+)｜墙钟 (\d+) 分 \/ (\d+) 分\]/m.exec(text);
  const draft = /当前稿第 v(\d+) 版/.exec(text);
  const lastCheck = /最近检查第 v(\d+) 版：([^（\n]+)(?:（hash ([^）\n]+)）)?/.exec(text);
  const lastView = /最近看图：第 v(\d+) 版/.exec(text);
  const plan = /plan ([\w-]+) (\d+)\/(\d+); musts (\d+) verified\/(\d+) failed; conflicts (\d+)/.exec(text);
  const window = /提交窗口：剩余 (\d+) 轮/.exec(text);
  const num = (m: RegExpExecArray | null, i: number): number | null => {
    const s = m?.[i];
    if (s === undefined) return null;
    const v = Number(s);
    return Number.isFinite(v) ? v : null;
  };
  return {
    round: num(header, 1),
    totalRounds: num(header, 2),
    spentCny: num(header, 3),
    costLimitCny: num(header, 4),
    elapsedMin: num(header, 5),
    wallLimitMin: num(header, 6),
    draftVersion: num(draft, 1),
    lastCheckVersion: num(lastCheck, 1),
    lastCheckOutcome: lastCheck?.[2]?.trim() ?? null,
    lastCheckHash: lastCheck?.[3] ?? null,
    lastViewVersion: num(lastView, 1),
    planPhase: plan?.[1] ?? null,
    planDone: num(plan, 2),
    planTotal: num(plan, 3),
    mustVerified: num(plan, 4),
    mustFailed: num(plan, 5),
    conflicts: num(plan, 6),
    windowRemaining: num(window, 1),
    submitReady: text.includes('submit 就绪'),
  };
}

/** 由 check.result body 推导统一状态（旧记录没有 status 字段）。 */
export function deriveCheckStatus(body: unknown): string {
  const status = strAt(body, 'status');
  if (status !== null) return status;
  const precheck = objAt(body, 'precheck');
  const precheckKind = strAt(precheck, 'kind');
  if (precheckKind === 'failed') return 'precheck-failed';
  if (precheckKind === 'too-large') return 'precheck-too-large';
  if (precheckKind === 'timeout') return 'precheck-timeout';
  if (precheckKind === 'out-of-memory') return 'precheck-out-of-memory';
  const run = objAt(body, 'run');
  if (run === null) return 'unknown';
  const kind = strAt(run, 'kind');
  if (kind === null) return 'unknown';
  switch (kind) {
    case 'ok':
      return 'ok';
    case 'build-error':
      return 'build-error';
    case 'timeout':
      return 'run-timeout';
    case 'out-of-memory':
      return 'run-out-of-memory';
    case 'output-too-large':
      return 'run-output-too-large';
    case 'crashed':
      return 'run-crashed';
    case 'too-large':
      return 'run-too-large';
    case 'assets-too-large':
      return 'run-assets-too-large';
    default:
      return kind;
  }
}

export interface SymmetryAxisSummary {
  readonly axis: string;
  readonly at: number | null;
  readonly cells: number | null;
  readonly matched: number | null;
  readonly ratio: number | null;
  readonly glass: number | null;
  readonly glassMatched: number | null;
  readonly glassRatio: number | null;
}

export interface QualitySummary {
  readonly totalCells: number | null;
  readonly darkRatio: number | null;
  readonly midRatio: number | null;
  readonly lightRatio: number | null;
  readonly brightRatio: number | null;
  readonly unclassifiedCells: number | null;
  readonly flatWallMaxCells: number | null;
  readonly flatWallMaxWidth: number | null;
  readonly flatWallMaxHeight: number | null;
  readonly flatWallTopCount: number;
  readonly openingsCount: number | null;
  readonly windowsCount: number | null;
  readonly doorsCount: number | null;
  readonly otherOpeningsCount: number | null;
  readonly openingSillAligned: boolean | null;
  readonly openingHeadAligned: boolean | null;
  readonly roofsCount: number | null;
  readonly roofsPitchedCount: number | null;
  readonly roofsFlatCount: number | null;
  readonly roofsUnknownCount: number | null;
  readonly massingSpanX: number | null;
  readonly massingSpanZ: number | null;
  readonly massingHeightCells: number | null;
  readonly massingFootprintColumns: number | null;
  readonly massingConnectedComponents: number | null;
  readonly massingGridParts: number | null;
}

/** 把 QualityFacts 或 measures.quality.facts 结构压成扁平摘要。 */
export function summarizeQualityFacts(value: unknown): QualitySummary {
  const facts = isObj(value) && isObj(value['facts']) ? value['facts'] : value;
  const luminance = objAt(facts, 'luminance');
  const bandRatio = (band: string): number | null => {
    for (const item of arrAt(luminance, 'bands')) {
      if (strAt(item, 'band') === band) {
        const r = numAt(item, 'ratio');
        if (r !== null) return round(r, 4);
        const cells = numAt(item, 'cells');
        const total = numAt(luminance, 'totalCells');
        if (cells !== null && total !== null && total > 0) return round(cells / total, 4);
      }
    }
    return null;
  };
  const walls = objAt(facts, 'walls');
  const topWalls = arrAt(walls, 'top');
  const firstWall = topWalls[0];
  const openings = objAt(facts, 'openings');
  const windows = objAt(openings, 'windows');
  const roofs = objAt(facts, 'roofs');
  const roofItems = arrAt(roofs, 'items');
  let pitched = 0;
  let flat = 0;
  let unknown = 0;
  for (const item of roofItems) {
    const form = strAt(item, 'form');
    if (form === 'pitched') pitched += 1;
    else if (form === 'flat') flat += 1;
    else unknown += 1;
  }
  const massing = objAt(facts, 'massing');
  return {
    totalCells: numAt(facts, 'totalCells') ?? numAt(luminance, 'totalCells'),
    darkRatio: bandRatio('dark'),
    midRatio: bandRatio('mid'),
    lightRatio: bandRatio('light'),
    brightRatio: bandRatio('bright'),
    unclassifiedCells: numAt(luminance, 'unclassifiedCells'),
    flatWallMaxCells: numAt(firstWall, 'cells'),
    flatWallMaxWidth: numAt(firstWall, 'widthCells'),
    flatWallMaxHeight: numAt(firstWall, 'heightCells'),
    flatWallTopCount: topWalls.length,
    openingsCount: numAt(openings, 'count'),
    windowsCount: numAt(openings, 'windowCount'),
    doorsCount: numAt(openings, 'doorCount'),
    otherOpeningsCount: numAt(openings, 'otherCount'),
    openingSillAligned: boolAt(windows, 'sillAligned'),
    openingHeadAligned: boolAt(windows, 'headAligned'),
    roofsCount: roofs === null ? null : roofItems.length,
    roofsPitchedCount: roofs === null ? null : pitched,
    roofsFlatCount: roofs === null ? null : flat,
    roofsUnknownCount: roofs === null ? null : unknown,
    massingSpanX: numAt(massing, 'spanX'),
    massingSpanZ: numAt(massing, 'spanZ'),
    massingHeightCells: numAt(massing, 'heightCells'),
    massingFootprintColumns: numAt(massing, 'footprintColumns'),
    massingConnectedComponents: numAt(massing, 'connectedComponents'),
    massingGridParts: numAt(massing, 'gridParts'),
  };
}

export interface TrajectoryMetrics {
  readonly floatingCells: number | null;
  readonly floatingEdgeOnly: number | null;
  readonly floatingGroups: number | null;
  readonly seamCells: number | null;
  readonly seamGroups: number | null;
  readonly reachStandable: number | null;
  readonly reachReached: number | null;
  readonly reachRatio: number | null;
  readonly maxReachedY: number | null;
  readonly maxStandableY: number | null;
  readonly symmetryAxes: readonly SymmetryAxisSummary[];
  readonly symmetryMaxRatio: number | null;
  readonly symmetryXRatio: number | null;
  readonly symmetryZRatio: number | null;
  readonly symmetryGlassZRatio: number | null;
  readonly belowGroundCells: number | null;
  readonly roofsCount: number | null;
  readonly roofsPitchedCount: number | null;
  readonly roofsFlatCount: number | null;
  readonly roofsUnknownCount: number | null;
  readonly quality: QualitySummary | null;
  readonly qualityUnavailable: string | null;
  readonly measuresCallsCount: number | null;
}

/** 解析 facts.measures blob（历史 schema 有字段增删，全部按可选处理）。 */
export function parseMeasuresSummary(raw: unknown): TrajectoryMetrics {
  if (!isObj(raw)) {
    return emptyTrajectoryMetrics();
  }
  const floating = objAt(raw, 'floating');
  const seams = objAt(raw, 'seams');
  const reach = objAt(raw, 'reach');
  const symmetry = objAt(raw, 'symmetry');
  const axes: SymmetryAxisSummary[] = [];
  for (const axisRaw of arrAt(symmetry, 'axes')) {
    const axis = strAt(axisRaw, 'axis');
    if (axis === null) continue;
    const cells = numAt(axisRaw, 'cells');
    const matched = numAt(axisRaw, 'matched');
    const glass = numAt(axisRaw, 'glass');
    const glassMatched = numAt(axisRaw, 'glassMatched');
    axes.push({
      axis,
      at: numAt(axisRaw, 'at'),
      cells,
      matched,
      ratio: cells !== null && cells > 0 && matched !== null ? round(matched / cells, 4) : null,
      glass,
      glassMatched,
      glassRatio: glass !== null && glass > 0 && glassMatched !== null ? round(glassMatched / glass, 4) : null,
    });
  }
  const byAxis = (name: string): SymmetryAxisSummary | undefined => axes.find((a) => a.axis === name);
  const ratios = axes.map((a) => a.ratio).filter((v): v is number => v !== null);
  const belowGround = objAt(raw, 'belowGround');
  const roofsRaw = Array.isArray(raw['roofs']) ? raw['roofs'] : [];
  let pitched = 0;
  let flat = 0;
  let unknown = 0;
  for (const item of roofsRaw) {
    const profile = objAt(item, 'profile');
    const form = strAt(profile, 'form') ?? strAt(item, 'form');
    if (form === 'pitched') pitched += 1;
    else if (form === 'flat') flat += 1;
    else unknown += 1;
  }
  const qualityObj = objAt(raw, 'quality');
  let quality: QualitySummary | null = null;
  let qualityUnavailable: string | null = null;
  if (qualityObj !== null) {
    if (isObj(qualityObj['facts'])) quality = summarizeQualityFacts(qualityObj);
    else if (typeof qualityObj['unavailable'] === 'string') qualityUnavailable = qualityObj['unavailable'];
  }
  const groupCountOf = (value: JsonObj | null, key: string): number | null => {
    if (value === null) return null;
    const groups = value[key];
    return Array.isArray(groups) ? groups.length : null;
  };
  const standable = numAt(reach, 'standable');
  const reached = numAt(reach, 'reached');
  return {
    floatingCells: numAt(floating, 'cells'),
    floatingEdgeOnly: numAt(floating, 'edgeOnly'),
    floatingGroups: groupCountOf(floating, 'groups'),
    seamCells: numAt(seams, 'cells'),
    seamGroups: groupCountOf(seams, 'groups'),
    reachStandable: standable,
    reachReached: reached,
    reachRatio: standable !== null && standable > 0 && reached !== null ? round(reached / standable, 4) : null,
    maxReachedY: numAt(reach, 'maxReachedY'),
    maxStandableY: numAt(reach, 'maxStandableY'),
    symmetryAxes: axes,
    symmetryMaxRatio: ratios.length > 0 ? Math.max(...ratios) : null,
    symmetryXRatio: byAxis('x')?.ratio ?? null,
    symmetryZRatio: byAxis('z')?.ratio ?? null,
    symmetryGlassZRatio: byAxis('z')?.glassRatio ?? null,
    belowGroundCells: numAt(belowGround, 'cells'),
    roofsCount: Array.isArray(raw['roofs']) ? roofsRaw.length : null,
    roofsPitchedCount: Array.isArray(raw['roofs']) ? pitched : null,
    roofsFlatCount: Array.isArray(raw['roofs']) ? flat : null,
    roofsUnknownCount: Array.isArray(raw['roofs']) ? unknown : null,
    quality,
    qualityUnavailable,
    measuresCallsCount: Array.isArray(raw['calls']) ? (raw['calls'] as unknown[]).length : null,
  };
}

export function emptyTrajectoryMetrics(): TrajectoryMetrics {
  return {
    floatingCells: null,
    floatingEdgeOnly: null,
    floatingGroups: null,
    seamCells: null,
    seamGroups: null,
    reachStandable: null,
    reachReached: null,
    reachRatio: null,
    maxReachedY: null,
    maxStandableY: null,
    symmetryAxes: [],
    symmetryMaxRatio: null,
    symmetryXRatio: null,
    symmetryZRatio: null,
    symmetryGlassZRatio: null,
    belowGroundCells: null,
    roofsCount: null,
    roofsPitchedCount: null,
    roofsFlatCount: null,
    roofsUnknownCount: null,
    quality: null,
    qualityUnavailable: null,
    measuresCallsCount: null,
  };
}

// ───────────────────────────── 类型定义 ─────────────────────────────

export interface RunSource {
  readonly key: string;
  readonly dataset: string;
  readonly sourceKind: 'bakeoff' | 'recovery-v04' | 'fixture-v04' | 'recovery-v02';
  readonly versionLabel: string;
  readonly runLabel: string;
  readonly description: string;
  readonly eventsPath: string;
  readonly tracePath: string | null;
  readonly archivePath: string | null;
}

export interface ToolResultInfo {
  readonly callId: string;
  readonly name: string;
  readonly status: string;
  readonly wallMs: number | null;
}

export interface CheckRecord {
  readonly seq: number | null;
  readonly turn: number | null;
  readonly codeVersion: number | null;
  readonly codeSha: string | null;
  readonly status: string;
  readonly precheckKind: string | null;
  readonly runKind: string | null;
  readonly cells: number | null;
  readonly bounds: readonly number[] | null;
  readonly spanX: number | null;
  readonly spanY: number | null;
  readonly spanZ: number | null;
  readonly calls: number | null;
  readonly overlapsSame: number | null;
  readonly overlapsCross: number | null;
  readonly consoleCount: number | null;
  readonly wallMs: number | null;
  readonly archiveSha: string | null;
  readonly archiveBytes: number | null;
  readonly diagnostics: readonly string[];
  readonly errorMessage: string | null;
  readonly trigger: string;
  readonly metrics: TrajectoryMetrics | null;
  readonly metricsAttached: boolean;
}

export interface TurnRecord {
  readonly turn: number;
  readonly elapsedMs: number | null;
  readonly spentCny: number | null;
  readonly llmMs: number | null;
  readonly firstTokenMs: number | null;
  readonly requestBytes: number | null;
  readonly requestMessages: number | null;
  readonly requestImages: number | null;
  readonly requestImageBytes: number | null;
  readonly attempts: number;
  readonly attemptFailureClasses: readonly string[];
  readonly llmOutcome: string | null;
  readonly finishReason: string | null;
  readonly promptTokens: number | null;
  readonly completionTokens: number | null;
  readonly cacheHitTokens: number | null;
  readonly cacheMissTokens: number | null;
  readonly reasoningTokens: number | null;
  readonly costCny: number | null;
  readonly toolCallCount: number;
  readonly toolNames: readonly string[];
  readonly toolStatuses: readonly string[];
  readonly nonOkCount: number;
  readonly toolWallMs: number;
  readonly codeVersionCount: number;
  readonly codeVersion: number | null;
  readonly codeVia: string | null;
  readonly codeLines: number | null;
  readonly codeBytes: number | null;
  readonly checkCount: number;
  readonly checkOkCount: number;
  readonly checkFailCount: number;
  readonly checkTriggers: readonly string[];
  readonly checkStatuses: readonly string[];
  readonly renderCount: number;
  readonly renderViews: readonly string[];
  readonly renderImageCount: number;
  readonly renderWallMs: number;
  readonly submitCount: number;
  readonly submitAccepted: boolean;
  readonly facts: ParsedFacts | null;
  readonly metrics: TrajectoryMetrics | null;
  // 来自最近一次成功 check.result 的摘要（若本轮有）
  readonly checkedCells: number | null;
  readonly checkedCalls: number | null;
  readonly overlapsSame: number | null;
  readonly overlapsCross: number | null;
  readonly checkErrorCategory: string | null;
  readonly errorCluster: string | null;
}

export interface TotalsSummary {
  readonly turns: number;
  readonly requests: number;
  readonly attempts: number;
  readonly promptTokens: number;
  readonly hitTokens: number | null;
  readonly missTokens: number | null;
  readonly completionTokens: number;
  readonly reasoningTokens: number;
  readonly costCny: number | null;
  readonly wallMs: number;
  readonly images: number;
  readonly imageBytes: number;
  readonly fromRunEnd: boolean;
}

export interface RunMeta {
  readonly key: string;
  readonly dataset: string;
  readonly sourceKind: string;
  readonly versionLabel: string;
  readonly runLabel: string;
  readonly runId: string;
  readonly description: string;
  readonly eventsPath: string;
  readonly runDir: string;
  readonly eventFormat: string;
  readonly mode: string | null;
  readonly seed: number | null;
  readonly model: string | null;
  readonly promptVariant: string | null;
  readonly gitCommit: string | null;
  readonly factsFormat: number | null;
  readonly worldApi: number | null;
  readonly analysisHash: string | null;
  readonly promptSha: string | null;
  readonly toolsSha: string | null;
  readonly taskSha: string | null;
  readonly taskBytes: number | null;
  readonly startedAt: string | null;
  readonly endedAt: string | null;
  readonly hasRunEnd: boolean;
  readonly stopReason: string | null;
  readonly failureClass: string | null;
  readonly outcome: string;
  readonly delivered: boolean;
  readonly deliveryArchive: { readonly sha256: string; readonly bytes: number } | null;
  readonly deliveryCodeVersion: number | null;
  readonly deliveryHash: string | null;
  readonly deliveryNoteSource: string | null;
  readonly submitAccepted: boolean;
  readonly submitAttempts: number;
  readonly submitRejectReasons: readonly string[];
  readonly limits: {
    readonly maxTurns: number | null;
    readonly maxCostCny: number | null;
    readonly wallMs: number | null;
    readonly submitWindow: number | null;
  } | null;
  readonly totals: TotalsSummary;
  readonly archivePath: string | null;
  readonly archiveExists: boolean;
  readonly badEventLines: number;
  readonly missingBlobs: number;
  readonly guardEvents: readonly {
    readonly name: string;
    readonly action: string;
    readonly value: number | null;
    readonly limit: number | null;
  }[];
  readonly llmFailureClasses: Readonly<Record<string, number>>;
  readonly retryTurns: number;
  readonly nonOkToolResults: number;
  readonly toolResultsTotal: number;
  readonly toolCallsTotal: number;
  readonly toolCallsByName: Readonly<Record<string, number>>;
  readonly toolStatuses: Readonly<Record<string, number>>;
  readonly errorClusters: Readonly<Record<string, number>>;
  readonly checksTotal: number;
  readonly checksOk: number;
  readonly checksFailed: number;
  readonly checksExplicit: number;
  readonly checksAuto: number;
  readonly codeVersionsTotal: number;
  readonly codeVersionEvents: number;
  readonly renderEvents: number;
  readonly viewCalls: number;
  readonly distinctViews: readonly string[];
  readonly probeCalls: number;
  readonly planCalls: number;
  readonly readCalls: number;
  readonly referenceCalls: number;
  readonly designCalls: number;
  readonly editCalls: number;
  readonly writeCalls: number;
  readonly overheadTurns: number;
  readonly noCodeChangeTurns: number;
  readonly errorTurns: number;
  readonly maxConsecutiveErrorTurns: number;
  readonly maxNonOkPerTurn: number;
  readonly checksPerTurn: number | null;
  readonly checksPerCodeVersion: number | null;
  readonly costPerTurn: number | null;
  readonly wallMsPerTurn: number | null;
  readonly cacheHitRate: number | null;
  readonly milestones: Readonly<Record<string, number | null>>;
  readonly finalMetricsFromLastCheck: {
    readonly cells: number | null;
    readonly floatingCells: number | null;
    readonly seamCells: number | null;
    readonly reachRatio: number | null;
    readonly symmetryMaxRatio: number | null;
    readonly floatingMin: number | null;
    readonly reachRatioMax: number | null;
    readonly symmetryMax: number | null;
    readonly cellsMax: number | null;
    readonly lastImproveCellsTurn: number | null;
    readonly lastImproveFloatingTurn: number | null;
    readonly lastImproveReachTurn: number | null;
    readonly lastImproveSymmetryTurn: number | null;
    readonly lastAnyImproveTurn: number | null;
    readonly checkCountWithMetrics: number;
  } | null;
}

export interface ParsedRun {
  readonly source: RunSource;
  readonly meta: RunMeta;
  readonly turns: readonly TurnRecord[];
  readonly checks: readonly CheckRecord[];
  readonly metricsBySequence: readonly (TrajectoryMetrics & {
    readonly turn: number | null;
    readonly seq: number | null;
    readonly codeVersion: number | null;
  })[];
}

export interface LegacyRunSummary {
  readonly key: string;
  readonly label: string;
  readonly runId: string;
  readonly version: string;
  readonly promptVersion: string | null;
  readonly promptSha: string | null;
  readonly maxTurns: number | null;
  readonly model: string | null;
  readonly calls: number;
  readonly wallMs: number | null;
  readonly costCny: number | null;
  readonly promptTokens: number | null;
  readonly completionTokens: number | null;
  readonly cacheHitTokens: number | null;
  readonly cacheMissTokens: number | null;
  readonly stopReason: string | null;
  readonly delivered: boolean;
  readonly toolCalls: Readonly<Record<string, number>>;
  readonly nonOkToolCalls: number;
  readonly toolErrors: number | null;
  readonly renders: number | null;
  readonly checks: number | null;
  readonly editsOk: number | null;
  readonly editsFail: number | null;
  readonly submitCalls: number | null;
  readonly submitAccepted: number | null;
  readonly submitRejects: number | null;
  readonly submitRejectLog: readonly unknown[];
  readonly eventsPath: string;
  readonly tracePath: string;
  readonly traceFinal: {
    readonly codeVersion: number | null;
    readonly codeLines: number | null;
    readonly voxels: number | null;
    readonly boundsMin: readonly number[] | null;
    readonly boundsMax: readonly number[] | null;
    readonly size: readonly number[] | null;
  } | null;
  readonly coverage: {
    readonly satisfied: number | null;
    readonly total: number | null;
    readonly unmetIds: readonly string[];
    readonly solidFloatingBlocks: number | null;
    readonly diagonalOnlyBlocks: number | null;
    readonly floatingBlocks: number | null;
  } | null;
  readonly reportedFromDocs: Readonly<Record<string, unknown>> | null;
  readonly reportedSource: string | null;
  readonly turns: readonly Record<string, unknown>[];
}

// 从 docs/recovery/A-B-A-PLUS-RESULTS.md 摘录的旧版报告数字；因旧 run 没有 building.pgar，
// 这些数字只作人工报告引用，并明确标注非本脚本重算。
export const LEGACY_REPORTED: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  'b-1210160041': {
    voxels: 1012454,
    parts: 11,
    floating: 1087,
    calls: 24,
    costCny: 0.2352344,
    wallMs: 195800,
    delivered: false,
    note: 'A：1,012,454 格（含 ground 176,841 + podium 161,847）；trace.final 记录的是较早末次 check 870,411',
  },
  'b-1210161652': {
    voxels: 678874,
    buildingVoxels: 380674,
    parts: 9,
    buildingFloating: 383,
    buildingFloatingSolid: 215,
    buildingFloatingDiagonalOnly: 168,
    totalFloating: 764,
    calls: 48,
    costCny: 0.49394464,
    wallMs: 356100,
    delivered: false,
    note: 'A+：建筑本体 380,674 + platform 158,365 + grove 135,253；48 calls max-turns + view-gate 拒绝 submit',
  },
};

// 从 .work/cathedral-bakeoff/reports/FINAL.md 摘录的评审总分（不同轮次/评委尺度不同，不可直接混用）。
export const JUDGE_SCORES: Readonly<Record<string, Readonly<Record<string, number>>>> = {
  'v1-m1': { run1: 19 },
  'v2-quality': { run1: 27 },
  'v3-interaction': { run1: 25 },
  'v4-wave6': { run1: 26 },
  'v5-wave9': { run1: 30.5, run2: 25.5, run3: 23.5 },
  'v6-wave11': { run1: 29, run2: 25, run3: 18 },
  'v7-release': { run1: 30.5, run2: 24.5, run3: 21 },
  'v8-head': { run1: 25 },
};

// ───────────────────────────── 发现源文件 ─────────────────────────────

function listDirs(path: string): string[] {
  try {
    return readdirSync(path, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

function listFiles(path: string): string[] {
  try {
    return readdirSync(path, { withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

export function discoverBakeoffSources(root: string): RunSource[] {
  const base = join(root, '.work/cathedral-bakeoff/runs-parallel');
  const out: RunSource[] = [];
  for (const version of listDirs(base)) {
    const versionDir = join(base, version);
    for (const runLabel of listDirs(versionDir)) {
      const runGroupDir = join(versionDir, runLabel);
      for (const runIdDir of listDirs(runGroupDir)) {
        const runDir = join(runGroupDir, runIdDir);
        const eventsPath = join(runDir, 'events.jsonl');
        if (!existsSync(eventsPath)) continue;
        out.push({
          key: `bakeoff/${version}/${runLabel}`,
          dataset: 'bakeoff-v04',
          sourceKind: 'bakeoff',
          versionLabel: version,
          runLabel: `${version}/${runLabel}`,
          description: `Cathedral bakeoff ${version} ${runLabel}`,
          eventsPath,
          tracePath: existsSync(join(runDir, 'trace.json')) ? join(runDir, 'trace.json') : null,
          archivePath: existsSync(join(runDir, 'delivery/building.pgar'))
            ? join(runDir, 'delivery/building.pgar')
            : null,
        });
      }
    }
  }
  return out;
}

export function discoverRecoveryV04Sources(root: string): {
  live: RunSource[];
  scriptCount: number;
  candidates: number;
} {
  const base = join(root, '.work/recovery/v02-previewer/bridge/root/.work/tmp/v02beta/m7/buildings');
  const live: RunSource[] = [];
  let scriptCount = 0;
  let candidates = 0;
  const descByBuilding: Record<string, string> = {
    'b-1210151036': 'B 第一次事故（旧模板题面，v0.4 bridge）',
    'live-b-1210152151': 'B 第二次受控重试（501 字对齐题面，v0.4 bridge）',
    'b-1210150823': 'B 取消/无 run.end（v0.4 bridge）',
    'b-1215042201': '城堡题面（2026-12-15，factsFormat 15，v0.4 bridge）',
  };
  for (const buildingId of listDirs(base)) {
    for (const versionDirName of listDirs(join(base, buildingId))) {
      const versionDir = join(base, buildingId, versionDirName);
      const flowDir = join(versionDir, 'flow');
      const paths: { path: string; order: number }[] = [];
      const runsDir = join(flowDir, 'agent-runs');
      for (const runIdDir of listDirs(runsDir)) {
        const p = join(runsDir, runIdDir, 'events.jsonl');
        if (existsSync(p)) paths.push({ path: p, order: 1 });
      }
      const single = join(flowDir, 'agent-run/events.jsonl');
      if (existsSync(single)) paths.push({ path: single, order: 0 });
      const seenRunIds = new Set<string>();
      paths.sort((a, b) => b.order - a.order);
      for (const { path } of paths) {
        const text = safeReadText(path);
        if (text === null) continue;
        const parsed = parseJsonlText(text);
        const start = parsed.events.find((e) => strAt(e, 'type') === 'run.start');
        if (start === undefined) continue;
        candidates += 1;
        const body = objAt(start, 'body');
        const runId = strAt(start, 'runId') ?? `${buildingId}-${versionDirName}`;
        const mode = strAt(body, 'mode');
        if (seenRunIds.has(runId)) continue;
        seenRunIds.add(runId);
        if (mode === 'script') {
          scriptCount += 1;
          continue;
        }
        if (mode !== 'live') continue;
        const runDir = dirname(path);
        live.push({
          key: `recovery-v04/${buildingId}`,
          dataset: 'recovery-v04-live',
          sourceKind: 'recovery-v04',
          versionLabel: 'v0.4-bridge',
          runLabel: buildingId,
          description: descByBuilding[buildingId] ?? buildingId,
          eventsPath: path,
          tracePath: existsSync(join(runDir, 'trace.json')) ? join(runDir, 'trace.json') : null,
          archivePath: existsSync(join(runDir, 'delivery/building.pgar'))
            ? join(runDir, 'delivery/building.pgar')
            : null,
        });
        // 同 building 同 version 的 agent-run / agent-runs 共享 runId，已由 seenRunIds 去重。
      }
    }
  }
  return { live, scriptCount, candidates };
}

export function discoverFixtureRunSource(root: string): RunSource {
  const dir = join(root, 'tools/fixtures/design-conformance-run9/20261020-112925-build-task-c9736e');
  return {
    key: 'fixture/design-conformance-run9',
    dataset: 'fixture-v04-full',
    sourceKind: 'fixture-v04',
    versionLabel: 'run9-craft-small',
    runLabel: 'design-conformance-run9',
    description: 'run-9 tea house（81 轮；craft-small；旧 facts blobs 未随 fixture 保存）',
    eventsPath: join(dir, 'events.jsonl'),
    tracePath: null,
    archivePath: join(dir, 'delivery/building.pgar'),
  };
}

export function discoverV02LiveSources(root: string): RunSource[] {
  const base = join(root, '.work/recovery/v02-previewer/a-spike/root/.work/tmp/v02beta/m7/buildings');
  const spec: readonly { id: string; label: string; desc: string }[] = [
    { id: 'b-1210160041', label: 'A-24calls', desc: 'v0.2beta A：24 calls / max-turns / 未交付' },
    { id: 'b-1210161652', label: 'Aplus-48calls', desc: 'v0.2beta A+：48 calls / max-turns / view-gate 拒绝' },
  ];
  const out: RunSource[] = [];
  for (const s of spec) {
    const flowDir = join(base, s.id, 'v0', 'flow', 'build');
    out.push({
      key: `recovery-v02/${s.id}`,
      dataset: 'recovery-v02-live',
      sourceKind: 'recovery-v02',
      versionLabel: 'v0.2beta',
      runLabel: s.label,
      description: s.desc,
      eventsPath: join(flowDir, 'events.jsonl'),
      tracePath: join(flowDir, 'trace.json'),
      archivePath: null,
    });
  }
  return out;
}

// ───────────────────────────── v0.4 事件解析 ─────────────────────────────

interface PendingCheck {
  readonly seq: number | null;
  readonly turn: number | null;
  readonly codeVersion: number | null;
  readonly codeSha: string | null;
  readonly status: string;
  readonly precheckKind: string | null;
  readonly runKind: string | null;
  readonly cells: number | null;
  readonly bounds: readonly number[] | null;
  readonly calls: number | null;
  readonly overlapsSame: number | null;
  readonly overlapsCross: number | null;
  readonly consoleCount: number | null;
  readonly wallMs: number | null;
  readonly archiveSha: string | null;
  readonly archiveBytes: number | null;
  readonly diagnostics: readonly string[];
  readonly errorMessage: string | null;
  readonly trigger: string;
  metrics: TrajectoryMetrics | null;
}

interface TurnAccum {
  turn: number;
  elapsedMs: number | null;
  spentCny: number | null;
  requestBytes: number | null;
  requestMessages: number | null;
  requestImages: number | null;
  requestImageBytes: number | null;
  attemptCount: number;
  attemptCostCny: number;
  attemptWallMs: number;
  attemptFailureClasses: string[];
  responseOk: boolean;
  responseCny: number | null;
  responseMs: number | null;
  firstTokenMs: number | null;
  finishReason: string | null;
  llmOutcome: string | null;
  promptTokens: number | null;
  completionTokens: number | null;
  cacheHitTokens: number | null;
  cacheMissTokens: number | null;
  reasoningTokens: number | null;
  toolCalls: { seq: number | null; callId: string; name: string; parse: string }[];
  toolResults: { seq: number | null; callId: string; name: string; status: string; wallMs: number | null }[];
  codeVersions: {
    seq: number | null;
    version: number | null;
    via: string | null;
    lines: number | null;
    bytes: number | null;
  }[];
  checks: PendingCheck[];
  renders: { views: string[]; wallMs: number | null; images: number }[];
  submits: { accepted: boolean; reason: string | null }[];
  factsText: string | null;
  facts: ParsedFacts | null;
  measures: TrajectoryMetrics | null;
}

function newTurnAccum(turn: number): TurnAccum {
  return {
    turn,
    elapsedMs: null,
    spentCny: null,
    requestBytes: null,
    requestMessages: null,
    requestImages: null,
    requestImageBytes: null,
    attemptCount: 0,
    attemptCostCny: 0,
    attemptWallMs: 0,
    attemptFailureClasses: [],
    responseOk: false,
    responseCny: null,
    responseMs: null,
    firstTokenMs: null,
    finishReason: null,
    llmOutcome: null,
    promptTokens: null,
    completionTokens: null,
    cacheHitTokens: null,
    cacheMissTokens: null,
    reasoningTokens: null,
    toolCalls: [],
    toolResults: [],
    codeVersions: [],
    checks: [],
    renders: [],
    submits: [],
    factsText: null,
    facts: null,
    measures: null,
  };
}

function readBlobText(runDir: string, ref: unknown): string | null {
  const sha = strAt(ref, 'sha256');
  if (sha === null) return null;
  return safeReadText(join(runDir, 'blobs', sha));
}

function parseNumberArray(value: unknown): readonly number[] | null {
  if (!Array.isArray(value)) return null;
  const nums: number[] = [];
  for (const v of value) {
    if (typeof v !== 'number' || !Number.isFinite(v)) return null;
    nums.push(v);
  }
  return nums;
}

/** 解析 v0.4（events.ts v1 信封）的事件流 + 同名 blobs。缺失 blob 计数，不猜测。 */
export function parseV04Run(source: RunSource, root: string): ParsedRun | null {
  const text = safeReadText(source.eventsPath);
  if (text === null) return null;
  const parsed = parseJsonlText(text);
  const events = parsed.events;
  if (events.length === 0) return null;
  const start = events.find((e) => strAt(e, 'type') === 'run.start');
  if (start === undefined) return null;
  const runDir = dirname(source.eventsPath);
  const startBody = objAt(start, 'body') ?? {};
  const versions = objAt(startBody, 'versions') ?? {};
  const git = objAt(versions, 'git');
  const task = objAt(startBody, 'task');
  const fed = objAt(task, 'fed');
  const limitsRaw = objAt(startBody, 'limits');
  const replayInputs = objAt(startBody, 'replayInputs');

  const turns = new Map<number, TurnAccum>();
  const allChecks: PendingCheck[] = [];
  const guardEvents: { name: string; action: string; value: number | null; limit: number | null }[] = [];
  const llmFailureClasses: Record<string, number> = {};
  const toolCallsByName: Record<string, number> = {};
  const toolStatuses: Record<string, number> = {};
  let toolCallsTotal = 0;
  let toolResultsTotal = 0;
  let nonOkToolResults = 0;
  let codeVersionEvents = 0;
  let renderEvents = 0;
  let viewCalls = 0;
  let submitAttempts = 0;
  let submitAccepted = false;
  const submitRejectReasons: string[] = [];
  let deliveryEvent: JsonObj | null = null;
  let runEnd: JsonObj | null = null;
  let missingBlobs = 0;
  let lastTs: string | null = strAt(start, 'ts');
  let requestCount = 0;
  const runId = strAt(start, 'runId') ?? basename(runDir);

  for (const event of events) {
    const type = strAt(event, 'type') ?? '';
    const ts = strAt(event, 'ts');
    if (ts !== null) lastTs = ts;
    const body = objAt(event, 'body') ?? {};
    const turnNo = numAt(event, 'turn');
    const seq = numAt(event, 'seq');

    if (type === 'run.end') {
      runEnd = body;
      continue;
    }
    if (type === 'delivery' || type === 'model.delivery') {
      deliveryEvent = body;
    }
    if (type === 'guard') {
      guardEvents.push({
        name: strAt(body, 'name') ?? '',
        action: strAt(body, 'action') ?? '',
        value: numAt(body, 'value'),
        limit: numAt(body, 'limit'),
      });
      continue;
    }
    if (type === 'llm.request') requestCount += 1;
    if (type === 'llm.attempt') {
      const failure = objAt(body, 'failure');
      const cls = failure === null ? null : (strAt(failure, 'class') ?? 'unknown');
      if (cls !== null) llmFailureClasses[cls] = (llmFailureClasses[cls] ?? 0) + 1;
    }
    if (type === 'llm.response' && strAt(body, 'outcome') !== 'ok') {
      // 保留 outcome；失败大类从 attempt 聚合。
    }
    if (type === 'tool.call') {
      toolCallsTotal += 1;
      const name = strAt(body, 'name') ?? 'unknown';
      toolCallsByName[name] = (toolCallsByName[name] ?? 0) + 1;
      if (name === 'view_building') viewCalls += 1;
    }
    if (type === 'tool.result') {
      toolResultsTotal += 1;
      const name = strAt(body, 'name') ?? 'unknown';
      const status = strAt(body, 'status') ?? 'unknown';
      const key = `${name}:${status}`;
      toolStatuses[key] = (toolStatuses[key] ?? 0) + 1;
      if (status !== 'ok' && status !== 'accepted') nonOkToolResults += 1;
    }
    if (type === 'code.version') codeVersionEvents += 1;
    if (type === 'render.result') renderEvents += 1;

    if (turnNo === null) continue;
    const turn = Number.isInteger(turnNo) && turnNo >= 1 ? turnNo : null;
    if (turn === null) continue;
    let acc = turns.get(turn);
    if (acc === undefined) {
      acc = newTurnAccum(turn);
      turns.set(turn, acc);
    }
    if (type === 'turn.start') {
      acc.elapsedMs = numAt(body, 'elapsedMs');
      acc.spentCny = numAt(body, 'spentCny');
    } else if (type === 'llm.request') {
      acc.requestBytes = numAt(body, 'bodyBytes');
      acc.requestMessages = numAt(body, 'messages');
      acc.requestImages = numAt(body, 'images');
      acc.requestImageBytes = numAt(body, 'imageBytes');
    } else if (type === 'llm.attempt') {
      acc.attemptCount += 1;
      const settled = numAt(body, 'settledCny');
      if (settled !== null) acc.attemptCostCny += settled;
      const timing = objAt(body, 'timing');
      const totalMs = numAt(timing, 'totalMs');
      if (totalMs !== null) acc.attemptWallMs += totalMs;
      const failure = objAt(body, 'failure');
      if (failure !== null) acc.attemptFailureClasses.push(strAt(failure, 'class') ?? 'unknown');
    } else if (type === 'llm.response') {
      const outcome = strAt(body, 'outcome');
      acc.llmOutcome = outcome;
      if (outcome === 'ok') {
        acc.responseOk = true;
        acc.finishReason = strAt(body, 'finishReason');
        const usage = objAt(body, 'usage');
        acc.promptTokens = numAt(usage, 'prompt_tokens');
        acc.completionTokens = numAt(usage, 'completion_tokens');
        acc.cacheHitTokens = numAt(usage, 'prompt_cache_hit_tokens');
        acc.cacheMissTokens = numAt(usage, 'prompt_cache_miss_tokens');
        const details = objAt(usage, 'completion_tokens_details');
        acc.reasoningTokens = numAt(details, 'reasoning_tokens');
        acc.responseCny = numAt(body, 'cny');
        const timing = objAt(body, 'timing');
        acc.responseMs = numAt(timing, 'totalMs');
        acc.firstTokenMs = numAt(timing, 'firstTokenMs');
      } else {
        acc.firstTokenMs = null;
      }
    } else if (type === 'tool.call') {
      const callId = strAt(body, 'callId') ?? '';
      const name = strAt(body, 'name') ?? 'unknown';
      acc.toolCalls.push({ seq, callId, name, parse: strAt(body, 'parse') ?? 'unknown' });
    } else if (type === 'tool.result') {
      const callId = strAt(body, 'callId') ?? '';
      const name = strAt(body, 'name') ?? 'unknown';
      acc.toolResults.push({
        seq,
        callId,
        name,
        status: strAt(body, 'status') ?? 'unknown',
        wallMs: numAt(body, 'wallMs'),
      });
    } else if (type === 'code.version') {
      const code = objAt(body, 'code');
      acc.codeVersions.push({
        seq,
        version: numAt(body, 'version'),
        via: strAt(body, 'via'),
        lines: numAt(body, 'lines'),
        bytes: numAt(code, 'bytes'),
      });
    } else if (type === 'check.result') {
      const precheck = objAt(body, 'precheck');
      const precheckKind = precheck === null ? null : (strAt(precheck, 'kind') ?? null);
      const run = objAt(body, 'run');
      const runKind = run === null ? null : (strAt(run, 'kind') ?? null);
      const bounds = run === null ? null : parseNumberArray(run['bounds']);
      const diagnostics: string[] = [];
      for (const d of arrAt(precheck, 'diagnostics')) {
        const code = strAt(d, 'code') ?? 'unknown';
        const msg = strAt(d, 'message') ?? '';
        diagnostics.push(`${code} ${msg}`.trim());
      }
      const error = run === null ? null : objAt(run, 'error');
      const errorMessage =
        error === null
          ? null
          : [strAt(error, 'name'), strAt(error, 'message')].filter((v): v is string => v !== null).join(': ') || null;
      const overlaps = run === null ? null : objAt(run, 'overlaps');
      const archive = objAt(body, 'archive');
      const lastCall = [...acc.toolCalls].reverse()[0];
      const trigger =
        lastCall === undefined
          ? 'unknown'
          : lastCall.name === 'check_code'
            ? 'explicit'
            : lastCall.name === 'edit_code'
              ? 'auto'
              : `other:${lastCall.name}`;
      const check: PendingCheck = {
        seq,
        turn,
        codeVersion: numAt(body, 'codeVersion'),
        codeSha: strAt(body, 'codeSha'),
        status: deriveCheckStatus(body),
        precheckKind,
        runKind,
        cells: run === null ? null : numAt(run, 'cells'),
        bounds,
        calls: run === null ? null : numAt(run, 'calls'),
        overlapsSame: overlaps === null ? null : numAt(overlaps, 'sameLayer'),
        overlapsCross: overlaps === null ? null : numAt(overlaps, 'crossLayer'),
        consoleCount: run === null ? null : numAt(run, 'console'),
        wallMs: run === null ? null : numAt(run, 'wallMs'),
        archiveSha: archive === null ? null : strAt(archive, 'sha256'),
        archiveBytes: archive === null ? null : numAt(archive, 'bytes'),
        diagnostics,
        errorMessage,
        trigger,
        metrics: null,
      };
      acc.checks.push(check);
      allChecks.push(check);
    } else if (type === 'render.result') {
      const views: string[] = [];
      let images = 0;
      for (const img of arrAt(body, 'images')) {
        const view = strAt(img, 'view');
        if (view !== null) views.push(view);
        images += 1;
      }
      if (views.length === 0 && strAt(body, 'kind') === 'ok') {
        // 无 view 字段时仍记录模板；不猜测视角名。
      }
      acc.renders.push({ views, wallMs: numAt(body, 'wallMs'), images });
    } else if (type === 'submit') {
      const accepted = boolAt(body, 'accepted') ?? false;
      const reason = strAt(body, 'reason');
      acc.submits.push({ accepted, reason });
      submitAttempts += 1;
      if (accepted) submitAccepted = true;
      else if (reason !== null) submitRejectReasons.push(reason);
    } else if (type === 'facts') {
      const textRef = objAt(body, 'text');
      const factsText = readBlobText(runDir, textRef);
      if (factsText === null) missingBlobs += 1;
      else {
        acc.factsText = factsText;
        acc.facts = parseFactsText(factsText);
      }
      const measuresRef = objAt(body, 'measures');
      const measuresBytes = measuresRef === null ? null : numAt(measuresRef, 'bytes');
      if (measuresRef !== null && measuresBytes !== null && measuresBytes > 4) {
        const measuresText = readBlobText(runDir, measuresRef);
        if (measuresText === null) missingBlobs += 1;
        else {
          try {
            acc.measures = parseMeasuresSummary(JSON.parse(measuresText) as unknown);
          } catch {
            missingBlobs += 1;
          }
        }
      }
    }
  }

  // 把每轮 measures 挂到同轮成功 check 上（同版本重复 check 共享）。
  for (const acc of turns.values()) {
    if (acc.measures === null) continue;
    const okChecks = acc.checks.filter((c) => c.runKind === 'ok' || c.status === 'ok');
    const lastOk = okChecks[okChecks.length - 1];
    if (lastOk === undefined) continue;
    for (const check of acc.checks) {
      if (check.codeVersion === lastOk.codeVersion && (check.runKind === 'ok' || check.status === 'ok')) {
        check.metrics = acc.measures;
      }
    }
  }

  const orderedAcc = [...turns.values()].sort((a, b) => a.turn - b.turn);
  const checkRecords: CheckRecord[] = [];
  for (const acc of orderedAcc) {
    for (const c of acc.checks) {
      let spanX: number | null = null;
      let spanY: number | null = null;
      let spanZ: number | null = null;
      if (c.bounds !== null && c.bounds.length === 6) {
        spanX = (c.bounds[3] ?? 0) - (c.bounds[0] ?? 0) + 1;
        spanY = (c.bounds[4] ?? 0) - (c.bounds[1] ?? 0) + 1;
        spanZ = (c.bounds[5] ?? 0) - (c.bounds[2] ?? 0) + 1;
      }
      checkRecords.push({
        seq: c.seq,
        turn: c.turn,
        codeVersion: c.codeVersion,
        codeSha: c.codeSha,
        status: c.status,
        precheckKind: c.precheckKind,
        runKind: c.runKind,
        cells: c.cells,
        bounds: c.bounds,
        spanX,
        spanY,
        spanZ,
        calls: c.calls,
        overlapsSame: c.overlapsSame,
        overlapsCross: c.overlapsCross,
        consoleCount: c.consoleCount,
        wallMs: c.wallMs,
        archiveSha: c.archiveSha,
        archiveBytes: c.archiveBytes,
        diagnostics: c.diagnostics,
        errorMessage: c.errorMessage,
        trigger: c.trigger,
        metrics: c.metrics,
        metricsAttached: c.metrics !== null,
      });
    }
  }
  checkRecords.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));

  // 汇总每轮记录。
  const turnRecords: TurnRecord[] = [];
  for (const acc of orderedAcc) {
    const toolNames = acc.toolCalls.map((t) => t.name);
    const toolStatusesList = acc.toolResults.map((t) => t.status);
    const nonOkCount = acc.toolResults.filter((t) => t.status !== 'ok' && t.status !== 'accepted').length;
    let codeVersion: number | null = null;
    let codeVia: string | null = null;
    let codeLines: number | null = null;
    let codeBytes: number | null = null;
    const lastCode = acc.codeVersions[acc.codeVersions.length - 1];
    if (lastCode !== undefined) {
      codeVersion = lastCode.version;
      codeVia = lastCode.via;
      codeLines = lastCode.lines;
      codeBytes = lastCode.bytes;
    }
    const checkOk = acc.checks.filter((c) => c.status === 'ok').length;
    const checkFail = acc.checks.length - checkOk;
    const triggers = acc.checks.map((c) => c.trigger);
    const statuses = acc.checks.map((c) => c.status);
    const metrics = acc.measures;
    const lastOkCheck = [...acc.checks].reverse().find((c) => c.status === 'ok' && c.runKind === 'ok');
    const failedCheck = acc.checks.find((c) => c.status !== 'ok');
    const firstErrorResult = acc.toolResults.find((t) => t.status !== 'ok' && t.status !== 'accepted');
    let checkErrorCategory: string | null = null;
    if (failedCheck !== undefined) {
      const diag = failedCheck.diagnostics[0];
      checkErrorCategory = diag !== undefined ? (diag.split(/\s+/)[0] ?? failedCheck.status) : failedCheck.status;
    }
    const errorCluster =
      firstErrorResult !== undefined
        ? `${firstErrorResult.name}:${firstErrorResult.status}`
        : failedCheck !== undefined
          ? `check:${failedCheck.status}`
          : null;
    const submitCount = acc.submits.length;
    const submitOk = acc.submits.some((s) => s.accepted);
    const renderViews = acc.renders.flatMap((r) => r.views);
    const renderImageCount = acc.renders.reduce((n, r) => n + r.images, 0);
    const renderWallMs = acc.renders.reduce((n, r) => n + (r.wallMs ?? 0), 0);
    const toolWallMs = acc.toolResults.reduce((n, r) => n + (r.wallMs ?? 0), 0);
    const costCny = acc.responseOk ? acc.responseCny : acc.attemptCount > 0 ? round(acc.attemptCostCny, 8) : null;
    turnRecords.push({
      turn: acc.turn,
      elapsedMs: acc.elapsedMs,
      spentCny: acc.spentCny,
      llmMs: acc.responseMs ?? (acc.attemptWallMs > 0 ? acc.attemptWallMs : null),
      firstTokenMs: acc.firstTokenMs,
      requestBytes: acc.requestBytes,
      requestMessages: acc.requestMessages,
      requestImages: acc.requestImages,
      requestImageBytes: acc.requestImageBytes,
      attempts: acc.attemptCount,
      attemptFailureClasses: acc.attemptFailureClasses,
      llmOutcome: acc.llmOutcome,
      finishReason: acc.finishReason,
      promptTokens: acc.promptTokens,
      completionTokens: acc.completionTokens,
      cacheHitTokens: acc.cacheHitTokens,
      cacheMissTokens: acc.cacheMissTokens,
      reasoningTokens: acc.reasoningTokens,
      costCny,
      toolCallCount: acc.toolCalls.length,
      toolNames,
      toolStatuses: toolStatusesList,
      nonOkCount,
      toolWallMs,
      codeVersionCount: acc.codeVersions.length,
      codeVersion,
      codeVia,
      codeLines,
      codeBytes,
      checkCount: acc.checks.length,
      checkOkCount: checkOk,
      checkFailCount: checkFail,
      checkTriggers: triggers,
      checkStatuses: statuses,
      renderCount: acc.renders.length,
      renderViews,
      renderImageCount,
      renderWallMs,
      submitCount,
      submitAccepted: submitOk,
      facts: acc.facts,
      metrics,
      checkedCells: lastOkCheck?.cells ?? [...acc.checks].reverse().find((c) => c.cells !== null)?.cells ?? null,
      checkedCalls: lastOkCheck?.calls ?? null,
      overlapsSame: lastOkCheck?.overlapsSame ?? null,
      overlapsCross: lastOkCheck?.overlapsCross ?? null,
      checkErrorCategory,
      errorCluster,
    });
  }

  // run.end 合计；没有 run.end 时从事件兜底。
  const endTotals = runEnd === null ? null : objAt(runEnd, 'totals');
  let totals: TotalsSummary;
  if (
    endTotals !== null &&
    numAt(endTotals, 'turns') !== null &&
    numAt(endTotals, 'requests') !== null &&
    numAt(endTotals, 'attempts') !== null
  ) {
    totals = {
      turns: numAt(endTotals, 'turns') ?? 0,
      requests: numAt(endTotals, 'requests') ?? 0,
      attempts: numAt(endTotals, 'attempts') ?? 0,
      promptTokens: numAt(endTotals, 'promptTokens') ?? 0,
      hitTokens: numAt(endTotals, 'hitTokens'),
      missTokens: numAt(endTotals, 'missTokens'),
      completionTokens: numAt(endTotals, 'completionTokens') ?? 0,
      reasoningTokens: numAt(endTotals, 'reasoningTokens') ?? 0,
      costCny: numAt(endTotals, 'costCny'),
      wallMs: numAt(endTotals, 'wallMs') ?? 0,
      images: numAt(endTotals, 'images') ?? 0,
      imageBytes: numAt(endTotals, 'imageBytes') ?? 0,
      fromRunEnd: true,
    };
  } else {
    const promptTokens = turnRecords.reduce((n, t) => n + (t.promptTokens ?? 0), 0);
    const completionTokens = turnRecords.reduce((n, t) => n + (t.completionTokens ?? 0), 0);
    const reasoningTokens = turnRecords.reduce((n, t) => n + (t.reasoningTokens ?? 0), 0);
    const hits = turnRecords.map((t) => t.cacheHitTokens);
    const misses = turnRecords.map((t) => t.cacheMissTokens);
    const costs = turnRecords.map((t) => t.costCny);
    const sumNumbers = (values: readonly (number | null)[]): number => {
      let total = 0;
      for (const v of values) {
        if (v !== null) total += v;
      }
      return total;
    };
    const hitTokens = hits.every((v) => v !== null) ? sumNumbers(hits) : null;
    const missTokens = misses.every((v) => v !== null) ? sumNumbers(misses) : null;
    const costCny = costs.some((v) => v !== null) ? sumNumbers(costs) : null;
    const startTs = strAt(start, 'ts');
    const startMs = startTs !== null ? Date.parse(startTs) : NaN;
    const endMs = lastTs !== null ? Date.parse(lastTs) : NaN;
    const fallbackWall =
      Number.isFinite(startMs) && Number.isFinite(endMs) ? Math.max(0, Math.round(endMs - startMs)) : 0;
    const lastRequest = [...turnRecords].reverse().find((t) => t.requestImages !== null);
    totals = {
      turns: turnRecords.length,
      requests: requestCount,
      attempts: turnRecords.reduce((n, t) => n + t.attempts, 0),
      promptTokens,
      hitTokens,
      missTokens,
      completionTokens,
      reasoningTokens,
      costCny: costCny === null ? null : round(costCny, 8),
      wallMs: fallbackWall,
      images: lastRequest?.requestImages ?? 0,
      imageBytes: lastRequest?.requestImageBytes ?? 0,
      fromRunEnd: false,
    };
  }

  const stopReason = runEnd === null ? null : strAt(runEnd, 'stopReason');
  const endFailure = runEnd === null ? null : objAt(runEnd, 'failure');
  const failureClass = endFailure === null ? null : (strAt(endFailure, 'class') ?? null);
  const delivered = deliveryEvent !== null;
  const outcome = delivered
    ? 'delivered'
    : runEnd === null
      ? 'incomplete-no-run-end'
      : stopReason === 'internal-error'
        ? 'internal-error'
        : (stopReason ?? 'no-delivery');

  const archiveRef = deliveryEvent === null ? null : objAt(deliveryEvent, 'archive');
  const deliveryArchive =
    archiveRef === null
      ? null
      : {
          sha256: strAt(archiveRef, 'sha256') ?? '',
          bytes: numAt(archiveRef, 'bytes') ?? 0,
        };
  const deliveryCodeVersion = deliveryEvent === null ? null : numAt(deliveryEvent, 'codeVersion');
  const deliveryHash = deliveryEvent === null ? null : strAt(deliveryEvent, 'hash');
  const deliveryNoteSource = deliveryEvent === null ? null : strAt(deliveryEvent, 'noteSource');
  const archivePath = source.archivePath ?? join(runDir, 'delivery/building.pgar');
  const archiveExists = existsSync(archivePath);

  // 行为计数与错误簇。
  const errorClusters: Record<string, number> = {};
  for (const [key, count] of Object.entries(toolStatuses)) {
    const nameStatus = key.split(':');
    const status = nameStatus.slice(1).join(':');
    if (status !== 'ok' && status !== 'accepted') errorClusters[key] = (errorClusters[key] ?? 0) + count;
  }
  for (const check of checkRecords) {
    if (check.status === 'ok') continue;
    const diag = check.diagnostics[0];
    const cat = diag !== undefined ? `check-diag:${diag.split(/\s+/)[0] ?? 'unknown'}` : `check:${check.status}`;
    errorClusters[cat] = (errorClusters[cat] ?? 0) + 1;
  }

  let overheadTurns = 0;
  let noCodeChangeTurns = 0;
  let errorTurns = 0;
  let maxConsecutiveErrorTurns = 0;
  let currentErrorStreak = 0;
  let maxNonOkPerTurn = 0;
  let retryTurns = 0;
  for (const t of turnRecords) {
    if (t.codeVersionCount === 0) noCodeChangeTurns += 1;
    if (t.codeVersionCount === 0 && t.checkCount === 0 && t.renderCount === 0 && t.submitCount === 0)
      overheadTurns += 1;
    if (t.nonOkCount > 0 || t.checkFailCount > 0) {
      errorTurns += 1;
      currentErrorStreak += 1;
      maxConsecutiveErrorTurns = Math.max(maxConsecutiveErrorTurns, currentErrorStreak);
    } else {
      currentErrorStreak = 0;
    }
    maxNonOkPerTurn = Math.max(maxNonOkPerTurn, t.nonOkCount);
    if (t.attempts > 1) retryTurns += 1;
  }

  const checksExplicit = checkRecords.filter((c) => c.trigger === 'explicit').length;
  const checksAuto = checkRecords.filter((c) => c.trigger === 'auto').length;
  const distinctViews = [...new Set(turnRecords.flatMap((t) => t.renderViews))].sort();
  const codeVersions = maxOf(checkRecords.map((c) => c.codeVersion));
  const counts = (key: string): number => toolCallsByName[key] ?? 0;

  const milestoneTurns = (pred: (t: TurnRecord) => boolean): number | null => {
    for (const t of turnRecords) if (pred(t)) return t.turn;
    return null;
  };
  const lastTurn = (pred: (t: TurnRecord) => boolean): number | null => {
    for (let i = turnRecords.length - 1; i >= 0; i -= 1) {
      const t = turnRecords[i];
      if (t !== undefined && pred(t)) return t.turn;
    }
    return null;
  };
  const checksWithCells = checkRecords.filter((c) => c.cells !== null);
  const maxCells = maxOf(checksWithCells.map((c) => c.cells));
  const peakCellsTurn = maxCells === null ? null : (checksWithCells.find((c) => c.cells === maxCells)?.turn ?? null);
  const firstAtLeast = (fraction: number): number | null => {
    if (maxCells === null || maxCells <= 0) return null;
    const target = maxCells * fraction;
    return checksWithCells.find((c) => (c.cells ?? 0) >= target)?.turn ?? null;
  };

  // 逐 check 质量里程碑与平台期（只用挂上 measures 的 check）。
  const metricsChecks = checkRecords.filter((c) => c.metrics !== null || c.cells !== null);
  const cellsMax = maxOf(metricsChecks.map((c) => c.cells));
  const lastImproveCellsTurn = (() => {
    if (cellsMax === null || cellsMax <= 0) return null;
    let prev = 0;
    let lastTurnV: number | null = null;
    for (const c of metricsChecks) {
      if (c.cells === null) continue;
      if (c.cells > prev + cellsMax * 0.01) lastTurnV = c.turn;
      if (c.cells > prev) prev = c.cells;
    }
    return lastTurnV;
  })();
  const lastImproveFloatingTurn = (() => {
    let prev: number | null = null;
    let lastTurnV: number | null = null;
    for (const c of checkRecords) {
      const v = c.metrics?.floatingCells;
      if (v === null || v === undefined) continue;
      if (prev !== null && v < prev) lastTurnV = c.turn;
      prev = v;
    }
    return lastTurnV;
  })();
  const lastImproveReachTurn = (() => {
    let prev: number | null = null;
    let lastTurnV: number | null = null;
    for (const c of checkRecords) {
      const v = c.metrics?.reachRatio;
      if (v === null || v === undefined) continue;
      if (prev !== null && v > prev + 0.005) lastTurnV = c.turn;
      prev = v;
    }
    return lastTurnV;
  })();
  const lastImproveSymmetryTurn = (() => {
    let prev: number | null = null;
    let lastTurnV: number | null = null;
    for (const c of checkRecords) {
      const v = c.metrics?.symmetryMaxRatio;
      if (v === null || v === undefined) continue;
      if (prev !== null && v > prev + 0.005) lastTurnV = c.turn;
      prev = v;
    }
    return lastTurnV;
  })();
  const metricsCheckList = checkRecords.filter((c) => c.metrics !== null);
  const lastMetricCheck = metricsCheckList[metricsCheckList.length - 1];
  const finalMetricsFromLastCheck =
    metricsCheckList.length === 0
      ? null
      : {
          cells: maxOf(checkRecords.map((c) => c.cells)) === null ? null : (lastMetricCheck?.cells ?? null),
          floatingCells: lastMetricCheck?.metrics?.floatingCells ?? null,
          seamCells: lastMetricCheck?.metrics?.seamCells ?? null,
          reachRatio: lastMetricCheck?.metrics?.reachRatio ?? null,
          symmetryMaxRatio: lastMetricCheck?.metrics?.symmetryMaxRatio ?? null,
          floatingMin: minOf(metricsCheckList.map((c) => c.metrics?.floatingCells)),
          reachRatioMax: maxOf(metricsCheckList.map((c) => c.metrics?.reachRatio)),
          symmetryMax: maxOf(metricsCheckList.map((c) => c.metrics?.symmetryMaxRatio)),
          cellsMax,
          lastImproveCellsTurn,
          lastImproveFloatingTurn,
          lastImproveReachTurn,
          lastImproveSymmetryTurn,
          lastAnyImproveTurn: maxOf([
            lastImproveCellsTurn,
            lastImproveFloatingTurn,
            lastImproveReachTurn,
            lastImproveSymmetryTurn,
          ]),
          checkCountWithMetrics: metricsCheckList.length,
        };

  const limits =
    limitsRaw === null
      ? null
      : {
          maxTurns: numAt(limitsRaw, 'maxTurns'),
          maxCostCny: numAt(limitsRaw, 'maxCostCny'),
          wallMs: numAt(limitsRaw, 'wallMs'),
          submitWindow: numAt(limitsRaw, 'submitWindow'),
        };
  const promptVariant =
    strAt(versions, 'promptVariant') ?? (replayInputs === null ? null : strAt(replayInputs, 'variant'));
  const meta: RunMeta = {
    key: source.key,
    dataset: source.dataset,
    sourceKind: source.sourceKind,
    versionLabel: source.versionLabel,
    runLabel: source.runLabel,
    runId,
    description: source.description,
    eventsPath: relPath(root, source.eventsPath),
    runDir: relPath(root, runDir),
    eventFormat: 'v04',
    mode: strAt(startBody, 'mode'),
    seed: numAt(startBody, 'seed'),
    model: strAt(versions, 'model'),
    promptVariant,
    gitCommit: git === null ? null : (strAt(git, 'commit')?.slice(0, 12) ?? null),
    factsFormat: numAt(versions, 'factsFormat'),
    worldApi: numAt(versions, 'worldApi'),
    analysisHash: strAt(versions, 'analysis'),
    promptSha: strAt(versions, 'prompt'),
    toolsSha: strAt(versions, 'tools'),
    taskSha: strAt(task, 'sha256'),
    taskBytes: numAt(fed, 'bytes'),
    startedAt: strAt(start, 'ts'),
    endedAt: lastTs,
    hasRunEnd: runEnd !== null,
    stopReason,
    failureClass,
    outcome,
    delivered,
    deliveryArchive,
    deliveryCodeVersion,
    deliveryHash,
    deliveryNoteSource,
    submitAccepted,
    submitAttempts,
    submitRejectReasons,
    limits,
    totals,
    archivePath: relPath(root, archivePath),
    archiveExists,
    badEventLines: parsed.badLines,
    missingBlobs,
    guardEvents,
    llmFailureClasses,
    retryTurns,
    nonOkToolResults,
    toolResultsTotal,
    toolCallsTotal,
    toolCallsByName,
    toolStatuses,
    errorClusters,
    checksTotal: checkRecords.length,
    checksOk: checkRecords.filter((c) => c.status === 'ok').length,
    checksFailed: checkRecords.filter((c) => c.status !== 'ok').length,
    checksExplicit,
    checksAuto,
    codeVersionsTotal: codeVersions ?? 0,
    codeVersionEvents,
    renderEvents,
    viewCalls,
    distinctViews,
    probeCalls: counts('probe'),
    planCalls: counts('plan'),
    readCalls: counts('read_code') + counts('read_design') + counts('read_massing'),
    referenceCalls: counts('reference'),
    designCalls: counts('write_design'),
    editCalls: counts('edit_code'),
    writeCalls: counts('write_code'),
    overheadTurns,
    noCodeChangeTurns,
    errorTurns,
    maxConsecutiveErrorTurns,
    maxNonOkPerTurn,
    checksPerTurn: totals.turns > 0 ? round(checkRecords.length / totals.turns, 4) : null,
    checksPerCodeVersion: codeVersionEvents > 0 ? round(checkRecords.length / codeVersionEvents, 4) : null,
    costPerTurn: totals.costCny !== null && totals.turns > 0 ? round(totals.costCny / totals.turns, 5) : null,
    wallMsPerTurn: totals.turns > 0 ? round(totals.wallMs / totals.turns, 2) : null,
    cacheHitRate:
      totals.hitTokens !== null && totals.promptTokens > 0 ? round(totals.hitTokens / totals.promptTokens, 4) : null,
    milestones: {
      firstCodeTurn: milestoneTurns((t) => t.codeVersionCount > 0),
      firstOkCheckTurn: milestoneTurns((t) => t.checkOkCount > 0),
      firstAnyCheckTurn: milestoneTurns((t) => t.checkCount > 0),
      firstRenderTurn: milestoneTurns((t) => t.renderCount > 0),
      lastCodeTurn: lastTurn((t) => t.codeVersionCount > 0),
      lastCheckTurn: lastTurn((t) => t.checkCount > 0),
      lastRenderTurn: lastTurn((t) => t.renderCount > 0),
      submitAcceptedTurn: milestoneTurns((t) => t.submitAccepted),
      peakCellsTurn,
      first50CellsTurn: firstAtLeast(0.5),
      first90CellsTurn: firstAtLeast(0.9),
      lastImproveCellsTurn,
      lastImproveFloatingTurn,
      lastImproveReachTurn,
      lastImproveSymmetryTurn,
      lastAnyImproveTurn: maxOf([
        lastImproveCellsTurn,
        lastImproveFloatingTurn,
        lastImproveReachTurn,
        lastImproveSymmetryTurn,
      ]),
      checkCountWithMetrics: metricsCheckList.length,
      totalTurns: turnRecords.length,
      startElapsedMs: turnRecords[0]?.elapsedMs ?? null,
    },
    finalMetricsFromLastCheck,
  };

  const metricsBySequence = checkRecords.flatMap((c) =>
    c.metrics === null ? [] : [{ ...c.metrics, turn: c.turn, seq: c.seq, codeVersion: c.codeVersion }],
  );

  return { source, meta, turns: turnRecords, checks: checkRecords, metricsBySequence };
}

function maxOf(values: readonly (number | null | undefined)[]): number | null {
  let out: number | null = null;
  for (const v of values) {
    if (typeof v !== 'number' || !Number.isFinite(v)) continue;
    if (out === null || v > out) out = v;
  }
  return out;
}

function minOf(values: readonly (number | null | undefined)[]): number | null {
  let out: number | null = null;
  for (const v of values) {
    if (typeof v !== 'number' || !Number.isFinite(v)) continue;
    if (out === null || v < out) out = v;
  }
  return out;
}

// ───────────────────────────── v0.2 legacy 解析 ─────────────────────────────

/** 解析老 v0.2beta agent 的 `run_started`/`llm_call`/`tool_call` 事件 + trace.json。 */
export function parseV02Run(source: RunSource, root: string): LegacyRunSummary | null {
  const eventsText = safeReadText(source.eventsPath);
  const traceText = source.tracePath === null ? null : safeReadText(source.tracePath);
  if (eventsText === null || traceText === null) return null;
  const parsed = parseJsonlText(eventsText);
  let trace: JsonObj | null;
  try {
    const raw: unknown = JSON.parse(traceText);
    trace = isObj(raw) ? raw : null;
  } catch {
    trace = null;
  }
  if (trace === null) return null;
  const start = parsed.events.find((e) => strAt(e, 'type') === 'run_started');
  const finish = parsed.events.find((e) => strAt(e, 'type') === 'run_finished');
  if (start === undefined) return null;

  const toolCalls: Record<string, number> = {};
  let nonOkToolCalls = 0;
  for (const e of parsed.events) {
    if (strAt(e, 'type') !== 'tool_call') continue;
    const name = strAt(e, 'name') ?? 'unknown';
    toolCalls[name] = (toolCalls[name] ?? 0) + 1;
    if (boolAt(e, 'ok') === false) nonOkToolCalls += 1;
  }
  const costByTurn = new Map<number, number>();
  for (const e of parsed.events) {
    if (strAt(e, 'type') !== 'llm_call') continue;
    const turn = numAt(e, 'turn');
    const cost = numAt(e, 'cost');
    if (turn !== null && cost !== null) costByTurn.set(turn, (costByTurn.get(turn) ?? 0) + cost);
  }
  const imageTurns = new Map<number, number>();
  for (const e of parsed.events) {
    if (strAt(e, 'type') !== 'image') continue;
    const turn = numAt(e, 'turn');
    if (turn !== null) imageTurns.set(turn, (imageTurns.get(turn) ?? 0) + 1);
  }
  const resultEventsByTurn = new Map<number, string[]>();
  for (const e of parsed.events) {
    if (strAt(e, 'type') !== 'tool_call') continue;
    const turn = numAt(e, 'turn');
    if (turn === null) continue;
    const arr = resultEventsByTurn.get(turn) ?? [];
    arr.push(`${strAt(e, 'name') ?? 'unknown'}:${boolAt(e, 'ok') === false ? 'error' : 'ok'}`);
    resultEventsByTurn.set(turn, arr);
  }

  const rawTurns = arrAt(trace, 'turns');
  const turns: Record<string, unknown>[] = [];
  for (const rawTurn of rawTurns) {
    if (!isObj(rawTurn)) continue;
    const turn = numAt(rawTurn, 'turn');
    if (turn === null) continue;
    const usage = objAt(rawTurn, 'usage');
    const toolCallList = arrAt(rawTurn, 'toolCalls');
    const toolNames: string[] = [];
    let checkCells: number | null = null;
    let checkFloating: number | null = null;
    let checkCount = 0;
    for (const tc of toolCallList) {
      const name = strAt(tc, 'name');
      if (name === null) continue;
      toolNames.push(name);
      const summary = strAt(tc, 'resultSummary') ?? '';
      if (name === 'check_code' && boolAt(tc, 'ok') !== false) {
        checkCount += 1;
        const mCells = /体素：\s*([\d,_]+)\s*格/.exec(summary);
        const mFloat = /完全悬空\s*(\d+)\s*块/.exec(summary);
        if (mCells?.[1] !== undefined) checkCells = Number(mCells[1].replaceAll(',', '').replaceAll('_', ''));
        if (mFloat?.[1] !== undefined) checkFloating = Number(mFloat[1]);
      }
    }
    const eventStatuses = resultEventsByTurn.get(turn) ?? [];
    const nonOk = eventStatuses.filter((s) => s.endsWith(':error')).length;
    turns.push({
      turn,
      ms: numAt(rawTurn, 'ms'),
      promptTokens: numAt(usage, 'prompt_tokens'),
      completionTokens: numAt(usage, 'completion_tokens'),
      cacheHitTokens: numAt(usage, 'prompt_cache_hit_tokens'),
      costCny: costByTurn.get(turn) ?? null,
      toolNames: toolNames.join(';'),
      toolStatuses: eventStatuses.join(';'),
      toolCallCount: toolCallList.length,
      nonOkCount: nonOk,
      images: imageTurns.get(turn) ?? 0,
      checkCount,
      checkCells,
      checkFloating,
      finishReason: strAt(rawTurn, 'finishReason'),
      attempts: numAt(rawTurn, 'attempts'),
    });
  }

  const final = objAt(trace, 'final');
  const finalVoxels = final === null ? null : objAt(final, 'voxels');
  const bounds = finalVoxels === null ? null : objAt(finalVoxels, 'bounds');
  const stats = final === null ? null : objAt(final, 'stats');
  const coverage = objAt(trace, 'coverage');
  const perClause = arrAt(coverage, 'perClause');
  let measuringClause: JsonObj | null = null;
  for (const clause of perClause) {
    if (strAt(clause, 'id') === 'no-solid-floating') {
      measuringClause = objAt(clause, 'measured');
      break;
    }
  }
  const coverageSummary =
    coverage === null
      ? null
      : {
          satisfied: numAt(coverage, 'satisfied'),
          total: numAt(coverage, 'total'),
          unmetIds: arrAt(coverage, 'unmetIds').filter((v): v is string => typeof v === 'string'),
          solidFloatingBlocks: measuringClause === null ? null : numAt(measuringClause, 'solidFloatingBlocks'),
          diagonalOnlyBlocks: measuringClause === null ? null : numAt(measuringClause, 'diagonalOnlyBlocks'),
          floatingBlocks: measuringClause === null ? null : numAt(measuringClause, 'floatingBlocks'),
        };
  const usageTotals = finish === undefined ? null : objAt(finish, 'usageTotals');
  const runId = strAt(start, 'req') ?? source.runLabel;
  const reported = LEGACY_REPORTED[basename(dirname(dirname(dirname(dirname(source.eventsPath)))))] ?? null;

  return {
    key: source.key,
    label: source.runLabel,
    runId,
    version: source.versionLabel,
    promptVersion: strAt(start, 'promptVersion'),
    promptSha: strAt(start, 'promptSha256'),
    maxTurns: numAt(start, 'maxTurns'),
    model: strAt(start, 'model'),
    calls: numAt(finish, 'llmCalls') ?? numAt(trace, 'llmCalls') ?? turns.length,
    wallMs: numAt(finish, 'ms'),
    costCny: numAt(finish, 'cost'),
    promptTokens: usageTotals === null ? null : numAt(usageTotals, 'input'),
    completionTokens: usageTotals === null ? null : numAt(usageTotals, 'output'),
    cacheHitTokens: usageTotals === null ? null : numAt(usageTotals, 'cacheHit'),
    cacheMissTokens: usageTotals === null ? null : numAt(usageTotals, 'cacheMiss'),
    stopReason: strAt(finish, 'stopReason'),
    delivered: boolAt(finish, 'submitted') ?? false,
    toolCalls,
    nonOkToolCalls,
    toolErrors: stats === null ? null : numAt(stats, 'toolErrors'),
    renders: stats === null ? null : numAt(stats, 'renders'),
    checks: stats === null ? null : numAt(stats, 'checks'),
    editsOk: stats === null ? null : numAt(objAt(stats, 'edits'), 'ok'),
    editsFail: stats === null ? null : numAt(objAt(stats, 'edits'), 'fail'),
    submitCalls: stats === null ? null : numAt(stats, 'submitCalls'),
    submitAccepted: stats === null ? null : numAt(stats, 'submitAccepted'),
    submitRejects: stats === null ? null : numAt(stats, 'submitRejects'),
    submitRejectLog: stats === null ? [] : arrAt(stats, 'submitRejectLog'),
    eventsPath: relPath(root, source.eventsPath),
    tracePath: relPath(root, source.tracePath ?? ''),
    traceFinal:
      finalVoxels === null
        ? null
        : {
            codeVersion: final === null ? null : numAt(final, 'codeVersion'),
            codeLines: final === null ? null : numAt(final, 'codeLines'),
            voxels: numAt(finalVoxels, 'count'),
            boundsMin: bounds === null ? null : parseNumberArray(bounds['min']),
            boundsMax: bounds === null ? null : parseNumberArray(bounds['max']),
            size: parseNumberArray(finalVoxels['size']),
          },
    coverage: coverageSummary,
    reportedFromDocs: reported ?? null,
    reportedSource: reported === null ? null : 'docs/recovery/A-B-A-PLUS-RESULTS.md',
    turns,
  };
}

// ───────────────────────────── 最终存档质量指标 ─────────────────────────────

export interface FinalArtifactMetrics {
  readonly sha256: string;
  readonly bytes: number;
  readonly apiVersion: number;
  readonly cells: number;
  readonly boundsMin: readonly [number, number, number];
  readonly boundsMax: readonly [number, number, number];
  readonly spanX: number;
  readonly spanY: number;
  readonly spanZ: number;
  readonly boundingVolume: number;
  readonly fillRatio: number;
  readonly partsCount: number;
  readonly callsCount: number;
  readonly uniqueBlockNames: number;
  readonly uniqueBlockStates: number;
  readonly topBlockNames: readonly { readonly name: string; readonly cells: number }[];
  readonly luminance: {
    readonly totalCells: number;
    readonly darkCells: number;
    readonly midCells: number;
    readonly lightCells: number;
    readonly brightCells: number;
    readonly darkRatio: number;
    readonly midRatio: number;
    readonly lightRatio: number;
    readonly brightRatio: number;
    readonly unclassifiedCells: number;
  };
  readonly walls: {
    readonly topCount: number;
    readonly maxCells: number | null;
    readonly maxWidth: number | null;
    readonly maxHeight: number | null;
    readonly maxArea: number | null;
    readonly top: readonly {
      readonly material: string | null;
      readonly axis: string | null;
      readonly cells: number | null;
      readonly widthCells: number | null;
      readonly heightCells: number | null;
    }[];
  };
  readonly openings: {
    readonly count: number | null;
    readonly windows: number | null;
    readonly doors: number | null;
    readonly other: number | null;
    readonly sillAligned: boolean | null;
    readonly headAligned: boolean | null;
  };
  readonly roofs: {
    readonly count: number | null;
    readonly pitched: number | null;
    readonly flat: number | null;
    readonly unknown: number | null;
  };
  readonly massing: {
    readonly spanX: number | null;
    readonly spanZ: number | null;
    readonly heightCells: number | null;
    readonly footprintColumns: number | null;
    readonly connectedComponents: number | null;
    readonly gridParts: number | null;
  };
  readonly floating: {
    readonly cells: number;
    readonly edgeOnly: number;
    readonly groups: number;
    readonly maxGroupCells: number | null;
  };
  readonly seams: {
    readonly cells: number;
    readonly groups: number;
    readonly maxGroupCells: number | null;
  };
  readonly reach: {
    readonly standable: number;
    readonly reached: number;
    readonly ratio: number | null;
    readonly maxReachedY: number | null;
    readonly maxStandableY: number | null;
  };
  readonly symmetry: {
    readonly axes: readonly { readonly axis: string; readonly at: number | null; readonly ratio: number | null }[];
    readonly maxRatio: number | null;
    readonly xRatio: number | null;
    readonly zRatio: number | null;
  };
}

function qualityFromRaw(facts: QualityFacts | undefined): {
  luminance: FinalArtifactMetrics['luminance'];
  walls: FinalArtifactMetrics['walls'];
  openings: FinalArtifactMetrics['openings'];
  roofs: FinalArtifactMetrics['roofs'];
  massing: FinalArtifactMetrics['massing'];
} {
  if (facts === undefined) {
    return {
      luminance: {
        totalCells: 0,
        darkCells: 0,
        midCells: 0,
        lightCells: 0,
        brightCells: 0,
        darkRatio: 0,
        midRatio: 0,
        lightRatio: 0,
        brightRatio: 0,
        unclassifiedCells: 0,
      },
      walls: { topCount: 0, maxCells: null, maxWidth: null, maxHeight: null, maxArea: null, top: [] },
      openings: { count: null, windows: null, doors: null, other: null, sillAligned: null, headAligned: null },
      roofs: { count: null, pitched: null, flat: null, unknown: null },
      massing: {
        spanX: null,
        spanZ: null,
        heightCells: null,
        footprintColumns: null,
        connectedComponents: null,
        gridParts: null,
      },
    };
  }
  const band = (id: string): { cells: number; ratio: number } => {
    const item = facts.luminance.bands.find((b) => b.band === id);
    return { cells: item?.cells ?? 0, ratio: item?.ratio ?? 0 };
  };
  const wallTop = (facts.walls?.top ?? []).map((w) => ({
    material: w.material,
    axis: w.axis,
    cells: w.cells,
    widthCells: w.widthCells,
    heightCells: w.heightCells,
  }));
  const firstWall = facts.walls?.top[0];
  let pitched = 0;
  let flat = 0;
  let unknown = 0;
  for (const r of facts.roofs?.items ?? []) {
    if (r.form === 'pitched') pitched += 1;
    else if (r.form === 'flat') flat += 1;
    else unknown += 1;
  }
  return {
    luminance: {
      totalCells: facts.luminance.totalCells,
      darkCells: band('dark').cells,
      midCells: band('mid').cells,
      lightCells: band('light').cells,
      brightCells: band('bright').cells,
      darkRatio: band('dark').ratio,
      midRatio: band('mid').ratio,
      lightRatio: band('light').ratio,
      brightRatio: band('bright').ratio,
      unclassifiedCells: facts.luminance.unclassifiedCells,
    },
    walls: {
      topCount: wallTop.length,
      maxCells: firstWall?.cells ?? null,
      maxWidth: firstWall?.widthCells ?? null,
      maxHeight: firstWall?.heightCells ?? null,
      maxArea: firstWall === undefined ? null : firstWall.widthCells * firstWall.heightCells,
      top: wallTop,
    },
    openings:
      facts.openings === undefined
        ? { count: null, windows: null, doors: null, other: null, sillAligned: null, headAligned: null }
        : {
            count: facts.openings.count,
            windows: facts.openings.windowCount,
            doors: facts.openings.doorCount,
            other: facts.openings.otherCount,
            sillAligned: facts.openings.windows.sillAligned,
            headAligned: facts.openings.windows.headAligned,
          },
    roofs:
      facts.roofs === undefined
        ? { count: null, pitched: null, flat: null, unknown: null }
        : { count: facts.roofs.items.length, pitched, flat, unknown },
    massing:
      facts.massing === undefined
        ? {
            spanX: null,
            spanZ: null,
            heightCells: null,
            footprintColumns: null,
            connectedComponents: null,
            gridParts: null,
          }
        : {
            spanX: facts.massing.spanX,
            spanZ: facts.massing.spanZ,
            heightCells: facts.massing.heightCells,
            footprintColumns: facts.massing.footprintColumns,
            connectedComponents: facts.massing.connectedComponents,
            gridParts: facts.massing.gridParts,
          },
  };
}

/** 对已解码网格计算客观成品指标（当前仓库 @pg/analysis 口径）。 */
export function measureGridForStudy(
  grid: Grid,
  registry: BlockRegistry,
): Omit<FinalArtifactMetrics, 'sha256' | 'bytes' | 'apiVersion'> {
  const bounds = grid.bounds() ?? { min: [0, 0, 0] as const, max: [0, 0, 0] as const };
  const spanX = bounds.max[0] - bounds.min[0] + 1;
  const spanY = bounds.max[1] - bounds.min[1] + 1;
  const spanZ = bounds.max[2] - bounds.min[2] + 1;
  const blockCounts = new Map<string, number>();
  const stateKeys = new Set<string>();
  let cells = 0;
  for (const cell of grid.cells()) {
    cells += 1;
    const key = cell.state.name;
    blockCounts.set(key, (blockCounts.get(key) ?? 0) + 1);
    stateKeys.add(formatState(cell.state));
  }
  const topBlockNames = [...blockCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 8)
    .map(([name, count]) => ({ name, cells: count }));
  const quality = measureQualityFacts(grid, registry);
  const qualityParts = qualityFromRaw(quality);
  const floating = measureFloating(grid);
  const seams = measureSeams(grid);
  const reach = measureReach(grid, registry);
  const symmetry = measureSymmetry(grid, { glass: (cell) => cell.state.name.includes('glass') });
  const axes = symmetry.axes.map((a) => ({
    axis: a.axis,
    at: a.at,
    ratio: a.cells > 0 ? round(a.matched / a.cells, 4) : null,
  }));
  const ratios = axes.map((a) => a.ratio).filter((v): v is number => v !== null);
  const getAxis = (name: string): number | null => axes.find((a) => a.axis === name)?.ratio ?? null;
  return {
    cells,
    boundsMin: [bounds.min[0], bounds.min[1], bounds.min[2]],
    boundsMax: [bounds.max[0], bounds.max[1], bounds.max[2]],
    spanX,
    spanY,
    spanZ,
    boundingVolume: spanX * spanY * spanZ,
    fillRatio: spanX * spanY * spanZ > 0 ? round(cells / (spanX * spanY * spanZ), 4) : 0,
    partsCount: grid.parts().length,
    callsCount: grid.calls().length,
    uniqueBlockNames: blockCounts.size,
    uniqueBlockStates: stateKeys.size,
    topBlockNames,
    ...qualityParts,
    floating: {
      cells: floating.cells,
      edgeOnly: floating.edgeOnly,
      groups: floating.groups.length,
      maxGroupCells: maxOf(floating.groups.map((g) => g.cells)),
    },
    seams: {
      cells: seams.cells,
      groups: seams.groups.length,
      maxGroupCells: maxOf(seams.groups.map((g) => g.cells)),
    },
    reach: {
      standable: reach.standable,
      reached: reach.reached,
      ratio: reach.standable > 0 ? round(reach.reached / reach.standable, 4) : null,
      maxReachedY: reach.maxReachedY ?? null,
      maxStandableY: reach.maxStandableY ?? null,
    },
    symmetry: {
      axes,
      maxRatio: ratios.length > 0 ? Math.max(...ratios) : null,
      xRatio: getAxis('x'),
      zRatio: getAxis('z'),
    },
  };
}

/** 读 .pgar 并计算指标；附带 sha256 原始字节。 */
export function analyzeArchiveFile(path: string, registry: BlockRegistry): { readonly metrics: FinalArtifactMetrics } {
  const bytes = readFileSync(path);
  const { grid, apiVersion } = readArchive(registry.table, bytes);
  const measured = measureGridForStudy(grid, registry);
  return { metrics: { sha256: sha256Hex(bytes), bytes: bytes.length, apiVersion, ...measured } };
}

export interface ArtifactRecord {
  readonly key: string;
  readonly dataset: string;
  readonly versionLabel: string;
  readonly runLabel: string;
  readonly path: string;
  readonly sourceKind: string;
  readonly metrics: FinalArtifactMetrics | null;
  readonly error: string | null;
  readonly conformance: ConformanceSummary | null;
  readonly scanSidecars: readonly string[];
  readonly scanArchiveAlias: string | null;
}

export interface ConformanceSummary {
  readonly diff: {
    readonly summary: Record<string, unknown> | null;
    readonly archiveSha: string | null;
    readonly actualCells: number | null;
    readonly blockingItems: readonly string[];
  } | null;
  readonly evidence: {
    readonly summary: Record<string, unknown> | null;
    readonly clauseSummary: Record<string, unknown> | null;
    readonly globalBlockers: readonly string[];
  } | null;
  readonly review: {
    readonly verdictStatus: string | null;
    readonly nextActionKind: string | null;
    readonly mustStatusCounts: Record<string, number>;
    readonly objectiveStatusCounts: Record<string, number>;
    readonly visualVerdict: string | null;
    readonly defectsCount: number | null;
  } | null;
  readonly sources: readonly string[];
}

function countStrings(values: readonly unknown[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const v of values) {
    if (typeof v !== 'string') continue;
    out[v] = (out[v] ?? 0) + 1;
  }
  return out;
}

function arrayLengthOf(obj: JsonObj, key: string): number | null {
  const value = obj[key];
  return Array.isArray(value) ? value.length : null;
}

function summarizeSidecars(root: string, dir: string): { conformance: ConformanceSummary | null; sources: string[] } {
  const sources: string[] = [];
  const diffPath = join(dir, 'conformance-diff.json');
  const evidencePath = join(dir, 'conformance-evidence.json');
  const reviewPath = join(dir, 'review.json');
  const reportPath = join(dir, 'conformance-report.json');
  let diff: ConformanceSummary['diff'] = null;
  let evidence: ConformanceSummary['evidence'] = null;
  let review: ConformanceSummary['review'] = null;

  const diffRaw = safeReadJson(diffPath) ?? safeReadJson(reportPath);
  if (diffRaw !== null) {
    const sourcePath = existsSync(diffPath) ? diffPath : reportPath;
    sources.push(relPath(root, sourcePath));
    const summary = objAt(diffRaw, 'summary');
    const actual = objAt(diffRaw, 'actual');
    const archive = objAt(diffRaw, 'archive');
    const blocking: string[] = [];
    for (const item of arrAt(diffRaw, 'items')) {
      const status = strAt(item, 'status');
      const severity = strAt(item, 'severity');
      if (severity === 'hard' && status !== 'pass' && status !== 'extra') {
        blocking.push(`${strAt(item, 'id') ?? '?'}:${status ?? '?'}`);
      }
    }
    diff = {
      summary,
      archiveSha: archive === null ? null : strAt(archive, 'sha256'),
      actualCells: actual === null ? null : numAt(objAt(actual, 'summary'), 'totalCells'),
      blockingItems: blocking.slice(0, 12),
    };
  }
  const evidenceRaw = safeReadJson(evidencePath);
  if (evidenceRaw !== null) {
    sources.push(relPath(root, evidencePath));
    const clause = objAt(evidenceRaw, 'clauseSummary');
    evidence = {
      summary: objAt(evidenceRaw, 'summary'),
      clauseSummary: clause,
      globalBlockers: arrAt(clause, 'globalBlockers')
        .filter((v): v is string => typeof v === 'string')
        .slice(0, 8),
    };
  }
  const reviewRaw = safeReadJson(reviewPath);
  if (isObj(reviewRaw)) {
    sources.push(relPath(root, reviewPath));
    const verdict = objAt(reviewRaw, 'verdict');
    const nextAction = objAt(reviewRaw, 'nextAction');
    const objective = objAt(reviewRaw, 'objective');
    const visual = objAt(reviewRaw, 'visual');
    const musts = arrAt(verdict, 'musts');
    const measurements = arrAt(objective, 'measurements');
    const mustStatusCounts = countStrings(musts.map((m) => strAt(m, 'status')));
    const objectiveStatusCounts = countStrings(measurements.map((m) => strAt(m, 'status')));
    review = {
      verdictStatus: verdict === null ? null : strAt(verdict, 'status'),
      nextActionKind: nextAction === null ? null : strAt(nextAction, 'kind'),
      mustStatusCounts,
      objectiveStatusCounts,
      visualVerdict: visual === null ? null : strAt(visual, 'verdict'),
      defectsCount: arrayLengthOf(reviewRaw, 'defects'),
    };
  }
  if (diff === null && evidence === null && review === null) return { conformance: null, sources };
  return { conformance: { diff, evidence, review, sources }, sources };
}

// ───────────────────────────── CSV / 展平辅助 ─────────────────────────────

type CsvValue = string | number | boolean | null | undefined;
type CsvRow = Record<string, CsvValue>;

function csvCell(value: CsvValue): string {
  if (value === null || value === undefined) return '';
  const text = typeof value === 'string' ? value : String(value);
  if (/[",\r\n]/.test(text)) return `"${text.replaceAll('"', '""')}"`;
  return text;
}

export function toCsv(columns: readonly string[], rows: readonly CsvRow[]): string {
  const lines = [columns.map(csvCell).join(',')];
  for (const row of rows) lines.push(columns.map((col) => csvCell(row[col])).join(','));
  return `${lines.join('\n')}\n`;
}

const METRIC_COLUMNS: readonly string[] = [
  'floatingCells',
  'floatingEdgeOnly',
  'floatingGroups',
  'seamCells',
  'seamGroups',
  'reachStandable',
  'reachReached',
  'reachRatio',
  'maxReachedY',
  'maxStandableY',
  'symmetryMaxRatio',
  'symmetryXRatio',
  'symmetryZRatio',
  'symmetryGlassZRatio',
  'belowGroundCells',
  'roofsCount',
  'roofsPitchedCount',
  'roofsFlatCount',
  'roofsUnknownCount',
  'qualityTotalCells',
  'qualityDarkRatio',
  'qualityMidRatio',
  'qualityLightRatio',
  'qualityBrightRatio',
  'qualityFlatWallMaxCells',
  'qualityFlatWallMaxWidth',
  'qualityFlatWallMaxHeight',
  'qualityOpeningsCount',
  'qualityWindowsCount',
  'qualityDoorsCount',
  'qualityRoofsCount',
  'qualityMassingSpanX',
  'qualityMassingSpanZ',
  'qualityMassingHeightCells',
  'qualityMassingFootprintColumns',
  'qualityMassingConnectedComponents',
  'qualityMeasuresCallsCount',
];

function metricCells(metrics: TrajectoryMetrics | null): CsvRow {
  if (metrics === null) return {};
  const q = metrics.quality;
  return {
    floatingCells: metrics.floatingCells,
    floatingEdgeOnly: metrics.floatingEdgeOnly,
    floatingGroups: metrics.floatingGroups,
    seamCells: metrics.seamCells,
    seamGroups: metrics.seamGroups,
    reachStandable: metrics.reachStandable,
    reachReached: metrics.reachReached,
    reachRatio: metrics.reachRatio,
    maxReachedY: metrics.maxReachedY,
    maxStandableY: metrics.maxStandableY,
    symmetryMaxRatio: metrics.symmetryMaxRatio,
    symmetryXRatio: metrics.symmetryXRatio,
    symmetryZRatio: metrics.symmetryZRatio,
    symmetryGlassZRatio: metrics.symmetryGlassZRatio,
    belowGroundCells: metrics.belowGroundCells,
    roofsCount: metrics.roofsCount,
    roofsPitchedCount: metrics.roofsPitchedCount,
    roofsFlatCount: metrics.roofsFlatCount,
    roofsUnknownCount: metrics.roofsUnknownCount,
    qualityTotalCells: q?.totalCells ?? null,
    qualityDarkRatio: q?.darkRatio ?? null,
    qualityMidRatio: q?.midRatio ?? null,
    qualityLightRatio: q?.lightRatio ?? null,
    qualityBrightRatio: q?.brightRatio ?? null,
    qualityFlatWallMaxCells: q?.flatWallMaxCells ?? null,
    qualityFlatWallMaxWidth: q?.flatWallMaxWidth ?? null,
    qualityFlatWallMaxHeight: q?.flatWallMaxHeight ?? null,
    qualityOpeningsCount: q?.openingsCount ?? null,
    qualityWindowsCount: q?.windowsCount ?? null,
    qualityDoorsCount: q?.doorsCount ?? null,
    qualityRoofsCount: q?.roofsCount ?? null,
    qualityMassingSpanX: q?.massingSpanX ?? null,
    qualityMassingSpanZ: q?.massingSpanZ ?? null,
    qualityMassingHeightCells: q?.massingHeightCells ?? null,
    qualityMassingFootprintColumns: q?.massingFootprintColumns ?? null,
    qualityMassingConnectedComponents: q?.massingConnectedComponents ?? null,
    qualityMeasuresCallsCount: metrics.measuresCallsCount,
  };
}

function runFinalColumns(metrics: FinalArtifactMetrics | null): CsvRow {
  if (metrics === null) return {};
  return {
    finalSha256: metrics.sha256,
    finalBytes: metrics.bytes,
    finalCells: metrics.cells,
    finalSpanX: metrics.spanX,
    finalSpanY: metrics.spanY,
    finalSpanZ: metrics.spanZ,
    finalBoundingVolume: metrics.boundingVolume,
    finalFillRatio: metrics.fillRatio,
    finalParts: metrics.partsCount,
    finalCalls: metrics.callsCount,
    finalBlocks: metrics.uniqueBlockNames,
    finalDarkRatio: metrics.luminance.darkRatio,
    finalMidRatio: metrics.luminance.midRatio,
    finalLightRatio: metrics.luminance.lightRatio,
    finalBrightRatio: metrics.luminance.brightRatio,
    finalFlatWallMaxCells: metrics.walls.maxCells,
    finalFlatWallMaxWidth: metrics.walls.maxWidth,
    finalFlatWallMaxHeight: metrics.walls.maxHeight,
    finalOpenings: metrics.openings.count,
    finalWindows: metrics.openings.windows,
    finalDoors: metrics.openings.doors,
    finalRoofs: metrics.roofs.count,
    finalMassingSpanX: metrics.massing.spanX,
    finalMassingSpanZ: metrics.massing.spanZ,
    finalHeightCells: metrics.massing.heightCells,
    finalFootprintColumns: metrics.massing.footprintColumns,
    finalConnectedComponents: metrics.massing.connectedComponents,
    finalFloatingCells: metrics.floating.cells,
    finalFloatingEdgeOnly: metrics.floating.edgeOnly,
    finalFloatingPer1k: metrics.cells > 0 ? round((metrics.floating.cells / metrics.cells) * 1000, 2) : null,
    finalFloatingGroups: metrics.floating.groups,
    finalSeamsCells: metrics.seams.cells,
    finalReachStandable: metrics.reach.standable,
    finalReachReached: metrics.reach.reached,
    finalReachRatio: metrics.reach.ratio,
    finalSymmetryMax: metrics.symmetry.maxRatio,
    finalSymmetryX: metrics.symmetry.xRatio,
    finalSymmetryZ: metrics.symmetry.zRatio,
  };
}

// ───────────────────────────── 事件目标 / 产物构建 ─────────────────────────────

export interface ArtifactSourceInput {
  readonly key: string;
  readonly dataset: string;
  readonly versionLabel: string;
  readonly runLabel: string;
  readonly path: string;
  readonly sourceKind: string;
  readonly sidecarDir: string | null;
}

interface TrimmedFixtureRecord {
  readonly key: string;
  readonly dataset: string;
  readonly runLabel: string;
  readonly description: string;
  readonly eventsPath: string;
  readonly archivePath: string;
  readonly runId: string | null;
  readonly checkTurns: readonly number[];
  readonly lastCheckTurn: number | null;
  readonly deliveryCodeVersion: number | null;
  readonly turns: number | null;
  readonly requests: number | null;
  readonly costCny: number | null;
  readonly wallMs: number | null;
  readonly promptTokens: number | null;
  readonly completionTokens: number | null;
  readonly images: number | null;
  readonly stopReason: string | null;
  readonly delivered: boolean;
  readonly buildSpecTitle: string | null;
  readonly conformance: ConformanceSummary | null;
  readonly sidecarSources: readonly string[];
}

function parseTrimmedFixture(root: string, dirRel: string, key: string, desc: string): TrimmedFixtureRecord {
  const dir = join(root, dirRel);
  const eventsPath = join(dir, 'events.jsonl');
  const events = existsSync(eventsPath) ? parseJsonlText(safeReadText(eventsPath) ?? '').events : [];
  const checkTurns: number[] = [];
  let deliveryCodeVersion: number | null = null;
  let delivered = false;
  let totals: JsonObj | null = null;
  let stopReason: string | null = null;
  let runId: string | null = null;
  for (const e of events) {
    const type = strAt(e, 'type');
    const body = objAt(e, 'body') ?? {};
    runId ??= strAt(e, 'runId');
    if (type === 'check.result') {
      const t = numAt(e, 'turn');
      if (t !== null) checkTurns.push(t);
    } else if (type === 'delivery' || type === 'model.delivery') {
      delivered = true;
      deliveryCodeVersion = numAt(body, 'codeVersion');
    } else if (type === 'run.end') {
      totals = objAt(body, 'totals');
      stopReason = strAt(body, 'stopReason');
    }
  }
  const buildSpec = safeReadJson(join(dir, 'build-spec.json'));
  const sides = summarizeSidecars(root, dir);
  return {
    key,
    dataset: 'fixture-summary',
    runLabel: basename(dir),
    description: desc,
    eventsPath: relPath(root, eventsPath),
    archivePath: relPath(root, join(dir, 'building.pgar')),
    runId,
    checkTurns,
    lastCheckTurn: checkTurns.length > 0 ? Math.max(...checkTurns) : null,
    deliveryCodeVersion,
    turns: totals === null ? null : numAt(totals, 'turns'),
    requests: totals === null ? null : numAt(totals, 'requests'),
    costCny: totals === null ? null : numAt(totals, 'costCny'),
    wallMs: totals === null ? null : numAt(totals, 'wallMs'),
    promptTokens: totals === null ? null : numAt(totals, 'promptTokens'),
    completionTokens: totals === null ? null : numAt(totals, 'completionTokens'),
    images: totals === null ? null : numAt(totals, 'images'),
    stopReason,
    delivered,
    buildSpecTitle: buildSpec === null ? null : strAt(buildSpec, 'title'),
    conformance: sides.conformance,
    sidecarSources: sides.sources,
  };
}

export interface LegacyV02Record {
  readonly key: string;
  readonly label: string;
  readonly version: string;
  readonly description: string;
  readonly summary: LegacyRunSummary;
}

export interface CliOptions {
  readonly root: string;
  readonly outDir: string;
  readonly filters: readonly string[];
  readonly skipArchives: boolean;
  readonly qualityTrajectory: boolean;
  readonly noCache: boolean;
}

export function parseCliArgs(argv: readonly string[], cwd: string): CliOptions {
  let outDir = '.work/research';
  const filters: string[] = [];
  let skipArchives = false;
  let qualityTrajectory = false;
  let noCache = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--out') {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new Error(`--out 缺少目录参数；用法：${USAGE}`);
      outDir = value;
      i += 1;
    } else if (arg === '--filter') {
      const value = argv[i + 1];
      if (value === undefined || value === '') throw new Error(`--filter 缺少子串；用法：${USAGE}`);
      filters.push(value);
      i += 1;
    } else if (arg === '--skip-archives') skipArchives = true;
    else if (arg === '--quality-trajectory') qualityTrajectory = true;
    else if (arg === '--no-cache') noCache = true;
    else if (arg === '--help' || arg === '-h') throw new Error(USAGE);
    else if (arg?.startsWith('--')) throw new Error(`未知参数 ${arg}；用法：${USAGE}`);
  }
  return {
    root: resolve(cwd),
    outDir: resolve(cwd, outDir),
    filters,
    skipArchives,
    qualityTrajectory,
    noCache,
  };
}

function filterSource(source: RunSource, filters: readonly string[]): boolean {
  if (filters.length === 0) return true;
  const hay = `${source.key} ${source.runLabel} ${source.versionLabel} ${source.description} ${relPath('.', source.eventsPath)}`;
  return filters.some((f) => hay.includes(f));
}

function artifactFromRun(run: ParsedRun, root: string, filterPass: boolean): ArtifactSourceInput | null {
  if (!filterPass || !run.meta.archiveExists || run.meta.archivePath === null) return null;
  return {
    key: run.meta.key,
    dataset: run.meta.dataset,
    versionLabel: run.meta.versionLabel,
    runLabel: run.meta.runLabel,
    path: join(root, run.meta.archivePath),
    sourceKind: run.meta.sourceKind,
    sidecarDir: null,
  };
}

interface FinalValidationEntry {
  readonly runKey: string;
  readonly delivered: boolean;
  readonly deliveryArchiveShaMatchesLastCheck: boolean | null;
  readonly lastCheckCodeVersion: number | null;
  readonly deliveryCodeVersion: number | null;
  readonly lastCheckCellsMatchesFinal: boolean | null;
  readonly lastCheckFloating: number | null;
  readonly recomputedFloating: number | null;
  readonly floatingDiff: number | null;
  readonly lastCheckSeams: number | null;
  readonly recomputedSeams: number | null;
  readonly seamsDiff: number | null;
  readonly lastCheckReachRatio: number | null;
  readonly recomputedReachRatio: number | null;
  readonly lastCheckSymmetryMax: number | null;
  readonly recomputedSymmetryMax: number | null;
  readonly lastCheckCells: number | null;
}

function buildValidation(run: ParsedRun, metrics: FinalArtifactMetrics | null): FinalValidationEntry {
  const checks = run.checks;
  const lastOk = [...checks].reverse().find((c) => c.status === 'ok');
  const lastMetric = [...checks].reverse().find((c) => c.metrics !== null);
  const delivered = run.meta.delivered;
  const lastCheckSha = lastOk?.archiveSha ?? null;
  const deliverySha = run.meta.deliveryArchive?.sha256 ?? null;
  return {
    runKey: run.meta.key,
    delivered,
    deliveryArchiveShaMatchesLastCheck:
      delivered && deliverySha !== null && lastCheckSha !== null ? deliverySha === lastCheckSha : null,
    lastCheckCodeVersion: lastOk?.codeVersion ?? null,
    deliveryCodeVersion: run.meta.deliveryCodeVersion,
    lastCheckCellsMatchesFinal:
      metrics !== null && lastOk?.cells !== null && lastOk?.cells !== undefined ? lastOk.cells === metrics.cells : null,
    lastCheckFloating: lastMetric?.metrics?.floatingCells ?? null,
    recomputedFloating: metrics?.floating.cells ?? null,
    floatingDiff:
      lastMetric?.metrics?.floatingCells !== null &&
      lastMetric?.metrics?.floatingCells !== undefined &&
      metrics !== null
        ? metrics.floating.cells - lastMetric.metrics.floatingCells
        : null,
    lastCheckSeams: lastMetric?.metrics?.seamCells ?? null,
    recomputedSeams: metrics?.seams.cells ?? null,
    seamsDiff:
      lastMetric?.metrics?.seamCells !== null && lastMetric?.metrics?.seamCells !== undefined && metrics !== null
        ? metrics.seams.cells - lastMetric.metrics.seamCells
        : null,
    lastCheckReachRatio: lastMetric?.metrics?.reachRatio ?? null,
    recomputedReachRatio: metrics?.reach.ratio ?? null,
    lastCheckSymmetryMax: lastMetric?.metrics?.symmetryMaxRatio ?? null,
    recomputedSymmetryMax: metrics?.symmetry.maxRatio ?? null,
    lastCheckCells: lastOk?.cells ?? null,
  };
}

// ───────────────────────────── 研究分析辅助 ─────────────────────────────

export interface PhaseBin {
  readonly label: string;
  readonly lo: number;
  readonly hi: number;
}

export const PHASE_BINS: readonly PhaseBin[] = [
  { label: '0-10%', lo: 0, hi: 0.1 },
  { label: '10-25%', lo: 0.1, hi: 0.25 },
  { label: '25-50%', lo: 0.25, hi: 0.5 },
  { label: '50-75%', lo: 0.5, hi: 0.75 },
  { label: '75-90%', lo: 0.75, hi: 0.9 },
  { label: '90-100%', lo: 0.9, hi: 1.000001 },
];

export function relativeTurn(turn: number, totalTurns: number): number {
  if (totalTurns <= 1) return 0;
  return Math.min(1, Math.max(0, (turn - 1) / (totalTurns - 1)));
}

export function phaseBinIndex(rel: number): number {
  for (let i = 0; i < PHASE_BINS.length; i += 1) {
    const b = PHASE_BINS[i];
    if (b !== undefined && rel >= b.lo && rel < b.hi) return i;
  }
  return PHASE_BINS.length - 1;
}

export function toolGroupOf(name: string): string {
  if (name === 'write_code' || name === 'edit_code') return 'edit/write';
  if (name === 'check_code') return 'check_code';
  if (name === 'view_building') return 'view';
  if (name === 'probe') return 'probe';
  if (
    name === 'plan' ||
    name === 'read_code' ||
    name === 'read_design' ||
    name === 'read_massing' ||
    name === 'reference' ||
    name === 'write_design'
  ) {
    return 'plan/read/ref/design';
  }
  if (name === 'submit') return 'submit';
  return 'other';
}

function checksWithState(checks: readonly CheckRecord[]): CheckRecord[] {
  return checks
    .filter((c) => c.turn !== null && (c.metrics !== null || c.cells !== null))
    .sort((a, b) => (a.turn ?? 0) - (b.turn ?? 0) || (a.seq ?? 0) - (b.seq ?? 0));
}

export interface RunLateStats {
  readonly lateTurns: number;
  readonly lateCodeVersions: number;
  readonly lateChecks: number;
  readonly lateExplicitChecks: number;
  readonly lateAutoChecks: number;
  readonly lateTurnsWithCode: number;
  readonly lateTurnsWithCheck: number;
  readonly lateTurnsWithRender: number;
  readonly lateOverheadTurns: number;
  readonly lateNonOk: number;
  readonly lateResults: number;
  readonly lateErrorTurns: number;
  readonly lateToolMix: Readonly<Record<string, number>>;
  readonly lateViews: number;
  readonly lateProbes: number;
  readonly lateCostCny: number | null;
  readonly latePromptTokens: number;
  readonly lateCompletionTokens: number;
  readonly lateCostSharePct: number | null;
  readonly latePromptSharePct: number | null;
  readonly lateCompletionSharePct: number | null;
  readonly lateCheckSharePct: number | null;
  readonly lateCodeSharePct: number | null;
  readonly lateTurnSharePct: number;
  readonly deltaCells: number | null;
  readonly deltaCellsPctOfMax: number | null;
  readonly deltaFloating: number | null;
  readonly deltaSeams: number | null;
  readonly deltaReachRatio: number | null;
  readonly deltaSymmetry: number | null;
}

export function computeLateStats(run: ParsedRun, threshold = 0.75): RunLateStats {
  const totalTurns = run.turns.length;
  const lateTurnsList = run.turns.filter((t) => relativeTurn(t.turn, totalTurns) >= threshold);
  let lateCodeVersions = 0;
  let lateChecks = 0;
  let lateExplicitChecks = 0;
  let lateAutoChecks = 0;
  let lateTurnsWithCode = 0;
  let lateTurnsWithCheck = 0;
  let lateTurnsWithRender = 0;
  let lateOverheadTurns = 0;
  let lateNonOk = 0;
  let lateResults = 0;
  let lateErrorTurns = 0;
  let lateViews = 0;
  let lateProbes = 0;
  let lateCost = 0;
  let lateCostCount = 0;
  let latePrompt = 0;
  let lateCompletion = 0;
  const lateToolMix: Record<string, number> = {};
  for (const t of lateTurnsList) {
    lateCodeVersions += t.codeVersionCount;
    lateChecks += t.checkCount;
    lateExplicitChecks += t.checkTriggers.filter((x) => x === 'explicit').length;
    lateAutoChecks += t.checkTriggers.filter((x) => x === 'auto').length;
    if (t.codeVersionCount > 0) lateTurnsWithCode += 1;
    if (t.checkCount > 0) lateTurnsWithCheck += 1;
    if (t.renderCount > 0) lateTurnsWithRender += 1;
    if (t.codeVersionCount === 0 && t.checkCount === 0 && t.renderCount === 0 && t.submitCount === 0) {
      lateOverheadTurns += 1;
    }
    lateNonOk += t.nonOkCount;
    lateResults += t.toolStatuses.length;
    if (t.nonOkCount > 0 || t.checkFailCount > 0) lateErrorTurns += 1;
    for (const name of t.toolNames) {
      const g = toolGroupOf(name);
      lateToolMix[g] = (lateToolMix[g] ?? 0) + 1;
      if (name === 'view_building') lateViews += 1;
      if (name === 'probe') lateProbes += 1;
    }
    if (t.costCny !== null) {
      lateCost += t.costCny;
      lateCostCount += 1;
    }
    latePrompt += t.promptTokens ?? 0;
    lateCompletion += t.completionTokens ?? 0;
  }
  const totalCost = run.meta.totals.costCny;
  const pct = (part: number, whole: number | null): number | null =>
    whole !== null && whole > 0 ? round((part / whole) * 100, 2) : null;
  const lateTurnSharePct = totalTurns > 0 ? round((lateTurnsList.length / totalTurns) * 100, 2) : 0;
  const lateCodeSharePct = pct(lateCodeVersions, run.meta.codeVersionEvents);
  const lateCheckSharePct = pct(lateChecks, run.meta.checksTotal);
  const lateCostSharePct = lateCostCount > 0 ? pct(lateCost, totalCost) : null;
  const latePromptSharePct = pct(latePrompt, run.meta.totals.promptTokens);
  const lateCompletionSharePct = pct(lateCompletion, run.meta.totals.completionTokens);
  const checks = checksWithState(run.checks);
  const lastEnd = checks[checks.length - 1];
  const lastBefore = [...checks].reverse().find((c) => relativeTurn(c.turn ?? 0, totalTurns) < threshold);
  const base = lastBefore ?? null;
  const cellsMax = maxOf(run.checks.map((c) => c.cells));
  const endCells = lastEnd?.cells;
  const baseCells = base?.cells;
  const deltaCells = typeof endCells === 'number' && typeof baseCells === 'number' ? endCells - baseCells : null;
  const metricDelta = (pick: (c: CheckRecord) => number | null | undefined): number | null => {
    if (lastEnd === undefined || base === null) return null;
    const a = pick(lastEnd);
    const b = pick(base);
    return typeof a === 'number' && typeof b === 'number' ? round(a - b, 4) : null;
  };
  return {
    lateTurns: lateTurnsList.length,
    lateCodeVersions,
    lateChecks,
    lateExplicitChecks,
    lateAutoChecks,
    lateTurnsWithCode,
    lateTurnsWithCheck,
    lateTurnsWithRender,
    lateOverheadTurns,
    lateNonOk,
    lateResults,
    lateErrorTurns,
    lateToolMix,
    lateViews,
    lateProbes,
    lateCostCny: lateCostCount > 0 ? round(lateCost, 6) : null,
    latePromptTokens: latePrompt,
    lateCompletionTokens: lateCompletion,
    lateCostSharePct,
    latePromptSharePct,
    lateCompletionSharePct,
    lateCheckSharePct,
    lateCodeSharePct,
    lateTurnSharePct,
    deltaCells,
    deltaCellsPctOfMax:
      deltaCells !== null && cellsMax !== null && cellsMax > 0 ? round((deltaCells / cellsMax) * 100, 2) : null,
    deltaFloating: metricDelta((c) => c.metrics?.floatingCells),
    deltaSeams: metricDelta((c) => c.metrics?.seamCells),
    deltaReachRatio: metricDelta((c) => c.metrics?.reachRatio),
    deltaSymmetry: metricDelta((c) => c.metrics?.symmetryMaxRatio),
  };
}

export type RunFeatures = Record<string, string | number | null>;

export function buildRunFeatures(
  run: ParsedRun,
  metrics: FinalArtifactMetrics | null,
  late: RunLateStats,
  judgeScore: number | null,
): RunFeatures {
  const totalTurns = run.meta.totals.turns;
  const meta = run.meta;
  const milestones = meta.milestones;
  const fraction = (turn: number | null): number | null =>
    turn !== null && totalTurns > 1 ? round((turn - 1) / (totalTurns - 1), 4) : null;
  return {
    key: meta.key,
    version: meta.versionLabel,
    runLabel: meta.runLabel,
    turns: totalTurns,
    costCny: meta.totals.costCny,
    costPerTurn: meta.costPerTurn,
    wallMsPerTurn: meta.wallMsPerTurn,
    cacheHitRate: meta.cacheHitRate,
    promptTokensPerTurn: totalTurns > 0 ? round(meta.totals.promptTokens / totalTurns, 1) : null,
    completionTokensPerTurn: totalTurns > 0 ? round(meta.totals.completionTokens / totalTurns, 1) : null,
    checksTotal: meta.checksTotal,
    checksOk: meta.checksOk,
    checksFailed: meta.checksFailed,
    checksPerTurn: meta.checksPerTurn,
    checksPerCodeVersion: meta.checksPerCodeVersion,
    explicitCheckShare: meta.checksTotal > 0 ? round(meta.checksExplicit / meta.checksTotal, 4) : null,
    autoCheckShare: meta.checksTotal > 0 ? round(meta.checksAuto / meta.checksTotal, 4) : null,
    nonOkRate: meta.toolResultsTotal > 0 ? round(meta.nonOkToolResults / meta.toolResultsTotal, 4) : null,
    nonOkToolResults: meta.nonOkToolResults,
    errorTurns: meta.errorTurns,
    errorTurnRate: totalTurns > 0 ? round(meta.errorTurns / totalTurns, 4) : null,
    maxConsecutiveErrorTurns: meta.maxConsecutiveErrorTurns,
    overheadTurns: meta.overheadTurns,
    overheadShare: totalTurns > 0 ? round(meta.overheadTurns / totalTurns, 4) : null,
    codeVersions: meta.codeVersionEvents,
    codeVersionsPerTurn: totalTurns > 0 ? round(meta.codeVersionEvents / totalTurns, 4) : null,
    viewCalls: meta.viewCalls,
    viewCallsPer100Turns: totalTurns > 0 ? round((meta.viewCalls / totalTurns) * 100, 2) : null,
    probeCalls: meta.probeCalls,
    planCalls: meta.planCalls,
    readCalls: meta.readCalls,
    referenceCalls: meta.referenceCalls,
    designCalls: meta.designCalls,
    editCalls: meta.editCalls,
    writeCalls: meta.writeCalls,
    planReadRefShare:
      meta.toolCallsTotal > 0
        ? round((meta.planCalls + meta.readCalls + meta.referenceCalls) / meta.toolCallsTotal, 4)
        : null,
    firstOkCheckTurn: milestones['firstOkCheckTurn'] ?? null,
    firstOkCheckFraction: fraction(milestones['firstOkCheckTurn'] ?? null),
    firstCodeFraction: fraction(milestones['firstCodeTurn'] ?? null),
    firstRenderTurn: milestones['firstRenderTurn'] ?? null,
    first50CellsFraction: fraction(milestones['first50CellsTurn'] ?? null),
    first90CellsFraction: fraction(milestones['first90CellsTurn'] ?? null),
    lastAnyImproveFraction: fraction(milestones['lastAnyImproveTurn'] ?? null),
    lastImproveFloatingFraction: fraction(milestones['lastImproveFloatingTurn'] ?? null),
    lastImproveReachFraction: fraction(milestones['lastImproveReachTurn'] ?? null),
    late25CostSharePct: late.lateCostSharePct,
    late25CheckSharePct: late.lateCheckSharePct,
    late25CodeSharePct: late.lateCodeSharePct,
    late25ErrorTurnSharePct: late.lateTurns > 0 ? round((late.lateErrorTurns / late.lateTurns) * 100, 2) : null,
    late25OverheadTurnSharePct: late.lateTurns > 0 ? round((late.lateOverheadTurns / late.lateTurns) * 100, 2) : null,
    judgeScore,
    // outcomes
    cells: metrics?.cells ?? null,
    parts: metrics?.partsCount ?? null,
    floatingCells: metrics?.floating.cells ?? null,
    floatingPer1k: metrics === null ? null : round((metrics.floating.cells / metrics.cells) * 1000, 2),
    seamsCells: metrics?.seams.cells ?? null,
    reachRatio: metrics?.reach.ratio ?? null,
    symmetryMax: metrics?.symmetry.maxRatio ?? null,
    flatWallMaxCells: metrics?.walls.maxCells ?? null,
    openingsCount: metrics?.openings.count ?? null,
    connectedComponents: metrics?.massing.connectedComponents ?? null,
    heightCells: metrics?.massing.heightCells ?? null,
    massingSpanX: metrics?.massing.spanX ?? null,
    massingSpanZ: metrics?.massing.spanZ ?? null,
    luminanceDarkRatio: metrics?.luminance.darkRatio ?? null,
    luminanceLightRatio: metrics?.luminance.lightRatio ?? null,
    luminanceBrightRatio: metrics?.luminance.brightRatio ?? null,
  };
}

export interface PhaseRow extends Record<string, CsvValue> {
  readonly bin: string;
  readonly turns: number;
  readonly toolCalls: number;
  readonly errorTurnRatePct: number | null;
  readonly nonOkResultRatePct: number | null;
  readonly codeChangeTurnRatePct: number | null;
  readonly checkTurnRatePct: number | null;
  readonly renderTurnRatePct: number | null;
  readonly overheadTurnRatePct: number | null;
  readonly explicitChecks: number;
  readonly autoChecks: number;
  readonly codeVersionSharePct: number | null;
  readonly checkSharePct: number | null;
  readonly renderSharePct: number | null;
  readonly costShareMedianPct: number | null;
  readonly promptShareMedianPct: number | null;
  readonly completionShareMedianPct: number | null;
  readonly avgCostPerTurn: number | null;
  readonly avgPromptTokensPerTurn: number | null;
  readonly avgCompletionTokensPerTurn: number | null;
  readonly medianLlmMs: number | null;
  readonly poolToolMixPct: string;
  readonly runsWithState: number;
  readonly runsWithNewCheck: number;
  readonly medianCellsAtEnd: number | null;
  readonly medianFloatingAtEnd: number | null;
  readonly medianReachRatioAtEnd: number | null;
  readonly medianSymmetryMaxAtEnd: number | null;
  readonly medianDeltaCells: number | null;
  readonly medianDeltaCellsPctOfMax: number | null;
  readonly medianDeltaFloating: number | null;
  readonly medianDeltaSeams: number | null;
  readonly medianDeltaReachRatio: number | null;
  readonly medianDeltaSymmetry: number | null;
  readonly runsCellsUp: number;
  readonly runsFloatingDown: number;
  readonly runsReachUp: number;
  readonly runsSymmetryUp: number;
}

/** 按相对轮次进度分箱：行为 pooled 比例 + 每 run 成本/质量增量中位数（探索性）。 */
export function computePhaseRows(deliveredRuns: readonly ParsedRun[]): PhaseRow[] {
  const out: PhaseRow[] = [];
  const totalCodeVersionsAll = deliveredRuns.reduce((n, r) => n + r.meta.codeVersionEvents, 0);
  const totalChecksAll = deliveredRuns.reduce((n, r) => n + r.meta.checksTotal, 0);
  const totalRendersAll = deliveredRuns.reduce((n, r) => n + r.meta.renderEvents, 0);
  for (let binIdx = 0; binIdx < PHASE_BINS.length; binIdx += 1) {
    const bin = PHASE_BINS[binIdx];
    if (bin === undefined) continue;
    let turns = 0;
    let toolCalls = 0;
    let results = 0;
    let nonOk = 0;
    let errorTurns = 0;
    let codeTurns = 0;
    let checkTurns = 0;
    let renderTurns = 0;
    let overheadTurns = 0;
    let explicitChecks = 0;
    let autoChecks = 0;
    let codeVersions = 0;
    let checks = 0;
    let renders = 0;
    let costSum = 0;
    let costCount = 0;
    let promptSum = 0;
    let completionSum = 0;
    let promptCount = 0;
    let completionCount = 0;
    const toolMix: Record<string, number> = {};
    const llmMs: number[] = [];
    const costShares: number[] = [];
    const promptShares: number[] = [];
    const completionShares: number[] = [];

    const latestCells: number[] = [];
    const latestFloating: number[] = [];
    const latestReach: number[] = [];
    const latestSymmetry: number[] = [];
    const deltaCells: number[] = [];
    const deltaCellsPct: number[] = [];
    const deltaFloating: number[] = [];
    const deltaSeams: number[] = [];
    const deltaReach: number[] = [];
    const deltaSymmetry: number[] = [];
    let runsWithState = 0;
    let runsWithNewCheck = 0;
    let runsCellsUp = 0;
    let runsFloatingDown = 0;
    let runsReachUp = 0;
    let runsSymmetryUp = 0;

    for (const run of deliveredRuns) {
      const totalTurns = run.turns.length;
      if (totalTurns === 0) continue;
      let runBinCost = 0;
      let runBinCostCount = 0;
      let runBinPrompt = 0;
      let runBinPromptCount = 0;
      let runBinCompletion = 0;
      let runBinCompletionCount = 0;
      for (const t of run.turns) {
        if (phaseBinIndex(relativeTurn(t.turn, totalTurns)) !== binIdx) continue;
        turns += 1;
        toolCalls += t.toolCallCount;
        results += t.toolStatuses.length;
        nonOk += t.nonOkCount;
        if (t.nonOkCount > 0 || t.checkFailCount > 0) errorTurns += 1;
        if (t.codeVersionCount > 0) codeTurns += 1;
        if (t.checkCount > 0) checkTurns += 1;
        if (t.renderCount > 0) renderTurns += 1;
        if (t.codeVersionCount === 0 && t.checkCount === 0 && t.renderCount === 0 && t.submitCount === 0) {
          overheadTurns += 1;
        }
        explicitChecks += t.checkTriggers.filter((x) => x === 'explicit').length;
        autoChecks += t.checkTriggers.filter((x) => x === 'auto').length;
        codeVersions += t.codeVersionCount;
        checks += t.checkCount;
        renders += t.renderCount;
        for (const name of t.toolNames) {
          const g = toolGroupOf(name);
          toolMix[g] = (toolMix[g] ?? 0) + 1;
        }
        if (t.costCny !== null) {
          costSum += t.costCny;
          costCount += 1;
          runBinCost += t.costCny;
          runBinCostCount += 1;
        }
        if (t.promptTokens !== null) {
          promptSum += t.promptTokens;
          promptCount += 1;
          runBinPrompt += t.promptTokens;
          runBinPromptCount += 1;
        }
        if (t.completionTokens !== null) {
          completionSum += t.completionTokens;
          completionCount += 1;
          runBinCompletion += t.completionTokens;
          runBinCompletionCount += 1;
        }
        if (t.llmMs !== null) llmMs.push(t.llmMs);
      }
      const totalCost = run.meta.totals.costCny;
      if (runBinCostCount > 0 && totalCost !== null && totalCost > 0) costShares.push((runBinCost / totalCost) * 100);
      if (runBinPromptCount > 0 && run.meta.totals.promptTokens > 0) {
        promptShares.push((runBinPrompt / run.meta.totals.promptTokens) * 100);
      }
      if (runBinCompletionCount > 0 && run.meta.totals.completionTokens > 0) {
        completionShares.push((runBinCompletion / run.meta.totals.completionTokens) * 100);
      }

      const checksState = checksWithState(run.checks);
      const checkAtRel = (c: CheckRecord): number => relativeTurn(c.turn ?? 1, totalTurns);
      const end = [...checksState].reverse().find((c) => checkAtRel(c) < bin.hi);
      const base = [...checksState].reverse().find((c) => checkAtRel(c) < bin.lo);
      if (end !== undefined) {
        runsWithState += 1;
        if (end.cells !== null) latestCells.push(end.cells);
        if (end.metrics?.floatingCells !== null && end.metrics?.floatingCells !== undefined) {
          latestFloating.push(end.metrics.floatingCells);
        }
        if (end.metrics?.reachRatio !== null && end.metrics?.reachRatio !== undefined) {
          latestReach.push(end.metrics.reachRatio);
        }
        if (end.metrics?.symmetryMaxRatio !== null && end.metrics?.symmetryMaxRatio !== undefined) {
          latestSymmetry.push(end.metrics.symmetryMaxRatio);
        }
        if (checksState.some((c) => checkAtRel(c) >= bin.lo && checkAtRel(c) < bin.hi)) runsWithNewCheck += 1;
        if (base !== undefined && end.turn !== base.turn) {
          if (end.cells !== null && base.cells !== null) {
            const d = end.cells - base.cells;
            deltaCells.push(d);
            const maxCells = maxOf(run.checks.map((c) => c.cells));
            if (maxCells !== null && maxCells > 0) deltaCellsPct.push((d / maxCells) * 100);
            if (d > 0) runsCellsUp += 1;
          }
          const fEnd = end.metrics?.floatingCells ?? null;
          const fBase = base.metrics?.floatingCells ?? null;
          if (fEnd !== null && fBase !== null) {
            deltaFloating.push(fEnd - fBase);
            if (fEnd < fBase) runsFloatingDown += 1;
          }
          const sEnd = end.metrics?.seamCells ?? null;
          const sBase = base.metrics?.seamCells ?? null;
          if (sEnd !== null && sBase !== null) deltaSeams.push(sEnd - sBase);
          const rEnd = end.metrics?.reachRatio ?? null;
          const rBase = base.metrics?.reachRatio ?? null;
          if (rEnd !== null && rBase !== null) {
            deltaReach.push(rEnd - rBase);
            if (rEnd > rBase) runsReachUp += 1;
          }
          const yEnd = end.metrics?.symmetryMaxRatio ?? null;
          const yBase = base.metrics?.symmetryMaxRatio ?? null;
          if (yEnd !== null && yBase !== null) {
            deltaSymmetry.push(yEnd - yBase);
            if (yEnd > yBase) runsSymmetryUp += 1;
          }
        }
      }
    }
    const pct = (part: number, whole: number): number | null => (whole > 0 ? round((part / whole) * 100, 2) : null);
    const mixTotal = Object.values(toolMix).reduce((a, b) => a + b, 0);
    const mixText =
      mixTotal === 0
        ? ''
        : Object.entries(toolMix)
            .sort((a, b) => b[1] - a[1])
            .map(([k, v]) => `${k}:${((v / mixTotal) * 100).toFixed(1)}%`)
            .join(' ');
    out.push({
      bin: bin.label,
      turns,
      toolCalls,
      errorTurnRatePct: pct(errorTurns, turns),
      nonOkResultRatePct: pct(nonOk, results),
      codeChangeTurnRatePct: pct(codeTurns, turns),
      checkTurnRatePct: pct(checkTurns, turns),
      renderTurnRatePct: pct(renderTurns, turns),
      overheadTurnRatePct: pct(overheadTurns, turns),
      explicitChecks,
      autoChecks,
      codeVersionSharePct: pct(codeVersions, totalCodeVersionsAll),
      checkSharePct: pct(checks, totalChecksAll),
      renderSharePct: pct(renders, totalRendersAll),
      costShareMedianPct: quantile(costShares, 0.5) === null ? null : round(quantile(costShares, 0.5) ?? 0, 2),
      promptShareMedianPct: quantile(promptShares, 0.5) === null ? null : round(quantile(promptShares, 0.5) ?? 0, 2),
      completionShareMedianPct:
        quantile(completionShares, 0.5) === null ? null : round(quantile(completionShares, 0.5) ?? 0, 2),
      avgCostPerTurn: costCount > 0 ? round(costSum / costCount, 5) : null,
      avgPromptTokensPerTurn: promptCount > 0 ? round(promptSum / promptCount, 1) : null,
      avgCompletionTokensPerTurn: completionCount > 0 ? round(completionSum / completionCount, 1) : null,
      medianLlmMs: median(llmMs) === null ? null : round(median(llmMs) ?? 0, 1),
      poolToolMixPct: mixText,
      runsWithState,
      runsWithNewCheck,
      medianCellsAtEnd: median(latestCells),
      medianFloatingAtEnd: median(latestFloating),
      medianReachRatioAtEnd: median(latestReach) === null ? null : round(median(latestReach) ?? 0, 4),
      medianSymmetryMaxAtEnd: median(latestSymmetry) === null ? null : round(median(latestSymmetry) ?? 0, 4),
      medianDeltaCells: median(deltaCells),
      medianDeltaCellsPctOfMax: median(deltaCellsPct) === null ? null : round(median(deltaCellsPct) ?? 0, 2),
      medianDeltaFloating: median(deltaFloating),
      medianDeltaSeams: median(deltaSeams),
      medianDeltaReachRatio: median(deltaReach) === null ? null : round(median(deltaReach) ?? 0, 4),
      medianDeltaSymmetry: median(deltaSymmetry) === null ? null : round(median(deltaSymmetry) ?? 0, 4),
      runsCellsUp,
      runsFloatingDown,
      runsReachUp,
      runsSymmetryUp,
    });
  }
  return out;
}

export interface TrajectoryCurveRow extends Record<string, CsvValue> {
  readonly progress: number;
  readonly nRuns: number;
  readonly cellsMedian: number | null;
  readonly cellsP25: number | null;
  readonly cellsP75: number | null;
  readonly cellsPctOfMaxMedian: number | null;
  readonly floatingMedian: number | null;
  readonly floatingP25: number | null;
  readonly floatingP75: number | null;
  readonly floatingPer1kMedian: number | null;
  readonly seamsMedian: number | null;
  readonly reachRatioMedian: number | null;
  readonly reachRatioP25: number | null;
  readonly reachRatioP75: number | null;
  readonly symmetryMaxMedian: number | null;
  readonly symmetryMaxP25: number | null;
  readonly symmetryMaxP75: number | null;
  readonly overlapsCrossMedian: number | null;
}

/** 逐 check 轨迹按 check 序号归一化（0→1）的横断面分位数。 */
export function computeTrajectoryCurve(runs: readonly ParsedRun[]): TrajectoryCurveRow[] {
  const fractions = [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1];
  const rows: TrajectoryCurveRow[] = [];
  for (const f of fractions) {
    const cells: number[] = [];
    const cellsPct: number[] = [];
    const floating: number[] = [];
    const floatingPer1k: number[] = [];
    const seams: number[] = [];
    const reach: number[] = [];
    const symmetry: number[] = [];
    const overlaps: number[] = [];
    for (const run of runs) {
      const seqChecks = run.checks.filter(
        (c) => c.turn !== null && (c.metrics !== null || c.cells !== null) && c.status === 'ok',
      );
      if (seqChecks.length < 2) continue;
      const idx = Math.min(seqChecks.length - 1, Math.max(0, Math.round(f * (seqChecks.length - 1))));
      const check = seqChecks[idx];
      if (check === undefined) continue;
      const maxCells = maxOf(seqChecks.map((c) => c.cells));
      if (check.cells !== null) {
        cells.push(check.cells);
        if (maxCells !== null && maxCells > 0) cellsPct.push((check.cells / maxCells) * 100);
      }
      const fl = check.metrics?.floatingCells ?? null;
      if (fl !== null) {
        floating.push(fl);
        if (check.cells !== null && check.cells > 0) floatingPer1k.push((fl / check.cells) * 1000);
      }
      const sm = check.metrics?.seamCells ?? null;
      if (sm !== null) seams.push(sm);
      const rr = check.metrics?.reachRatio ?? null;
      if (rr !== null) reach.push(rr);
      const sy = check.metrics?.symmetryMaxRatio ?? null;
      if (sy !== null) symmetry.push(sy);
      const oc = check.overlapsCross;
      if (oc !== null) overlaps.push(oc);
    }
    const dCells = describe(cells);
    const dReach = describe(reach);
    const dSym = describe(symmetry);
    rows.push({
      progress: f,
      nRuns: cells.length > 0 ? cells.length : Math.max(reach.length, symmetry.length, floating.length),
      cellsMedian: dCells.median,
      cellsP25: dCells.p25,
      cellsP75: dCells.p75,
      cellsPctOfMaxMedian: median(cellsPct) === null ? null : round(median(cellsPct) ?? 0, 2),
      floatingMedian: median(floating),
      floatingP25: quantile(floating, 0.25),
      floatingP75: quantile(floating, 0.75),
      floatingPer1kMedian: median(floatingPer1k) === null ? null : round(median(floatingPer1k) ?? 0, 2),
      seamsMedian: median(seams),
      reachRatioMedian: dReach.median === null ? null : round(dReach.median, 4),
      reachRatioP25: dReach.p25 === null ? null : round(dReach.p25, 4),
      reachRatioP75: dReach.p75 === null ? null : round(dReach.p75, 4),
      symmetryMaxMedian: dSym.median === null ? null : round(dSym.median, 4),
      symmetryMaxP25: dSym.p25 === null ? null : round(dSym.p25, 4),
      symmetryMaxP75: dSym.p75 === null ? null : round(dSym.p75, 4),
      overlapsCrossMedian: median(overlaps),
    });
  }
  return rows;
}

function flattenTrajectoryMetricsCsv(metrics: TrajectoryMetrics | null): CsvRow {
  const base = metricCells(metrics);
  if (metrics !== null) {
    base['symmetryXAxis'] = metrics.symmetryAxes.find((a) => a.axis === 'x')?.ratio ?? null;
    base['symmetryZAxis'] = metrics.symmetryAxes.find((a) => a.axis === 'z')?.ratio ?? null;
  }
  return base;
}

// ───────────────────────────── 清点辅助 ─────────────────────────────

const SKIP_DIR_NAMES = new Set(['node_modules', 'blobs', '.git', 'versions']);

function walkFilesWithName(dir: string, fileName: string, out: string[] = []): string[] {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIR_NAMES.has(entry.name)) continue;
      walkFilesWithName(p, fileName, out);
    } else if (entry.isFile() && entry.name === fileName) {
      out.push(p);
    }
  }
  return out;
}

function countFilesByExt(dir: string, ext: string): number {
  let count = 0;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) count += countFilesByExt(p, ext);
    else if (entry.isFile() && entry.name.endsWith(ext)) count += 1;
  }
  return count;
}

function summarizeEventDir(root: string, dirRel: string): Record<string, unknown> {
  const dir = join(root, dirRel);
  const files = walkFilesWithName(dir, 'events.jsonl');
  const ends: Record<string, number> = {};
  let delivered = 0;
  let badLines = 0;
  for (const f of files) {
    const parsed = parseJsonlText(safeReadText(f) ?? '');
    badLines += parsed.badLines;
    const end = parsed.events.find((e) => strAt(e, 'type') === 'run.end');
    const stop = end === undefined ? 'NO_RUN_END' : (strAt(objAt(end, 'body'), 'stopReason') ?? 'null');
    ends[stop] = (ends[stop] ?? 0) + 1;
    if (parsed.events.some((e) => strAt(e, 'type') === 'delivery')) delivered += 1;
  }
  return { dir: dirRel, eventsFiles: files.length, delivered, ends, badLines };
}

function inventoryRecovery(root: string): Record<string, unknown> {
  const base = join(root, '.work/recovery');
  const files = walkFilesWithName(base, 'events.jsonl');
  let liveFrames = 0;
  let v04Events = 0;
  let v04Live = 0;
  let v04Script = 0;
  let v04Other = 0;
  let v02Events = 0;
  let otherEvents = 0;
  for (const f of files) {
    const norm = f.replaceAll('\\', '/');
    if (norm.includes('/live/')) {
      liveFrames += 1;
      continue;
    }
    const text = safeReadText(f);
    if (text === null) continue;
    const firstLine = text.split(/\r?\n/, 1)[0] ?? '';
    let first: unknown;
    try {
      first = JSON.parse(firstLine);
    } catch {
      first = null;
    }
    const type = strAt(first, 'type');
    if (type === 'run.start') {
      v04Events += 1;
      const mode = strAt(objAt(first, 'body'), 'mode');
      if (mode === 'live') v04Live += 1;
      else if (mode === 'script') v04Script += 1;
      else v04Other += 1;
    } else if (type === 'run_started') v02Events += 1;
    else otherEvents += 1;
  }
  const pgars = walkFilesWithName(base, 'building.pgar');
  let pgarBytes = 0;
  for (const p of pgars) {
    try {
      pgarBytes += readFileSync(p).length;
    } catch {
      // ignore
    }
  }
  const v02Files = files.filter((f) => !f.replaceAll('\\', '/').includes('/live/'));
  return {
    eventsFilesTotal: files.length,
    liveFrameEventsFiles: liveFrames,
    nonLiveEventsFiles: v02Files.length,
    v04EventsFiles: v04Events,
    v04LiveFiles: v04Live,
    v04ScriptFiles: v04Script,
    v04OtherFiles: v04Other,
    v02EventsFiles: v02Events,
    otherEventsFiles: otherEvents,
    buildingPgarFiles: pgars.length,
    buildingPgarBytes: pgarBytes,
    note: 'v0.4 bridge 的 agent-run/agent-runs 含重复副本；主分析按 runId 去重。v0.2 live 仅 A/A+ 两 run 进入主表。',
  };
}

function inventorySessions(root: string): Record<string, unknown> {
  const base = join(root, '.work/sessions');
  const sessionFiles = walkFilesWithName(base, 'session.json');
  const gatesFiles = walkFilesWithName(base, 'gates.json');
  const failureFiles = walkFilesWithName(base, 'failure.json');
  const sessions: Record<string, unknown>[] = [];
  for (const f of sessionFiles) {
    const raw = safeReadJson(f);
    const failure = objAt(raw, 'failure');
    sessions.push({
      dir: relPath(root, dirname(f)),
      stage: strAt(raw, 'stage'),
      failureCode: failure === null ? null : strAt(failure, 'code'),
      failureStage: failure === null ? null : strAt(failure, 'stage'),
    });
  }
  for (const f of failureFiles) {
    if (sessionFiles.includes(join(dirname(f), 'session.json'))) continue;
    const raw = safeReadJson(f);
    sessions.push({
      dir: relPath(root, dirname(f)),
      stage: strAt(raw, 'stage'),
      failureCode: strAt(raw, 'code'),
      failureStage: strAt(raw, 'stage'),
    });
  }
  return {
    dir: '.work/sessions',
    sessionJsonCount: sessionFiles.length,
    gatesJsonCount: gatesFiles.length,
    failureJsonCount: failureFiles.length,
    sessions,
    note: '这些是设计/确认阶段会话目录，没有 agent 循环 build run 事件或 building.pgar；gates.json 是门槛配置不是结果。',
  };
}

function inventoryLiveAudit(root: string): Record<string, unknown> {
  const dir = join(root, '.work/live-audit');
  const files = listFiles(dir).filter((f) => f.endsWith('.jsonl'));
  const records: Record<string, unknown>[] = [];
  let totalCost = 0;
  let totalPrompt = 0;
  let totalCompletion = 0;
  let totalRecords = 0;
  const labels = new Set<string>();
  for (const f of files) {
    const parsed = parseJsonlText(safeReadText(join(dir, f)) ?? '');
    let cost = 0;
    let prompt = 0;
    let completion = 0;
    const fileLabels = new Set<string>();
    for (const r of parsed.events) {
      const usage = objAt(r, 'usage');
      cost += numAt(r, 'costCny') ?? 0;
      prompt += numAt(usage, 'prompt_tokens') ?? 0;
      completion += numAt(usage, 'completion_tokens') ?? 0;
      const label = strAt(r, 'label');
      if (label !== null) {
        labels.add(label);
        fileLabels.add(label);
      }
    }
    totalCost += cost;
    totalPrompt += prompt;
    totalCompletion += completion;
    totalRecords += parsed.events.length;
    records.push({
      file: relPath(root, join(dir, f)),
      records: parsed.events.length,
      promptTokens: prompt,
      completionTokens: completion,
      costCny: round(cost, 6),
      labels: [...fileLabels],
    });
  }
  return {
    dir: '.work/live-audit',
    files: files.length,
    records: totalRecords,
    labels: [...labels],
    promptTokens: totalPrompt,
    completionTokens: totalCompletion,
    costCny: round(totalCost, 6),
    filesDetail: records,
    note: 'LLM attempt 审计日志，无 runId/turn 对齐字段，不能并入逐轮轨迹。',
  };
}

function inventoryMisc(root: string): Record<string, unknown> {
  const benchFiles = listFiles(join(root, '.work/bench')).filter((f) => f.endsWith('.json'));
  const imageDirs = ['.work/modeling-demo', '.work/massing', '.work/massing-model', '.work/massing-roof'];
  const images = Object.fromEntries(imageDirs.map((d) => [d, countFilesByExt(join(root, d), '.png')]));
  const presence = (base: string, files: readonly string[]): string[] =>
    files.map((f) => `${f}:${existsSync(join(root, base, f)) ? 'yes' : 'no'}`);
  const fixtures = {
    conformanceRun9: presence('tools/fixtures/conformance-run9', [
      'building.pgar',
      'build-spec.json',
      'conformance-report.json',
      'expected-objects.json',
    ]),
    conformanceRun9V2: presence('tools/fixtures/conformance-run9-v2', [
      'building.pgar',
      'build-spec.json',
      'conformance-report.json',
      'defect-ledger.json',
    ]),
    liveRun20261022: presence('tools/fixtures/live-run-20261022', [
      'events.jsonl',
      'building.pgar',
      'build-spec.json',
      'review.json',
      'conformance-diff.json',
      'conformance-evidence.json',
    ]),
    liveRunEc0ae9: presence('tools/fixtures/live-run-ec0ae9', [
      'events.jsonl',
      'building.pgar',
      'build-spec.json',
      'review.json',
      'conformance-diff.json',
      'conformance-evidence.json',
    ]),
    designConformanceRun9: ['events.jsonl', 'delivery/building.pgar', 'session/build-spec.json'].map(
      (f) =>
        `${f}:${
          existsSync(join(root, 'tools/fixtures/design-conformance-run9/20261020-112925-build-task-c9736e', f)) ||
          existsSync(join(root, 'tools/fixtures/design-conformance-run9', f))
            ? 'yes'
            : 'no'
        }`,
    ),
  };
  return {
    bench: {
      dir: '.work/bench',
      jsonFiles: benchFiles.length,
      files: benchFiles,
      note: '微基准数据，不是 agent run。',
    },
    images: { dirs: images, note: '仅 PNG 截图/产物，无事件流或存档。' },
    fixtures,
  };
}

function inventoryBakeoffAux(root: string): Record<string, unknown> {
  const dirs = [
    '.work/cathedral-bakeoff/outputs',
    '.work/cathedral-bakeoff/outputs-gateway-timeouts',
    '.work/cathedral-bakeoff/outputs-invalid-symlink-node_modules',
    '.work/cathedral-bakeoff/runs-invalid-symlink-node_modules',
    '.work/cathedral-bakeoff/runs-parallel-invalid-symlink-node_modules',
    '.work/cathedral-bakeoff/runs-parallel-gateway-timeouts',
    '.work/cathedral-bakeoff/smoke',
    '.work/cathedral-bakeoff/smoke2',
    '.work/cathedral-bakeoff/smoke3',
  ];
  const summaries = dirs.map((d) => summarizeEventDir(root, d));
  // outputs 副本 vs runs-parallel 同 runId 的 events 逐字节比较。
  const parallelByRunId = new Map<string, string>();
  for (const p of walkFilesWithName(join(root, '.work/cathedral-bakeoff/runs-parallel'), 'events.jsonl')) {
    const parsed = parseJsonlText(safeReadText(p) ?? '');
    const runId = parsed.events[0] === undefined ? null : strAt(parsed.events[0], 'runId');
    if (runId !== null) parallelByRunId.set(runId, p);
  }
  let duplicatePairs = 0;
  let duplicateSame = 0;
  for (const p of walkFilesWithName(join(root, '.work/cathedral-bakeoff/outputs'), 'events.jsonl')) {
    const parsed = parseJsonlText(safeReadText(p) ?? '');
    const runId = parsed.events[0] === undefined ? null : strAt(parsed.events[0], 'runId');
    if (runId === null) continue;
    const match = parallelByRunId.get(runId);
    if (match === undefined) continue;
    duplicatePairs += 1;
    try {
      if (Buffer.compare(readFileSync(p), readFileSync(match)) === 0) duplicateSame += 1;
    } catch {
      // ignore
    }
  }
  return {
    dirSummaries: summaries,
    outputsVsRunsParallel: { pairs: duplicatePairs, identicalEvents: duplicateSame },
    note: 'outputs 是 runs-parallel 的整理副本（events 逐字节相同），不作为独立样本重复计数；invalid-symlink/gateway-timeouts/smoke 是环境配置或冒烟失败，不计入模型行为统计。',
  };
}

// ───────────────────────────── 主流程 ─────────────────────────────

const STUDY_VERSION = 'agent-loop-study-v1';

interface QualityTrajectoryRow extends CsvRow {
  readonly runKey: string;
  readonly runLabel: string;
  readonly turn: number | null;
  readonly seq: number | null;
  readonly trigger: string;
  readonly codeVersion: number | null;
  readonly cells: number | null;
  readonly qualitySource: string;
}

function qualityColumns(): string[] {
  return [
    'qualityTotalCells',
    'qualityDarkRatio',
    'qualityMidRatio',
    'qualityLightRatio',
    'qualityBrightRatio',
    'qualityFlatWallMaxCells',
    'qualityFlatWallMaxWidth',
    'qualityFlatWallMaxHeight',
    'qualityOpeningsCount',
    'qualityWindowsCount',
    'qualityDoorsCount',
    'qualityRoofsCount',
    'qualityMassingSpanX',
    'qualityMassingSpanZ',
    'qualityMassingHeightCells',
    'qualityMassingFootprintColumns',
    'qualityMassingConnectedComponents',
  ];
}

export function runStudy(opts: CliOptions): Record<string, unknown> {
  const root = opts.root;
  mkdirSync(opts.outDir, { recursive: true });
  const cacheDir = join(opts.outDir, 'cache');
  mkdirSync(cacheDir, { recursive: true });

  const bakeoffSourcesAll = discoverBakeoffSources(root);
  const bakeoffSources = bakeoffSourcesAll.filter((s) => filterSource(s, opts.filters));
  const recoveryDiscovery = discoverRecoveryV04Sources(root);
  const recoveryLive = recoveryDiscovery.live.filter((s) => filterSource(s, opts.filters));
  const fixtureSource = discoverFixtureRunSource(root);
  const fixtureFull = filterSource(fixtureSource, opts.filters) ? [fixtureSource] : [];
  const v02Sources = discoverV02LiveSources(root).filter((s) => filterSource(s, opts.filters));
  const v04Sources = [...bakeoffSources, ...recoveryLive, ...fixtureFull];

  const warnings: string[] = [];
  const parsedRuns: ParsedRun[] = [];
  for (const source of v04Sources) {
    try {
      const parsed = parseV04Run(source, root);
      if (parsed === null) warnings.push(`解析失败（无 run.start 或空）：${source.key}`);
      else parsedRuns.push(parsed);
    } catch (error) {
      warnings.push(`解析异常 ${source.key}：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const legacyV02Runs: LegacyV02Record[] = [];
  for (const source of v02Sources) {
    try {
      const parsed = parseV02Run(source, root);
      if (parsed === null) warnings.push(`v0.2 解析失败：${source.key}`);
      else
        legacyV02Runs.push({
          key: source.key,
          label: source.runLabel,
          version: source.versionLabel,
          description: source.description,
          summary: parsed,
        });
    } catch (error) {
      warnings.push(`v0.2 解析异常 ${source.key}：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const fixtureFilter = (key: string, path: string, desc: string): boolean =>
    opts.filters.length === 0 || opts.filters.some((f) => `${key} ${path} ${desc}`.includes(f));
  const trimmedFixtures: TrimmedFixtureRecord[] = [
    parseTrimmedFixture(
      root,
      'tools/fixtures/live-run-20261022',
      'fixture/live-run-20261022',
      'tea-house 第一次真实诊断构建（trimmed check.result/delivery/run.end；27 turns；v8 交付）',
    ),
    parseTrimmedFixture(
      root,
      'tools/fixtures/live-run-ec0ae9',
      'fixture/live-run-ec0ae9',
      'tea-house 第三次真实诊断构建（trimmed；78 turns；v13 交付）',
    ),
  ].filter((r) => fixtureFilter(r.key, r.eventsPath, r.description));

  const artifactInputs: ArtifactSourceInput[] = [];
  for (const run of parsedRuns) {
    const input = artifactFromRun(run, root, true);
    if (input !== null) {
      artifactInputs.push({
        ...input,
        sidecarDir: dirname(input.path),
      });
    }
  }
  for (const fixture of trimmedFixtures) {
    const path = join(root, fixture.archivePath);
    artifactInputs.push({
      key: fixture.key,
      dataset: fixture.dataset,
      versionLabel: 'fixture',
      runLabel: fixture.runLabel,
      path,
      sourceKind: 'fixture-summary',
      sidecarDir: dirname(path),
    });
  }
  const fixedFixtures: readonly { key: string; dirRel: string; desc: string }[] = [
    { key: 'fixture/conformance-run9', dirRel: 'tools/fixtures/conformance-run9', desc: 'v1 历史证据' },
    { key: 'fixture/conformance-run9-v2', dirRel: 'tools/fixtures/conformance-run9-v2', desc: 'v2 修复后证据' },
  ];
  for (const fx of fixedFixtures) {
    const archivePath = join(root, fx.dirRel, 'building.pgar');
    if (!fixtureFilter(fx.key, archivePath, fx.desc)) continue;
    artifactInputs.push({
      key: fx.key,
      dataset: 'fixture-fixed',
      versionLabel: 'run9',
      runLabel: fx.key,
      path: archivePath,
      sourceKind: 'fixture-fixed',
      sidecarDir: join(root, fx.dirRel),
    });
  }

  // 最终存档指标（按 sha256 缓存）。
  const finalCachePath = join(cacheDir, 'final-metrics-cache.json');
  const finalCache: Record<string, FinalArtifactMetrics> = {};
  if (!opts.noCache && existsSync(finalCachePath)) {
    const raw = safeReadJson(finalCachePath);
    const entries = objAt(raw, 'entries');
    if (raw !== null && strAt(raw, 'version') === STUDY_VERSION && entries !== null) {
      for (const [sha, value] of Object.entries(entries)) {
        if (isObj(value)) finalCache[sha] = value as unknown as FinalArtifactMetrics;
      }
    }
  }
  let finalCacheDirty = false;
  const registry = loadRegistry();
  const artifactsRaw: ArtifactRecord[] = [];
  for (const input of artifactInputs) {
    const sides =
      input.sidecarDir === null ? { conformance: null, sources: [] } : summarizeSidecars(root, input.sidecarDir);
    let metrics: FinalArtifactMetrics | null = null;
    let error: string | null = null;
    if (opts.skipArchives) {
      error = 'skipped-by-flag';
    } else if (!existsSync(input.path)) {
      error = 'archive-missing';
    } else {
      try {
        const bytes = readFileSync(input.path);
        const sha = sha256Hex(bytes);
        const cached = finalCache[sha];
        if (cached !== undefined) {
          metrics = cached;
        } else {
          const { grid, apiVersion } = readArchive(registry.table, bytes);
          const measured = measureGridForStudy(grid, registry);
          metrics = { sha256: sha, bytes: bytes.length, apiVersion, ...measured };
          finalCache[sha] = metrics;
          finalCacheDirty = true;
        }
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }
    }
    artifactsRaw.push({
      key: input.key,
      dataset: input.dataset,
      versionLabel: input.versionLabel,
      runLabel: input.runLabel,
      path: relPath(root, input.path),
      sourceKind: input.sourceKind,
      metrics,
      error,
      conformance: sides.conformance,
      scanSidecars: sides.sources,
      scanArchiveAlias: null,
    });
  }
  // 同存档 sha 的 conformance 证据别名（优先 v2 报告；design-conformance-run9 与 conformance-run9 同一存档）。
  const conformanceBySha = new Map<string, ArtifactRecord>();
  const priority = (a: ArtifactRecord): number => {
    if (a.key === 'fixture/conformance-run9-v2' && a.conformance !== null) return 0;
    if (a.key.includes('live-run') && a.conformance !== null) return 1;
    if (a.key === 'fixture/conformance-run9' && a.conformance !== null) return 2;
    return a.conformance === null ? 99 : 3;
  };
  for (const a of artifactsRaw) {
    if (a.conformance === null || a.metrics === null) continue;
    const prev = conformanceBySha.get(a.metrics.sha256);
    if (prev === undefined || priority(a) < priority(prev)) conformanceBySha.set(a.metrics.sha256, a);
  }
  const artifacts: ArtifactRecord[] = artifactsRaw.map((a) => {
    if (a.conformance !== null || a.metrics === null) return a;
    const alias = conformanceBySha.get(a.metrics.sha256);
    if (alias === undefined) return a;
    return { ...a, conformance: alias.conformance, scanArchiveAlias: alias.key };
  });
  if (finalCacheDirty) {
    writeFileSync(finalCachePath, `${JSON.stringify({ version: STUDY_VERSION, entries: finalCache }, null, 2)}\n`);
  }
  const artifactByKey = new Map(artifacts.map((a) => [a.key, a]));
  const artifactMetricsForRun = (run: ParsedRun): FinalArtifactMetrics | null => {
    const a = artifactByKey.get(run.meta.key);
    return a?.metrics ?? null;
  };
  const validations = parsedRuns.map((run) => buildValidation(run, artifactMetricsForRun(run)));

  const bakeoffAll = parsedRuns.filter((r) => r.meta.dataset === 'bakeoff-v04');
  const bakeoffDelivered = bakeoffAll.filter((r) => r.meta.delivered);
  const recoveryV04Runs = parsedRuns.filter((r) => r.meta.dataset === 'recovery-v04-live');
  const fixtureFullRuns = parsedRuns.filter((r) => r.meta.dataset === 'fixture-v04-full');

  const judgeScoreFor = (meta: RunMeta): number | null => {
    const runPart = meta.runLabel.split('/').pop() ?? '';
    const versionScores = JUDGE_SCORES[meta.versionLabel];
    if (versionScores === undefined) return null;
    return versionScores[runPart] ?? null;
  };

  // 每 run 晚期行为 + 特征表。
  const lateByRun = new Map<string, RunLateStats>();
  const featuresByRun = new Map<string, RunFeatures>();
  for (const run of bakeoffDelivered) {
    const late = computeLateStats(run);
    lateByRun.set(run.meta.key, late);
    featuresByRun.set(run.meta.key, buildRunFeatures(run, artifactMetricsForRun(run), late, judgeScoreFor(run.meta)));
  }
  const allFeatures: RunFeatures[] = bakeoffDelivered
    .map((r) => featuresByRun.get(r.meta.key))
    .filter((f): f is RunFeatures => f !== undefined);

  // 输出数据表。
  const runSummaryColumns = [
    'key',
    'dataset',
    'sourceKind',
    'versionLabel',
    'runLabel',
    'runId',
    'description',
    'mode',
    'seed',
    'model',
    'promptVariant',
    'gitCommit',
    'factsFormat',
    'worldApi',
    'promptSha',
    'toolsSha',
    'taskSha',
    'taskBytes',
    'startedAt',
    'endedAt',
    'outcome',
    'stopReason',
    'failureClass',
    'delivered',
    'hasRunEnd',
    'turns',
    'requests',
    'attempts',
    'costCny',
    'promptTokens',
    'completionTokens',
    'hitRate',
    'wallMs',
    'checksTotal',
    'checksOk',
    'checksFailed',
    'checksExplicit',
    'checksAuto',
    'codeVersionEvents',
    'toolCallsTotal',
    'toolResultsTotal',
    'nonOkToolResults',
    'nonOkRate',
    'errorTurns',
    'errorTurnRate',
    'maxConsecutiveErrorTurns',
    'overheadTurns',
    'overheadShare',
    'noCodeChangeTurns',
    'viewCalls',
    'probeCalls',
    'planCalls',
    'readCalls',
    'referenceCalls',
    'designCalls',
    'editCalls',
    'writeCalls',
    'checksPerTurn',
    'checksPerCodeVersion',
    'costPerTurn',
    'wallMsPerTurn',
    'cacheHitRate',
    'firstCodeTurn',
    'firstOkCheckTurn',
    'firstRenderTurn',
    'first50CellsTurn',
    'first90CellsTurn',
    'peakCellsTurn',
    'lastCodeTurn',
    'lastCheckTurn',
    'lastImproveFloatingTurn',
    'lastAnyImproveTurn',
    'submitAcceptedTurn',
    'lastCheckCells',
    'lastCheckFloating',
    'lastCheckSeam',
    'lastCheckReachRatio',
    'lastCheckSymmetryMax',
    'judgeScore',
    'finalFloatingCells',
    'finalReachRatio',
    'finalSymmetryMax',
    'finalCells',
    'finalParts',
    'finalOpenings',
    'finalFlatWallMaxCells',
    'finalHeightCells',
    'finalSha256',
  ];
  const runSummaryRows: CsvRow[] = parsedRuns.map((run) => {
    const m = run.meta;
    const a = artifactByKey.get(m.key);
    const final = a?.metrics ?? null;
    return {
      key: m.key,
      dataset: m.dataset,
      sourceKind: m.sourceKind,
      versionLabel: m.versionLabel,
      runLabel: m.runLabel,
      runId: m.runId,
      description: m.description,
      mode: m.mode,
      seed: m.seed,
      model: m.model,
      promptVariant: m.promptVariant,
      gitCommit: m.gitCommit,
      factsFormat: m.factsFormat,
      worldApi: m.worldApi,
      promptSha: m.promptSha,
      toolsSha: m.toolsSha,
      taskSha: m.taskSha,
      taskBytes: m.taskBytes,
      startedAt: m.startedAt,
      endedAt: m.endedAt,
      outcome: m.outcome,
      stopReason: m.stopReason,
      failureClass: m.failureClass,
      delivered: m.delivered,
      hasRunEnd: m.hasRunEnd,
      turns: m.totals.turns,
      requests: m.totals.requests,
      attempts: m.totals.attempts,
      costCny: m.totals.costCny,
      promptTokens: m.totals.promptTokens,
      completionTokens: m.totals.completionTokens,
      hitRate: m.cacheHitRate,
      wallMs: m.totals.wallMs,
      checksTotal: m.checksTotal,
      checksOk: m.checksOk,
      checksFailed: m.checksFailed,
      checksExplicit: m.checksExplicit,
      checksAuto: m.checksAuto,
      codeVersionEvents: m.codeVersionEvents,
      toolCallsTotal: m.toolCallsTotal,
      toolResultsTotal: m.toolResultsTotal,
      nonOkToolResults: m.nonOkToolResults,
      nonOkRate: m.toolResultsTotal > 0 ? round(m.nonOkToolResults / m.toolResultsTotal, 4) : null,
      errorTurns: m.errorTurns,
      errorTurnRate: m.totals.turns > 0 ? round(m.errorTurns / m.totals.turns, 4) : null,
      maxConsecutiveErrorTurns: m.maxConsecutiveErrorTurns,
      overheadTurns: m.overheadTurns,
      overheadShare: m.totals.turns > 0 ? round(m.overheadTurns / m.totals.turns, 4) : null,
      noCodeChangeTurns: m.noCodeChangeTurns,
      viewCalls: m.viewCalls,
      probeCalls: m.probeCalls,
      planCalls: m.planCalls,
      readCalls: m.readCalls,
      referenceCalls: m.referenceCalls,
      designCalls: m.designCalls,
      editCalls: m.editCalls,
      writeCalls: m.writeCalls,
      checksPerTurn: m.checksPerTurn,
      checksPerCodeVersion: m.checksPerCodeVersion,
      costPerTurn: m.costPerTurn,
      wallMsPerTurn: m.wallMsPerTurn,
      cacheHitRate: m.cacheHitRate,
      firstCodeTurn: m.milestones['firstCodeTurn'] ?? null,
      firstOkCheckTurn: m.milestones['firstOkCheckTurn'] ?? null,
      firstRenderTurn: m.milestones['firstRenderTurn'] ?? null,
      first50CellsTurn: m.milestones['first50CellsTurn'] ?? null,
      first90CellsTurn: m.milestones['first90CellsTurn'] ?? null,
      peakCellsTurn: m.milestones['peakCellsTurn'] ?? null,
      lastCodeTurn: m.milestones['lastCodeTurn'] ?? null,
      lastCheckTurn: m.milestones['lastCheckTurn'] ?? null,
      lastImproveFloatingTurn: m.milestones['lastImproveFloatingTurn'] ?? null,
      lastAnyImproveTurn: m.milestones['lastAnyImproveTurn'] ?? null,
      submitAcceptedTurn: m.milestones['submitAcceptedTurn'] ?? null,
      lastCheckCells: m.finalMetricsFromLastCheck?.cells ?? null,
      lastCheckFloating: m.finalMetricsFromLastCheck?.floatingCells ?? null,
      lastCheckSeam: m.finalMetricsFromLastCheck?.seamCells ?? null,
      lastCheckReachRatio: m.finalMetricsFromLastCheck?.reachRatio ?? null,
      lastCheckSymmetryMax: m.finalMetricsFromLastCheck?.symmetryMaxRatio ?? null,
      judgeScore: judgeScoreFor(m),
      finalFloatingCells: final?.floating.cells ?? null,
      finalReachRatio: final?.reach.ratio ?? null,
      finalSymmetryMax: final?.symmetry.maxRatio ?? null,
      finalCells: final?.cells ?? null,
      finalParts: final?.partsCount ?? null,
      finalOpenings: final?.openings.count ?? null,
      finalFlatWallMaxCells: final?.walls.maxCells ?? null,
      finalHeightCells: final?.massing.heightCells ?? null,
      finalSha256: final?.sha256 ?? null,
    };
  });

  const turnColumns = [
    'runKey',
    'dataset',
    'versionLabel',
    'runLabel',
    'runId',
    'turn',
    'relProgress',
    'elapsedMs',
    'spentCny',
    'llmMs',
    'firstTokenMs',
    'requestBytes',
    'requestMessages',
    'requestImages',
    'attempts',
    'attemptFailureClasses',
    'llmOutcome',
    'finishReason',
    'promptTokens',
    'completionTokens',
    'cacheHitTokens',
    'cacheMissTokens',
    'reasoningTokens',
    'costCny',
    'toolCallCount',
    'toolNames',
    'toolStatuses',
    'nonOkCount',
    'toolWallMs',
    'codeVersionCount',
    'codeVersion',
    'codeVia',
    'codeLines',
    'codeBytes',
    'checkCount',
    'checkOkCount',
    'checkFailCount',
    'checkTriggers',
    'checkStatuses',
    'renderCount',
    'renderViews',
    'renderImageCount',
    'renderWallMs',
    'submitCount',
    'submitAccepted',
    'factsDraftVersion',
    'factsLastCheckVersion',
    'factsLastViewVersion',
    'factsPlanPhase',
    'factsPlanDone',
    'factsPlanTotal',
    'factsMustVerified',
    'factsMustFailed',
    'factsConflicts',
    'factsWindowRemaining',
    'submitReady',
    'checkedCells',
    'checkedCalls',
    'overlapsSame',
    'overlapsCross',
    'errorCluster',
    'checkErrorCategory',
    ...METRIC_COLUMNS,
  ];
  const turnRows: CsvRow[] = [];
  for (const run of parsedRuns) {
    const totalTurns = run.turns.length;
    for (const t of run.turns) {
      turnRows.push({
        runKey: run.meta.key,
        dataset: run.meta.dataset,
        versionLabel: run.meta.versionLabel,
        runLabel: run.meta.runLabel,
        runId: run.meta.runId,
        turn: t.turn,
        relProgress: totalTurns > 1 ? round((t.turn - 1) / (totalTurns - 1), 4) : 0,
        elapsedMs: t.elapsedMs,
        spentCny: t.spentCny,
        llmMs: t.llmMs,
        firstTokenMs: t.firstTokenMs,
        requestBytes: t.requestBytes,
        requestMessages: t.requestMessages,
        requestImages: t.requestImages,
        attempts: t.attempts,
        attemptFailureClasses: t.attemptFailureClasses.join(';'),
        llmOutcome: t.llmOutcome,
        finishReason: t.finishReason,
        promptTokens: t.promptTokens,
        completionTokens: t.completionTokens,
        cacheHitTokens: t.cacheHitTokens,
        cacheMissTokens: t.cacheMissTokens,
        reasoningTokens: t.reasoningTokens,
        costCny: t.costCny,
        toolCallCount: t.toolCallCount,
        toolNames: t.toolNames.join(';'),
        toolStatuses: t.toolStatuses.join(';'),
        nonOkCount: t.nonOkCount,
        toolWallMs: t.toolWallMs,
        codeVersionCount: t.codeVersionCount,
        codeVersion: t.codeVersion,
        codeVia: t.codeVia,
        codeLines: t.codeLines,
        codeBytes: t.codeBytes,
        checkCount: t.checkCount,
        checkOkCount: t.checkOkCount,
        checkFailCount: t.checkFailCount,
        checkTriggers: t.checkTriggers.join(';'),
        checkStatuses: t.checkStatuses.join(';'),
        renderCount: t.renderCount,
        renderViews: t.renderViews.join(';'),
        renderImageCount: t.renderImageCount,
        renderWallMs: t.renderWallMs,
        submitCount: t.submitCount,
        submitAccepted: t.submitAccepted,
        factsDraftVersion: t.facts?.draftVersion ?? null,
        factsLastCheckVersion: t.facts?.lastCheckVersion ?? null,
        factsLastViewVersion: t.facts?.lastViewVersion ?? null,
        factsPlanPhase: t.facts?.planPhase ?? null,
        factsPlanDone: t.facts?.planDone ?? null,
        factsPlanTotal: t.facts?.planTotal ?? null,
        factsMustVerified: t.facts?.mustVerified ?? null,
        factsMustFailed: t.facts?.mustFailed ?? null,
        factsConflicts: t.facts?.conflicts ?? null,
        factsWindowRemaining: t.facts?.windowRemaining ?? null,
        submitReady: t.facts?.submitReady ?? null,
        checkedCells: t.checkedCells,
        checkedCalls: t.checkedCalls,
        overlapsSame: t.overlapsSame,
        overlapsCross: t.overlapsCross,
        errorCluster: t.errorCluster,
        checkErrorCategory: t.checkErrorCategory,
        ...metricCells(t.metrics),
      });
    }
  }

  const checkColumns = [
    'runKey',
    'dataset',
    'versionLabel',
    'runLabel',
    'turn',
    'seq',
    'trigger',
    'status',
    'precheckKind',
    'runKind',
    'codeVersion',
    'cells',
    'boundsMinX',
    'boundsMaxX',
    'boundsMinY',
    'boundsMaxY',
    'boundsMinZ',
    'boundsMaxZ',
    'spanX',
    'spanY',
    'spanZ',
    'calls',
    'overlapsSame',
    'overlapsCross',
    'consoleCount',
    'wallMs',
    'archiveSha',
    'archiveBytes',
    'metricsAttached',
    'errorMessage',
    'diagnostics',
    ...METRIC_COLUMNS,
  ];
  const checkRows: CsvRow[] = [];
  for (const run of parsedRuns) {
    for (const c of run.checks) {
      const b = c.bounds;
      checkRows.push({
        runKey: run.meta.key,
        dataset: run.meta.dataset,
        versionLabel: run.meta.versionLabel,
        runLabel: run.meta.runLabel,
        turn: c.turn,
        seq: c.seq,
        trigger: c.trigger,
        status: c.status,
        precheckKind: c.precheckKind,
        runKind: c.runKind,
        codeVersion: c.codeVersion,
        cells: c.cells,
        boundsMinX: b?.[0] ?? null,
        boundsMaxX: b?.[3] ?? null,
        boundsMinY: b?.[1] ?? null,
        boundsMaxY: b?.[4] ?? null,
        boundsMinZ: b?.[2] ?? null,
        boundsMaxZ: b?.[5] ?? null,
        spanX: c.spanX,
        spanY: c.spanY,
        spanZ: c.spanZ,
        calls: c.calls,
        overlapsSame: c.overlapsSame,
        overlapsCross: c.overlapsCross,
        consoleCount: c.consoleCount,
        wallMs: c.wallMs,
        archiveSha: c.archiveSha,
        archiveBytes: c.archiveBytes,
        metricsAttached: c.metricsAttached,
        errorMessage: c.errorMessage,
        diagnostics: c.diagnostics.join(' | '),
        ...metricCells(c.metrics),
      });
    }
  }

  const finalColumns = [
    'key',
    'dataset',
    'versionLabel',
    'runLabel',
    'sourceKind',
    'path',
    'error',
    'conformanceAlias',
    'conformanceDiffSummary',
    'conformanceEvidenceSummary',
    'reviewVerdict',
    'reviewNextAction',
    'finalSha256',
    'finalBytes',
    'finalCells',
    'finalSpanX',
    'finalSpanY',
    'finalSpanZ',
    'finalBoundingVolume',
    'finalFillRatio',
    'finalParts',
    'finalCalls',
    'finalBlocks',
    'finalDarkRatio',
    'finalMidRatio',
    'finalLightRatio',
    'finalBrightRatio',
    'finalFlatWallMaxCells',
    'finalFlatWallMaxWidth',
    'finalFlatWallMaxHeight',
    'finalOpenings',
    'finalWindows',
    'finalDoors',
    'finalRoofs',
    'finalMassingSpanX',
    'finalMassingSpanZ',
    'finalHeightCells',
    'finalFootprintColumns',
    'finalConnectedComponents',
    'finalFloatingCells',
    'finalFloatingEdgeOnly',
    'finalFloatingPer1k',
    'finalFloatingGroups',
    'finalSeamsCells',
    'finalReachStandable',
    'finalReachReached',
    'finalReachRatio',
    'finalSymmetryMax',
    'finalSymmetryX',
    'finalSymmetryZ',
  ];
  const finalRows: CsvRow[] = artifacts.map((a) => ({
    key: a.key,
    dataset: a.dataset,
    versionLabel: a.versionLabel,
    runLabel: a.runLabel,
    sourceKind: a.sourceKind,
    path: a.path,
    error: a.error,
    conformanceAlias: a.scanArchiveAlias,
    conformanceDiffSummary:
      a.conformance?.diff?.summary === null || a.conformance?.diff?.summary === undefined
        ? null
        : JSON.stringify(a.conformance.diff.summary),
    conformanceEvidenceSummary:
      a.conformance?.evidence?.summary === null || a.conformance?.evidence?.summary === undefined
        ? null
        : JSON.stringify(a.conformance.evidence.summary),
    reviewVerdict: a.conformance?.review?.verdictStatus ?? null,
    reviewNextAction: a.conformance?.review?.nextActionKind ?? null,
    ...runFinalColumns(a.metrics),
  }));

  // 分析：相位、轨迹、里程碑、相关、版本三元组、分桶、质量轨迹。
  const phaseRows = computePhaseRows(bakeoffDelivered);
  const trajectoryCurveRows = computeTrajectoryCurve(bakeoffDelivered);

  const milestoneKeys = [
    'firstCodeTurn',
    'firstOkCheckTurn',
    'firstAnyCheckTurn',
    'firstRenderTurn',
    'first50CellsTurn',
    'first90CellsTurn',
    'peakCellsTurn',
    'lastCodeTurn',
    'lastCheckTurn',
    'lastRenderTurn',
    'submitAcceptedTurn',
    'lastImproveCellsTurn',
    'lastImproveFloatingTurn',
    'lastImproveReachTurn',
    'lastImproveSymmetryTurn',
    'lastAnyImproveTurn',
  ];
  const milestonesSummary: Record<string, unknown> = {};
  for (const key of milestoneKeys) {
    const values = bakeoffDelivered
      .map((r) => r.meta.milestones[key])
      .filter((v): v is number => typeof v === 'number');
    milestonesSummary[key] = describe(values);
  }
  const plateauSummary = (() => {
    const rows: Record<string, unknown>[] = [];
    let finalFloatingAboveMin = 0;
    let finalReachBelowMax = 0;
    let finalSymmetryBelowMax = 0;
    let finalCellsBelowMax = 0;
    let finalFloatingEqualsMin = 0;
    for (const run of bakeoffDelivered) {
      const f = run.meta.finalMetricsFromLastCheck;
      const total = run.turns.length;
      if (f === null) continue;
      const lastFrac = f.lastAnyImproveTurn !== null && total > 1 ? (f.lastAnyImproveTurn - 1) / (total - 1) : null;
      const late = lateByRun.get(run.meta.key);
      const finalFloating = f.floatingCells;
      const finalReach = f.reachRatio;
      const finalSym = f.symmetryMaxRatio;
      if (f.floatingMin !== null && finalFloating !== null) {
        if (finalFloating > f.floatingMin) finalFloatingAboveMin += 1;
        if (finalFloating === f.floatingMin) finalFloatingEqualsMin += 1;
      }
      if (f.reachRatioMax !== null && finalReach !== null && finalReach < f.reachRatioMax - 0.005) {
        finalReachBelowMax += 1;
      }
      if (f.symmetryMax !== null && finalSym !== null && finalSym < f.symmetryMax - 0.005) {
        finalSymmetryBelowMax += 1;
      }
      if (f.cellsMax !== null && f.cells !== null && f.cells < f.cellsMax) finalCellsBelowMax += 1;
      rows.push({
        runKey: run.meta.key,
        version: run.meta.versionLabel,
        runLabel: run.meta.runLabel,
        turns: total,
        lastAnyImproveTurn: f.lastAnyImproveTurn,
        lastAnyImproveFraction: lastFrac === null ? null : round(lastFrac, 4),
        plateauFraction: lastFrac === null ? null : round(1 - lastFrac, 4),
        finalCheckTurn: run.meta.milestones['lastCheckTurn'] ?? null,
        finalCells: f.cells,
        cellsMax: f.cellsMax,
        finalFloating: finalFloating,
        floatingMin: f.floatingMin,
        finalReachRatio: finalReach,
        reachRatioMax: f.reachRatioMax,
        finalSymmetryMax: finalSym,
        symmetryMax: f.symmetryMax,
        late25CostSharePct: late?.lateCostSharePct ?? null,
        late25CheckSharePct: late?.lateCheckSharePct ?? null,
        late25CodeSharePct: late?.lateCodeSharePct ?? null,
        late25DeltaCells: late?.deltaCells ?? null,
        late25DeltaFloating: late?.deltaFloating ?? null,
        late25DeltaSeams: late?.deltaSeams ?? null,
        late25DeltaReachRatio: late?.deltaReachRatio ?? null,
        late25DeltaSymmetry: late?.deltaSymmetry ?? null,
      });
    }
    return {
      rows,
      counts: {
        n: rows.length,
        finalFloatingEqualsMin,
        finalFloatingAboveMin,
        finalReachBelowMax,
        finalSymmetryBelowMax,
        finalCellsBelowMax,
      },
    };
  })();

  // 晚期 25% 汇总（每 run 的 late 指标中位数）。
  const lateRows = bakeoffDelivered
    .map((r) => lateByRun.get(r.meta.key))
    .filter((v): v is RunLateStats => v !== undefined);
  const lateSummary = {
    n: lateRows.length,
    lateTurnsMedian: median(lateRows.map((l) => l.lateTurns)),
    lateCostSharePctMedian: median(lateRows.map((l) => l.lateCostSharePct).filter((v): v is number => v !== null)),
    latePromptSharePctMedian: median(lateRows.map((l) => l.latePromptSharePct).filter((v): v is number => v !== null)),
    lateCompletionSharePctMedian: median(
      lateRows.map((l) => l.lateCompletionSharePct).filter((v): v is number => v !== null),
    ),
    lateCheckSharePctMedian: median(lateRows.map((l) => l.lateCheckSharePct).filter((v): v is number => v !== null)),
    lateCodeSharePctMedian: median(lateRows.map((l) => l.lateCodeSharePct).filter((v): v is number => v !== null)),
    lateCostCnyMedian: median(lateRows.map((l) => l.lateCostCny).filter((v): v is number => v !== null)),
    lateChecksMedian: median(lateRows.map((l) => l.lateChecks)),
    lateCodeVersionsMedian: median(lateRows.map((l) => l.lateCodeVersions)),
    lateTurnsWithCodeMedian: median(lateRows.map((l) => l.lateTurnsWithCode)),
    lateTurnsWithCheckMedian: median(lateRows.map((l) => l.lateTurnsWithCheck)),
    lateTurnsWithRenderMedian: median(lateRows.map((l) => l.lateTurnsWithRender)),
    lateOverheadTurnsMedian: median(lateRows.map((l) => l.lateOverheadTurns)),
    lateErrorTurnsMedian: median(lateRows.map((l) => l.lateErrorTurns)),
    lateToolMixPooled: (() => {
      const mix: Record<string, number> = {};
      for (const l of lateRows) for (const [k, v] of Object.entries(l.lateToolMix)) mix[k] = (mix[k] ?? 0) + v;
      const total = Object.values(mix).reduce((a, b) => a + b, 0);
      return Object.fromEntries(
        Object.entries(mix)
          .sort((a, b) => b[1] - a[1])
          .map(([k, v]) => [k, total > 0 ? round((v / total) * 100, 1) : 0]),
      );
    })(),
    deltaCellsImprovedRuns: lateRows.filter((l) => l.deltaCells !== null && l.deltaCells > 0).length,
    deltaFloatingImprovedRuns: lateRows.filter((l) => l.deltaFloating !== null && l.deltaFloating < 0).length,
    deltaSeamsImprovedRuns: lateRows.filter((l) => l.deltaSeams !== null && l.deltaSeams < 0).length,
    deltaReachImprovedRuns: lateRows.filter((l) => l.deltaReachRatio !== null && l.deltaReachRatio > 0).length,
    deltaSymmetryImprovedRuns: lateRows.filter((l) => l.deltaSymmetry !== null && l.deltaSymmetry > 0).length,
    deltaCellsMedian: median(lateRows.map((l) => l.deltaCells).filter((v): v is number => v !== null)),
    deltaFloatingMedian: median(lateRows.map((l) => l.deltaFloating).filter((v): v is number => v !== null)),
    deltaSeamsMedian: median(lateRows.map((l) => l.deltaSeams).filter((v): v is number => v !== null)),
    deltaReachRatioMedian: median(lateRows.map((l) => l.deltaReachRatio).filter((v): v is number => v !== null)),
    deltaSymmetryMedian: median(lateRows.map((l) => l.deltaSymmetry).filter((v): v is number => v !== null)),
  };

  // 最后 10% / 最后 1 轮工具分布。
  const lastTurnToolMix: Record<string, number> = {};
  for (const run of bakeoffDelivered) {
    const last = run.turns[run.turns.length - 1];
    if (last === undefined) continue;
    for (const name of last.toolNames) {
      const g = toolGroupOf(name);
      lastTurnToolMix[g] = (lastTurnToolMix[g] ?? 0) + 1;
    }
  }
  const lastTurnNames: Record<string, number> = {};
  for (const run of bakeoffDelivered) {
    const last = run.turns[run.turns.length - 1];
    if (last === undefined) continue;
    for (const name of last.toolNames) lastTurnNames[name] = (lastTurnNames[name] ?? 0) + 1;
  }

  // 相关性矩阵（delivered bakeoff n）。
  const outcomeKeys = [
    'cells',
    'parts',
    'floatingCells',
    'floatingPer1k',
    'seamsCells',
    'reachRatio',
    'symmetryMax',
    'flatWallMaxCells',
    'openingsCount',
    'connectedComponents',
    'heightCells',
    'massingSpanX',
    'massingSpanZ',
    'luminanceDarkRatio',
    'luminanceLightRatio',
    'luminanceBrightRatio',
  ];
  const predictorKeys = [
    'turns',
    'costCny',
    'costPerTurn',
    'cacheHitRate',
    'checksTotal',
    'checksOk',
    'checksPerTurn',
    'checksPerCodeVersion',
    'explicitCheckShare',
    'autoCheckShare',
    'nonOkRate',
    'errorTurnRate',
    'maxConsecutiveErrorTurns',
    'overheadShare',
    'viewCalls',
    'viewCallsPer100Turns',
    'probeCalls',
    'planReadRefShare',
    'codeVersions',
    'codeVersionsPerTurn',
    'firstOkCheckFraction',
    'first50CellsFraction',
    'first90CellsFraction',
    'lastAnyImproveFraction',
    'lastImproveFloatingFraction',
    'late25CostSharePct',
    'late25CheckSharePct',
    'late25CodeSharePct',
    'late25ErrorTurnSharePct',
    'late25OverheadTurnSharePct',
  ];
  const correlationRows: CsvRow[] = [];
  for (const predictor of predictorKeys) {
    for (const outcome of outcomeKeys) {
      const pairs = allFeatures
        .map((f) => ({ x: f[predictor], y: f[outcome] }))
        .filter((p): p is { x: number; y: number } => typeof p.x === 'number' && typeof p.y === 'number');
      if (pairs.length < 3) continue;
      const r = correlate(
        pairs.map((p) => p.x),
        pairs.map((p) => p.y),
      );
      correlationRows.push({
        predictor,
        outcome,
        n: r.n,
        spearman: r.spearman,
        pearson: r.pearson,
        ciLow: r.ciLow,
        ciHigh: r.ciHigh,
        bootstrapIterations: r.bootstrapIterations,
      });
    }
  }
  // 评审分单独分组（不同评委尺度不混池）。
  const judgeGroups: readonly { name: string; filter: (f: RunFeatures) => boolean }[] = [
    { name: 'finals_v5_v6_v7', filter: (f) => ['v5-wave9', 'v6-wave11', 'v7-release'].includes(String(f['version'])) },
    { name: 'run1_all_versions', filter: (f) => String(f['runLabel']).endsWith('/run1') },
    { name: 'all_scored_delivered', filter: () => true },
  ];
  const judgeCorrelations: Record<string, unknown> = {};
  for (const g of judgeGroups) {
    const rows = allFeatures.filter((f) => typeof f['judgeScore'] === 'number' && g.filter(f));
    const out: Record<string, unknown> = {
      n: rows.length,
      runs: rows.map((r) => ({
        key: r['key'],
        turns: r['turns'],
        score: r['judgeScore'],
        cells: r['cells'],
        floatingPer1k: r['floatingPer1k'],
        reachRatio: r['reachRatio'],
        symmetryMax: r['symmetryMax'],
      })),
      correlations: [] as unknown[],
    };
    const corrList: unknown[] = [];
    for (const predictor of predictorKeys) {
      const pairs = rows
        .map((f) => ({ x: f[predictor], y: f['judgeScore'] }))
        .filter((p): p is { x: number; y: number } => typeof p.x === 'number' && typeof p.y === 'number');
      if (pairs.length < 3) continue;
      const r = correlate(
        pairs.map((p) => p.x),
        pairs.map((p) => p.y),
      );
      corrList.push({ predictor, n: r.n, spearman: r.spearman, pearson: r.pearson, ciLow: r.ciLow, ciHigh: r.ciHigh });
    }
    out['correlations'] = corrList;
    judgeCorrelations[g.name] = out;
  }

  // 同版本三元组（v2–v7 交付 3/3）。
  const byVersion = new Map<string, ParsedRun[]>();
  for (const run of bakeoffDelivered) {
    const arr = byVersion.get(run.meta.versionLabel) ?? [];
    arr.push(run);
    byVersion.set(run.meta.versionLabel, arr);
  }
  const trioRows: CsvRow[] = [];
  const trioSummaries: Record<string, unknown>[] = [];
  const outcomeColsForTrio = [
    'cells',
    'parts',
    'floatingCells',
    'floatingPer1k',
    'reachRatio',
    'symmetryMax',
    'flatWallMaxCells',
    'openingsCount',
    'heightCells',
  ];
  for (const [version, runs] of [...byVersion.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (runs.length !== 3) continue;
    const sorted = [...runs].sort((a, b) => a.meta.totals.turns - b.meta.totals.turns);
    const feats = sorted.map((r) => featuresByRun.get(r.meta.key)).filter((f): f is RunFeatures => f !== undefined);
    if (feats.length !== 3) continue;
    const [short, mid, long] = feats;
    if (short === undefined || mid === undefined || long === undefined) continue;
    const row: CsvRow = {
      version,
      shortKey: short['key'],
      midKey: mid['key'],
      longKey: long['key'],
      shortTurns: short['turns'],
      midTurns: mid['turns'],
      longTurns: long['turns'],
      shortJudge: short['judgeScore'],
      midJudge: mid['judgeScore'],
      longJudge: long['judgeScore'],
      shortCost: short['costCny'],
      midCost: mid['costCny'],
      longCost: long['costCny'],
      shortChecksPerTurn: short['checksPerTurn'],
      midChecksPerTurn: mid['checksPerTurn'],
      longChecksPerTurn: long['checksPerTurn'],
      shortNonOkRate: short['nonOkRate'],
      midNonOkRate: mid['nonOkRate'],
      longNonOkRate: long['nonOkRate'],
      shortOverheadShare: short['overheadShare'],
      midOverheadShare: mid['overheadShare'],
      longOverheadShare: long['overheadShare'],
      shortViewCalls: short['viewCalls'],
      midViewCalls: mid['viewCalls'],
      longViewCalls: long['viewCalls'],
      shortCostPerTurn: short['costPerTurn'],
      midCostPerTurn: mid['costPerTurn'],
      longCostPerTurn: long['costPerTurn'],
      shortLate25CostSharePct: short['late25CostSharePct'],
      longLate25CostSharePct: long['late25CostSharePct'],
    };
    for (const col of outcomeColsForTrio) {
      row[`short_${col}`] = short[col];
      row[`mid_${col}`] = mid[col];
      row[`long_${col}`] = long[col];
      const a = short[col];
      const b = long[col];
      row[`deltaLongMinusShort_${col}`] = typeof a === 'number' && typeof b === 'number' ? round(b - a, 4) : null;
    }
    trioRows.push(row);
    trioSummaries.push({
      version,
      shortTurns: short['turns'],
      longTurns: long['turns'],
      shortJudge: short['judgeScore'],
      longJudge: long['judgeScore'],
      delta: Object.fromEntries(
        [
          ...outcomeColsForTrio,
          'checksPerTurn',
          'nonOkRate',
          'overheadShare',
          'viewCalls',
          'costCny',
          'costPerTurn',
        ].map((k) => {
          const a = short[k];
          const b = long[k];
          return [k, typeof a === 'number' && typeof b === 'number' ? round(b - a, 4) : null];
        }),
      ),
    });
  }

  // 轮数分桶。
  const bucketDefs: readonly { label: string; test: (turns: number) => boolean }[] = [
    { label: '<100', test: (t) => t < 100 },
    { label: '100-139', test: (t) => t >= 100 && t <= 139 },
    { label: '140-199', test: (t) => t >= 140 && t <= 199 },
    { label: '>=200', test: (t) => t >= 200 },
  ];
  const bucketColumns = [
    'bucket',
    'n',
    'versions',
    'turnsMedian',
    'turnsMin',
    'turnsMax',
    'costMedian',
    'costSum',
    'checksPerTurnMedian',
    'nonOkRateMedian',
    'errorTurnRateMedian',
    'overheadShareMedian',
    'viewCallsMedian',
    'probeCallsMedian',
    'codeVersionsPerTurnMedian',
    'cacheHitRateMedian',
    'late25CostSharePctMedian',
    'cellsMedian',
    'partsMedian',
    'floatingCellsMedian',
    'floatingPer1kMedian',
    'reachRatioMedian',
    'symmetryMaxMedian',
    'flatWallMaxCellsMedian',
    'openingsCountMedian',
    'heightCellsMedian',
    'judgeScores',
  ];
  const bucketRows: CsvRow[] = bucketDefs.map((def) => {
    const runs = bakeoffDelivered.filter((r) => def.test(r.meta.totals.turns));
    const feats = runs.map((r) => featuresByRun.get(r.meta.key)).filter((f): f is RunFeatures => f !== undefined);
    const nums = (key: string): number[] => feats.map((f) => f[key]).filter((v): v is number => typeof v === 'number');
    return {
      bucket: def.label,
      n: runs.length,
      versions: [...new Set(runs.map((r) => r.meta.versionLabel))].join(';'),
      turnsMedian: median(nums('turns')),
      turnsMin: quantile(nums('turns'), 0),
      turnsMax: quantile(nums('turns'), 1),
      costMedian: median(nums('costCny')),
      costSum: nums('costCny').reduce((a, b) => a + b, 0),
      checksPerTurnMedian: median(nums('checksPerTurn')),
      nonOkRateMedian: median(nums('nonOkRate')),
      errorTurnRateMedian: median(nums('errorTurnRate')),
      overheadShareMedian: median(nums('overheadShare')),
      viewCallsMedian: median(nums('viewCalls')),
      probeCallsMedian: median(nums('probeCalls')),
      codeVersionsPerTurnMedian: median(nums('codeVersionsPerTurn')),
      cacheHitRateMedian: median(nums('cacheHitRate')),
      late25CostSharePctMedian: median(nums('late25CostSharePct')),
      cellsMedian: median(nums('cells')),
      partsMedian: median(nums('parts')),
      floatingCellsMedian: median(nums('floatingCells')),
      floatingPer1kMedian: median(nums('floatingPer1k')),
      reachRatioMedian: median(nums('reachRatio')),
      symmetryMaxMedian: median(nums('symmetryMax')),
      flatWallMaxCellsMedian: median(nums('flatWallMaxCells')),
      openingsCountMedian: median(nums('openingsCount')),
      heightCellsMedian: median(nums('heightCells')),
      judgeScores: feats
        .map((f) => f['judgeScore'])
        .filter((v): v is number => typeof v === 'number')
        .join(';'),
    };
  });

  // 描述统计与版本表、最终指标汇总。
  const bakeoffDescSources: readonly [string, (run: ParsedRun) => number | null][] = [
    ['turns', (r) => r.meta.totals.turns],
    ['requests', (r) => r.meta.totals.requests],
    ['attempts', (r) => r.meta.totals.attempts],
    ['costCny', (r) => r.meta.totals.costCny],
    ['promptTokens', (r) => r.meta.totals.promptTokens],
    ['completionTokens', (r) => r.meta.totals.completionTokens],
    ['hitRate', (r) => r.meta.cacheHitRate],
    ['wallMs', (r) => r.meta.totals.wallMs],
    ['checksTotal', (r) => r.meta.checksTotal],
    ['checksOk', (r) => r.meta.checksOk],
    ['checksExplicit', (r) => r.meta.checksExplicit],
    ['checksAuto', (r) => r.meta.checksAuto],
    ['nonOkToolResults', (r) => r.meta.nonOkToolResults],
    ['nonOkRate', (r) => (r.meta.toolResultsTotal > 0 ? r.meta.nonOkToolResults / r.meta.toolResultsTotal : null)],
    ['errorTurns', (r) => r.meta.errorTurns],
    ['overheadTurns', (r) => r.meta.overheadTurns],
    ['codeVersionEvents', (r) => r.meta.codeVersionEvents],
    ['codeVersionsTotal', (r) => r.meta.codeVersionsTotal],
    ['viewCalls', (r) => r.meta.viewCalls],
    ['probeCalls', (r) => r.meta.probeCalls],
    ['planCalls', (r) => r.meta.planCalls],
    ['readCalls', (r) => r.meta.readCalls],
    ['referenceCalls', (r) => r.meta.referenceCalls],
    ['editCalls', (r) => r.meta.editCalls],
    ['writeCalls', (r) => r.meta.writeCalls],
    ['costPerTurn', (r) => r.meta.costPerTurn],
    ['wallMsPerTurn', (r) => r.meta.wallMsPerTurn],
    ['checksPerTurn', (r) => r.meta.checksPerTurn],
  ];
  const descriptive: Record<string, unknown> = {
    bakeoffAll: {
      n: bakeoffAll.length,
      outcomes: countStrings(bakeoffAll.map((r) => r.meta.outcome)),
      delivered: bakeoffAll.filter((r) => r.meta.delivered).length,
    },
    bakeoffDelivered: {
      n: bakeoffDelivered.length,
      stats: Object.fromEntries(
        bakeoffDescSources.map(([key, pick]) => [
          key,
          describe(bakeoffDelivered.map(pick).filter((v): v is number => v !== null)),
        ]),
      ),
    },
    bakeoffNonDelivered: bakeoffAll
      .filter((r) => !r.meta.delivered)
      .map((r) => ({
        key: r.meta.key,
        outcome: r.meta.outcome,
        stopReason: r.meta.stopReason,
        failureClass: r.meta.failureClass,
        turns: r.meta.totals.turns,
        requests: r.meta.totals.requests,
        attempts: r.meta.totals.attempts,
        costCny: r.meta.totals.costCny,
        wallMs: r.meta.totals.wallMs,
        checksTotal: r.meta.checksTotal,
        checksOk: r.meta.checksOk,
        codeVersionEvents: r.meta.codeVersionEvents,
        viewCalls: r.meta.viewCalls,
        nonOkRate: r.meta.toolResultsTotal > 0 ? round(r.meta.nonOkToolResults / r.meta.toolResultsTotal, 4) : null,
        errorTurns: r.meta.errorTurns,
        hasRunEnd: r.meta.hasRunEnd,
        errorClusters: r.meta.errorClusters,
        description: r.meta.description,
      })),
    recoveryV04Live: recoveryV04Runs.map((r) => ({
      key: r.meta.key,
      description: r.meta.description,
      runId: r.meta.runId,
      versionLabel: r.meta.versionLabel,
      promptVariant: r.meta.promptVariant,
      factsFormat: r.meta.factsFormat,
      mode: r.meta.mode,
      taskSha: r.meta.taskSha,
      taskBytes: r.meta.taskBytes,
      turns: r.meta.totals.turns,
      requests: r.meta.totals.requests,
      costCny: r.meta.totals.costCny,
      wallMs: r.meta.totals.wallMs,
      outcome: r.meta.outcome,
      stopReason: r.meta.stopReason,
      delivered: r.meta.delivered,
      checksTotal: r.meta.checksTotal,
      checksOk: r.meta.checksOk,
      checksExplicit: r.meta.checksExplicit,
      checksAuto: r.meta.checksAuto,
      codeVersionEvents: r.meta.codeVersionEvents,
      toolCallsTotal: r.meta.toolCallsTotal,
      nonOkToolResults: r.meta.nonOkToolResults,
      nonOkRate: r.meta.toolResultsTotal > 0 ? round(r.meta.nonOkToolResults / r.meta.toolResultsTotal, 4) : null,
      errorTurns: r.meta.errorTurns,
      overheadTurns: r.meta.overheadTurns,
      viewCalls: r.meta.viewCalls,
      probeCalls: r.meta.probeCalls,
      final: artifactByKey.get(r.meta.key)?.metrics ?? null,
      validation: validations.find((v) => v.runKey === r.meta.key) ?? null,
    })),
    fixtureRuns: fixtureFullRuns.map((r) => ({
      key: r.meta.key,
      description: r.meta.description,
      turns: r.meta.totals.turns,
      costCny: r.meta.totals.costCny,
      promptVariant: r.meta.promptVariant,
      factsFormat: r.meta.factsFormat,
      checksTotal: r.meta.checksTotal,
      checksOk: r.meta.checksOk,
      checksExplicit: r.meta.checksExplicit,
      checksAuto: r.meta.checksAuto,
      delivered: r.meta.delivered,
      final: artifactByKey.get(r.meta.key)?.metrics ?? null,
      conformance: artifactByKey.get(r.meta.key)?.conformance ?? null,
    })),
    legacyV02: legacyV02Runs,
    trimmedFixtures,
    bakeoffByVersion: [...byVersion.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([version, runs]) => {
        const metricsList = runs
          .map((r) => artifactMetricsForRun(r))
          .filter((m): m is FinalArtifactMetrics => m !== null);
        return {
          version,
          n: runs.length,
          delivered: runs.filter((r) => r.meta.delivered).length,
          turns: describe(runs.map((r) => r.meta.totals.turns)),
          costSum: runs.reduce((n, r) => n + (r.meta.totals.costCny ?? 0), 0),
          judgeScores: runs.map((r) => judgeScoreFor(r.meta)).filter((v): v is number => v !== null),
          metrics: {
            cellsMedian: median(metricsList.map((m) => m.cells)),
            partsMedian: median(metricsList.map((m) => m.partsCount)),
            floatingCellsMedian: median(metricsList.map((m) => m.floating.cells)),
            floatingPer1kMedian: median(
              metricsList.map((m) => (m.cells > 0 ? (m.floating.cells / m.cells) * 1000 : 0)),
            ),
            reachRatioMedian: median(metricsList.map((m) => m.reach.ratio).filter((v): v is number => v !== null)),
            symmetryMaxMedian: median(
              metricsList.map((m) => m.symmetry.maxRatio).filter((v): v is number => v !== null),
            ),
            flatWallMaxCellsMedian: median(
              metricsList.map((m) => m.walls.maxCells).filter((v): v is number => v !== null),
            ),
            openingsCountMedian: median(
              metricsList.map((m) => m.openings.count).filter((v): v is number => v !== null),
            ),
            heightCellsMedian: median(
              metricsList.map((m) => m.massing.heightCells).filter((v): v is number => v !== null),
            ),
          },
          runs: runs.map((r) => ({
            key: r.meta.key,
            runLabel: r.meta.runLabel,
            outcome: r.meta.outcome,
            turns: r.meta.totals.turns,
            costCny: r.meta.totals.costCny,
            judgeScore: judgeScoreFor(r.meta),
            finalSha: artifactMetricsForRun(r)?.sha256 ?? null,
          })),
        };
      }),
    finalMetricsSummary: (() => {
      const ms = bakeoffDelivered
        .map((r) => artifactMetricsForRun(r))
        .filter((m): m is FinalArtifactMetrics => m !== null);
      const nums = (pick: (m: FinalArtifactMetrics) => number | null): DescribeStats =>
        describe(ms.map(pick).filter((v): v is number => v !== null));
      return {
        n: ms.length,
        cells: nums((m) => m.cells),
        spanX: nums((m) => m.spanX),
        spanY: nums((m) => m.spanY),
        spanZ: nums((m) => m.spanZ),
        fillRatio: nums((m) => m.fillRatio),
        parts: nums((m) => m.partsCount),
        calls: nums((m) => m.callsCount),
        blockNames: nums((m) => m.uniqueBlockNames),
        darkRatio: nums((m) => m.luminance.darkRatio),
        midRatio: nums((m) => m.luminance.midRatio),
        lightRatio: nums((m) => m.luminance.lightRatio),
        brightRatio: nums((m) => m.luminance.brightRatio),
        flatWallMaxCells: nums((m) => m.walls.maxCells),
        flatWallMaxArea: nums((m) => m.walls.maxArea),
        openingsCount: nums((m) => m.openings.count),
        windowsCount: nums((m) => m.openings.windows),
        doorsCount: nums((m) => m.openings.doors),
        roofsCount: nums((m) => m.roofs.count),
        massingSpanX: nums((m) => m.massing.spanX),
        massingSpanZ: nums((m) => m.massing.spanZ),
        massingHeight: nums((m) => m.massing.heightCells),
        footprintColumns: nums((m) => m.massing.footprintColumns),
        connectedComponents: nums((m) => m.massing.connectedComponents),
        floatingCells: nums((m) => m.floating.cells),
        floatingEdgeOnly: nums((m) => m.floating.edgeOnly),
        floatingPer1k: nums((m) => (m.cells > 0 ? (m.floating.cells / m.cells) * 1000 : 0)),
        seamsCells: nums((m) => m.seams.cells),
        reachStandable: nums((m) => m.reach.standable),
        reachReached: nums((m) => m.reach.reached),
        reachRatio: nums((m) => m.reach.ratio),
        symmetryMax: nums((m) => m.symmetry.maxRatio),
        symmetryAxesCount: nums((m) => m.symmetry.axes.length),
      };
    })(),
  };

  // 逐 check 质量事实轨迹（measures 已有 quality 的直接用；选样 run 解码 check archive）。
  const qualityCachePath = join(cacheDir, 'check-quality-cache.json');
  const qualityCache: Record<string, QualitySummary | null> = {};
  if (!opts.noCache && existsSync(qualityCachePath)) {
    const raw = safeReadJson(qualityCachePath);
    if (raw !== null && strAt(raw, 'version') === STUDY_VERSION) {
      const entries = objAt(raw, 'entries');
      if (entries !== null) {
        for (const [sha, value] of Object.entries(entries)) {
          if (value === null || isObj(value)) qualityCache[sha] = value as unknown as QualitySummary | null;
        }
      }
    }
  }
  const selectedQualityKeys = new Set([
    'bakeoff/v5-wave9/run1',
    'bakeoff/v8-head/run1',
    'recovery-v04/live-b-1210152151',
  ]);
  const qualityTrajectoryRows: QualityTrajectoryRow[] = [];
  const qualityDecodedKeys: string[] = [];
  const qualityCacheDirty = { value: false };
  const getDecodedQuality = (
    run: ParsedRun,
    sha: string | null,
  ): { summary: QualitySummary | null; decoded: boolean } => {
    if (sha === null) return { summary: null, decoded: false };
    if (Object.hasOwn(qualityCache, sha)) return { summary: qualityCache[sha] ?? null, decoded: true };
    const blobPath = join(root, run.meta.runDir, 'blobs', sha);
    if (!existsSync(blobPath)) return { summary: null, decoded: false };
    try {
      const bytes = readFileSync(blobPath);
      const { grid } = readArchive(registry.table, bytes);
      const facts = measureQualityFacts(grid, registry);
      const summary = summarizeQualityFacts(facts);
      qualityCache[sha] = summary;
      qualityCacheDirty.value = true;
      return { summary, decoded: true };
    } catch {
      qualityCache[sha] = null;
      qualityCacheDirty.value = true;
      return { summary: null, decoded: false };
    }
  };
  for (const run of parsedRuns) {
    const hasMeasuresQuality = run.checks.some((c) => c.metrics?.quality !== null && c.metrics?.quality !== undefined);
    const decodeSelected = opts.qualityTrajectory && selectedQualityKeys.has(run.meta.key);
    if (!hasMeasuresQuality && !decodeSelected) continue;
    if (decodeSelected) qualityDecodedKeys.push(run.meta.key);
    for (const c of run.checks) {
      if (c.status !== 'ok') continue;
      const base = flattenTrajectoryMetricsCsv(c.metrics);
      let quality = c.metrics?.quality ?? null;
      let source = quality !== null ? 'measures' : 'missing';
      if (quality === null && decodeSelected) {
        const got = getDecodedQuality(run, c.archiveSha);
        if (got.decoded) {
          quality = got.summary;
          source = quality === null ? 'decode-failed' : 'decoded-archive';
        }
      }
      const qRow: CsvRow = isObj(quality)
        ? {
            qualityTotalCells: (quality as unknown as QualitySummary).totalCells,
            qualityDarkRatio: (quality as unknown as QualitySummary).darkRatio,
            qualityMidRatio: (quality as unknown as QualitySummary).midRatio,
            qualityLightRatio: (quality as unknown as QualitySummary).lightRatio,
            qualityBrightRatio: (quality as unknown as QualitySummary).brightRatio,
            qualityFlatWallMaxCells: (quality as unknown as QualitySummary).flatWallMaxCells,
            qualityFlatWallMaxWidth: (quality as unknown as QualitySummary).flatWallMaxWidth,
            qualityFlatWallMaxHeight: (quality as unknown as QualitySummary).flatWallMaxHeight,
            qualityOpeningsCount: (quality as unknown as QualitySummary).openingsCount,
            qualityWindowsCount: (quality as unknown as QualitySummary).windowsCount,
            qualityDoorsCount: (quality as unknown as QualitySummary).doorsCount,
            qualityRoofsCount: (quality as unknown as QualitySummary).roofsCount,
            qualityMassingSpanX: (quality as unknown as QualitySummary).massingSpanX,
            qualityMassingSpanZ: (quality as unknown as QualitySummary).massingSpanZ,
            qualityMassingHeightCells: (quality as unknown as QualitySummary).massingHeightCells,
            qualityMassingFootprintColumns: (quality as unknown as QualitySummary).massingFootprintColumns,
            qualityMassingConnectedComponents: (quality as unknown as QualitySummary).massingConnectedComponents,
          }
        : {};
      qualityTrajectoryRows.push({
        runKey: run.meta.key,
        runLabel: run.meta.runLabel,
        turn: c.turn,
        seq: c.seq,
        trigger: c.trigger,
        codeVersion: c.codeVersion,
        cells: c.cells,
        qualitySource: source,
        ...base,
        ...qRow,
      });
    }
  }
  if (qualityCacheDirty.value) {
    writeFileSync(qualityCachePath, `${JSON.stringify({ version: STUDY_VERSION, entries: qualityCache }, null, 2)}\n`);
  }
  const qualityTrajectorySummary = (() => {
    const byRun = new Map<string, QualityTrajectoryRow[]>();
    for (const row of qualityTrajectoryRows) {
      const arr = byRun.get(row.runKey) ?? [];
      arr.push(row);
      byRun.set(row.runKey, arr);
    }
    return [...byRun.entries()].map(([runKey, rows]) => {
      const withQuality = rows.filter((r) => typeof r['qualityTotalCells'] === 'number');
      const first = withQuality[0];
      const last = withQuality[withQuality.length - 1];
      const openings = withQuality
        .map((r) => r['qualityOpeningsCount'])
        .filter((v): v is number => typeof v === 'number');
      const flatWalls = withQuality
        .map((r) => r['qualityFlatWallMaxCells'])
        .filter((v): v is number => typeof v === 'number');
      return {
        runKey,
        rows: rows.length,
        rowsWithQuality: withQuality.length,
        qualitySources: [...new Set(rows.map((r) => r.qualitySource))],
        firstQualityTurn: first?.turn ?? null,
        lastQualityTurn: last?.turn ?? null,
        firstCells: first?.cells ?? null,
        lastCells: last?.cells ?? null,
        firstDarkRatio: first?.['qualityDarkRatio'] ?? null,
        lastDarkRatio: last?.['qualityDarkRatio'] ?? null,
        firstLightRatio: first?.['qualityLightRatio'] ?? null,
        lastLightRatio: last?.['qualityLightRatio'] ?? null,
        firstBrightRatio: first?.['qualityBrightRatio'] ?? null,
        lastBrightRatio: last?.['qualityBrightRatio'] ?? null,
        maxOpenings: openings.length > 0 ? Math.max(...openings) : null,
        lastOpenings: last?.['qualityOpeningsCount'] ?? null,
        triggerMix: (() => {
          const counts: Record<string, number> = {};
          for (const r of rows) counts[r.trigger] = (counts[r.trigger] ?? 0) + 1;
          return counts;
        })(),
        firstFlatWallMaxCells: first?.['qualityFlatWallMaxCells'] ?? null,
        lastFlatWallMaxCells: last?.['qualityFlatWallMaxCells'] ?? null,
        minFlatWallMaxCells: flatWalls.length > 0 ? Math.min(...flatWalls) : null,
        maxFlatWallMaxCells: flatWalls.length > 0 ? Math.max(...flatWalls) : null,
        firstConnectedComponents: first?.['qualityMassingConnectedComponents'] ?? null,
        lastConnectedComponents: last?.['qualityMassingConnectedComponents'] ?? null,
      };
    });
  })();

  // 清点。
  const inventory = {
    recoveredBakeoff: inventoryBakeoffAux(root),
    recovery: inventoryRecovery(root),
    recoveryV04Discovery: {
      uniqueCandidateFiles: recoveryDiscovery.candidates,
      scriptFixtureRuns: recoveryDiscovery.scriptCount,
      liveRuns: recoveryDiscovery.live.map((s) => s.runLabel),
    },
    sessions: inventorySessions(root),
    liveAudit: inventoryLiveAudit(root),
    misc: inventoryMisc(root),
    filters: opts.filters,
    note: '主分析样本：bakeoff runs-parallel 24 run（21 交付，2 internal-error，1 无 run.end）+ recovery v0.4 live 4 run + v0.2 live 2 run + fixture 全事件 run9（单独标注）；副本/冒烟/脚本 fixture 不重复计入。',
  };

  const validationSummary = (() => {
    const deliveredWithArtifact = validations.filter((v) => v.delivered && v.recomputedFloating !== null);
    const shaMatch = deliveredWithArtifact.filter((v) => v.deliveryArchiveShaMatchesLastCheck === true).length;
    const cellsMatch = deliveredWithArtifact.filter((v) => v.lastCheckCellsMatchesFinal === true).length;
    const floatingDiff = deliveredWithArtifact.map((v) => v.floatingDiff).filter((v): v is number => v !== null);
    const seamsDiff = deliveredWithArtifact.map((v) => v.seamsDiff).filter((v): v is number => v !== null);
    return {
      deliveredWithArtifact: deliveredWithArtifact.length,
      deliveryShaMatchesLastCheck: shaMatch,
      lastCheckCellsMatchesFinal: cellsMatch,
      floatingDiffNonZero: floatingDiff.filter((d) => d !== 0).length,
      floatingDiffMedian: median(floatingDiff),
      floatingDiffMin: quantile(floatingDiff, 0),
      floatingDiffMax: quantile(floatingDiff, 1),
      seamsDiffNonZero: seamsDiff.filter((d) => d !== 0).length,
      seamsDiffMedian: median(seamsDiff),
      entries: validations,
      note: '当前仓库 analysis 口径对交付存档重算 vs 历史运行期 facts.measures；差异来自分析代码版本演化（例如 symmetry/floating 定义变化）或四舍五入。',
    };
  })();

  const analysis: Record<string, unknown> = {
    studyVersion: STUDY_VERSION,
    config: { filters: opts.filters, qualityTrajectory: opts.qualityTrajectory, skipArchives: opts.skipArchives },
    warnings,
    inventory,
    validationSummary,
    descriptive,
    phaseBehavior: phaseRows,
    trajectoryCurves: trajectoryCurveRows,
    milestonesSummary,
    plateauSummary,
    lateSummary,
    lastTurnToolMix,
    lastTurnNames,
    leaderboard: {
      judgeScoresSource: '.work/cathedral-bakeoff/reports/FINAL.md（人工评审，多轮/多评委口径不同）',
      judgeScores: JUDGE_SCORES,
      runScores: bakeoffDelivered
        .map((r) => ({
          key: r.meta.key,
          version: r.meta.versionLabel,
          runLabel: r.meta.runLabel,
          turns: r.meta.totals.turns,
          costCny: r.meta.totals.costCny,
          judgeScore: judgeScoreFor(r.meta),
          cells: artifactMetricsForRun(r)?.cells ?? null,
          floatingCells: artifactMetricsForRun(r)?.floating.cells ?? null,
          reachRatio: artifactMetricsForRun(r)?.reach.ratio ?? null,
          symmetryMax: artifactMetricsForRun(r)?.symmetry.maxRatio ?? null,
        }))
        .sort((a, b) => a.version.localeCompare(b.version) || a.runLabel.localeCompare(b.runLabel)),
    },
    correlations: {
      note: 'Spearman/Pearson + 确定性 bootstrap 95% CI（2000 次，seed=20261215）；仅探索性，未做多重比较校正，n 小，CI 很宽。',
      rows: correlationRows,
      judge: judgeCorrelations,
    },
    versionTrios: {
      note: '同版本 3 个 seed 中按总轮数排序；仅完整 3/3 交付版本纳入。',
      rows: trioSummaries,
      csvRows: trioRows,
    },
    turnBuckets: bucketRows,
    qualityTrajectory: {
      note: '仅对选样 run 解码 check.result.archive blob 的质量事实；当前仓库 measures.quality 已存在的 run 直接读取。',
      selectedKeys: [...selectedQualityKeys],
      decodedKeys: qualityDecodedKeys,
      summary: qualityTrajectorySummary,
    },
    artifactTable: artifacts.map((a) => ({
      key: a.key,
      dataset: a.dataset,
      versionLabel: a.versionLabel,
      runLabel: a.runLabel,
      sourceKind: a.sourceKind,
      path: a.path,
      metrics: a.metrics,
      error: a.error,
      conformance: a.conformance,
      conformanceAlias: a.scanArchiveAlias,
      sidecarFiles: a.scanSidecars,
    })),
  };

  // 写产物。
  writeFileSync(join(opts.outDir, 'analysis.json'), `${JSON.stringify(analysis, null, 2)}\n`);
  writeFileSync(join(opts.outDir, 'inventory.json'), `${JSON.stringify(inventory, null, 2)}\n`);
  writeFileSync(
    join(opts.outDir, 'runs-summary.json'),
    `${JSON.stringify(
      {
        studyVersion: STUDY_VERSION,
        runs: parsedRuns.map((run) => ({
          meta: run.meta,
          validation: validations.find((v) => v.runKey === run.meta.key) ?? null,
        })),
        legacyV02: legacyV02Runs,
        trimmedFixtures,
      },
      null,
      2,
    )}\n`,
  );
  writeFileSync(
    join(opts.outDir, 'final-quality.json'),
    `${JSON.stringify(
      {
        studyVersion: STUDY_VERSION,
        artifacts: analysis['artifactTable'],
        validationSummary,
        legacyReported: { source: 'docs/recovery/A-B-A-PLUS-RESULTS.md', data: LEGACY_REPORTED },
      },
      null,
      2,
    )}\n`,
  );
  writeFileSync(join(opts.outDir, 'runs-summary.csv'), toCsv(runSummaryColumns, runSummaryRows));
  writeFileSync(join(opts.outDir, 'turns.csv'), toCsv(turnColumns, turnRows));
  writeFileSync(join(opts.outDir, 'checks.csv'), toCsv(checkColumns, checkRows));
  writeFileSync(join(opts.outDir, 'final-quality.csv'), toCsv(finalColumns, finalRows));
  writeFileSync(join(opts.outDir, 'phase-behavior.csv'), toCsv(Object.keys(phaseRows[0] ?? {}), phaseRows));
  writeFileSync(
    join(opts.outDir, 'trajectory-curves.csv'),
    toCsv(Object.keys(trajectoryCurveRows[0] ?? {}), trajectoryCurveRows),
  );
  writeFileSync(join(opts.outDir, 'correlations.csv'), toCsv(Object.keys(correlationRows[0] ?? {}), correlationRows));
  writeFileSync(join(opts.outDir, 'bucket-summary.csv'), toCsv(bucketColumns, bucketRows));
  writeFileSync(join(opts.outDir, 'version-trios.csv'), toCsv(Object.keys(trioRows[0] ?? {}), trioRows));
  const qualityColumnsAll = [...new Set(qualityTrajectoryRows.flatMap((r) => Object.keys(r)))];
  writeFileSync(
    join(opts.outDir, 'turn-quality-trajectories.csv'),
    toCsv(
      qualityColumnsAll.length > 0
        ? qualityColumnsAll
        : [
            'runKey',
            'runLabel',
            'turn',
            'seq',
            'trigger',
            'codeVersion',
            'cells',
            'qualitySource',
            ...qualityColumns(),
          ],
      qualityTrajectoryRows,
    ),
  );
  const legacyTurnRows: CsvRow[] = legacyV02Runs.flatMap((rec) =>
    rec.summary.turns.map((t) => ({
      runKey: rec.key,
      label: rec.label,
      ...t,
    })),
  );
  const legacyTurnCols = [
    'runKey',
    'label',
    'turn',
    'ms',
    'promptTokens',
    'completionTokens',
    'cacheHitTokens',
    'costCny',
    'toolNames',
    'toolStatuses',
    'toolCallCount',
    'nonOkCount',
    'images',
    'checkCount',
    'checkCells',
    'checkFloating',
    'finishReason',
    'attempts',
  ];
  writeFileSync(join(opts.outDir, 'legacy-v02-turns.csv'), toCsv(legacyTurnCols, legacyTurnRows));
  writeFileSync(join(opts.outDir, 'legacy-v02-runs.json'), `${JSON.stringify(legacyV02Runs, null, 2)}\n`);
  writeFileSync(
    join(opts.outDir, 'README.md'),
    [
      '# agent-loop-study 数据产物',
      '',
      `脚本：\`node tools/agent-loop-study.ts --quality-trajectory\`（版本 ${STUDY_VERSION}）。`,
      '',
      '- `analysis.json`：描述统计、相位、轨迹曲线、里程碑、相关（含 CI）、版本三元组、分桶、质量轨迹摘要、清点。',
      '- `runs-summary.json` / `runs-summary.csv`：每个 v0.4 全事件 run 的元信息、行为计数、验证。',
      '- `turns.csv`：v0.4 逐轮行为与质量（含 measures blob 指标）。',
      '- `checks.csv`：v0.4 逐 check（含 edit_code 自动检查）状态、cells/bounds、挂接 measures。',
      '- `final-quality.json` / `final-quality.csv`：交付 `building.pgar` 用当前 @pg/analysis 重算的客观成品指标 + conformance/review 摘要。',
      '- `phase-behavior.csv`、`trajectory-curves.csv`、`correlations.csv`、`bucket-summary.csv`、`version-trios.csv`：图表/论文统计素材。',
      '- `turn-quality-trajectories.csv`：选样 run 逐 check 质量事实轨迹（解码 check archive，缓存于 `cache/`）。',
      '- `legacy-v02-runs.json` / `legacy-v02-turns.csv`：v0.2beta A/A+ 旧 schema 记录（不进入 v0.4 汇总）。',
      '- `inventory.json`：数据源清点与排除项。',
      '',
      '注意：`.work/research/` 被 gitignore；论文引用以 `docs/research/agent-loop-turn-study-data.md` 为准。',
      '',
    ].join('\n'),
  );

  return {
    outDir: opts.outDir,
    runs: parsedRuns.length,
    legacyRuns: legacyV02Runs.length,
    artifacts: artifacts.length,
    turns: turnRows.length,
    checks: checkRows.length,
    warnings,
  };
}

function main(): void {
  const opts = parseCliArgs(process.argv.slice(2), process.cwd());
  const result = runStudy(opts);
  console.log(JSON.stringify(result, null, 2));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();

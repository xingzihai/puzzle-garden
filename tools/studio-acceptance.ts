/**
 * 离线发布验收，逐个核对体素交付的来源、回图、实体动线和可复测的构造事实。
 * 用法  node tools/studio-acceptance.ts [--json] [--markdown 报告.md] [--strict] <运行目录或父目录>...
 * 默认完整输出批次。严格模式遇到证据缺失或路线范围、灯盆承托、上下断层存疑返回 1，参数或写文件错误返回 2。
 * 全部结果仍须人工验看。脚本不执行原稿、不外发文件、不输出日志原文。
 */
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { brokenPair, measurePlacementRisks, placementHint } from '@pg/analysis/placement';
import { assemblyGapHint } from '@pg/analysis/assembly-gaps';
import { measureQualityFacts, type QualityBox, type FlatWallFact } from '@pg/analysis/quality-facts';
import { measureRoute, type RouteLeg, type RouteDiagnosis } from '@pg/analysis/reach';
import { loadRegistry } from '@pg/blocks/load';
import type { BlockRegistry } from '@pg/blocks/registry';
import { readArchive } from '@pg/core/archive';
import { XZ_MAX, XZ_MIN } from '@pg/core/coord';
import type { Grid } from '@pg/core/grid';
import { hashGrid } from '@pg/core/hash';

import {
  analyzeAgentRuns,
  measuresAlignment,
  pendingVisualNotice,
  type AgentEvidence,
  type EvidenceReport,
} from './agent-evidence.ts';

type Point = readonly [number, number, number];
interface Position {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}
type Decision = 'blocked' | 'review' | 'ready-for-review';
interface Supports {
  readonly count: number;
  readonly examples: readonly string[];
}

interface BedAccess {
  readonly pairs: number;
  /** 整份存档逐床核对。仅计床头和床脚正下方均为存档内空气的完整组。 */
  readonly unsupportedPairs: number;
  readonly unsupportedSample: Point | null;
  readonly stations: number;
  readonly limited: boolean;
  readonly witness: {
    readonly bed: Point;
    readonly station: Point;
    readonly outwardSteps: number;
    readonly returnSteps: number;
  } | null;
}

export interface StudioRoute {
  /** 正程严格复测结果，与历史记录的验真状态分开。 */
  readonly passed: boolean;
  readonly points: readonly Point[];
  readonly from: Point;
  readonly to: Point;
  readonly uniquePoints: number;
  readonly legs: readonly RouteLeg[];
  readonly steps: number | null;
  readonly meanSteps: number | null;
  readonly drops: number | null;
  readonly span: Point | null;
  readonly spanBasis: 'path' | null;
  readonly diagnosis: string | null;
  /** 按相同路点倒序重新寻路；不要求逐格原路返回。 */
  readonly returnPassed: boolean;
  readonly returnLegs: readonly RouteLeg[];
  readonly returnDiagnosis: string | null;
  readonly reference: 'main' | 'all';
  readonly horizontalRatio: number | null;
  readonly verticalRatio: number | null;
  readonly visitedColumns: number | null;
  /** 交付后床旁同层静态复核，不计入导览步数。无床或旧报告省略。 */
  readonly bedAccess?: BedAccess;
  readonly risks: readonly string[];
}

export interface StudioStructure {
  readonly cells: number;
  readonly assemblyHint: string | null;
  readonly bounds: QualityBox;
  readonly body: {
    readonly cells: number;
    readonly total: number;
    readonly ratio: number;
    readonly components: number;
    readonly bounds: QualityBox;
    readonly secondCells: number;
    readonly secondAnchor: Point | null;
    readonly smallDetached: number;
    readonly examples: readonly Point[];
  } | null;
  readonly placement: ReturnType<typeof measurePlacementRisks>;
  readonly lanterns: Supports;
  readonly pots: Supports;
  readonly largestWall: FlatWallFact | null;
}

interface AcceptanceRow {
  readonly runId: string;
  readonly status: Decision;
  readonly runStatus: string;
  readonly mode: AgentEvidence['mode'];
  readonly assisted: boolean;
  readonly recordedDeepSeek: boolean;
  readonly stopReason: string | null;
  readonly version: number | null;
  readonly verified: boolean;
  readonly autonomous: boolean;
  readonly panorama: boolean;
  readonly diagonalPair: boolean;
  readonly builtOnlyAtGeneration: boolean;
  readonly route: StudioRoute | null;
  readonly structure: StudioStructure | null;
  readonly blockers: readonly string[];
  readonly observations: readonly string[];
}

export interface StudioAcceptance {
  readonly summary: {
    readonly runs: number;
    readonly blocked: number;
    readonly review: number;
    readonly readyForReview: number;
  };
  readonly rows: readonly AcceptanceRow[];
  readonly manual: readonly string[];
}

const MANUAL = [
  '确认路线从真实入口开始，通向任务指定的楼层、房间或观景点。进游戏复走正程、支路和返程。',
  '查看外观轮廓、近景细节、室内采光与材质搭配，核对委托中的主题和用途。',
  '在实际游戏环境验证碰撞、梯子、机关与承托。分离构件可能是多栋布局或悬浮设计。',
];

export function measureStudioStructure(grid: Grid, registry: BlockRegistry): StudioStructure {
  const facts = measureQualityFacts(grid, registry);
  const bounds = grid.bounds();
  if (!facts || !bounds) throw new Error('空存档');
  const body = facts.body;
  return {
    cells: grid.size,
    placement: measurePlacementRisks(grid),
    assemblyHint: assemblyGapHint(grid) ?? null,
    bounds,
    body: body
      ? {
          cells: body.cells,
          total: body.totalCells,
          ratio: body.cells / body.totalCells,
          components: body.connectedComponents,
          bounds: body.bounds,
          secondCells: body.secondCells,
          secondAnchor: body.secondAnchor ?? null,
          smallDetached: body.smallDetachedCount,
          examples: body.smallDetachedExamples,
        }
      : null,
    lanterns: facts.lanternSupport ?? { count: 0, examples: [] },
    pots: facts.potSupport ?? { count: 0, examples: [] },
    largestWall: facts.walls?.top[0] ?? null,
  };
}

function span(points: readonly Position[]): Point {
  let x0 = Infinity,
    y0 = Infinity,
    z0 = Infinity,
    x1 = -Infinity,
    y1 = -Infinity,
    z1 = -Infinity;
  for (const { x, y, z } of points) {
    x0 = Math.min(x0, x);
    x1 = Math.max(x1, x);
    y0 = Math.min(y0, y);
    y1 = Math.max(y1, y);
    z0 = Math.min(z0, z);
    z1 = Math.max(z1, z);
  }
  return points.length ? [x1 - x0, y1 - y0, z1 - z0] : [0, 0, 0];
}

/** 主体范围内的水平跨度按对角线归一，竖向看脚下支承的高度差。绝不把外包矩形面积称作走过的面积。 */
function extent(points: readonly Position[], bounds: QualityBox) {
  const { min, max } = bounds;
  const inside = points.filter(({ x, z }) => x >= min[0] && x <= max[0] && z >= min[2] && z <= max[2]);
  const [x, , z] = span(inside);
  const [, y] = span(inside.filter((p) => p.y - 1 >= min[1] && p.y - 1 <= max[1]));
  const width = Math.hypot(max[0] - min[0], max[2] - min[2]);
  const height = max[1] - min[1];
  return {
    horizontalRatio: width > 0 ? Math.hypot(x, z) / width : null,
    verticalRatio: height > 0 ? y / height : null,
  };
}

function position(p: Position): string {
  return point([p.x, p.y, p.z]);
}

function diagnosisOf(issue: RouteDiagnosis): string {
  if (issue.kind === 'candidate')
    return (
      '请求位置 ' +
      position(issue.requested) +
      ' 不能作为站位。附近候选 ' +
      position(issue.at) +
      ' 仅供重新探查，未替代原路线。'
    );
  const reasons = {
    'missing-support': '脚下缺少支承',
    obstruction: '存在阻挡',
    'too-high': '向上高度超过一格',
    'too-far-down': '落差过大',
    'no-headroom': '头顶净空不足',
  };
  return (
    '首处疑似断点在 ' +
    position(issue.from) +
    ' 至 ' +
    position(issue.to) +
    ' 之间，' +
    reasons[issue.reason] +
    (issue.block ? '，定位 ' + position(issue.block) : '') +
    '。'
  );
}

/** 床头和床脚均可取相邻脚点。只把配对的半格列为目标，不能借用别的床当操作位。 */
function measureBedAccess(
  grid: Grid,
  registry: BlockRegistry,
  start: Position,
  path: readonly Position[],
): BedAccess | undefined {
  const candidates = new Map<string, { bed: Point; at: Position }>();
  let hasBed = false;
  let pairedCells = 0;
  let bottom: number | undefined;
  let unsupportedPairs = 0;
  let unsupportedSample: Point | null = null;
  let limited = false;
  const offsets = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ] as const;
  for (const cell of grid.cells()) {
    if (!cell.state.name.endsWith('_bed')) continue;
    hasBed = true;
    if (brokenPair(grid, cell)) continue;
    pairedCells++;
    // 完整床只在 foot 计一次。与有限站位抽样独立，最低实体层下方可能是世界地面。
    const { x, y, z, state } = cell;
    const defaults = grid.table.blocks.get(state.name)?.props;
    bottom ??= grid.bounds()?.min[1] ?? y;
    if (y > bottom && (state.props['part'] ?? defaults?.get('part')?.default) === 'foot' && !grid.get(x, y - 1, z)) {
      const facing = state.props['facing'] ?? defaults?.get('facing')?.default;
      const dx = facing === 'east' ? 1 : facing === 'west' ? -1 : 0;
      const dz = facing === 'south' ? 1 : facing === 'north' ? -1 : 0;
      if ((dx || dz) && !grid.get(x + dx, y - 1, z + dz)) {
        unsupportedPairs++;
        unsupportedSample ??= [x, y, z];
      }
    }
    // 限制大批床位的待测队列，未覆盖到的区域不作不可达断言。
    if (limited || cell.y < 1) continue;
    for (const [dx, dz] of offsets) {
      const x = cell.x + dx,
        y = cell.y,
        z = cell.z + dz;
      if (x < XZ_MIN || x > XZ_MAX || z < XZ_MIN || z > XZ_MAX || !grid.get(x, y - 1, z)) continue;
      if (grid.get(x, y, z)?.state.name.endsWith('_bed')) continue;
      const at = { x, y, z };
      const key = position(at);
      if (candidates.has(key)) continue;
      if (candidates.size >= 128) {
        limited = true;
        break;
      }
      candidates.set(key, { bed: [cell.x, cell.y, cell.z], at });
    }
  }
  if (!hasBed) return;
  const support = { pairs: pairedCells / 2, unsupportedPairs, unsupportedSample };
  if (!candidates.size) return { ...support, stations: 0, limited, witness: null };
  // 优先检查已走过的站位。把全部支路拼在一次复测中，复用碰撞表并共享 12 万次搜索额度。
  const sampled = new Set<string>();
  for (const p of path) {
    const key = position(p);
    if (candidates.has(key)) sampled.add(key);
  }
  const ordered = [...new Set([...sampled, ...candidates.keys()])];
  const waypoints = [start];
  const tests = [];
  for (const key of ordered.slice(0, 24)) {
    const candidate = candidates.get(key);
    if (!candidate) continue;
    tests.push(candidate);
    waypoints.push(candidate.at, start);
  }
  const legs = measureRoute(grid, registry, waypoints, { builtOnly: true, clearPassage: 'v6' });
  const result = {
    ...support,
    stations: tests.length,
    limited: ordered.length > tests.length || legs.some((l) => l.kind === 'limit'),
  };
  for (const [i, { bed, at }] of tests.entries()) {
    const out = legs[i * 2],
      back = legs[i * 2 + 1];
    if (out?.kind === 'walk' && back?.kind === 'walk')
      return {
        ...result,
        witness: { bed, station: [at.x, at.y, at.z], outwardSteps: out.steps, returnSteps: back.steps },
      };
  }
  return { ...result, witness: null };
}

export function measureStudioRoute(
  grid: Grid,
  registry: BlockRegistry,
  points: readonly Point[],
  main?: QualityBox,
  clearPassage: true | 'v6' = true,
): StudioRoute {
  const from = points[0],
    to = points.at(-1);
  const bounds = main ?? grid.bounds();
  if (!from || !to || points.length < 2 || !bounds) throw new Error('缺少可核对的起点、终点或存档');
  const waypoints = points.map(([x, y, z]) => ({ x, y, z }));
  const path: Position[] = [];
  let diagnosis: string | null = null;
  const options = { builtOnly: true, clearPassage } as const;
  const legs = measureRoute(grid, registry, waypoints, {
    ...options,
    onDiagnosis: (issue) => {
      diagnosis = diagnosisOf(issue);
    },
    onPath: (cells: readonly Position[]) => {
      for (const cell of cells) path.push(cell);
    },
  });
  // 返程独立计算，正向允许的落差可能无法逆向跨越。返程不计入正程覆盖或步数。
  let returnDiagnosis: string | null = null;
  const returnLegs = measureRoute(grid, registry, waypoints.toReversed(), {
    ...options,
    onDiagnosis: (issue) => {
      returnDiagnosis = diagnosisOf(issue);
    },
  });
  const uniquePoints = new Set(points.map((point) => point.join(','))).size;
  const walked = legs.filter((leg) => leg.kind === 'walk');
  const passed = uniquePoints >= 2 && walked.length === points.length - 1;
  const returnPassed = uniquePoints >= 2 && returnLegs.every((leg) => leg.kind === 'walk');
  const steps = passed ? walked.reduce((total, leg) => total + leg.steps, 0) : null;
  if (steps !== null && path.length !== steps + legs.length) throw new Error('步数与经过的站位数量不符');
  const { horizontalRatio, verticalRatio } = passed
    ? extent(path, bounds)
    : { horizontalRatio: null, verticalRatio: null };
  const risks: string[] = [];
  const bedAccess = measureBedAccess(grid, registry, { x: from[0], y: from[1], z: from[2] }, path);
  if (bedAccess?.unsupportedSample)
    risks.push(
      '床位承托待核。' +
        String(bedAccess.unsupportedPairs) +
        ' 组完整床的床头和床脚正下方均为空气，示例床脚 ' +
        point(bedAccess.unsupportedSample) +
        '。请在游戏内复核楼板和使用条件。',
    );
  if (bedAccess && !bedAccess.witness)
    risks.push(
      '床旁动线待核。' +
        (bedAccess.pairs
          ? '未证实从去程起点到完整床旁同层站位可往返，静态核查了 ' + String(bedAccess.stations) + ' 个候选位置。'
          : '未找到同色同向、床头床脚配对的完整床。') +
        (bedAccess.limited ? '采样或寻路已达上限。' : '') +
        '请在游戏内复核支路、站位与使用条件。',
    );
  if (steps !== null) {
    const endpointDistance = Math.abs(from[0] - to[0]) + Math.abs(from[1] - to[1]) + Math.abs(from[2] - to[2]);
    if (steps <= 2 || (uniquePoints === 2 && endpointDistance <= 1))
      risks.push('只证明了相邻或极近位置可走，需补入口至实际目的地的路线。');
    else if ((horizontalRatio ?? 0) < 0.25 && (verticalRatio ?? 0) < 0.25)
      risks.push('水平与高度跨度都不足参照范围的四分之一，可能只覆盖局部。');
    if (uniquePoints < points.length) risks.push('路线重复经过相同路点，折返步数不能代表新增覆盖。');
    if (!returnPassed) risks.push(...failures('返程', points.toReversed(), returnLegs));
  }
  return {
    passed,
    points,
    from,
    to,
    uniquePoints,
    legs,
    steps,
    meanSteps: steps === null ? null : steps / legs.length,
    drops: passed ? walked.reduce((total, leg) => total + leg.drops, 0) : null,
    span: passed ? span(path) : null,
    spanBasis: passed ? 'path' : null,
    diagnosis,
    returnPassed,
    returnLegs,
    returnDiagnosis,
    reference: main ? 'main' : 'all',
    horizontalRatio,
    verticalRatio,
    visitedColumns: passed ? new Set(path.map((p) => String(p.x) + ',' + String(p.z))).size : null,
    ...(bedAccess ? { bedAccess } : {}),
    risks,
  };
}

function point(p: Point): string {
  return '(' + p.join(', ') + ')';
}
function percent(value: number | null): string {
  return value === null ? '不适用' : (value * 100).toFixed(1) + '%';
}
function observe(structure: StudioStructure): string[] {
  const result: string[] = [];
  const { body, lanterns, pots, largestWall: wall } = structure;
  if (structure.assemblyHint) result.push(structure.assemblyHint);
  if (structure.placement.length) result.push(placementHint(structure.placement));
  if (!body) result.push('没有可用于主体分析的地上非流体格。');
  else {
    if (body.components > 1)
      result.push(
        '地上有 ' +
          String(body.components) +
          ' 个分离组，次大组 ' +
          String(body.secondCells) +
          ' 格' +
          (body.secondAnchor ? '，定位 ' + point(body.secondAnchor) : '') +
          '。',
      );
    if (body.smallDetached)
      result.push(
        '离地微小组 ' + String(body.smallDetached) + ' 处，可从 ' + body.examples.map(point).join('、') + ' 排查。',
      );
  }
  for (const [name, items] of [
    ['灯笼', lanterns],
    ['花盆', pots],
  ] as const) {
    if (items.count > 0)
      result.push(name + '承托疑点 ' + String(items.count) + ' 处，' + items.examples.join('、') + '。');
  }
  if (wall)
    result.push(
      '最大同材平面为 ' +
        wall.material +
        '，' +
        String(wall.cells) +
        ' 格，宽高外框 ' +
        String(wall.widthCells) +
        ' × ' +
        String(wall.heightCells) +
        '，范围 ' +
        point(wall.bounds.min) +
        ' 至 ' +
        point(wall.bounds.max) +
        '。请核对是否符合设计。',
    );
  return result;
}

// 文件名固定，重新校验读到的字节，防止验真与测量之间被替换。
function inspectDelivery(run: AgentEvidence, registry: BlockRegistry) {
  const file = run.delivery?.files.find((entry) => entry.path === 'building.pgar');
  const path = join(run.dir, 'delivery', 'building.pgar');
  if (!file?.verified || !lstatSync(path).isFile()) throw new Error('缺少已核验的存档');
  const bytes = readFileSync(path);
  if (file.bytes !== bytes.length || createHash('sha256').update(bytes).digest('hex') !== file.sha256)
    throw new Error('存档发生变化');
  const { grid } = readArchive(registry.table, bytes);
  if (hashGrid(grid) !== run.delivery?.hash) throw new Error('世界散列不一致');
  const structure = measureStudioStructure(grid, registry);
  const proof = run.route.rounds.at(-1);
  const version = run.code.finalVersion;
  const route =
    proof?.version === version && proof.draftVersion === version && proof.archiveSha256 === file.sha256
      ? measureStudioRoute(
          grid,
          registry,
          proof.points,
          structure.body?.bounds,
          measuresAlignment(run.visual.protocol) ? 'v6' : true,
        )
      : null;
  return { structure, route };
}

function rowOf(run: AgentEvidence, index: number, registry: BlockRegistry): AcceptanceRow {
  const blockers: string[] = [];
  let route: StudioRoute | null = null;
  let structure: StudioStructure | null = null;
  if (!run.verified) blockers.push(run.issues.length ? '验真记录不完整或交付字节不匹配。' : '尚无完整、已采纳的交付。');
  if (!run.autonomous && (run.verified || run.assisted || run.mode === 'script' || run.mode === 'replay'))
    blockers.push(
      run.assisted
        ? '出现预置输入或辅助运行，不能计作自主原稿。'
        : run.mode === 'script' || run.mode === 'replay'
          ? '脚本或重放记录不计入真实交付。'
          : '缺少可核实的 DeepSeek 自主交付。',
    );
  const pending = pendingVisualNotice(run);
  if (run.verified) {
    if (!run.views.finalPanorama) blockers.push('提交版缺少无裁剪双全景发送后的模型回复。');
    try {
      ({ structure, route } = inspectDelivery(run, registry));
      if (!route) blockers.push('没有绑定到最终版本及存档的步行动线。');
      else if (!route.passed)
        blockers.push(route.uniquePoints < 2 ? '正程缺少不同的起点和目的地。' : '正程严格复测未通过，详见失败路段。');
      else if (!run.route.finalBuiltPassed) blockers.push('历史记录中缺少已通过的同版实体支承动线。');
    } catch {
      blockers.push('无法安全读取或复测交付存档。');
    }
  }
  return {
    runId:
      run.runId && /^\d{8}-\d{6}-[a-z0-9-]{1,48}-[0-9a-f]{6}$/u.test(run.runId)
        ? run.runId
        : 'run-' + String(index + 1),
    runStatus: run.status,
    mode: run.mode,
    assisted: run.assisted,
    recordedDeepSeek: run.recordedDeepSeek,
    stopReason: run.stopReason,
    status: blockers.length
      ? 'blocked'
      : run.visual.pending ||
          route?.risks.length ||
          structure?.lanterns.count ||
          structure?.pots.count ||
          structure?.placement.length ||
          structure?.assemblyHint
        ? 'review'
        : 'ready-for-review',
    version: run.verified ? run.code.finalVersion : null,
    verified: run.verified,
    autonomous: run.autonomous,
    panorama: run.views.finalPanorama,
    diagonalPair: run.views.finalDiagonalPair,
    builtOnlyAtGeneration: run.route.builtOnly,
    route,
    structure,
    blockers,
    observations: [...(pending ? [pending] : []), ...(structure ? observe(structure) : [])],
  };
}

/** 已验真的批次可直接汇总，无需再次解码和核对全部大图。 */
export function summarizeStudioAcceptance(evidence: EvidenceReport): StudioAcceptance {
  const registry = loadRegistry();
  const rows = evidence.runs.map((run, index) => rowOf(run, index, registry));
  const count = (status: Decision) => rows.filter((r) => r.status === status).length;
  return {
    summary: {
      runs: rows.length,
      blocked: count('blocked'),
      review: count('review'),
      readyForReview: count('ready-for-review'),
    },
    rows,
    manual: MANUAL,
  };
}

export function analyzeStudioAcceptance(dirs: readonly string[]): StudioAcceptance {
  return summarizeStudioAcceptance(analyzeAgentRuns(dirs));
}

const labels: Record<Decision, string> = {
  blocked: '证据不足',
  review: '视觉、路线或结构需复核',
  'ready-for-review': '可送人工验看',
};

function legDetail(leg: RouteLeg): string {
  switch (leg.kind) {
    case 'walk':
      return String(leg.steps) + ' 步';
    case 'invalid':
      return position(leg.at) + (leg.reason === 'missing-support' ? ' 缺少支承' : ' 不可站立');
    case 'limit':
      return '搜索达上限';
    case 'unreachable':
      return '不可达，最接近目标的位置为 ' + position(leg.closest);
  }
}

function failures(direction: '正程' | '返程', points: readonly Point[], legs: readonly RouteLeg[]): string[] {
  const result: string[] = [];
  for (const [index, leg] of legs.entries()) {
    const start = points[index],
      end = points[index + 1];
    if (leg.kind !== 'walk' && start && end)
      result.push(
        direction +
          '第 ' +
          String(index + 1) +
          ' 段 ' +
          point(start) +
          ' 至 ' +
          point(end) +
          '，' +
          legDetail(leg) +
          '。',
      );
  }
  return result;
}

function routeText(route: StudioRoute): string[] {
  const result = [
    '脚部坐标从 ' +
      point(route.from) +
      ' 到 ' +
      point(route.to) +
      '，' +
      String(route.points.length) +
      ' 个路点，' +
      String(route.uniquePoints) +
      ' 个不同位置。',
  ];
  if (route.passed) result.push('正程各段实测依次为 ' + route.legs.map(legDetail).join('、') + '。');
  else result.push(...failures('正程', route.points, route.legs));
  if (route.diagnosis) result.push('正程诊断显示，' + route.diagnosis);
  if (route.steps !== null && route.meanSteps !== null && route.span) {
    result.push(
      '逐段最短路径共 ' +
        String(route.steps) +
        ' 步，平均每段 ' +
        route.meanSteps.toFixed(1) +
        ' 步，落差超过一格 ' +
        String(route.drops) +
        ' 次。',
    );
    const coverage = route.visitedColumns === null ? '' : '，经过 ' + String(route.visitedColumns) + ' 个不同水平位置';
    result.push(
      '行走路径的 X、Y、Z 跨度分别为 ' +
        route.span.join('、') +
        ' 格' +
        coverage +
        '。落在' +
        (route.reference === 'main' ? '主体' : '全场景') +
        '范围内的水平跨度占 ' +
        percent(route.horizontalRatio) +
        '，竖向占 ' +
        percent(route.verticalRatio) +
        '。',
    );
  }
  if (!Object.hasOwn(route, 'returnPassed')) result.push('这是旧版路线记录，未核对占道物和返程。');
  else if (route.returnPassed) result.push('返程各段实测依次为 ' + route.returnLegs.map(legDetail).join('、') + '。');
  // 正程通过时，返程失败路段已经列在 risks 中。
  else if (!route.passed) result.push(...failures('返程', route.points.toReversed(), route.returnLegs));
  if (route.returnDiagnosis) result.push('返程诊断显示，' + route.returnDiagnosis);
  const bed = route.bedAccess?.witness;
  if (bed)
    result.push(
      '床旁支路静态复核。自去程起点到床格 ' +
        point(bed.bed) +
        ' 相邻的站位 ' +
        point(bed.station) +
        '，去程 ' +
        String(bed.outwardSteps) +
        ' 步，返程 ' +
        String(bed.returnSteps) +
        ' 步。仅证明至少一组床旁近似可达，其余床位的可达性和游戏内使用条件仍待实测。',
    );
  return result;
}

export function formatStudioAcceptance(report: StudioAcceptance): string {
  const { summary } = report;
  const lines = [
    '# 建筑原稿发布复核',
    '',
    '共核对 ' +
      String(summary.runs) +
      ' 次运行。' +
      String(summary.readyForReview) +
      ' 份可送人工验看，' +
      String(summary.review) +
      ' 份需先复核路线、试放风险、灯盆承托或上下断层，' +
      String(summary.blocked) +
      ' 份缺少必要证据。',
    '',
    '报告只核对提交版。全景要求同一轮传回至少两张未裁剪外景，其中至少一张为斜视图，并在提交前收到下一轮回复。',
    '',
    '历史交付验真与本次路线复测分别判定。正程和返程都只用实体支承，避开花盆、蜡烛、灯笼等占道物。返程按原路点倒序重新寻路。正程失败计为证据不足，仅返程失败则需人工复核。',
    '',
    '跨度按正程实际脚部坐标最大差值计算，水平比例比较投影外框对角线，竖向比例比较支承高度差。比例不代表已走遍的面积。两步以内、重复路点或水平与竖向跨度均低于四分之一会提示人工复核。',
    '',
    '主连通体按地上非流体格六面相接统计。离地微小组指主体之外最低格高于 y=1 的 1 至 4 格独立组。连续同材平面只用于定位，所有数值均不作美术评分。',
  ];
  for (const row of report.rows) {
    lines.push('', '## ' + row.runId + ' · ' + labels[row.status], '');
    const intro = [
      row.version === null ? '无已核验交付版' : '交付 v' + String(row.version),
      row.autonomous ? 'DeepSeek 自主原稿已核验' : '未计入自主交付',
      row.panorama ? (row.diagonalPair ? '双对角全景已回传' : '双角度全景已回传') : '缺少同版全景回传',
      row.route ? (row.builtOnlyAtGeneration ? '生成时已限定实体支承' : '生成后追加实体支承复核') : '',
      row.stopReason ? '停止原因 ' + row.stopReason : '',
      row.runStatus === 'interrupted' ? '运行未结束或已中断' : '',
    ].filter(Boolean);
    lines.push(intro.join('，') + '。');
    const details = [...row.blockers];
    if (row.route) details.push(...routeText(row.route), ...row.route.risks);
    if (row.structure) {
      const body = row.structure.body;
      details.push(
        '存档共 ' +
          String(row.structure.cells) +
          ' 格。' +
          (body
            ? '主体 ' +
              String(body.cells) +
              ' / ' +
              String(body.total) +
              ' 格，占地上非流体格的 ' +
              percent(body.ratio) +
              '。'
            : ''),
      );
      details.push(
        '灯笼与花盆的承托疑点分别为 ' +
          String(row.structure.lanterns.count) +
          ' 和 ' +
          String(row.structure.pots.count) +
          ' 处。',
      );
    }
    lines.push('', ...[...details, ...row.observations].map((item) => '- ' + item));
  }
  lines.push('', '## 所有样本仍需人工核对', '', ...report.manual.map((item) => '- ' + item));
  return lines.join('\n') + '\n';
}

const HELP = '用法  node tools/studio-acceptance.ts [--json] [--markdown 报告.md] [--strict] <运行目录或父目录>...';

export function studioAcceptanceCli(args: readonly string[], print: (text: string) => void = console.log): number {
  if (args.includes('--help')) {
    print(HELP);
    return 0;
  }
  const dirs: string[] = [];
  let markdown: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg || arg === '--json' || arg === '--strict') continue;
    if (arg === '--markdown') {
      const next = args[++i];
      if (markdown !== undefined || !next || next.startsWith('--') || !next.endsWith('.md')) {
        print(HELP);
        return 2;
      }
      markdown = next;
    } else if (arg.startsWith('--')) {
      print(HELP);
      return 2;
    } else dirs.push(arg);
  }
  if (!dirs.length) {
    print(HELP);
    return 2;
  }
  const report = analyzeStudioAcceptance(dirs);
  const text = formatStudioAcceptance(report);
  print(args.includes('--json') ? JSON.stringify(report, null, 2) : text.trimEnd());
  if (markdown) {
    try {
      mkdirSync(dirname(markdown), { recursive: true });
      writeFileSync(markdown, text, 'utf8');
    } catch {
      process.stderr.write('无法写入 Markdown 报告。\n');
      return 2;
    }
  }
  return args.includes('--strict') && (!report.summary.runs || report.summary.readyForReview !== report.summary.runs)
    ? 1
    : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = studioAcceptanceCli(process.argv.slice(2));

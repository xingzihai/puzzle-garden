/* check_code 的状态分支与模型文本同属一个入口，拆分另立任务。 */
/**
 * check_code 的执行（AGENT-SPEC §4.2、§5）：当前稿 → 预检 → 执行 → 测量 → 模型可见文本 + 宿主侧结果。
 *
 * 负责：调注入的预检与执行；执行成功时把存档读回网格、跑 analysis 的四项测量与可达目标；
 * 生成模型可见文本，并给出按 `@pg/store/events` 形状的 PrecheckSummary / RunSummary。
 * 不负责：当前稿与版本号（runner 维护）、存档 blob 与事件（runner）、截图（tools/view.ts）。
 * 所有外部依赖（prechecker、runCode、registry、clock）由参数注入，便于单元测试用假的。
 * 本文件是纯函数文件：只 import 纯入口（analysis / core / facts / guards），sandbox 与 store 只 import type。
 */

import { extractAsBuiltObjects } from '@pg/analysis/as-built';
import { diagnoseInterfaces, formatInterfaces, interfaceSpecsSchema } from '@pg/analysis/block-interface';
import type { InterfaceResult, InterfaceSpec } from '@pg/analysis/block-interface';
import { measureRetention, retentionHint } from '@pg/analysis/retention';
import { measureFloating } from '@pg/analysis/floating';
import { measurePlacementRisks, placementHint } from '@pg/analysis/placement';
import { interactionHints, joineryHints } from '@pg/analysis/joinery';
import { assemblyGapHint, diagonalSeamHint, slabSeamHint } from '@pg/analysis/assembly-gaps';
import { elevationToReview, measureElevations, type Elevation } from '@pg/analysis/elevations';
import { measureQualityFacts } from '@pg/analysis/quality-facts';
import { measureReach } from '@pg/analysis/reach';
import { reachTargetsByCall } from '@pg/analysis/reach-targets';
import { measureRoofProfile } from '@pg/analysis/roof-profile';
import { measureSeams } from '@pg/analysis/seams';
import { measureSymmetry } from '@pg/analysis/symmetry';
import { diffFurnitureObjects, diffObjects } from '@pg/analysis/object-diff';
import type { DiffItem, DiffReport, ExpectedFurniture, ExpectedObject } from '@pg/analysis/object-diff';
import type { MassingColorCandidate } from '@pg/blocks/color';
import type { BlockRegistry } from '@pg/blocks/registry';
import { readArchive } from '@pg/core/archive';
import type { CallDef, Cell, Grid } from '@pg/core/grid';
import type { MassingDocument } from '@pg/geometry';
import type { PrecheckCallOptions, PrecheckResult } from '@pg/sandbox/precheck';
import type { RunInput, RunOptions, RunResult } from '@pg/sandbox/run';
import type { CheckStatus, PrecheckSummary, RunSummary } from '@pg/store/events';

import { constructionHint, formatMeasures, formatOverlaps } from '@pg/agent/facts';
import type { MeasureInput, MeasureQuality } from '@pg/agent/facts';
// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- conformance-summary.ts 是纯格式化模块（无 I/O），尚未登记进 eslint pureFiles。
import { formatConformanceSummary } from '../conformance-summary.ts';
import { configuredGateCount, envelopeProvenanceWarnings, evaluateGates, gatesLines } from '../gates.ts';
import type { GateConfig, GateOutcome } from '../gates.ts';
import { frameAirSeams, roofSurfaceMaterials } from './presentation-facts.ts';

/** check_code 的输入：当前稿的代码与版本号，以及沙箱 rng 种子（AGENT-SPEC §2）。 */
export interface CheckInput {
  readonly code: string;
  readonly version: number;
  readonly seed: number;
  /** 本会话已登记的草模文档（M1c 默认空；M2 的 massing 工具写入），随 `assets` 透传给 runCode。 */
  readonly massingDocuments?: readonly MassingDocument[];
}

/** 宿主针对本次存档已生成的报告。家具专项独立于主表，缺省时可单独回退。 */
export interface ArchiveFeedback {
  readonly report: DiffReport | null;
  readonly furnitureItems?: readonly DiffItem[];
  /** 方案指定的路线与实际站立面不符，仅反馈，不能替代可达性门槛。 */
  readonly routeWarnings?: readonly string[];
  /** 设计墙面和实际用料不符时，返回具体写入点。与路线一样仅用于反馈。 */
  readonly materialWarnings?: readonly string[];
}

/** 注入的外部依赖；真实实现分别来自 `@pg/sandbox/precheck`、`@pg/sandbox/run` 与 `@pg/blocks/load`。 */
export interface CheckDeps {
  /** 针对 Studio 自由造型的断层定位，只追加可核实的信息。 */
  readonly inspectAssembly?: boolean;
  readonly inspectSeams?: boolean;
  readonly requireWallSupport?: boolean;
  readonly requireRetention?: boolean;
  readonly strictBell?: boolean;
  readonly fixtureAudit?: boolean;
  readonly refill?: boolean;
  readonly checkSurvival?: boolean;
  readonly checkPlants?: boolean;
  readonly conciseHints?: boolean;
  /** signal 透传给沙箱预检/执行；旧依赖忽略第二参数仍兼容。 */
  readonly prechecker: {
    readonly check: (code: string, options?: PrecheckCallOptions) => Promise<PrecheckResult>;
  };
  readonly runCode: (input: RunInput, options?: RunOptions) => Promise<RunResult>;
  /** 外部取消/墙钟合并信号；缺省保持旧行为。 */
  readonly signal?: AbortSignal;
  readonly registry: BlockRegistry;
  /**
   * 草模默认材质的颜色候选（`@pg/blocks/color` 的 `colorCandidates`）；调用方每次 run 缓存一次。
   * 缺省或返回空表时，有文档的导入按宿主缺陷在 child 侧报 protocol-error（MASSING-CONVERSION-SPEC §5.2）。
   */
  readonly massingColorCandidates?: () => readonly MassingColorCandidate[];
  /** 骨架门槛配置（AGENT-SPEC §5.1）；不给时不做门槛判定，文本与结果都不含门槛项。 */
  readonly gates?: GateConfig;
  /** 显式相邻两格接口，最多 32 项；预检前严格校验，成功后仅报最终状态事实，不拒绝 submit。 */
  readonly interfaces?: readonly InterfaceSpec[];
  /**
   * 设计阶段派生的期望对象（BuildSheet 机器视图）。给定时 check_code 追加逐对象
   * expected / actual / delta 摘要；只报告，不改变 submit 行为。
   */
  readonly expectedObjects?: readonly ExpectedObject[];
  /**
   * 设计阶段派生的期望家具（BuildSheet 家具投影）。给定时 check_code 追加家具
   * pass / fail / missing / extra 摘要；只报告，不改变 submit / gates 行为。
   */
  readonly expectedFurniture?: readonly ExpectedFurniture[];
  /**
   * 已按生产 shadow 口径生成的逐对象一致性报告（含 grid-backed 洞口证据）。给定时直接用于
   * `result.conformance` 与模型可见摘要，优先于 `expectedObjects` 的对象图回退；
   * 只报告，不改变 submit / gates 行为。
   */
  readonly conformanceReport?: DiffReport;
  /**
   * 宿主在此写 conformance-diff.json / conformance-evidence.json，并可回传本次存档的结果。
   * 仅作反馈，不参与门槛。旧钩子无返回值或抛错时仍按期望对象和本地网格生成摘要。
   */
  readonly onCheckArchive?: ((archive: Uint8Array) => ArchiveFeedback) | ((archive: Uint8Array) => void);
  readonly clock: () => number;
}

/**
 * 工具结果的分类（工具自己的 status，不用布尔 ok，MODEL-SPEC §7.3）。
 * `internal-error` 表示宿主 / 沙箱缺陷，runner 应以 `internal-error` 停止；`sandbox-unsupported` 同理。
 * 与 `@pg/store/events` 的 `CheckStatus` 共用同一集合，避免事件 schema 与工具状态漂移。
 */
export type { CheckStatus };

/** check_code 的宿主侧结果：文本给模型，其余给 runner 写 `check.result`。 */
export interface CheckResult {
  readonly status: CheckStatus;
  readonly text: string;
  /** 预检摘要；预检阶段就发生宿主缺陷（internal-error）时为 null。 */
  readonly precheck: PrecheckSummary | null;
  /** 执行摘要；预检未过、`unsupported` 或宿主缺陷时为 null（`RunSummary` 没有这两种变体）。 */
  readonly run: RunSummary | null;
  /** 执行成功的存档字节；runner 存成 blob 后填进 `check.result.archive`。 */
  readonly archive: Uint8Array | undefined;
  /** 按存档调用表 API 名计数，给 `check.result.apiCalls`。 */
  readonly apiCalls: Readonly<Record<string, number>> | undefined;
  /** 与文本同源的测量结果，给 `facts` 事件的结构化 measures。 */
  readonly measures: MeasureInput | undefined;
  /** 配了 `--gates` 时的门槛判定结果；runner 据此在 submit 时拒绝未过门槛的版本。 */
  readonly gates?: GateOutcome;
  /** 仅配置 interfaces 且执行成功时存在；不并入 measures/facts，不作为提交门槛。 */
  readonly interfaces?: readonly InterfaceResult[];
  /** 逐对象一致性报告，依次采用显式报告、本次存档的宿主报告、本地对象图。只报告，不参与 submit。 */
  readonly conformance?: DiffReport;
  /** Studio 给下一轮看图的朝向建议。未加入数值硬门槛。 */
  readonly elevation?: Elevation;
  readonly placementWarning?: string;
  readonly seamWarning?: string;
  readonly unstableSupport?: string;
  /** 本次 check_code 的墙钟（宿主侧计时，给工具结果事件）。 */
  readonly wallMs: number;
}

type OkRun = Extract<RunResult, { kind: 'ok' }>;
type ChildReport = OkRun['report'];

const PRE = (version: number): string => `第 v${String(version)} 版：`;

/** 字节数写法：恰好整数 MiB / KiB 时用更大单位，否则写字节。 */
function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 && bytes % (1024 * 1024) === 0) return `${String(bytes / (1024 * 1024))} MiB`;
  if (bytes >= 1024 && bytes % 1024 === 0) return `${String(bytes / 1024)} KiB`;
  return `${String(bytes)} 字节`;
}

/** 结构上识别 sandbox 的宿主错误，避免纯函数文件运行时 import 非纯入口（STANDARDS §2）。 */
function isSandboxError(error: unknown): error is Error & { readonly code: string } {
  return error instanceof Error && error.name === 'SandboxError' && 'code' in error && typeof error.code === 'string';
}

/** 取消错误：纯函数文件不 import 非纯入口，这里本地生成 name=AbortError 的 Error。 */
function checkAbortError(): Error {
  const error = new Error('检查已中止');
  error.name = 'AbortError';
  return error;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw checkAbortError();
}

/** 等待预检 / 执行；signal 中止时立刻以 AbortError 拒绝，并消费底层 Promise 的后续结果。 */
function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return promise;
  if (signal.aborted) {
    promise.catch(() => undefined);
    return Promise.reject(checkAbortError());
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => {
      signal.removeEventListener('abort', onAbort);
    };
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(checkAbortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

/** 把分析 / 测量异常压成一行可行动原因（截断超长消息，避免污染工具结果）。 */
function errorReason(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const clean = raw.replace(/\s*\n\s*/g, ' ').trim();
  const text = clean === '' ? (error instanceof Error ? error.name : '未知错误') : clean;
  return text.length > 300 ? `${text.slice(0, 299)}…` : text;
}

/** precheck 的非 ok 结果转模型可见文本（AGENT-SPEC §4.2：诊断用 TypeScript 英文原文）。 */
function precheckText(version: number, result: Exclude<PrecheckResult, { kind: 'ok' }>): string {
  switch (result.kind) {
    case 'failed': {
      const lines = [
        `${PRE(version)}类型预检未通过（${String(result.total)} 处，显示前 ${String(result.diagnostics.length)} 处）：`,
      ];
      for (const d of result.diagnostics) {
        lines.push(`building.ts:${String(d.line)}:${String(d.column)} ${d.code} ${d.message}\n    ${d.source}`);
      }
      return lines.join('\n');
    }
    case 'too-large':
      return `${PRE(version)}代码 ${String(result.bytes)} 字节，超过上限 ${String(result.limit)} 字节，没有执行。请精简代码后重试。`;
    case 'timeout':
      return `${PRE(version)}类型预检超过 ${String(result.limitMs)} ms 未完成。请简化类型写法后重试。`;
    case 'out-of-memory':
      return `${PRE(version)}类型预检用尽 ${String(result.limitMiB)} MiB 内存。请简化类型写法后重试。`;
  }
}

function precheckStatus(result: Exclude<PrecheckResult, { kind: 'ok' }>): CheckStatus {
  switch (result.kind) {
    case 'failed':
      return 'precheck-failed';
    case 'too-large':
      return 'precheck-too-large';
    case 'timeout':
      return 'precheck-timeout';
    case 'out-of-memory':
      return 'precheck-out-of-memory';
  }
}

function summarizePrecheck(result: PrecheckResult): PrecheckSummary {
  switch (result.kind) {
    case 'ok':
      return { kind: 'ok' };
    case 'failed':
      return {
        kind: 'failed',
        total: result.total,
        diagnostics: result.diagnostics.map((d) => ({
          line: d.line,
          column: d.column,
          code: d.code,
          message: d.message,
        })),
      };
    case 'too-large':
      return { kind: 'too-large', bytes: result.bytes, limit: result.limit };
    case 'timeout':
      return { kind: 'timeout', limitMs: result.limitMs };
    case 'out-of-memory':
      return { kind: 'out-of-memory', limitMiB: result.limitMiB };
  }
}

/** 执行失败（非 ok）的模型可见文本与状态（AGENT-SPEC §4.2：一行说明 + 建议）。 */
function runFailureText(version: number, result: Exclude<RunResult, { kind: 'ok' }>): string {
  switch (result.kind) {
    case 'build-error': {
      const error = result.report.error;
      const name = error?.name ?? 'Error';
      const message = error?.message ?? '(无法读取 message)';
      const where =
        error === undefined || error.line <= 0 ? '' : `building.ts:${String(error.line)}:${String(error.column)} `;
      return `${PRE(version)}执行出错 ${where}${name}：${message}\n（出错时不合成，没有测量。）`;
    }
    case 'timeout':
      return `${PRE(version)}执行超时。检查有没有死循环，或减少逐格 set 的次数。`;
    case 'out-of-memory':
      return `${PRE(version)}执行内存不足。减少一次写入的格数，或改用更省内存的写法。`;
    case 'output-too-large':
      return `${PRE(version)}存档或报告超过大小上限。减少写入的格数。`;
    case 'crashed': {
      const detail = result.detail;
      if (detail !== undefined) {
        const counts =
          detail.calls === undefined
            ? ''
            : `；报告里有 ${String(detail.calls)} 次调用` +
              (detail.overlaps === undefined ? '' : `、${String(detail.overlaps)} 处重叠`);
        return (
          `${PRE(version)}本次执行结果无法返回：调用记录数据 ${formatBytes(detail.reportBytes)}，` +
          `超过 ${formatBytes(detail.limitBytes)} 上限${counts}。` +
          `请减少逐格 set/box 手写、改用构件（walls / floorPlate / roof 等），或把重复的逐格调用合并到循环里后重试。`
        );
      }
      return `${PRE(version)}执行进程异常退出。请检查代码（例如栈溢出、死循环）后重试。`;
    }
    case 'too-large':
      return `${PRE(version)}代码 ${String(result.bytes)} 字节，超过上限 ${String(result.limit)} 字节，没有执行。请精简代码后重试。`;
    case 'assets-too-large': {
      const what =
        result.reason === 'documents-count'
          ? `${String(result.documents)} 份草模文档，超过 ${String(result.limit)} 份上限`
          : result.reason === 'document-bytes'
            ? `单份草模文档 ${formatBytes(result.bytes)}，超过 ${formatBytes(result.limit)} 上限`
            : `草模文档合计 ${formatBytes(result.bytes)}，超过 ${formatBytes(result.limit)} 上限`;
      return `${PRE(version)}${what}，没有执行。请减少登记或导入的草模文档后重试。`;
    }
    case 'unsupported':
      return `${PRE(version)}本机没有可用的 bwrap，无法执行：${result.reason}`;
  }
}

function runFailureStatus(result: Exclude<RunResult, { kind: 'ok' }>): CheckStatus {
  switch (result.kind) {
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
    case 'unsupported':
      return 'sandbox-unsupported';
  }
}

function consoleCount(report: ChildReport): number {
  // consoleTruncated 是被丢弃的条数；模型看到的"条数"按尝试写入的总数算，避免漏报。
  return report.console.length + report.consoleTruncated;
}

function runSummaryOfOk(result: OkRun, grid: Grid): RunSummary {
  const bounds = grid.bounds();
  const box: [number, number, number, number, number, number] =
    bounds === undefined
      ? [0, 0, 0, 0, 0, 0]
      : [bounds.min[0], bounds.min[1], bounds.min[2], bounds.max[0], bounds.max[1], bounds.max[2]];
  // 新报告按完整概览分类；旧截断报告仅记保留项的已知分类，未知项数量在工具文本说明。
  const same =
    result.report.overlapSummary?.sameLayer ?? result.report.overlaps.filter((o) => o.kind === 'same-layer').length;
  const cross =
    result.report.overlapSummary?.crossLayer ?? result.report.overlaps.filter((o) => o.kind === 'cross-layer').length;
  return {
    kind: 'ok',
    hash: result.hash,
    cells: grid.size,
    bounds: box,
    calls: result.report.calls,
    overlaps: { sameLayer: same, crossLayer: cross },
    console: consoleCount(result.report),
    // sandbox 用 performance.now() 计时，是小数；store 的 RunSummary.wallMs 要整数（MODEL-SPEC §7.3）。
    wallMs: Math.round(result.wallMs),
  };
}

function runSummaryOfFailure(result: Exclude<RunResult, { kind: 'ok' }>): RunSummary | null {
  switch (result.kind) {
    case 'build-error': {
      const error = result.report.error;
      return {
        kind: 'build-error',
        error: {
          name: error?.name ?? 'Error',
          message: error?.message ?? '(无法读取 message)',
          line: error?.line ?? 0,
          column: error?.column ?? 0,
        },
        console: consoleCount(result.report),
        wallMs: Math.round(result.wallMs),
      };
    }
    case 'timeout':
    case 'out-of-memory':
    case 'output-too-large':
    case 'crashed':
      return {
        kind: result.kind,
        stderrHead: result.stderrHead.slice(0, 2000),
        wallMs: Math.round(result.wallMs),
        ...(result.detail === undefined ? {} : { detail: result.detail }),
      };
    case 'too-large':
      return { kind: 'too-large', bytes: result.bytes, limit: result.limit };
    case 'assets-too-large':
      return {
        kind: 'assets-too-large',
        reason: result.reason,
        documents: result.documents,
        bytes: result.bytes,
        limit: result.limit,
      };
    case 'unsupported':
      return null;
  }
}

/** 按 API 名计数（次数降序由 facts 的 usedLine 负责，这里只要计数）。 */
function countApiCalls(calls: readonly CallDef[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const call of calls) out[call.api] = (out[call.api] ?? 0) + 1;
  return out;
}

/** 执行成功后的全部测量（AGENT-SPEC §5）：与 facts.formatMeasures 的输入同源。 */
export function measureAll(grid: Grid, registry: BlockRegistry): MeasureInput {
  const cells = [...grid.cells()];
  const calls = grid.calls();
  const callById = new Map(calls.map((c) => [c.id, c]));
  const roofIds = calls.filter((c) => c.api === 'roof').map((c) => c.id);
  const roofIdSet = new Set(roofIds);
  const cellsByCall = new Map<number, Cell[]>();
  for (const c of cells) {
    const list = cellsByCall.get(c.call);
    if (list === undefined) cellsByCall.set(c.call, [c]);
    else list.push(c);
  }
  const rawSeams = measureSeams(grid);
  const frameAir = frameAirSeams(grid, rawSeams, calls, registry.table);
  const reachTargets = reachTargetsByCall(grid, registry);
  const apiById = new Map(calls.map((c) => [c.id, c.api]));

  // 呈现层事实 1：存档里 y ≤ 0 的实体格（决策 #21 约定 y=0 是地表，构件不应写到这里）。
  const belowByCall = new Map<number, number>();
  for (const c of cells) if (c.y <= 0) belowByCall.set(c.call, (belowByCall.get(c.call) ?? 0) + 1);
  const belowGround = {
    cells: [...belowByCall.values()].reduce((a, b) => a + b, 0),
    sources: [...belowByCall]
      .sort((a, b) => b[1] - a[1] || a[0] - b[0])
      .slice(0, 3)
      .map(([id]) => `${apiById.get(id) ?? '?'}#${String(id)}`),
  };

  // 呈现层事实 2：每个 walls 调用的围合内部，墙顶以上被 roof / floorPlate 覆盖的列占比。
  // 用调用自身格子的包围盒内缩一格近似 inner footprint；不改 analysis 的屋面定义。
  const coveredByColumn = new Map<string, number>();
  for (const c of cells) {
    const api = apiById.get(c.call);
    if (api !== 'roof' && api !== 'floorPlate') continue;
    const k = `${String(c.x)},${String(c.z)}`;
    const previous = coveredByColumn.get(k);
    if (previous === undefined || c.y > previous) coveredByColumn.set(k, c.y);
  }
  const wallCoverage: {
    callId: number;
    line: number;
    minX: number;
    maxX: number;
    minZ: number;
    maxZ: number;
    covered: number;
    total: number;
  }[] = [];
  for (const call of calls) {
    if (call.api !== 'walls') continue;
    const wc = cellsByCall.get(call.id) ?? [];
    if (wc.length === 0) continue;
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    let wallTop = -Infinity;
    for (const c of wc) {
      if (c.x < minX) minX = c.x;
      if (c.x > maxX) maxX = c.x;
      if (c.z < minZ) minZ = c.z;
      if (c.z > maxZ) maxZ = c.z;
      if (c.y > wallTop) wallTop = c.y;
    }
    const innerX0 = minX + 1;
    const innerX1 = maxX - 1;
    const innerZ0 = minZ + 1;
    const innerZ1 = maxZ - 1;
    if (innerX0 > innerX1 || innerZ0 > innerZ1) continue;
    let total = 0;
    let covered = 0;
    for (let x = innerX0; x <= innerX1; x += 1)
      for (let z = innerZ0; z <= innerZ1; z += 1) {
        total += 1;
        const top = coveredByColumn.get(`${String(x)},${String(z)}`);
        if (top !== undefined && top > wallTop) covered += 1;
      }
    wallCoverage.push({
      callId: call.id,
      line: call.line,
      minX: innerX0,
      maxX: innerX1,
      minZ: innerZ0,
      maxZ: innerZ1,
      covered,
      total,
    });
  }

  return {
    calls,
    floating: measureFloating(grid, { tag: (c) => roofIdSet.has(c.call) }),
    seams: { cells: rawSeams.cells - frameAir.cells, groups: rawSeams.groups.filter((g) => !frameAir.removed.has(g)) },
    seamFrameAir: { cells: frameAir.cells, groups: frameAir.removed.size },
    reachTargets,
    reach: measureReach(grid, registry, { targets: reachTargets.targets.map((t) => t.cell) }),
    roofs: roofIds.map((id) => {
      const call = callById.get(id);
      const materials =
        call === undefined ? new Set<string>() : roofSurfaceMaterials(call, cellsByCall.get(id) ?? [], registry.table);
      return {
        callId: id,
        profile: measureRoofProfile(grid, (c) => c.call === id && materials.has(c.state.canonical)),
      };
    }),
    belowGround,
    symmetry: measureSymmetry(grid, { glass: (c) => c.state.name.includes('glass') }),
    wallCoverage,
  };
}

function boundsText(grid: Grid): string {
  const bounds = grid.bounds();
  if (bounds === undefined) return '无';
  const point = (p: readonly [number, number, number]): string => `(${String(p[0])},${String(p[1])},${String(p[2])})`;
  return `${point(bounds.min)}–${point(bounds.max)}`;
}

function consoleSection(report: ChildReport): string {
  const shown = report.console.length;
  const dropped = report.consoleTruncated;
  if (shown === 0 && dropped === 0) return 'console（0 条）。';
  const lines = report.console.map((entry) => `  [${entry.level}] ${entry.text}`);
  if (dropped > 0) lines.push(`  …另有 ${String(dropped)} 条被丢弃`);
  return [`console（${String(consoleCount(report))} 条）：`, ...lines].join('\n');
}

const FURNITURE_REASON_MAX = 120;

function furnitureId(item: DiffItem): string {
  const raw = item.expectedId ?? item.actualId ?? item.id;
  return raw.startsWith('furniture:') ? raw.slice('furniture:'.length) : raw;
}

function furnitureReason(item: DiffItem): string {
  if (item.reason === null || (item.status !== 'fail' && item.status !== 'unverified')) return '';
  const reason =
    item.reason.length > FURNITURE_REASON_MAX ? `${item.reason.slice(0, FURNITURE_REASON_MAX - 1)}…` : item.reason;
  return `：${reason.replace(/\s*\n\s*/g, ' ')}`;
}

/** 家具核对摘要：仅报告，不进入 submit / gates；非 pass 项最多列 8 行。 */
function formatFurnitureCheck(items: readonly DiffItem[]): string {
  const counts = { pass: 0, fail: 0, missing: 0, extra: 0, unverified: 0 };
  for (const item of items) counts[item.status] += 1;
  const header =
    `家具核对（仅报告）：pass ${String(counts.pass)} / fail ${String(counts.fail)} / ` +
    `missing ${String(counts.missing)} / extra ${String(counts.extra)}` +
    (counts.unverified > 0 ? ` / unverified ${String(counts.unverified)}` : '');
  const details = items
    .filter((item) => item.status !== 'pass')
    .slice(0, 8)
    .map((item) => `- ${item.status.toUpperCase()} furniture ${furnitureId(item)}${furnitureReason(item)}`);
  return [header, ...details].join('\n');
}

// PGAR 已合并同坐标的写入，必须从合成时的源记录核对被空气整组吞掉的设施。
function fixtureFeedback(report: ChildReport, grid: Grid): { warning?: string; blocker?: string } {
  if (!report.overlapSummary) return { blocker: '缺少完整合成记录，无法核实功能件保留。' };
  const masked = report.overlapSummary.maskedFixtures;
  if (!masked) return {};
  const counts = new Map<string, number>();
  for (const cell of grid.cells()) counts.set(cell.state.name, (counts.get(cell.state.name) ?? 0) + 1);
  const lineOf = (n: number) => (n > 0 ? '第' + String(n) + '行' : '行号未知');
  const samples = masked.samples.map(
    ({ block, point, line, carveLine }) =>
      block +
      ' ' +
      JSON.stringify(point) +
      ' ' +
      lineOf(line) +
      ' 被 ' +
      lineOf(carveLine) +
      ' 的挖空覆盖，全稿同种剩 ' +
      String(counts.get(block) ?? 0) +
      ' 格。',
  );
  const warning =
    '实物保留检查发现 ' +
    String(masked.cells) +
    ' 格后写的功能件仍是空气。\n' +
    samples.join('\n') +
    '\n保留必要用途，避开挖空范围，或只让回填处最后的 set/box 也显式使用 "opening" 层。先修生成逻辑，再核对通行和使用面。不要删掉功能来过检。';
  // 同类仍存在时，裁切可能出于设计意图。仅拦截有明确写入且最终连一格都没留下的样本。
  return masked.samples.some((item) => !counts.has(item.block)) ? { blocker: warning } : { warning };
}

function successText(
  version: number,
  grid: Grid,
  report: ChildReport,
  measuresText: string,
  gateLines: readonly string[],
  conformanceLines: readonly string[],
  furnitureLines: readonly string[],
  extraLines: readonly string[],
  provenanceLines: readonly string[],
): string {
  // 概览独立于裁剪后的明细；旧报告缺概览时明确省略数与未知分类，不补猜。
  const first =
    `${PRE(version)}执行成功，${String(grid.size)} 格，包围盒 ${boundsText(grid)}，调用 ${String(report.calls)} 次。` +
    formatOverlaps(report.overlaps, grid.calls(), {
      summary: report.overlapSummary,
      overlapsTruncated: report.overlapsTruncated,
    });
  const construction = constructionHint(grid.calls());
  return [
    first,
    ...gateLines,
    ...conformanceLines,
    ...furnitureLines,
    ...extraLines,
    ...provenanceLines,
    ...(construction === null ? [] : [construction]),
    measuresText,
    consoleSection(report),
  ].join('\n');
}

/**
 * 执行一次 check_code。预检与执行的宿主缺陷（SandboxError）都归 `internal-error`，
 * runner 据此停止；非 SandboxError 的异常不可预期，直接抛出由入口统一记录。
 */
export async function checkCode(input: CheckInput, deps: CheckDeps): Promise<CheckResult> {
  const started = deps.clock();
  throwIfAborted(deps.signal);
  const parsed = deps.interfaces === undefined ? undefined : interfaceSpecsSchema.safeParse(deps.interfaces);
  if (parsed !== undefined && !parsed.success) {
    return {
      status: 'internal-error',
      text: `${PRE(input.version)}指定接口配置无效，没有执行：${parsed.error.issues.map((issue) => `${issue.path.join('.')}：${issue.message}`).join('；')}`,
      precheck: null,
      run: null,
      archive: undefined,
      apiCalls: undefined,
      measures: undefined,
      wallMs: deps.clock() - started,
    };
  }

  let checked: PrecheckResult;
  try {
    throwIfAborted(deps.signal);
    const precheckPromise = deps.prechecker.check(
      input.code,
      deps.signal === undefined ? undefined : { signal: deps.signal },
    );
    checked = await raceWithAbort(precheckPromise, deps.signal);
    throwIfAborted(deps.signal);
  } catch (error) {
    if (deps.signal?.aborted === true) throw checkAbortError();
    if (isSandboxError(error)) {
      return {
        status: 'internal-error',
        text: `${PRE(input.version)}类型预检内部错误：${error.message}`,
        precheck: null,
        run: null,
        archive: undefined,
        apiCalls: undefined,
        measures: undefined,
        wallMs: deps.clock() - started,
      };
    }
    throw error;
  }

  const precheck = summarizePrecheck(checked);
  if (checked.kind !== 'ok') {
    return {
      status: precheckStatus(checked),
      text: precheckText(input.version, checked),
      precheck,
      run: null,
      archive: undefined,
      apiCalls: undefined,
      measures: undefined,
      wallMs: deps.clock() - started,
    };
  }

  let result: RunResult;
  try {
    throwIfAborted(deps.signal);
    // M1c 资产通道：会话里登记的草模文档 + 宿主颜色候选（调用方每次 run 缓存一次）随输入透传。
    // 没有文档时不发 assets，child 输入与协议 v1 的既有形状一致。
    const documents = input.massingDocuments ?? [];
    const assets: RunInput['assets'] | undefined =
      documents.length === 0 ? undefined : { documents, colorCandidates: deps.massingColorCandidates?.() ?? [] };
    const runInput: RunInput = {
      code: input.code,
      seed: input.seed,
      ...(assets === undefined ? {} : { assets }),
    };
    const runPromise =
      deps.signal === undefined ? deps.runCode(runInput) : deps.runCode(runInput, { signal: deps.signal });
    result = await raceWithAbort(runPromise, deps.signal);
    throwIfAborted(deps.signal);
  } catch (error) {
    if (deps.signal?.aborted === true) throw checkAbortError();
    if (isSandboxError(error)) {
      return {
        status: 'internal-error',
        text: `${PRE(input.version)}沙箱内部错误：${error.message}`,
        precheck,
        run: null,
        archive: undefined,
        apiCalls: undefined,
        measures: undefined,
        wallMs: deps.clock() - started,
      };
    }
    throw error;
  }

  if (result.kind !== 'ok') {
    return {
      status: runFailureStatus(result),
      text: runFailureText(input.version, result),
      precheck,
      run: runSummaryOfFailure(result),
      archive: undefined,
      apiCalls: undefined,
      measures: undefined,
      wallMs: deps.clock() - started,
    };
  }

  const grid = readArchive(deps.registry.table, result.archive).grid;
  let interfaces: readonly InterfaceResult[] | undefined;
  let interfaceLines: readonly string[] = [];
  if (parsed !== undefined) {
    try {
      interfaces = diagnoseInterfaces(grid, deps.registry, parsed.data);
      interfaceLines = formatInterfaces(interfaces);
    } catch (error) {
      interfaceLines = [`执行成功，但接口分析不可用：${errorReason(error)}`];
    }
  }
  let measures: MeasureInput | undefined;
  let measureError: string | null = null;
  let measuresText: string;
  try {
    measures = measureAll(grid, deps.registry);
    measuresText = formatMeasures(measures);
  } catch (error) {
    measures = undefined;
    measureError = errorReason(error);
    measuresText = `执行成功，但测量/分析不可用：${measureError}`;
  }
  // 质量事实独立降级：失败只多一行提示，不改变 measurement-error / gates-error 语义或 gates 判定。
  if (measures !== undefined) {
    let quality: MeasureQuality | undefined;
    try {
      const facts = measureQualityFacts(grid, deps.registry);
      if (facts !== undefined) quality = { facts };
    } catch (error) {
      quality = { unavailable: errorReason(error) };
    }
    if (quality !== undefined) {
      const withQuality: MeasureInput = { ...measures, quality };
      try {
        measuresText = formatMeasures(withQuality);
        measures = withQuality;
      } catch (error) {
        // 质量摘要格式化异常同样只降级质量提示，保留原始测量文本。
        const unavailable: MeasureInput = { ...measures, quality: { unavailable: errorReason(error) } };
        try {
          measuresText = formatMeasures(unavailable);
          measures = unavailable;
        } catch {
          // 原始 measures 与 measuresText 保留。
        }
      }
    }
  }
  const gateConfig = deps.gates;
  let gates: GateOutcome | undefined;
  let gateLines: readonly string[] = [];
  let gateError: string | null = null;
  if (gateConfig !== undefined) {
    if (measures === undefined) {
      gateLines = [`执行成功，但门槛判定不可用：${measureError ?? '测量/分析不可用'}`];
    } else {
      try {
        gates = evaluateGates(gateConfig, {
          qualityFacts: measures.quality !== undefined && 'facts' in measures.quality ? measures.quality.facts : null,
          grid,
          calls: measures.calls,
          symmetry: measures.symmetry,
          reach: measures.reach,
          reachTargets: measures.reachTargets,
          registry: deps.registry,
        });
        gateLines = gatesLines(gateConfig, gates, configuredGateCount(gateConfig));
      } catch (error) {
        gates = undefined;
        gateError = errorReason(error);
        gateLines = [`执行成功，但门槛判定不可用：${gateError}`];
      }
    }
  }
  // 只请求一次本版报告。即使显式指定主表，宿主仍需写出证据并可返回家具专项。
  let feedback: ArchiveFeedback | undefined;
  try {
    feedback = deps.onCheckArchive?.(result.archive) ?? undefined;
  } catch {
    // 宿主自行记录影子自证失败，不中断当前检查。
  }
  throwIfAborted(deps.signal);
  // 主表与家具专项独立降级，只有实际需要回退时才提取对象，成功的结果在本轮共享。
  let objects: ReturnType<typeof extractAsBuiltObjects> | undefined;
  const asBuilt = () => (objects ??= extractAsBuiltObjects(grid, deps.registry));
  let conformance: DiffReport | undefined;
  let conformanceLines: readonly string[] = [];
  let furnitureLines: readonly string[] = [];
  const canonicalReport = deps.conformanceReport ?? feedback?.report ?? null;
  const expected = deps.expectedObjects ?? [];
  if (canonicalReport !== null || expected.length > 0) {
    try {
      const report = canonicalReport ?? diffObjects(expected, asBuilt());
      conformanceLines = [formatConformanceSummary(report)];
      conformance = report;
    } catch (error) {
      conformanceLines = [`一致性检查不可用：${errorReason(error)}`];
    }
  }
  // 家具核对与一致性同口径：report-only，异常只降级为一行提示，不改变 check 状态。
  const expectedFurniture = deps.expectedFurniture ?? [];
  if ((feedback?.furnitureItems?.length ?? expectedFurniture.length) > 0) {
    try {
      const items = feedback?.furnitureItems ?? diffFurnitureObjects(expectedFurniture, asBuilt(), deps.registry.table);
      furnitureLines = [formatFurnitureCheck(items)];
    } catch (error) {
      furnitureLines = [`家具核对不可用：${errorReason(error)}`];
    }
  }
  // 骨架通过后仍可能存在方案偏差，避免同时告诉施工模型直接提交与修正阻断。
  const warnings = [...(feedback?.routeWarnings ?? []), ...(feedback?.materialWarnings ?? [])];
  if (gates?.passed && (conformance || furnitureLines.length || warnings.length)) {
    const issues = conformance?.items.filter((i) => i.severity === 'hard' && i.status !== 'pass') ?? [];
    const advice =
      issues.length > 0 || warnings.length > 0
        ? '先修正下方方案偏差。若是追加装饰导致墙、板或洞口识别变化，撤回相应改动，保留已核准的初稿结构。'
        : '逐项核对家具、动线和室外细节，按确认方案完成后看图并 submit。不要重复修改已通过的构件。';
    gateLines = [...gateLines.slice(0, 1), advice];
  }
  // 包络来源 lint：只加模型可见 warning，不并入 gates / measures / submit；顺序在门槛与一致性之后、测量之前。
  let provenanceLines: readonly string[];
  try {
    provenanceLines = envelopeProvenanceWarnings(measures?.calls ?? grid.calls());
  } catch (error) {
    provenanceLines = [`执行成功，但包络来源检查不可用：${errorReason(error)}`];
  }
  let elevation: Elevation | undefined;
  let placementWarning: string | undefined;
  let seamWarning: string | undefined;
  let unstableSupport: string | undefined;
  if (deps.requireRetention) {
    const report = measureRetention(grid, deps.strictBell, deps.refill);
    if (report.count) {
      unstableSupport = retentionHint(report);
      provenanceLines = [unstableSupport, ...provenanceLines];
    }
  }
  const cleared = deps.refill ? result.report.overlapSummary?.clearedFixtures : undefined;
  if (cleared) {
    const examples = cleared.samples.map(
      (x) => x.block + ' ' + JSON.stringify(x.point) + ' 写入行 ' + String(x.line) + '，清除行 ' + String(x.carveLine),
    );
    provenanceLines = [
      '同层复查。' +
        String(cleared.cells) +
        ' 格 opening 功能件随后被同层空气清除。核对是否有意移除，交付只描述实际留下的物品。若应保留，先完成所有挖空，最后写入回填件。行号 0 表示未知。\n' +
        examples.join('\n'),
      ...provenanceLines,
    ];
  }
  if (deps.fixtureAudit) {
    const feedback = fixtureFeedback(result.report, grid);
    if (feedback.blocker) {
      unstableSupport = [feedback.blocker, ...(unstableSupport ? [unstableSupport] : [])].join('\n');
      provenanceLines = [feedback.blocker, ...provenanceLines];
    } else if (feedback.warning) provenanceLines = [feedback.warning, ...provenanceLines];
  }
  if (deps.inspectAssembly) {
    try {
      const placement = measurePlacementRisks(grid, {
        separateDetachedWalls: deps.requireWallSupport === true,
        checkControls: deps.conciseHints === true,
        checkSurvival: deps.checkSurvival === true,
        checkPlants: deps.checkPlants === true,
      });
      unstableSupport ??= placementHint(
        placement.filter(
          (r) =>
            r.kind === 'gravity' ||
            r.kind === 'scaffold' ||
            r.kind === 'detachedWall' ||
            r.kind === 'detachedControl' ||
            r.kind === 'crop',
        ),
      );
      const risks = placementHint(deps.requireRetention ? placement.filter((r) => r.kind !== 'pair') : placement);
      if (deps.conciseHints && placement.some((r) => r.kind === 'lid'))
        provenanceLines = [
          '请在拍照前修正箱盖上方的阻挡格，确认从操作侧能打开。若委托明确要求封闭，请记录未能打开。',
          ...provenanceLines,
        ];
      if (risks) placementWarning = risks;
      if (risks) provenanceLines = [...provenanceLines, '空地试放风险，按最终格检查。优先修复。\n' + risks];
      if (deps.inspectSeams) {
        seamWarning = [diagonalSeamHint(grid), slabSeamHint(grid)].filter(Boolean).join('\n');
        if (seamWarning) provenanceLines = [seamWarning, ...provenanceLines];
      }
      const hint = assemblyGapHint(grid);
      if (hint) provenanceLines = [...provenanceLines, hint];
      provenanceLines = [...provenanceLines, ...interactionHints(grid, deps.registry), ...joineryHints(grid)];
    } catch (error) {
      provenanceLines = [...provenanceLines, '上下构件连接检查不可用。' + errorReason(error)];
    }
    try {
      elevation = elevationToReview(measureElevations(grid));
    } catch (error) {
      provenanceLines = [...provenanceLines, '立面观察方向不可用。' + errorReason(error)];
    }
  }
  throwIfAborted(deps.signal);
  if (deps.conciseHints && gates?.passed) {
    gateLines = [
      ...gateLines.slice(0, 1),
      unstableSupport
        ? '当前稿有构件留存风险，先修复并重查，不能提交。'
        : '骨架达标。仍须复核真实去程、使用位、远景与近景。',
    ];
  }
  // 测量 / 门槛异常仍是可审计的执行结果（run / archive / 文本保留），但不能当成功检查通过 submit。
  const status: CheckStatus = measureError !== null ? 'measurement-error' : gateError !== null ? 'gates-error' : 'ok';
  return {
    status,
    text: successText(
      input.version,
      grid,
      result.report,
      measuresText,
      gateLines,
      [...conformanceLines, ...warnings],
      furnitureLines,
      interfaceLines,
      provenanceLines,
    ),
    precheck,
    run: runSummaryOfOk(result, grid),
    archive: result.archive,
    apiCalls: countApiCalls(grid.calls()),
    measures,
    ...(gates === undefined ? {} : { gates }),
    ...(interfaces === undefined ? {} : { interfaces }),
    ...(conformance === undefined ? {} : { conformance }),
    ...(elevation === undefined ? {} : { elevation }),
    ...(placementWarning ? { placementWarning } : {}),
    ...(seamWarning ? { seamWarning } : {}),
    ...(unstableSupport ? { unstableSupport } : {}),
    wallMs: deps.clock() - started,
  };
}

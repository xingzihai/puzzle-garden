/* check 缓存、事件写入与工具分发同属一轮工具执行状态，拆分另立任务。 */
/**
 * 一轮里的工具分发与交付（AGENT-SPEC §4、§3.2、§4.4；C12、C13、C14）。runner.ts 的一部分，拆出以控制文件长度。
 *
 * 负责：按序执行一个响应里的全部 tool_call，写 tool.call / tool.result / code.version / check.result /
 *   render.result / versions.render / submit 事件，产出 tool 消息与本轮图片块；提交通过后同轮其余调用回"已提交，未执行"；
 *   坏参数（被替换为 "{}" 的截断 JSON）不执行；提交窗口内只停用 massing（其余工具放行，便于末轮修复核对）；
 *   同轮多次看图只渲染最后一次；edit_code 成功后自动 check_code，并按（草稿版本、seed、草模文档）复用重复检查。
 *   交付：用 `DEFAULT_REQUESTS.deliver` 渲染、写 delivery/ 与 delivery 事件，渲染失败写 renderMissing。
 * 不负责：主循环、护栏、模型请求与事实行（runner.ts）；工具本身的逻辑（tools/*）。
 * 状态放在调用方传入的 `ToolState` 里（STANDARDS §2：不用模块级可变状态）。
 */

import { createHash } from 'node:crypto';

import type { QualityFacts } from '@pg/analysis/quality-facts';
import type { MassingDocument } from '@pg/geometry';
import type { Message, ToolCall } from '@pg/llm/schema';
import { decodeFramePng } from '@pg/render/png';
import type { RenderRequest, RenderResult, RenderVersion, ViewName } from '@pg/render/render';
import { DEFAULT_REQUESTS } from '@pg/render/render';
import { MAX_CODE_BYTES } from '@pg/sandbox/run';
import { canonicalJson } from '@pg/store/canonical-json';
import type { PrecheckSummary, Ref, RunSummary, StopReason } from '@pg/store/events';
import type { RunWriter } from '@pg/store/run-dir';

import { abortError, isAbortError, raceWithAbort } from './abort.ts';
import { checkRiskOf, checkRiskText } from './facts.ts';
import type { CheckOutcome, MeasureInput } from './facts.ts';
import type { GateOutcome } from './gates.ts';
import { aligned, alignmentHint, type Alignment } from './prompt/observer.ts';
import { conceptHint, conceptStep, type ConceptStage } from './prompt/concepts.ts';
import { parseInspection, INSPECTION_PROMPT } from './prompt/inspection.ts';
import { studioCritique, studioRepairs, visualPredictions, type StudioRepairs } from './prompt/studio.ts';
import { createProgressState, recordProgress } from './progress.ts';
import type { ProgressState } from './progress.ts';
import type { ToolCallSummary } from './guards/types.ts';
import { runMassingTool } from './massing/host.ts';
import type { MassingToolHost } from './massing/host.ts';
import { initialMassingState } from './massing/tool.ts';
import type { MassingRunState } from './massing/tool.ts';
import type { TargetBudget } from './target.ts';
import { checkCode } from './tools/check.ts';
import type { CheckDeps, CheckResult, CheckStatus } from './tools/check.ts';
import { mentionsNight, nightFrameFeedback } from './tools/lighting.ts';
import { editCode, lineCount, readCode, writeCode } from './tools/code-edit.ts';
import type { Draft, Edit } from './tools/code-edit.ts';
import { PREFLIGHT_PROMPT, probeBuilding, routePreflight } from './tools/probe.ts';
import type { ProbeBox, ProbeInput, ProbePoint, ProbeSection } from './tools/probe.ts';
import { applyPlanAction, initialPlanState } from './tools/plan.ts';
import type { PlanAction, PlanState } from './tools/plan.ts';
import { readMassing } from './tools/read-massing.ts';
import { TOOL_ARGS, TOOL_NAMES } from './tools/schemas.ts';
import type { ToolName } from './tools/schemas.ts';
import { normalizeToolCalls } from './tool-calls.ts';
import { submit } from './tools/submit.ts';
import { viewBuilding } from './tools/view.ts';
import type { ViewCache, ViewContentPart, ViewInput } from './tools/view.ts';

export const NOT_EXECUTED_INVALID_JSON = '参数不是合法 JSON（可能被输出上限截断），没有执行。';
export const NOT_EXECUTED_SUBMITTED = '已提交，未执行';
export const WINDOW_BLOCKED = '提交窗口内不可用';
export const VIEW_SUPERSEDED = '本轮已有看图请求，以最后一次为准。';
export const TOOL_ABORTED_TEXT = '工具执行被中止（cancelled），结果未计入。';
export const NOT_EXECUTED_CANCELLED = '本轮已取消（cancelled），未执行。';
export function notExecutedStopped(reason: StopReason): string {
  return `本轮已停止（${reason}），未执行。`;
}

/** 用函数读取避免 TS 在 await 后沿用旧的 aborted=false 收窄。 */
function signalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

const encoder = new TextEncoder();

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** 最近一次执行成功的存档。 */
export interface OkArchive {
  readonly version: number;
  readonly hash: string;
  readonly archive: Uint8Array;
  readonly ref: Ref;
}

export interface LastCheck {
  readonly version: number;
  readonly outcome: CheckOutcome;
  readonly hash?: string;
  /** 配了 `--gates` 时最近一次执行成功 check 的门槛判定（AGENT-SPEC §5.1）。 */
  readonly gates?: GateOutcome;
}

/** 上一次 check 的安全去重缓存；同一草稿内容 / seed / 草模文档内容 / 检查上下文下事实相同。 */
export interface CachedCheckResult {
  readonly key: string;
  readonly status: CheckStatus;
  readonly text: string;
  readonly precheck: PrecheckSummary;
  readonly run: RunSummary | null;
  readonly archive: Uint8Array | undefined;
  readonly apiCalls: Readonly<Record<string, number>> | undefined;
  readonly measures: MeasureInput | undefined;
  readonly gates: GateOutcome | undefined;
  readonly elevation: CheckResult['elevation'];
  readonly placementWarning: CheckResult['placementWarning'];
  readonly seamWarning?: string;
  readonly unstableSupport?: string;
}

/** 可复用的稳定检查结果：代码级确定性结果；超时 / 崩溃 / 宿主 / 测量 / 门槛异常不缓存，允许重试。 */
const CACHEABLE_CHECK_STATUSES: ReadonlySet<CheckStatus> = new Set([
  'ok',
  'precheck-failed',
  'precheck-too-large',
  'build-error',
  'run-too-large',
  'run-output-too-large',
  'run-assets-too-large',
]);

/** 跨轮的可变 run 状态（工具这一侧）。 */
export interface ToolState {
  draft: Draft;
  lastCheck: LastCheck | null;
  /** 最近一次实际执行的 check 缓存（按草稿内容 / seed / 草模文档内容 / 检查上下文键去重）。 */
  lastCheckResult: CachedCheckResult | null;
  lastOk: OkArchive | null;
  lastViewVersion: number | null;
  walkSeenVersion?: number;
  predictions?: string;
  concept?: ConceptStage;
  ballot?: '甲' | '乙' | '重提';
  revisions?: number;
  mayDefer?: boolean;
  /** v8 独立核对只对同稿和同一沿线取景有效。 */
  requireAlignment?: boolean;
  alignment?: { version: number; result: Alignment | undefined };
  /** 外景随稿失效。室内还必须绑定同一次有效的实际机位。 */
  shots?: { version: number; turns: Map<string, number>; urls: Map<string, string> };
  verdict?: { version: number; decision: 'keep' | 'revise' | 'pending'; report: string };
  repairs?: StudioRepairs;
  /** 仅为开工前输入，严禁用作通行凭据。 */
  preflight?: { turn: number; points: readonly ProbePoint[]; text: string };
  /** 模型明确走通过的路径，供改稿后提前检查回归。不能充当新稿的提交凭据。 */
  itinerary?: readonly ProbePoint[];
  /** 上次实测路线在哪一稿仍走得通。跨稿保留失败次数，避免把新支线误当必达目标。 */
  itineraryVersion?: number;
  failedItineraries?: number;
  accessIntervention?: number;
  seamIntervention?: number;
  inspections?: { readonly version: number; readonly count: number };
  routeHint?: { readonly turn: number; readonly version: number; readonly text: string };
  /** 仅记录当前模型最后一次成功的有向行走检查。 */
  route?: { readonly version: number; readonly proof: string; readonly walk?: RenderRequest['walk'] };
  /** 双视角全景第一次注入的轮次。当前轮工具还读不到同轮返回的图。 */
  panorama?: { readonly version: number; readonly turn: number };
  reviewedFacts?: { readonly version: number; readonly facts: QualityFacts };
  /** 当前请求上下文实际保留的图片 base64 字节与张数（由 runner 按消息重算）。 */
  imageBytes: number;
  images: number;
  inWindow: boolean;
  renderVersionWritten: boolean;
  /** 本阶段的设计文档；write_design 整体替换，deliver 时写进交付。 */
  design: string;
  /** 最后一次被解析的 submit 的交付说明；deliver 时写进交付。 */
  note: string;
  /** 本会话已登记的草模文档（M1c 默认空）；M2 的 massing 工具成功登记后写入，随 check 透传。 */
  massingDocuments: MassingDocument[];
  /** massing 子运行状态：序号每启动一次 +1（失败也计数），成功记录供复用与 read_massing。 */
  massing: MassingRunState;
  /** 施工计划 / must 清单 / 冲突；只记录，不改变 submit。 */
  plan: PlanState;
  /** 确定性进度状态：只用于下一轮事实行的软提示，不参与护栏、预算或 submit。 */
  progress: ProgressState;
}

export function initialToolState(seedCode?: string): ToolState {
  return {
    draft: seedCode === undefined || seedCode.trim() === '' ? { code: '', version: 0 } : { code: seedCode, version: 1 },
    lastCheck: null,
    lastCheckResult: null,
    lastOk: null,
    lastViewVersion: null,
    imageBytes: 0,
    images: 0,
    inWindow: false,
    renderVersionWritten: false,
    design: '',
    note: '',
    massingDocuments: [],
    massing: initialMassingState(),
    plan: initialPlanState(),
    progress: createProgressState(),
  };
}

export interface ToolContext {
  readonly studio?: boolean;
  readonly selection?: boolean;
  readonly observer?: boolean;
  readonly legacyPassage?: boolean;
  readonly sweepPassage?: boolean;
  readonly doorPassage?: boolean;
  readonly inspectOutline?: boolean;
  readonly diagonal?: boolean;
  readonly illumination?: boolean;
  readonly nightReview?: boolean;
  readonly focusLight?: boolean;
  readonly inspectNightFrame?: boolean;
  readonly waypointLight?: boolean;
  readonly identityReview?: boolean;
  readonly preflight?: boolean;
  readonly requireStableSupport?: boolean;
  readonly requireRoute?: boolean | 'built';
  readonly requireRoundTrip?: boolean;
  /** 新运行缺省采用现行版本，旧记录回放时显式指定原版本。 */
  readonly routeView?: NonNullable<ProbeInput['routeView']>;
  readonly store: RunWriter;
  readonly turn: number;
  readonly seed: number;
  readonly check: CheckDeps;
  readonly render: (
    archive: Uint8Array,
    request: RenderRequest,
    options?: { readonly signal?: AbortSignal },
  ) => Promise<RenderResult>;
  readonly clock: () => number;
  readonly cache: ViewCache;
  /** 本阶段是否要求先写设计文档（`--require-design`，AGENT-SPEC §4.5）。 */
  readonly requireDesign: boolean;
  /** 经确认的方案只读，模型即使手工发出未公开的写调用也不能覆盖。 */
  readonly fixedDesign?: boolean;
  /** 父预算（含子运行预留 / 结算，SUBAGENT-LOOP-SPEC §3.1）。 */
  readonly budget: TargetBudget;
  /** runTools 中合并外部取消与 run 墙钟截止的信号；massing 子运行透传（§4.2）。 */
  readonly signal?: AbortSignal;
  /** 子运行墙钟用的可中止定时器（§3.2）。 */
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** 父 run 剩余墙钟毫秒；massing 启动前检查（§2.1 第 4 步）。 */
  readonly remainingWallMs?: () => number;
  /** 草模子运行宿主；未接线时 massing 回 no-host（§6）。 */
  readonly massing?: MassingToolHost;
  /**
   * 交付注记的权威生成器：宿主用当前 check 的 conformance 证据生成。
   * 给定时覆盖模型自述；返回 null 表示证据不可用，仍写不可用说明而不是自述。
   */
  readonly deliveryNote?: (info: { readonly codeVersion: number; readonly hash: string }) => string | null;
  /** 回放取消触发点（工具分发前 / 进入执行前）。 */
  readonly onToolBeforeCall?: (index: number, callId: string) => void;
  readonly onToolBeforeExecute?: (index: number, callId: string) => void;
}

/** 生成器明确报“证据不可用”时的注记；不能回退到模型自述。 */
const UNAVAILABLE_DELIVERY_NOTE =
  '# 交付注记（conformance 证据不可用）\n\nconformance 证据不可用，不能声明检查通过或接受。\n';

/** 一轮工具执行的产出。 */
export interface TurnTools {
  readonly toolMessages: readonly Extract<Message, { role: 'tool' }>[];
  /** 要拼在本轮事实行之后的图片块（C13）。 */
  readonly images: readonly ViewContentPart[];
  readonly summaries: readonly ToolCallSummary[];
  /** 本轮最后一次 check_code 的结构化测量（facts 事件用）。 */
  readonly measures: unknown;
  /** 宿主缺陷等需要立即停止的原因。 */
  readonly stop: StopReason | null;
  readonly submitted: { readonly draft: Draft; readonly archive: OkArchive } | null;
}

interface Mutable {
  toolMessages: Extract<Message, { role: 'tool' }>[];
  images: ViewContentPart[];
  summaries: ToolCallSummary[];
  measures: unknown;
  stop: StopReason | null;
  submitted: TurnTools['submitted'];
}

interface Done {
  readonly status: string;
  readonly text: string;
}

export function draftVersion(state: ToolState): number | null {
  return state.draft.version === 0 ? null : state.draft.version;
}

function checkOutcomeOf(status: CheckStatus): CheckOutcome {
  if (status === 'ok') return 'ok';
  if (status.startsWith('precheck-')) return 'precheck-failed';
  if (status === 'build-error') return 'build-error';
  if (status === 'measurement-error') return 'measurement-error';
  if (status === 'gates-error') return 'gates-error';
  return 'not-finished';
}

function isToolName(name: string): name is ToolName {
  return (TOOL_NAMES as readonly string[]).includes(name);
}

function issuesText(issues: readonly { readonly path: readonly PropertyKey[]; readonly message: string }[]): string {
  return issues.map((i) => `${i.path.map(String).join('.') || '(根)'}：${i.message}`).join('；');
}

function blob(store: RunWriter, data: string | Uint8Array): Ref {
  return store.putBlob(typeof data === 'string' ? encoder.encode(data) : data);
}

function hostErrorText(error: unknown): string {
  if (error instanceof Error) return error.message === '' ? error.name : error.message;
  return typeof error === 'string' ? error : '未知异常';
}

function writeRenderVersion(state: ToolState, ctx: ToolContext, version: RenderVersion): void {
  if (state.renderVersionWritten) return;
  ctx.store.append('versions.render', ctx.turn, { render: { ...version, flags: [...version.flags] } });
  state.renderVersionWritten = true;
}

function saveVersion(state: ToolState, ctx: ToolContext, via: 'write_code' | 'edit_code'): void {
  const { draft } = state;
  ctx.store.append('code.version', ctx.turn, {
    version: draft.version,
    code: blob(ctx.store, draft.code),
    via,
    lines: lineCount(draft.code),
  });
}

function hashValue(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

function checkCacheKey(state: ToolState, ctx: ToolContext): string {
  const check = ctx.check;
  // 草模文档内容与检查上下文都进指纹；registry / prechecker / runCode 生产路径在单 run 内由 RunnerDeps 固定，
  // 这里额外纳入 registry 的 id 列表，避免宿主或测试更换检查依赖后误命中旧结果。
  const registryIds = typeof check.registry.ids === 'function' ? check.registry.ids() : null;
  return hashValue({
    draftVersion: state.draft.version,
    codeSha: sha256Hex(encoder.encode(state.draft.code)),
    seed: ctx.seed,
    massingDocuments: state.massingDocuments,
    checkContext: {
      inspectAssembly: check.inspectAssembly ?? false,
      requireRetention: check.requireRetention ?? false,
      strictBell: check.strictBell ?? false,
      fixtureAudit: check.fixtureAudit ?? false,
      refill: check.refill ?? false,
      ...(check.checkPlants ? { checkPlants: true } : {}),
      ...(check.inspectSeams ? { inspectSeams: true } : {}),
      ...(check.checkSurvival ? { checkSurvival: true } : {}),
      conciseHints: check.conciseHints ?? false,
      requireWallSupport: check.requireWallSupport ?? false,
      gates: check.gates ?? null,
      interfaces: check.interfaces ?? null,
      expectedObjects: check.expectedObjects ?? null,
      expectedFurniture: check.expectedFurniture ?? null,
      conformanceReport: check.conformanceReport ?? null,
      registryIds,
    },
  });
}

function cachedResult(cached: CachedCheckResult): CheckResult {
  return {
    status: cached.status,
    text: cached.text,
    precheck: cached.precheck,
    run: cached.run,
    archive: cached.archive,
    apiCalls: cached.apiCalls,
    measures: cached.measures,
    ...(cached.gates === undefined ? {} : { gates: cached.gates }),
    ...(cached.unstableSupport ? { unstableSupport: cached.unstableSupport } : {}),
    ...(cached.seamWarning ? { seamWarning: cached.seamWarning } : {}),
    ...(cached.placementWarning ? { placementWarning: cached.placementWarning } : {}),
    ...(cached.elevation === undefined ? {} : { elevation: cached.elevation }),
    wallMs: 0,
  };
}

async function runCheck(state: ToolState, ctx: ToolContext, out: Mutable): Promise<Done> {
  if (signalAborted(ctx.signal)) {
    out.stop ??= 'cancelled';
    return { status: 'cancelled', text: TOOL_ABORTED_TEXT };
  }
  const { draft } = state;
  if (draftVersion(state) === null) return { status: 'no-code', text: '当前稿还没有代码，先 write_code。' };
  const key = checkCacheKey(state, ctx);
  const cached = state.lastCheckResult?.key === key ? state.lastCheckResult : null;
  const checkDeps: CheckDeps =
    ctx.signal === undefined || ctx.check.signal === ctx.signal ? ctx.check : { ...ctx.check, signal: ctx.signal };
  let r: CheckResult;
  try {
    r =
      cached === null
        ? await checkCode(
            { code: draft.code, version: draft.version, seed: ctx.seed, massingDocuments: state.massingDocuments },
            checkDeps,
          )
        : cachedResult(cached);
  } catch (error) {
    if (isAbortError(error) || signalAborted(ctx.signal)) {
      out.stop ??= 'cancelled';
      return { status: 'cancelled', text: TOOL_ABORTED_TEXT };
    }
    throw error;
  }
  if (signalAborted(ctx.signal)) {
    out.stop ??= 'cancelled';
    return { status: 'cancelled', text: TOOL_ABORTED_TEXT };
  }
  if (r.status === 'internal-error') out.stop = 'internal-error';
  if (r.status === 'sandbox-unsupported') out.stop = 'sandbox-unsupported';
  if (r.precheck === null) return { status: r.status, text: r.text };
  const archiveRef = r.archive === undefined ? undefined : blob(ctx.store, r.archive);
  ctx.store.append('check.result', ctx.turn, {
    codeVersion: draft.version,
    codeSha: sha256Hex(encoder.encode(draft.code)),
    seed: ctx.seed,
    status: r.status,
    precheck: r.precheck,
    run: r.run,
    ...(archiveRef === undefined ? {} : { archive: archiveRef }),
    ...(r.apiCalls === undefined ? {} : { apiCalls: { ...r.apiCalls } }),
    ...(ctx.check.fixtureAudit && r.status === 'ok' ? { retentionClear: !r.unstableSupport } : {}),
  });
  if (out.stop !== null) return { status: r.status, text: r.text };
  if (ctx.studio) state.repairs = studioRepairs(state.repairs, draft.version, r.status, r.text);
  const outcome = checkOutcomeOf(r.status);
  const gatesPart = r.gates === undefined ? {} : { gates: r.gates };
  if (r.run?.kind === 'ok' && r.archive !== undefined && archiveRef !== undefined) {
    state.lastOk = { version: draft.version, hash: r.run.hash, archive: r.archive, ref: archiveRef };
    state.lastCheck = { version: draft.version, outcome, hash: r.run.hash, ...gatesPart };
    if (ctx.studio && ctx.requireRoute && state.itinerary && cached === null && r.status === 'ok') {
      const route = state.itinerary;
      const test = probeBuilding(
        {
          archive: r.archive,
          archiveVersion: draft.version,
          draftVersion: draft.version,
          route,
          builtOnly: ctx.requireRoute === 'built',
          requireRoundTrip: ctx.requireRoundTrip === true,
          clearPassage:
            ctx.requireRoute === 'built' &&
            (ctx.legacyPassage ? 'v4' : ctx.doorPassage ? 'v7' : ctx.sweepPassage ? 'v6' : true),
          ...(ctx.routeView ? { routeView: ctx.routeView } : {}),
        },
        { registry: ctx.check.registry, ...(ctx.signal === undefined ? {} : { signal: ctx.signal }) },
      );
      if (test.routePassed === true) state.itineraryVersion = draft.version;
      else delete state.itineraryVersion;
      state.routeHint = {
        version: draft.version,
        turn: ctx.turn,
        text:
          '自动复测上次通过的路点 ' +
          JSON.stringify(route) +
          (test.routePassed === true
            ? ' 仍可步行。若仍覆盖完整游线，直接用这组路点调用 probe 确认即可。'
            : ' 未通过。检查此次修改是否挡路。\n' + test.text + (test.routeHint ? '\n' + test.routeHint : '')),
      };
    }
  } else {
    state.lastCheck = { version: draft.version, outcome, ...gatesPart };
  }
  out.measures = r.measures ?? null;
  if (r.status === 'ok' && r.run?.kind === 'ok' && r.measures !== undefined) {
    state.progress = recordProgress(state.progress, {
      turn: ctx.turn,
      version: draft.version,
      cells: r.run.cells,
      measures: r.measures,
    });
  }
  if (cached === null) {
    if (CACHEABLE_CHECK_STATUSES.has(r.status)) {
      state.lastCheckResult = {
        key,
        status: r.status,
        text: r.text,
        precheck: r.precheck,
        run: r.run,
        archive: r.archive,
        apiCalls: r.apiCalls,
        measures: r.measures,
        gates: r.gates,
        elevation: r.elevation,
        placementWarning: r.placementWarning,
        ...(r.seamWarning ? { seamWarning: r.seamWarning } : {}),
        ...(r.unstableSupport ? { unstableSupport: r.unstableSupport } : {}),
      };
    } else {
      state.lastCheckResult = null;
    }
  }
  return { status: r.status, text: r.text };
}

async function runView(
  focus: ViewInput['focus'],
  views: readonly ViewName[] | undefined,
  state: ToolState,
  ctx: ToolContext,
  out: Mutable,
): Promise<Done> {
  if (signalAborted(ctx.signal)) {
    out.stop ??= 'cancelled';
    return { status: 'cancelled', text: TOOL_ABORTED_TEXT };
  }
  const ok = state.lastOk;
  if (ok === null) return { status: 'no-archive', text: '还没有执行成功的版本，先 check_code。' };
  // 首次发现设施风险，在消耗图片和盲评预算前让作者先查看具体位置。
  // 同一轮运行只中断一次，近似视线不能证明游戏里一定不可用。
  if (
    ctx.identityReview &&
    !state.mayDefer &&
    state.accessIntervention === undefined &&
    state.route?.version === ok.version &&
    draftVersion(state) === ok.version
  ) {
    const risk = state.route.proof.split('\n').find((line) => line.startsWith('设施复查 '));
    if (risk) {
      state.accessIntervention = ok.version;
      return {
        status: 'rejected',
        text: risk + '\n先核对并调整操作位。重走必经点，保留原有功能。若仅作陈设或判断不准，允许再次看图并保留待核。',
      };
    }
  }
  // 只拦一次。悬挂与镂空可能是刻意设计，保留作者复看与保留的选择。
  if (
    ctx.check.inspectSeams &&
    !state.mayDefer &&
    state.seamIntervention === undefined &&
    draftVersion(state) === ok.version &&
    state.lastCheckResult?.status === 'ok' &&
    state.lastCheckResult.seamWarning
  ) {
    state.seamIntervention = ok.version;
    return {
      status: 'rejected',
      text:
        state.lastCheckResult.seamWarning +
        '\n请先核对断口。若非有意留空，保留主形、功能与用光，补足接面后重新检查并实走。若为刻意留空或误报，可直接再次看图。',
    };
  }
  let r: Awaited<ReturnType<typeof viewBuilding>>;
  try {
    r = await viewBuilding(
      {
        archive: ok.archive,
        archiveVersion: ok.version,
        archiveHash: ok.hash,
        ...(ctx.illumination ? { illumination: true } : {}),
        ...(state.route?.version === ok.version && state.route.walk ? { walk: state.route.walk } : {}),
        draftVersion: draftVersion(state),
        ...(views === undefined ? {} : { views }),
        ...(focus === undefined ? {} : { focus }),
        imageBytes: state.imageBytes,
      },
      {
        render: ctx.render,
        clock: ctx.clock,
        cache: ctx.cache,
        ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
      },
    );
  } catch (error) {
    if (isAbortError(error) || signalAborted(ctx.signal)) {
      out.stop ??= 'cancelled';
      return { status: 'cancelled', text: TOOL_ABORTED_TEXT };
    }
    throw error;
  }
  if (signalAborted(ctx.signal)) {
    out.stop ??= 'cancelled';
    return { status: 'cancelled', text: TOOL_ABORTED_TEXT };
  }
  if (r.kind === 'failed') {
    if (r.internal) out.stop = 'internal-error';
    return { status: r.status, text: r.text };
  }
  if (r.version !== undefined) writeRenderVersion(state, ctx, r.version);
  ctx.store.append('render.result', ctx.turn, {
    purpose: 'iterate',
    kind: 'ok',
    images: r.images.map((im) => ({
      view: im.view,
      png: blob(ctx.store, im.png),
      pixelsPerCell: im.pixelsPerCell,
      frameFill: im.frameFill,
      ...(im.lighting ? { lighting: im.lighting } : {}),
    })),
    wallMs: Math.max(0, Math.round(r.wallMs)),
  });
  out.images.push(...r.content);
  for (const im of r.images) state.imageBytes += im.imageBytes;
  state.images += r.images.length;
  state.lastViewVersion = ok.version;
  if (
    ctx.studio &&
    focus === undefined &&
    state.route?.version === ok.version &&
    state.route.walk &&
    r.images.some((im) => im.view === 'interior')
  )
    state.walkSeenVersion = ok.version;
  if (ctx.selection && focus === undefined && ok.version === draftVersion(state)) {
    if (state.shots?.version !== ok.version) state.shots = { version: ok.version, turns: new Map(), urls: new Map() };
    for (const im of r.images) {
      if (
        im.view === 'cutaway' ||
        (im.view === 'interior' && (state.route?.version !== ok.version || !state.route.walk))
      )
        continue;
      if (ctx.observer) state.shots.urls.set(im.view, im.dataUrl);
      if (!state.shots.turns.has(im.view)) state.shots.turns.set(im.view, ctx.turn);
    }
  }
  if (ctx.studio && focus === undefined && state.panorama?.version !== ok.version) {
    const angles = new Set(r.images.map((image) => image.view).filter((v) => v !== 'cutaway' && v !== 'interior'));
    const times = new Set(
      r.images.filter((im) => im.view !== 'interior' && im.view !== 'cutaway').map((im) => im.lighting),
    );
    if (
      (!ctx.illumination || (times.has('day') && times.has('night'))) &&
      angles.size >= 2 &&
      [...angles].some((angle) => angle.startsWith('iso-'))
    ) {
      state.panorama = { version: ok.version, turn: ctx.turn };
    }
  }
  if (ctx.studio && focus === undefined && ok.version === draftVersion(state)) {
    const quality = state.lastCheckResult?.measures?.quality;
    const facts = quality && 'facts' in quality ? quality.facts : undefined;
    const last = state.reviewedFacts;
    const critique = studioCritique(
      facts,
      last?.version === ok.version ? undefined : last?.facts,
      state.lastCheckResult?.elevation,
      r.images.map((image) => image.view),
    );
    if (state.panorama?.version === ok.version && facts) state.reviewedFacts = { version: ok.version, facts };
    const frame =
      ctx.inspectNightFrame && state.walkSeenVersion === ok.version
        ? r.images.find((im) => im.view === 'interior' && im.lighting === 'night')
        : undefined;
    const lightHint = frame && nightFrameFeedback(frame.png, decodeFramePng);
    const warning = state.lastCheckResult?.placementWarning;
    return {
      status: 'ok',
      text: [
        r.text,
        ...(lightHint ? [lightHint] : []),
        critique,
        ...(warning ? ['画面是静态的，导入游戏更新后可能改变。请在提交前复核：\n' + warning] : []),
      ].join('\n'),
    };
  }
  return { status: 'ok', text: r.text };
}

function runSubmit(
  call: ToolCall,
  args: Readonly<Record<string, unknown>>,
  state: ToolState,
  ctx: ToolContext,
  out: Mutable,
): Done {
  // schema 已校验 note 为 string；保存下来供 deliver 写 delivery/note.md。
  state.note = args['note'] as string;
  const version = draftVersion(state);
  const risk =
    version !== null && state.lastCheck?.version === version && state.lastCheck.outcome === 'ok'
      ? checkRiskOf(state.lastCheckResult?.measures)
      : null;
  const softWarning = risk === null ? undefined : `最后检查尚有${checkRiskText(risk)}（不阻止提交）。`;
  let r = submit({
    draftVersion: version,
    lastCheck: state.lastCheck,
    requireDesign: ctx.requireDesign,
    design: state.design,
    ...(softWarning === undefined ? {} : { softWarning }),
  });
  if (r.accepted && ctx.studio && (state.panorama?.version !== version || state.panorama.turn >= ctx.turn)) {
    r = {
      accepted: false,
      text:
        state.panorama?.version === version
          ? '本轮的全景图尚未返回。收到后验看，下一轮再提交。'
          : '当前稿缺少最终全景复查。请调用一次不带参数的 view_building，收到两个对角视图并验看后再提交。',
    };
  }
  if (r.accepted && ctx.requireStableSupport && state.lastCheckResult?.unstableSupport) {
    r = {
      accepted: false,
      text:
        (ctx.check.requireWallSupport
          ? '支承未通过。修复后再测。'
          : '当前稿存在无支承的重力方块或脚手架。修复源头再测。') + state.lastCheckResult.unstableSupport,
    };
  }
  if (r.accepted && ctx.requireRoute) {
    if (state.route?.version !== version) {
      r = {
        accepted: false,
        text: '本稿尚缺步行动线证据。请用 probe 的 route 给出玩家从入口到目的地的脚部坐标，逐段可达后再 submit。',
      };
    } else {
      state.note += '\n\n## 当前稿动线检查\n' + state.route.proof;
    }
  }
  if (r.accepted && ctx.selection && version !== null) {
    if (state.verdict?.version === version && state.verdict.decision === 'pending')
      state.note += '\n\n## 视觉承诺待核（未通过展示验收）\n' + state.verdict.report;
    if (ctx.identityReview && state.verdict?.decision === 'keep' && state.route?.proof.includes('\n设施复查 '))
      r = { accepted: false, text: '当前路线存在未复核设施。请恢复核对过的操作位置并重新 probe.route。' };
    const issue = inspectionRequest(state, version, ctx.turn);
    if (issue) r = { accepted: false, text: issue };
  }
  if (version !== null) {
    ctx.store.append('submit', ctx.turn, {
      callId: call.id,
      codeVersion: version,
      accepted: r.accepted,
      ...(r.accepted ? {} : { reason: r.text }),
    });
  }
  if (r.accepted && state.lastOk !== null) out.submitted = { draft: state.draft, archive: state.lastOk };
  return { status: r.accepted ? 'accepted' : 'rejected', text: r.text };
}

function shotsReady(state: ToolState, version: number, turn: number): boolean {
  return (
    state.route?.version === version &&
    !!state.route.walk &&
    state.panorama?.version === version &&
    state.panorama.turn < turn &&
    state.shots?.version === version &&
    (state.shots.turns.get('interior') ?? Infinity) < turn
  );
}

export function inspectionRequest(state: ToolState, version: number, turn: number): string {
  if (state.verdict?.version === version && state.verdict.decision === 'revise')
    return '本稿已决定返工。请 edit_code 修改最弱处，重测动线、重拍和复核。';
  if (!shotsReady(state, version, turn))
    return '先 probe.route 走通，再用 view_building({"views":["iso-se","iso-nw","interior"]})，等实际图像返回后才可复核。';
  if (state.verdict?.version === version) return '';
  return (
    '本稿尚未复核。现在只调用一次 write_design，收到复核回执前不改稿。' +
    INSPECTION_PROMPT +
    (state.mayDefer
      ? '\n已到收尾阶段。四行格式不变。若仍有视觉缺口，用【复核】待核，三项中明确写出缺口，保留实测状态并提交给玩家核查。切勿将未解决的问题写成通过。'
      : '')
  );
}

function registerDesign(content: string, state: ToolState, ctx: ToolContext): Done {
  const version = draftVersion(state);
  if (version === null) {
    const result = conceptStep(content, ctx.turn, state.concept);
    if (!result.ok) return { status: 'rejected', text: result.message };
    if (
      state.ballot === '重提' &&
      (result.stage.winner || result.stage.proposals.trim() === state.concept?.proposals.trim())
    )
      return { status: 'rejected', text: '评委已退回两案。重新构思后再提。' + conceptHint() };
    if (state.ballot && state.ballot !== '重提' && result.stage.winner !== state.ballot)
      return { status: 'rejected', text: '独立评委已选定' + state.ballot + '案，请按票决完成决选，另一案淘汰。' };
    delete state.ballot;
    delete state.preflight;
    state.concept = result.stage;
    state.design = content;
    state.predictions = result.stage.winner ? visualPredictions(content) : '';
    blob(ctx.store, content);
    return { status: 'ok', text: result.message };
  }
  if (!shotsReady(state, version, ctx.turn) || state.verdict?.version === version) {
    return { status: 'rejected', text: inspectionRequest(state, version, ctx.turn) || '本稿已复核，确认后 submit。' };
  }
  const views = Array.from(state.shots?.turns ?? [])
    .filter(([, turn]) => turn < ctx.turn)
    .map(([view]) => view);
  const review = parseInspection(content, views, state.predictions, state.mayDefer, ctx.check.conciseHints);
  if (!review.ok) return { status: 'rejected', text: review.error + '\n' + INSPECTION_PROMPT };
  if (ctx.nightReview && !mentionsNight(content))
    return {
      status: 'rejected',
      text:
        '在【近读】行保留两个箭头，写出“夜景”中实际亮起的部位或看不清的暗处。不得用预想代替实物。' + INSPECTION_PROMPT,
    };
  if (state.requireAlignment) {
    if (ctx.identityReview && review.decision === 'keep' && state.route?.proof.includes('\n设施复查 '))
      return {
        status: 'rejected',
        text: '设施使用仍有待核项，请调整路线或操作面后复测。收尾时明确写待核。' + INSPECTION_PROMPT,
      };
    const result = state.alignment?.version === version ? state.alignment.result : undefined;
    if (review.decision === 'keep' && !aligned(result))
      return { status: 'rejected', text: alignmentHint(result, !!state.mayDefer) + '\n' + INSPECTION_PROMPT };
    if (review.decision === 'revise' && state.mayDefer && (state.revisions ?? 0) >= 2)
      return {
        status: 'rejected',
        text: '已完成两次视觉返工。请用【复核】待核记录仍然存在的缺口，保留实图供核查，不再重复返工。',
      };
  }
  if (review.decision === 'revise') state.revisions = (state.revisions ?? 0) + 1;
  state.verdict = { version, decision: review.decision, report: content };
  if (review.decision === 'pending')
    return { status: 'pending-review', text: '已记录未验证的视觉承诺。严禁声称达标。提交时写明缺口。' };
  // 区分复核与写入设计。原始调用已按内容寻址保留，不能用事后解释替换决选稿。
  return {
    status: 'reviewed',
    text: inspectionRequest(state, version, ctx.turn) || '复核记录已保存，确认功能与余留问题后 submit。',
  };
}

/** 参数已通过 schema 的一次调用。 */
async function execute(
  name: ToolName,
  args: Readonly<Record<string, unknown>>,
  call: ToolCall,
  isLastView: boolean,
  state: ToolState,
  ctx: ToolContext,
  out: Mutable,
): Promise<Done> {
  if (ctx.selection && (name === 'write_code' || name === 'edit_code' || name === 'massing')) {
    if (!state.concept?.winner || state.concept.turn >= ctx.turn)
      return { status: 'rejected', text: conceptHint(state.concept) };
    const version = draftVersion(state);
    if (version === null && ctx.preflight && (!state.preflight || state.preflight.turn >= ctx.turn))
      return { status: 'rejected', text: PREFLIGHT_PROMPT };
    if (
      !(ctx.requireStableSupport && state.lastCheckResult?.unstableSupport) &&
      version !== null &&
      shotsReady(state, version, ctx.turn) &&
      state.verdict?.version !== version
    )
      return { status: 'rejected', text: inspectionRequest(state, version, ctx.turn) };
  }
  switch (name) {
    case 'write_code': {
      // schema 已校验 code 为 string
      const r = writeCode(state.draft, args['code'] as string, MAX_CODE_BYTES);
      if (r.kind === 'ok') {
        state.draft = r.draft;
        saveVersion(state, ctx, 'write_code');
      }
      return { status: r.kind, text: r.text };
    }
    case 'edit_code': {
      // schema 已校验 edits 为 {find, replace}[]
      const r = editCode(state.draft, args['edits'] as readonly Edit[]);
      if (r.kind === 'error') return { status: r.status, text: r.text };
      state.draft = r.draft;
      saveVersion(state, ctx, 'edit_code');
      // 自动 check：把“改完必验”压进同一轮，减少一轮往返；仍走同一套 report-only 汇总。
      const checked = await runCheck(state, ctx, out);
      if (checked.status === 'cancelled') {
        return {
          status: 'cancelled',
          text: `${r.text}\n编辑已生效（第 v${String(state.draft.version)} 版已记录），自动检查（edit_code 后）因取消未完成。`,
        };
      }
      return {
        status: checked.status,
        text: `${r.text}\n自动检查（edit_code 后）：\n${checked.text}`,
      };
    }
    case 'read_code':
      // schema 已校验 from / to 为可选正整数
      return {
        status: 'ok',
        text: readCode(state.draft, args['from'] as number | undefined, args['to'] as number | undefined).text,
      };
    case 'check_code':
      return runCheck(state, ctx, out);
    case 'view_building':
      if (!isLastView) return { status: 'superseded', text: VIEW_SUPERSEDED };
      // schema 已校验 views 为 ViewName[]
      return runView(
        args['focus'] as ViewInput['focus'],
        args['views'] as readonly ViewName[] | undefined,
        state,
        ctx,
        out,
      );
    case 'plan': {
      const result = applyPlanAction(state.plan, args as unknown as PlanAction);
      state.plan = result.state;
      return { status: 'ok', text: result.text };
    }
    case 'probe': {
      if (
        ctx.preflight &&
        draftVersion(state) === null &&
        state.concept?.winner &&
        state.concept.turn < ctx.turn &&
        args['route']
      ) {
        const points = args['route'] as readonly ProbePoint[];
        const text = routePreflight(points);
        if (!text)
          return { status: 'invalid-input', text: '至少要有两个不同且在坐标范围内的脚点。' + PREFLIGHT_PROMPT };
        state.preflight = { turn: ctx.turn, points, text };
        return { status: 'preflight', text };
      }
      const ok = state.lastOk;
      if (ok === null) return { status: 'no-archive', text: '还没有执行成功的版本，先 check_code。' };
      // schema 已校验 points / box / section / route 恰好一个。
      const input: ProbeInput = {
        archive: ok.archive,
        archiveVersion: ok.version,
        draftVersion: draftVersion(state),
        builtOnly: ctx.requireRoute === 'built',
        requireRoundTrip: ctx.requireRoundTrip === true,
        clearPassage:
          ctx.studio === true &&
          ctx.requireRoute === 'built' &&
          (ctx.legacyPassage ? 'v4' : ctx.doorPassage ? 'v7' : ctx.sweepPassage ? 'v6' : true),
        ...(ctx.routeView ? { routeView: ctx.routeView } : {}),
        ...(ctx.observer ? { reviewAccess: true } : {}),
        ...(ctx.identityReview ? { identityReview: true } : {}),
        ...(ctx.inspectOutline ? { inspectOutline: true } : {}),
        ...(ctx.waypointLight ? { waypointLight: true } : {}),
        ...(ctx.focusLight ? { focusLight: true } : {}),
        ...(ctx.check.refill ? { refill: true } : {}),
        ...(ctx.nightReview ? { nightReview: true } : {}),
        ...(ctx.diagonal ? { diagonal: true } : {}),
        ...(ctx.illumination ? { illumination: true } : {}),
        ...(args['route'] === undefined ? {} : { route: args['route'] as readonly ProbePoint[] }),
        ...(args['points'] === undefined ? {} : { points: args['points'] as readonly ProbePoint[] }),
        ...(args['box'] === undefined ? {} : { box: args['box'] as ProbeBox }),
        ...(args['section'] === undefined ? {} : { section: args['section'] as ProbeSection }),
      };
      const r = probeBuilding(input, {
        registry: ctx.check.registry,
        ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
      });
      if (ctx.studio) {
        const prior = state.inspections?.version === ok.version ? state.inspections.count : 0;
        state.inspections = { version: ok.version, count: prior + 1 };
      }
      if (input.route !== undefined) {
        if (r.routeHint === undefined) delete state.routeHint;
        else state.routeHint = { turn: ctx.turn, version: ok.version, text: r.routeHint };
      }
      if (input.route !== undefined && ctx.requireRoute) {
        if (
          ctx.selection &&
          state.shots?.version === ok.version &&
          (!r.routePassed || canonicalJson(r.walk ?? null) !== canonicalJson(state.route?.walk ?? null))
        ) {
          state.shots.turns.delete('interior');
          state.shots.urls.delete('interior');
          delete state.walkSeenVersion;
          delete state.alignment;
          if (state.verdict?.decision === 'keep' || (state.requireAlignment && state.verdict?.decision === 'pending'))
            delete state.verdict;
        }
        if (r.routePassed === true) {
          state.route = { version: ok.version, proof: r.text, ...(r.walk ? { walk: r.walk } : {}) };
          if (ctx.studio && ok.version === draftVersion(state)) {
            state.itinerary = input.route;
            state.itineraryVersion = ok.version;
            state.failedItineraries = 0;
          }
        } else {
          delete state.route;
          if (ctx.studio && ok.version === draftVersion(state))
            state.failedItineraries = (state.failedItineraries ?? 0) + 1;
        }
      }
      return { status: r.status, text: r.text };
    }
    case 'submit':
      return runSubmit(call, args, state, ctx, out);
    case 'write_design': {
      if (ctx.fixedDesign)
        return { status: 'rejected', text: '已确认的设计文档只读。请用 read_design 核对，施工记录写入 plan。' };
      // schema 已校验 content 为非空字符串
      const content = args['content'] as string;
      if (ctx.selection) return registerDesign(content, state, ctx);
      if (ctx.studio && draftVersion(state) === null) state.predictions = visualPredictions(content);
      state.design = content;
      blob(ctx.store, content); // 存 blob 留痕（事件里不再单独记设计文档）
      return { status: 'ok', text: `已写入设计文档，${String(content.length)} 字符。` };
    }
    case 'read_design':
      return {
        status: 'ok',
        text:
          state.design || (ctx.fixedDesign ? '未附设计文档，请核对施工合同。' : '还没有设计文档；先 write_design。'),
      };
    case 'massing': {
      // schema 已校验 brief/maxTurns/maxCny 与可选 seed；子运行编排在 massing/host.ts。
      const r = await runMassingTool(
        {
          brief: args['brief'] as string,
          maxTurns: args['maxTurns'] as number,
          maxCny: args['maxCny'] as number,
          ...(args['seed'] === undefined ? {} : { seed: args['seed'] as number }),
        },
        call.id,
        state,
        ctx,
      );
      out.images.push(...r.images);
      return { status: r.status, text: r.text };
    }
    case 'read_massing':
      return readMassing(
        state.massing.runs,
        args['id'] as string,
        args['from'] as number | undefined,
        args['to'] as number | undefined,
      );
  }
}

/**
 * 按序执行一个响应里的全部工具调用。`invalidIndices` 是 client 替换成 "{}" 的截断参数下标（C12）。
 * 结构不合法的调用（id/name 缺失、重复、非法）会得到可读错误结果而不执行；停止/取消后，
 * 未执行及被中止的后续调用仍按原顺序补齐 tool.call/tool.result 与 tool 消息，保证消息配对与事件一致。
 */
export async function runToolCalls(
  calls: readonly ToolCall[],
  invalidIndices: ReadonlySet<number>,
  state: ToolState,
  ctx: ToolContext,
  precomputedErrors?: ReadonlyMap<number, string>,
): Promise<TurnTools> {
  const prepared = normalizeToolCalls(calls);
  const safeCalls = prepared.calls;
  const errors = new Map<number, string>(prepared.errors);
  if (precomputedErrors !== undefined) {
    for (const [index, message] of precomputedErrors) errors.set(index, message);
  }
  const out: Mutable = { toolMessages: [], images: [], summaries: [], measures: null, stop: null, submitted: null };
  const currentStop = (): StopReason | null => out.stop;
  const lastView = safeCalls.findLastIndex((c) => c.function.name === 'view_building');
  let hostError: unknown;
  let hasHostError = false;
  for (const [index, call] of safeCalls.entries()) {
    const started = ctx.clock();
    const { name, arguments: raw } = call.function;
    let parsed: unknown;
    let parse: 'ok' | 'invalid-json' | 'invalid-args' = invalidIndices.has(index) ? 'invalid-json' : 'ok';
    if (parse === 'ok') {
      try {
        parsed = JSON.parse(raw);
      } catch {
        parse = 'invalid-json';
      }
    }
    const known = isToolName(name);
    const checked = known && parse === 'ok' ? TOOL_ARGS[name].safeParse(parsed) : null;
    if (parse === 'ok' && checked?.success !== true) parse = 'invalid-args';
    ctx.store.append('tool.call', ctx.turn, { callId: call.id, name, arguments: blob(ctx.store, raw), parse });
    ctx.onToolBeforeCall?.(index, call.id);

    const callError = errors.get(index);
    let done: Done;
    if (out.submitted !== null) done = { status: 'skipped-submitted', text: NOT_EXECUTED_SUBMITTED };
    else if (out.stop !== null) done = { status: 'stopped', text: notExecutedStopped(out.stop) };
    else if (signalAborted(ctx.signal)) {
      out.stop = 'cancelled';
      done = { status: 'cancelled', text: NOT_EXECUTED_CANCELLED };
    } else if (callError !== undefined) done = { status: 'invalid-tool-call', text: callError };
    else if (parse === 'invalid-json') done = { status: 'invalid-json', text: NOT_EXECUTED_INVALID_JSON };
    else if (!known) {
      done = { status: 'unknown-tool', text: `没有名为 ${name} 的工具，没有执行。可用：${TOOL_NAMES.join('、')}。` };
    } else if (!checked?.success) {
      done = { status: 'invalid-args', text: `参数不合法，没有执行：${issuesText(checked?.error.issues ?? [])}` };
    } else if (state.inWindow && name === 'massing') {
      done = { status: 'window-blocked', text: WINDOW_BLOCKED };
    } else {
      // safeParse 成功后 data 是对象（6 个 schema 都是 strictObject）
      const args = checked.data as Readonly<Record<string, unknown>>;
      try {
        ctx.onToolBeforeExecute?.(index, call.id);
        done = await execute(name, args, call, index === lastView, state, ctx, out);
      } catch (error) {
        if (isAbortError(error) || signalAborted(ctx.signal)) {
          out.stop ??= 'cancelled';
          done = { status: 'cancelled', text: TOOL_ABORTED_TEXT };
        } else {
          // 宿主缺陷：为当前调用写可读 error 结果并补齐后续调用配对，最后仍把原异常交回 runner。
          out.stop = 'internal-error';
          if (!hasHostError) {
            hasHostError = true;
            hostError = error;
          }
          done = { status: 'internal-error', text: `工具执行异常（internal-error）：${hostErrorText(error)}` };
        }
      }
      if (signalAborted(ctx.signal)) {
        const stopNow = currentStop();
        if (stopNow !== 'internal-error' && stopNow !== 'sandbox-unsupported') {
          out.stop ??= 'cancelled';
        }
      }
    }
    ctx.store.append('tool.result', ctx.turn, {
      callId: call.id,
      name,
      text: blob(ctx.store, done.text),
      status: done.status,
      wallMs: Math.max(0, Math.round(ctx.clock() - started)),
    });
    out.toolMessages.push({ role: 'tool', tool_call_id: call.id, content: done.text });
    out.summaries.push({ name, arguments: raw, result: done.text, status: done.status });
  }
  if (hasHostError) throw hostError;
  return out;
}

function assertDeliveryActive(ctx: ToolContext): void {
  if (signalAborted(ctx.signal)) throw abortError('交付已取消');
  if (ctx.remainingWallMs !== undefined && ctx.remainingWallMs() <= 0) throw abortError('交付已超过墙钟上限');
}

/** 交付提交的那一版（§4.4）：交付图失败不阻止交付，写 renderMissing；取消/墙钟已到时不再写交付事件。 */
export async function deliver(
  sub: NonNullable<TurnTools['submitted']>,
  state: ToolState,
  ctx: ToolContext,
): Promise<{ readonly codeVersion: number; readonly hash: string }> {
  assertDeliveryActive(ctx);
  const started = ctx.clock();
  let r: RenderResult;
  try {
    const renderPromise =
      ctx.signal === undefined
        ? ctx.render(sub.archive.archive, DEFAULT_REQUESTS.deliver)
        : ctx.render(sub.archive.archive, DEFAULT_REQUESTS.deliver, { signal: ctx.signal });
    r = await raceWithAbort(renderPromise, ctx.signal);
  } catch (error) {
    if (isAbortError(error) || signalAborted(ctx.signal)) throw abortError('交付渲染被中止');
    throw error;
  }
  assertDeliveryActive(ctx);
  const wallMs = (): number => Math.max(0, Math.round(ctx.clock() - started));
  const files: { path: string; bytes: Uint8Array }[] = [
    { path: 'building.ts', bytes: encoder.encode(sub.draft.code) },
    { path: 'building.pgar', bytes: sub.archive.archive },
  ];
  // 设计文档与交付说明是本阶段交付物（AGENT-SPEC §4.5）：非空才写文件与事件字段。
  const designRef = state.design === '' ? undefined : blob(ctx.store, state.design);
  if (designRef !== undefined) files.push({ path: 'design.md', bytes: encoder.encode(state.design) });
  // 生产构建由宿主用 conformance 证据生成注记；模型自述只作为 designer-note.md 留档。
  const hasGenerator = ctx.deliveryNote !== undefined;
  const generatedNote =
    ctx.deliveryNote === undefined
      ? null
      : ctx.deliveryNote({ codeVersion: sub.draft.version, hash: sub.archive.hash });
  // 有生成器但证据不可用时，写“不可用”而不是回退到模型自述。
  const baseNote = hasGenerator ? (generatedNote ?? UNAVAILABLE_DELIVERY_NOTE) : state.note;
  const risk =
    state.lastCheck?.version === sub.draft.version && state.lastCheck.outcome === 'ok'
      ? checkRiskOf(state.lastCheckResult?.measures)
      : null;
  const riskSection =
    risk === null
      ? ''
      : `\n\n## 最后检查提示（非阻断）\n- 第 v${String(sub.draft.version)} 版成功检查：尚有${checkRiskText(risk)}。\n- 以上为 check_code 测量事实，不改变提交接受结果。\n`;
  const note =
    riskSection === '' ? baseNote : baseNote === '' ? riskSection.trimStart() : `${baseNote.trimEnd()}${riskSection}`;
  if (hasGenerator && state.note !== '') {
    files.push({ path: 'designer-note.md', bytes: encoder.encode(state.note) });
  }
  if (note !== '') files.push({ path: 'note.md', bytes: encoder.encode(note) });
  const renders: { view: string; png: Ref }[] = [];
  const renderRecords: { view: string; png: Ref; pixelsPerCell: number; frameFill: number }[] = [];
  let renderMissing: string | undefined;
  if (r.kind === 'ok') {
    for (const im of r.images) {
      const png = blob(ctx.store, im.png);
      renders.push({ view: im.view, png });
      files.push({ path: `render/${im.view}.png`, bytes: im.png });
      renderRecords.push({ view: im.view, png, pixelsPerCell: im.pixelsPerCell, frameFill: im.frameFill });
    }
  } else {
    renderMissing = `交付渲染失败：${r.kind}`;
  }
  const body = {
    code: blob(ctx.store, sub.draft.code),
    archive: sub.archive.ref,
    hash: sub.archive.hash,
    codeVersion: sub.draft.version,
    renders,
    ...(designRef === undefined ? {} : { design: designRef }),
    ...(note === '' ? {} : { note }),
    ...(generatedNote === null ? {} : { noteSource: 'conformance-evidence' as const }),
    ...(renderMissing === undefined ? {} : { renderMissing }),
  };
  files.push({ path: 'delivery.json', bytes: encoder.encode(`${JSON.stringify(body, null, 2)}\n`) });
  // 最终提交前再判定一次取消/墙钟；此前不写交付文件与交付相关事件。
  // 之后同步写入一旦开始，落盘即视为交付已提交，runner 以 deliver 成功返回为准。
  assertDeliveryActive(ctx);
  if (r.kind === 'ok') {
    writeRenderVersion(state, ctx, r.version);
    ctx.store.append('render.result', ctx.turn, {
      purpose: 'deliver',
      kind: 'ok',
      images: renderRecords,
      wallMs: wallMs(),
    });
  } else {
    ctx.store.append('render.result', ctx.turn, { purpose: 'deliver', kind: r.kind, images: [], wallMs: wallMs() });
  }
  ctx.store.writeDelivery(files);
  ctx.store.append('delivery', ctx.turn, body);
  return { codeVersion: sub.draft.version, hash: sub.archive.hash };
}

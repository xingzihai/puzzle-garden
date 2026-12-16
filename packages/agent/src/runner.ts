/* runner 的主循环、请求预算与事实编排同属一个入口；拆分另立任务。 */
/**
 * 单一 runner（AGENT-SPEC §1、§3.2、§6；MODEL-SPEC §4.3、§7）：一次 run 的主循环。
 *
 * 负责：写 run.start / prompt.system → 每轮 turn.start{elapsedMs}（C7）→ 预留与请求前护栏 → client.complete
 *   （onDelta 接退化检测 C10、beforeRetry 接护栏 C4、墙钟经 signal 取消）→ llm.request / llm.attempt / llm.response
 *   → 工具分发（turn-tools.ts）→ 退化取消的替代消息（C11）→ 轮末护栏 → 事实行 + 本轮图片（C13）→ 交付或停止
 *   → run.end（停止原因、failure、合计）与 trace.json。
 * 不负责：读题目文件与 RunInput 解析（input.ts）、选择模型来源（cli.ts）、工具逻辑（tools/*）、护栏判断（guards/*）。
 * 依赖全部注入（§9）：client、check、render、store、clock、可选 sleep / signal、版本与 token 计数。
 * store 由调用方创建；runner 结束时写 run.end、关闭它并写 trace.json。
 */

import { CURRENT_ROOM_VIEW } from '@pg/analysis/reach';
import type { RouteView } from '@pg/analysis/reach';
import type { AttemptRecord, ChatClient } from '@pg/llm/client';
import { LLM_CLIENT_VERSION } from '@pg/llm/client';
import { costOf, reserveFor } from '@pg/llm/cost';
import type { ReserveResult } from '@pg/llm/cost';
import { PRICING_VERSION } from '@pg/llm/pricing';
import { serializeRequest } from '@pg/llm/schema';
import type { ChatRequest, ImagePart, LlmFailure, Message, TextPart, ToolCall } from '@pg/llm/schema';
import type { RenderRequest, RenderResult } from '@pg/render/render';
import { canonicalJson } from '@pg/store/canonical-json';
import { RunLimits } from '@pg/store/events';
import type { Ref, RunCancel, StopReason, Versions } from '@pg/store/events';
import { encodeRequest } from '@pg/store/request-codec';
import type { RunWriter } from '@pg/store/run-dir';

import { isAbortError } from './abort.ts';
import { createRunBudget, UNLIMITED_CNY } from './budget.ts';
import { degenerateContent } from './facts.ts';
import type { MassingHostDeps } from './massing/host.ts';
import { CONTEXT_TOKEN_LIMIT } from './guards/context.ts';
import { MIN_MAX_TOKENS } from './guards/cost.ts';
import { createDegenerateDetector } from './guards/degenerate.ts';
import { IMAGE_BYTES_HARD, IMAGE_BYTES_SOFT } from './guards/image.ts';
import { STUCK_HISTORY_CALLS } from './guards/stuck.ts';
import type { Guard, GuardAction, GuardState, ToolCallSummary, TurnSummary } from './guards/types.ts';
import { RUN_GUARDS as GUARDS, WINDOW_GUARDS, guardMetric } from './runner-guards.ts';
import type { DesignAuthority, PromptVariant } from './prompt/system.ts';
import { retainViewImages } from './tools/view-retention.ts';
import { compactStudioHistory, imageStatsOf, initialContextMessage, newContent } from './request-content.ts';
import { finishRun, targetContext } from './runner-finish.ts';
import { lineCount } from './tools/code-edit.ts';
import type { CheckDeps } from './tools/check.ts';
import type { RunnerTarget, TargetContext, TargetSession, TargetTurn } from './target.ts';
import { normalizeToolCalls } from './tool-calls.ts';
import { runToolStage } from './tool-stage.ts';
import { notExecutedStopped, sha256Hex } from './turn-tools.ts';
import { resolveTarget } from './voxel-target.ts';

/** 已解析好的一次 run 的输入（读文件与 extractTaskBody 由 input.ts 做）。 */
export interface RunnerInput {
  /** 本次特许候选；省略保持旧 DeepSeek 行为。GPT 无计费且不接草模子运行。 */
  readonly model?: 'deepseek-flash' | 'gpt-6.1-sol';
  /** 原题目全文（算 task.sha256）与实际喂给模型的正文。 */
  readonly task: { readonly raw: string; readonly fed: string; readonly source: string | null };
  readonly seed: number;
  readonly limits: RunLimits;
  readonly mode: 'live' | 'script' | 'replay';
  /** system 提示变体（决策 #84），进 `versions.promptVariant`，回放时须与原 run 一致。 */
  readonly variant: PromptVariant;
  readonly initialDraft?: { readonly code: string }; // 种子稿：第 1 版从此代码开始（分段实验第 2 段）
  /** 要求先写设计文档才能 submit（两层实验，AGENT-SPEC §4.5）。 */
  readonly requireDesign?: boolean;
  readonly requireRoute?: boolean | 'built';
  /** 新运行缺省采用现行版本，旧记录回放时显式指定原版本。 */
  readonly routeView?: RouteView;
  readonly visualProtocol?:
    | 'selection-v1'
    | 'selection-v2'
    | 'selection-v3'
    | 'selection-v4'
    | 'selection-v5'
    | 'selection-v6'
    | 'selection-v7'
    | 'selection-v8'
    | 'selection-v9'
    | 'selection-v10'
    | 'selection-v11'
    | 'selection-v12'
    | 'selection-v13'
    | 'selection-v14'
    | 'selection-v15'
    | 'selection-v16'
    | 'selection-v17'
    | 'selection-v18'
    | 'selection-v19'
    | 'selection-v20';
  /** 上一阶段交付的骨架设计文档：有值时作为第三条 user 消息的一部分（两层实验第 2 层）。 */
  readonly initialDesign?: string;
  /** 设计阶段派生的机器可校验施工合同（BuildSheet markdown）；与 designAuthority: fixed 一起使用。 */
  readonly initialBuildSheet?: string;
  /**
   * 设计权威：缺省 `free`（旧行为）；`fixed` 表示 initialDesign 是用户确认的唯一方案，
   * system 提示追加"已确认方案"约定，构建 agent 不得自行改设计。
   */
  readonly designAuthority?: DesignAuthority;
  /** 上一阶段交付的骨架渲染图：有值时附在第三条 user 消息里（两层实验第 2 层）。 */
  readonly initialImages?: readonly { readonly name: string; readonly png: Uint8Array }[];
  readonly script?: { readonly name: string; readonly sha256: string };
  readonly replayOf?: string;
  /** 非 live 为 null（C16）。 */
  readonly config: { readonly baseUrl: string; readonly timeoutMs: number } | null;
  /** 子运行（massing 工具）写进 `run.start.parent` 的父关联（SUBAGENT-LOOP-SPEC §2.2）。 */
  readonly parent?: { readonly runId: string; readonly dir: string; readonly callId: string; readonly turn: number };
}

/** runner 自己能算的版本项之外的组件版本（git、node、沙箱、分析等由调用方给）。 */
type ExternalOf<T> = T extends Versions
  ? Omit<T, 'tools' | 'prompt' | 'promptVariant' | 'factsFormat' | 'model' | 'pricing' | 'llmClient' | 'eventsSchema'>
  : never;
export type ExternalVersions = ExternalOf<Versions>;

/** 确定性回放的时间轴（可选）：按原事件流给出每轮与事实行的 elapsedMs（C7）。 */
export interface ReplayTiming {
  /** 原 run 第 turn 轮（1 起）的 `turn.start.elapsedMs`；undefined 表示沿用时钟。 */
  readonly turnStartElapsedMs?: (turn: number) => number | undefined;
  /** 原 run 第 turn 轮事实行 / 下一轮的 elapsedMs；undefined 表示沿用时钟。 */
  readonly turnEndElapsedMs?: (turn: number) => number | undefined;
  /** 把注入时钟同步到给定 elapsedMs，保证请求内墙钟 / 重试护栏看到同一时间。 */
  readonly syncElapsedMs?: (elapsedMs: number) => void;
  /** 回放外部取消触发点：由 CLI 回放接线按 run.end.cancel 记录匹配后中止注入 signal。 */
  readonly onRequestStart?: (turn: number) => void;
  readonly onBeforeRetry?: (
    turn: number,
    info: {
      readonly nextAttempt: number;
      readonly delayMs: number;
      readonly failureClass: string;
      readonly failureCode: string;
    },
  ) => void;
  readonly onToolStageStart?: (turn: number) => void;
  readonly onToolBeforeCall?: (turn: number, index: number, callId: string) => void;
  readonly onToolBeforeExecute?: (turn: number, index: number, callId: string) => void;
  readonly onDeliverStart?: (turn: number) => void;
}

export interface SharedRunnerDeps {
  readonly client: ChatClient;
  readonly store: RunWriter;
  /** 单调毫秒；回放时由调用方按原事件流的 elapsedMs 给值（C7）。 */
  readonly clock: () => number;
  /** 给出时在墙钟到点时取消进行中的请求和工具（§6.2 墙钟）。 */
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Ctrl-C 等外部取消。 */
  readonly signal?: AbortSignal;
  readonly versions: ExternalVersions;
  /** 离线 token 计数（prompt.system.tokensOffline）。 */
  readonly countTokens: (text: string) => number;
  /** massing 工具的草模子运行宿主；未接线时工具回 no-host（SUBAGENT-LOOP-SPEC §6）。 */
  readonly massing?: MassingHostDeps;
  /** 确定性回放时间轴；live / script 不传。 */
  readonly replay?: ReplayTiming | undefined;
}

/** 旧体素依赖保持必填；显式 target 完全替换体素依赖。 */
export interface RunnerDeps extends SharedRunnerDeps {
  readonly target?: undefined;
  readonly check: Omit<CheckDeps, 'clock'>;
  readonly render: (
    archive: Uint8Array,
    request: RenderRequest,
    options?: { readonly signal?: AbortSignal },
  ) => Promise<RenderResult>;
  readonly worldDts: string;
  /** 交付注记的权威生成器；给定后覆盖模型 submit 的自述。 */
  readonly deliveryNote?: (info: { readonly codeVersion: number; readonly hash: string }) => string | null;
}
export interface TargetRunnerDeps extends SharedRunnerDeps {
  readonly target: RunnerTarget;
}

export interface RunOutcome {
  readonly runId: string;
  readonly dir: string;
  /** 交付为 null。 */
  readonly stopReason: StopReason | null;
  readonly failure?: LlmFailure;
  readonly delivery: { readonly codeVersion: number; readonly hash: string } | null;
  readonly costCny: number | null;
  readonly turns: number;
}

/** 元 × 1e8 取整累计（MODEL-SPEC §4.2）。 */
const OCTA = 1e8;
const encoder = new TextEncoder();

interface GuardResult {
  readonly stop: StopReason | null;
  readonly warnings: readonly string[];
  readonly entered: boolean;
}

function asError(error: unknown): Error {
  if (error instanceof Error) return error;
  return new Error(typeof error === 'string' ? error : '非 Error 异常');
}

function isNotExecutedToolText(text: string): boolean {
  return /^(?:已提交，未执行|本轮已停止（[^）]*），未执行。?|本轮已取消（cancelled），未执行。?)$/.test(text.trim());
}

/** 工具阶段因外部取消停止时，记录可回放的取消点（首个受影响调用与是否已进入执行）。 */
function toolCancelRecord(turn: number, turnTools: TargetTurn | null, calls: readonly ToolCall[]): RunCancel {
  if (turnTools === null) return { turn, phase: 'tool' };
  const summaries = turnTools.summaries;
  if (summaries.length === 0) return { turn, phase: 'tool' };
  let index = summaries.findIndex((s) => {
    if (s.status !== undefined) {
      return s.status === 'cancelled' || s.status === 'stopped' || s.status === 'aborted';
    }
    return (
      isNotExecutedToolText(s.result) ||
      /工具执行被中止（cancelled）|执行被中止（cancelled）|看图被中止（cancelled）|自动检查（edit_code 后）因取消未完成/.test(
        s.result,
      )
    );
  });
  // 所有调用都正常返回但信号在阶段末被观测到取消：落到最后一个调用，保证 stopReason=cancelled。
  if (index === -1) index = summaries.length - 1;
  const summary = summaries[index];
  if (summary === undefined) return { turn, phase: 'tool' };
  const call = calls[index];
  return {
    turn,
    phase: 'tool',
    toolIndex: index,
    ...(call === undefined ? {} : { callId: call.id }),
    started: !isNotExecutedToolText(summary.result),
  };
}

/** 执行一次 run。store 由调用方创建，本函数结束时关闭并写 trace.json。 */
export async function runRun(input: RunnerInput, deps: RunnerDeps | TargetRunnerDeps): Promise<RunOutcome> {
  const { store } = deps;
  const model = input.model ?? 'deepseek-flash';
  const unmetered = model === 'gpt-6.1-sol';
  let t0 = 0;
  const elapsed = (): number => Math.max(0, Math.round(deps.clock() - t0));
  const blob = (data: string): Ref => store.putBlob(encoder.encode(data));

  // ── run 状态提前初始化：初始化阶段失败时也能安全关闭 store；仅 run.start 已写入才由 finishRun 写 run.end/trace ──
  const messages: Message[] = [];
  const run = {
    sent: 0,
    spentOcta: 0,
    /** 子运行预留（元 × 1e8）：与 `spentOcta` 一起满足 `spent + 预留 ≤ limit`（C6，SUBAGENT-LOOP-SPEC §3.1）。 */
    subrunReservedOcta: 0,
    recentCosts: [] as number[],
    lastPromptTokens: null as number | null,
    consecutiveDegenerate: 0,
    consecutiveNoTool: 0,
    callsBefore: [] as ToolCallSummary[],
    turn: 0,
    nextElapsed: null as number | null,
    stopReason: null as StopReason | null,
    failure: undefined as LlmFailure | undefined,
    cancel: undefined as RunCancel | undefined,
    delivery: null as RunOutcome['delivery'],
  };
  const totals = {
    requests: 0,
    attempts: 0,
    prompt: 0,
    hit: 0 as number | null,
    miss: 0 as number | null,
    completion: 0,
    reasoning: 0,
  };
  const spentCny = (): number => run.spentOcta / OCTA;
  let session: TargetSession | null = null;
  let finished = false;
  /** 幂等收尾：计算最终图片量并交给 finishRun（finishRun 自身也保证 append/trace/close 都会尝试）。 */
  const finish = (): void => {
    if (finished) return;
    finished = true;
    const stats = imageStatsOf(messages);
    let wallMs: number;
    try {
      wallMs = elapsed();
    } catch {
      wallMs = 0;
    }
    finishRun({
      store,
      stopReason: run.delivery === null ? (run.stopReason ?? 'internal-error') : null,
      failure: run.failure,
      ...(run.delivery !== null || run.stopReason !== 'cancelled' || run.cancel === undefined
        ? {}
        : { cancel: run.cancel }),
      totals,
      turns: run.turn,
      costCny: unmetered ? null : spentCny(),
      wallMs,
      images: stats.images,
      imageBytes: stats.bytes,
      finish: () => session?.finish() ?? {},
    });
  };

  let failed = false;
  let failure: unknown;
  let finishError: unknown;
  try {
    t0 = deps.clock();
    const limits = RunLimits.parse(input.limits);
    if (unmetered && (limits.maxCostCny !== 0 || deps.massing !== undefined))
      throw new Error('GPT 特许运行必须关闭金额限制且不接草模子运行。');

    // ── run.start 与 prompt.system ──
    const target = resolveTarget(input, deps);
    const system = target.system(input, limits);
    const tools = [...target.tools];
    const toolsJson = canonicalJson(tools);
    const fed = blob(input.task.fed);
    const replayInputs = {
      variant: input.variant,
      model,
      ...(deps.target === undefined && deps.check.gates !== undefined
        ? { gates: blob(canonicalJson(deps.check.gates)) }
        : {}),
      ...(input.initialDraft === undefined ? {} : { initialDraft: blob(input.initialDraft.code) }),
      ...(input.initialDesign === undefined ? {} : { initialDesign: blob(input.initialDesign) }),
      ...(input.initialBuildSheet === undefined ? {} : { initialBuildSheet: blob(input.initialBuildSheet) }),
      ...(input.requireRoute === undefined ? {} : { requireRoute: input.requireRoute }),
      ...(input.variant === 'studio' && input.requireRoute === 'built' && input.routeView !== 'entry'
        ? { routeView: input.routeView ?? CURRENT_ROOM_VIEW }
        : {}),
      ...(input.visualProtocol ? { visualProtocol: input.visualProtocol } : {}),
      ...(input.requireDesign === undefined ? {} : { requireDesign: input.requireDesign }),
      ...(input.designAuthority === undefined ? {} : { designAuthority: input.designAuthority }),
      ...(input.initialImages === undefined
        ? {}
        : {
            initialImages: input.initialImages.map((im) => ({ name: im.name, png: store.putBlob(im.png) })),
          }),
    };
    store.append('run.start', null, {
      task: {
        sha256: sha256Hex(encoder.encode(input.task.raw)),
        source: input.task.source,
        fedSha256: fed.sha256,
        fed,
      },
      seed: input.seed,
      mode: input.mode,
      ...(unmetered ? { accounting: 'unmetered' as const } : {}),
      ...(input.replayOf === undefined ? {} : { replayOf: input.replayOf }),
      ...(input.script === undefined ? {} : { script: input.script }),
      ...(input.parent === undefined ? {} : { parent: input.parent }),
      replayInputs,
      limits,
      guardConstants: {
        imageBytesSoft: IMAGE_BYTES_SOFT,
        imageBytesHard: IMAGE_BYTES_HARD,
        contextTokens: CONTEXT_TOKEN_LIMIT,
        minMaxTokens: MIN_MAX_TOKENS,
      },
      versions: {
        ...deps.versions,
        // 3 起支持 subrun.result / run.start.parent（决策 #115）；2 的旧记录仍可解析（events.ts 用 union）。
        eventsSchema: unmetered ? 4 : 3,
        tools: sha256Hex(encoder.encode(toolsJson)),
        prompt: sha256Hex(encoder.encode(system)),
        promptVariant: input.variant,
        factsFormat: target.factsFormat,
        model,
        pricing: unmetered ? 'unmetered-owner-exemption' : PRICING_VERSION,
        llmClient: LLM_CLIENT_VERSION,
      },
      config: input.config,
    });
    store.append('prompt.system', null, {
      system: blob(system),
      tools: blob(toolsJson),
      tokensOffline: { system: deps.countTokens(system), tools: deps.countTokens(JSON.stringify(tools)) },
    });
    if (input.initialDraft !== undefined && input.initialDraft.code.trim() !== '') {
      const { code } = input.initialDraft;
      store.append('code.version', null, { version: 1, code: blob(code), via: 'seed', lines: lineCount(code) });
    }
    // ── run 状态 ──
    messages.push({ role: 'system', content: system }, { role: 'user', content: input.task.fed });
    // 父预算：图片计数与子运行预留共用 `tool` / `run` 同一份状态（SUBAGENT-LOOP-SPEC §3.1）。
    const tool = createRunBudget(limits, run);
    const targetSession = target.create(input, tool);
    session = targetSession;
    // 两层实验第 2 层：把上一阶段的骨架设计文档、机器合同与渲染图作为第三条 user 消息传入（不占工具轮）。
    const hasInitial =
      input.initialDesign !== undefined || input.initialBuildSheet !== undefined || input.initialImages !== undefined;
    if (hasInitial) {
      const ctx = initialContextMessage(input.initialDesign, input.initialImages ?? [], {
        hasInitialDraft: Boolean(input.initialDraft?.code.trim()),
        ...(input.initialBuildSheet === undefined ? {} : { buildSheet: input.initialBuildSheet }),
        ...(input.designAuthority === undefined ? {} : { designAuthority: input.designAuthority }),
      });
      messages.push({ role: 'user', content: ctx.content });
      tool.imageBytes += ctx.imageBytes;
      tool.images += ctx.images;
    }
    const guardState = (nextTurn: number, elapsedMs: number, plannedMaxTokens: number | null): GuardState => ({
      elapsedMs,
      wallMs: limits.wallMs,
      limitCny: limits.maxCostCny,
      spentCny: spentCny(),
      plannedMaxTokens,
      nextTurn,
      maxTurns: limits.maxTurns,
      submitWindow: limits.submitWindow,
      inWindow: tool.inWindow,
      recentCostsCny: run.recentCosts.slice(-3),
      lastPromptTokens: run.lastPromptTokens,
      imageBytes: tool.imageBytes,
      imageBytesSoft: IMAGE_BYTES_SOFT,
      imageBytesHard: IMAGE_BYTES_HARD,
      consecutiveAbortedDegenerate: run.consecutiveDegenerate,
      consecutiveNoTool: run.consecutiveNoTool,
      callsBefore: run.callsBefore,
    });
    /** 跑一组护栏：第一个 stop 即返回；进入窗口在这里落状态（窗口一旦进入不退出）；每个动作写 guard 事件。 */
    const runGuards = (
      list: readonly Guard[],
      s: GuardState,
      act: (g: Guard) => GuardAction,
      calls: readonly ToolCallSummary[] = [],
    ): GuardResult => {
      const warnings: string[] = [];
      let entered = false;
      for (const g of list) {
        const action = act(g);
        if (action === 'continue') continue;
        const [value, limit] = guardMetric(g.name, s, calls);
        if ('stop' in action) {
          store.append('guard', run.turn, { name: g.name, action: 'stop', value, limit });
          return { stop: action.stop, warnings, entered };
        }
        if ('window' in action) {
          if (tool.inWindow) continue;
          tool.inWindow = true;
          entered = true;
          store.append('guard', run.turn, { name: g.name, action: 'window', value, limit });
          continue;
        }
        warnings.push(action.warn);
        store.append('guard', run.turn, { name: g.name, action: 'warn', value, limit });
      }
      return { stop: null, warnings, entered };
    };
    /** 一次请求：预留 → 护栏 → 发送 → 结算。返回 null 表示 run 停止（stopReason 已设）。 */
    let previousDesignOnly = false;
    let lastCompaction = 0;
    const request = async (
      elapsedMs: number,
      isolated?: Message[],
    ): Promise<Awaited<ReturnType<ChatClient['complete']>> | null> => {
      // 请求输入快照在发送前一次算好：complete 前会更新 run.sent，重试时 reserveNow 必须复用本请求的新增内容/图片。
      const freshMessages = isolated ?? messages.slice(run.sent);
      const freshContent = newContent(freshMessages);
      const first = !!isolated || run.sent === 0;
      const designOnly = !isolated && targetSession.designOnly?.() === true;
      const restoreTools = !isolated && previousDesignOnly && !designOnly;
      const capped = !!isolated && input.visualProtocol !== 'selection-v2';
      const snapshot = {
        first,
        newBytes: freshContent.bytes + (capped ? 0 : first || restoreTools ? encoder.encode(toolsJson).length : 0),
        newMessages: freshMessages.length,
        newImages: freshContent.images,
      } as const;
      const capacity = (pendingOcta = 0): ReserveResult =>
        unmetered
          ? { maxTokens: 0, reservedCny: 0, inputUpper: 0 }
          : reserveFor({
              prevPromptTokens: isolated ? 0 : (run.lastPromptTokens ?? 0),
              first: snapshot.first,
              newBytes: snapshot.newBytes,
              newMessages: snapshot.newMessages,
              newImages: snapshot.newImages,
              spentCny: (run.spentOcta + run.subrunReservedOcta + pendingOcta) / OCTA,
              limitCny: limits.maxCostCny === 0 ? spentCny() + UNLIMITED_CNY : limits.maxCostCny,
            });
      const reserveNow = (pendingOcta = 0): ReserveResult => {
        const r = capacity(pendingOcta);
        if (!capped || 'stop' in r || unmetered) return r;
        const maxTokens = Math.min(2000, r.maxTokens);
        const reservedCny = costOf({
          prompt_cache_hit_tokens: 0,
          prompt_cache_miss_tokens: r.inputUpper,
          completion_tokens: maxTokens,
        });
        return { ...r, maxTokens, reservedCny };
      };
      const reserve = reserveNow();
      const planned = 'stop' in reserve ? 0 : reserve.maxTokens;
      const s = guardState(run.turn, elapsedMs, planned);
      const pre = runGuards(GUARDS, s, (g) => g.beforeRequest(s));
      if (pre.stop !== null || 'stop' in reserve) {
        run.stopReason = pre.stop ?? 'cost-budget';
        return null;
      }

      // 先拿到可评审的实物或具体故障。无工具回复后立即恢复快速调用，收尾时保留提交费用。
      const deliberate =
        !isolated &&
        targetSession.requestThinking?.() === true &&
        !tool.inWindow &&
        run.consecutiveNoTool === 0 &&
        (limits.maxCostCny === 0 || spentCny() < limits.maxCostCny * 0.55);
      const requestMessages = isolated ?? [...messages];
      const isolatedImages = isolated && imageStatsOf(isolated);
      const req: ChatRequest = {
        model,
        messages: requestMessages,
        tools: isolated ? [] : designOnly ? tools.filter((t) => t.function.name === 'write_design') : tools,
        ...(isolated ? { response_format: { type: 'json_object' as const } } : {}),
        ...(unmetered
          ? { reasoning_effort: 'low' as const }
          : {
              thinking: { type: deliberate ? ('enabled' as const) : ('disabled' as const) },
              max_tokens: isolated && !capped ? Math.min(reserve.maxTokens, 800) : reserve.maxTokens,
            }),
        stream: true,
        stream_options: { include_usage: true },
      };
      const encoded = encodeRequest(req, sha256Hex);
      for (const b of encoded.blobs) store.putBlob(b.bytes);
      const body = encoder.encode(serializeRequest(req));
      store.append('llm.request', run.turn, {
        requestSha: sha256Hex(body),
        manifest: blob(canonicalJson(encoded.manifest)),
        bodyBytes: body.length,
        messages: requestMessages.length,
        images: isolatedImages?.images ?? tool.images,
        imageBytes: isolatedImages?.bytes ?? tool.imageBytes,
        reserve: {
          cny: unmetered ? null : reserve.reservedCny,
          maxTokens: unmetered ? null : reserve.maxTokens,
          inputUpper: unmetered ? null : reserve.inputUpper,
        },
      });
      if (!isolated) {
        run.sent = requestMessages.length;
        previousDesignOnly = designOnly;
      }
      totals.requests += 1;
      deps.replay?.onRequestStart?.(run.turn);

      const detector = createDegenerateDetector();
      const controller = new AbortController();
      const timers = new AbortController();
      const flags: { wall: boolean; guardStop: StopReason | null } = { wall: false, guardStop: null };
      const onExternal = (): void => {
        controller.abort();
      };
      if (deps.signal?.aborted === true) controller.abort();
      deps.signal?.addEventListener('abort', onExternal);
      if (deps.sleep !== undefined) {
        // 墙钟：到点经 signal 取消进行中的请求（§6.2）
        void deps.sleep(Math.max(0, limits.wallMs - elapsedMs), timers.signal).then(
          () => {
            if (timers.signal.aborted) return;
            flags.wall = true;
            controller.abort();
          },
          () => undefined, // 请求结束时计时器被取消：预期内
        );
      }
      let requestOcta = 0;
      const attempts: { last: AttemptRecord | null } = { last: null };
      try {
        return await deps.client.complete(req, {
          signal: controller.signal,
          onDelta: (d) => (d.kind === 'reasoning' ? 'continue' : detector.push(d.text)),
          beforeRetry: (next) => {
            detector.reset();
            // client 先问护栏、后报告刚失败的那次尝试（onAttempt 'retry'），此时它还没结算。
            // 按实际 charge 计入待结算上界：none=0、reserve=本次预留全额、usage=实际 usage 花费
            // （缺 usage 时仍按预留上界）；旧调用方未透传 charge 时保留按 failure.class 的旧启发式。
            // 注意 HTTP 200 流内错误也可能归为 class='http'，但其实际 charge 是 reserve，不能按 HTTP 非 2xx 记 0。
            const reserveOcta = Math.round(reserve.reservedCny * OCTA);
            const pendingOcta = unmetered
              ? 0
              : next.charge === 'none'
                ? 0
                : next.charge === 'reserve'
                  ? reserveOcta
                  : next.charge === 'usage'
                    ? next.usage === null || next.usage === undefined
                      ? reserveOcta
                      : Math.round(costOf(next.usage) * OCTA)
                    : next.failure.class === 'http'
                      ? 0
                      : reserveOcta;
            const r = reserveNow(pendingOcta);
            const rs = {
              ...guardState(run.turn, elapsed(), 'stop' in r ? 0 : r.maxTokens),
              spentCny: (run.spentOcta + pendingOcta) / OCTA,
            };
            const g = runGuards(
              GUARDS.filter((x) => x.beforeRetry !== undefined),
              rs,
              (x) => x.beforeRetry?.(rs) ?? 'continue',
            );
            // 重发同一请求体（max_tokens 不变），所以硬约束按本次预留核对（C6）
            const over =
              limits.maxCostCny > 0 && run.spentOcta + pendingOcta + reserveOcta > Math.round(limits.maxCostCny * OCTA);
            flags.guardStop = g.stop ?? ('stop' in r || over ? 'cost-budget' : null);
            if (flags.guardStop === null) {
              deps.replay?.onBeforeRetry?.(run.turn, {
                nextAttempt: next.attempt,
                delayMs: next.delayMs,
                failureClass: next.failure.class,
                failureCode: next.failure.code,
              });
            }
            return flags.guardStop === null ? 'continue' : 'stop';
          },
          onAttempt: (a) => {
            attempts.last = a;
            totals.attempts += 1;
            const cny = unmetered
              ? 0
              : a.charge === 'usage' && a.usage !== null
                ? costOf(a.usage)
                : a.charge === 'reserve'
                  ? reserve.reservedCny
                  : 0;
            const octa = Math.round(cny * OCTA);
            run.spentOcta += octa;
            requestOcta += octa;
            store.append('llm.attempt', run.turn, {
              ...a,
              ...(unmetered ? { charge: 'unmetered' as const } : {}),
              settledCny: unmetered ? null : octa / OCTA,
            });
          },
        });
      } finally {
        timers.abort();
        deps.signal?.removeEventListener('abort', onExternal);
        run.recentCosts.push(requestOcta / OCTA);
        if (flags.wall) run.stopReason = 'wall';
        else if (deps.signal?.aborted === true) {
          run.stopReason = 'cancelled';
          // 取消发生在客户端内部退避等待/尝试中：attempts.last 记录已写出的那次 llm.attempt。
          // 响应已成功返回但信号在收尾途中取消时不在这里下结论，由工具/交付阶段或下一请求补记。
          const lastAttempt = attempts.last;
          if (lastAttempt?.outcome === 'retry') {
            run.cancel = {
              turn: run.turn,
              phase: 'backoff',
              attempt: lastAttempt.attempt,
              ...(lastAttempt.delayMs === null ? {} : { delayMs: lastAttempt.delayMs }),
            };
          } else if (lastAttempt?.failure?.class === 'cancelled') {
            run.cancel = { turn: run.turn, phase: 'request', attempt: lastAttempt.attempt };
          } else if (lastAttempt === null) {
            run.cancel = { turn: run.turn, phase: 'request' };
          }
        } else if (flags.guardStop !== null) run.stopReason = flags.guardStop;
      }
    };

    const toolContext = (signal: AbortSignal | undefined = deps.signal): TargetContext => {
      const turn = run.turn;
      return targetContext({
        store,
        turn,
        seed: input.seed,
        clock: deps.clock,
        budget: tool,
        remainingWallMs: () => Math.max(0, limits.wallMs - elapsed()),
        signal,
        sleep: deps.sleep,
        massing: deps.massing,
        massingClient: deps.client,
        countTokens: deps.countTokens,
        mode: input.mode,
        config: input.config,
        ...(deps.replay?.onToolBeforeCall === undefined
          ? {}
          : {
              onToolBeforeCall: (index: number, callId: string) => deps.replay?.onToolBeforeCall?.(turn, index, callId),
            }),
        ...(deps.replay?.onToolBeforeExecute === undefined
          ? {}
          : {
              onToolBeforeExecute: (index: number, callId: string) =>
                deps.replay?.onToolBeforeExecute?.(turn, index, callId),
            }),
      });
    };

    /**
     * 交付：提交接受后进入交付渲染；墙钟/外部取消期间若交付未真正落盘，不把交付当成功。
     * 定时器用合并 signal 传给目标；目标内部写 delivery 事件前也必须再确认 signal/剩余墙钟。
     */
    const deliverSubmitted = async (targetSession: TargetSession): Promise<false> => {
      if (deps.signal?.aborted === true) {
        run.stopReason = 'cancelled';
        run.cancel = { turn: run.turn, phase: 'deliver' };
        return false;
      }
      if (elapsed() >= limits.wallMs) {
        run.stopReason = 'wall';
        return false;
      }
      const controller = new AbortController();
      const timer = new AbortController();
      let deadline = false;
      const onExternal = (): void => {
        controller.abort();
      };
      deps.signal?.addEventListener('abort', onExternal, { once: true });
      if (deps.sleep !== undefined) {
        void deps.sleep(Math.max(0, limits.wallMs - elapsed()), timer.signal).then(
          () => {
            if (timer.signal.aborted) return;
            deadline = true;
            controller.abort();
          },
          () => undefined,
        );
      }
      const stoppedReason = (): 'wall' | 'cancelled' | null => {
        if (deadline || elapsed() >= limits.wallMs) return 'wall';
        if (deps.signal?.aborted === true) return 'cancelled';
        return null;
      };
      try {
        const result = await targetSession.deliver(toolContext(controller.signal));
        // 目标 deliver 成功返回即表示交付文件与 delivery/model.delivery 事件已提交；
        // 即使墙钟/取消在同步落盘期间到点，也必须以已落盘为准，保持 outcome.delivery 与事件、trace 一致。
        run.delivery = result;
        return false;
      } catch (error) {
        const stop = stoppedReason();
        if (stop !== null && (isAbortError(error) || controller.signal.aborted)) {
          run.stopReason = stop;
          if (stop === 'cancelled') run.cancel = { turn: run.turn, phase: 'deliver' };
          return false;
        }
        throw error;
      } finally {
        timer.abort();
        deps.signal?.removeEventListener('abort', onExternal);
      }
    };

    /** 轮末：事实行（+ 本轮图片）。墙钟取下一轮 turn.start 的值（C7）。 */
    const appendFacts = (
      turnTools: TargetTurn | null,
      abortedDegenerate: boolean,
      warnings: readonly string[],
      observation?: string,
    ): void => {
      const replayElapsed = deps.replay?.turnEndElapsedMs?.(run.turn);
      if (replayElapsed !== undefined) deps.replay?.syncElapsedMs?.(replayElapsed);
      const elapsedMs = replayElapsed ?? elapsed();
      run.nextElapsed = elapsedMs;
      const nextTurn = run.turn + 1;
      const ws = guardState(nextTurn, elapsedMs, null);
      // 只取"进入窗口"；轮数等的 stop 留给下一轮请求前的护栏判断，避免重复记 guard 事件
      const win = runGuards(WINDOW_GUARDS, ws, (g) => {
        const action = g.beforeRequest(ws);
        return action !== 'continue' && 'window' in action ? action : 'continue';
      });
      const noTool = !observation && (turnTools === null || turnTools.summaries.length === 0);
      const facts =
        (observation ? observation + '\n' : '') +
        targetSession.formatFacts({
          ...(unmetered ? { accounting: 'unmetered' as const } : {}),
          nextTurn,
          maxTurns: limits.maxTurns,
          spentCny: spentCny(),
          maxCostCny: limits.maxCostCny,
          elapsedMs,
          wallMs: limits.wallMs,
          window: tool.inWindow
            ? {
                remaining: limits.maxTurns === null ? null : Math.max(0, limits.maxTurns - nextTurn + 1),
                entering: win.entered,
              }
            : null,
          ...(abortedDegenerate ? { event: 'degenerate' as const } : noTool ? { event: 'no-tool' as const } : {}),
          warnings,
        });
      const images = turnTools?.images ?? [];
      const parts: (TextPart | ImagePart)[] = [{ type: 'text', text: facts }];
      for (const p of images) {
        parts.push(
          p.type === 'text'
            ? { type: 'text', text: p.text }
            : { type: 'image_url', image_url: { url: p.image_url.url } },
        );
      }
      messages.push({ role: 'user', content: images.length === 0 ? facts : parts });
      if (
        (input.visualProtocol === 'selection-v18' ||
          input.visualProtocol === 'selection-v19' ||
          input.visualProtocol === 'selection-v20') &&
        !hasInitial &&
        !input.initialDraft &&
        !unmetered &&
        limits.maxCostCny > 0 &&
        run.sent > 0 &&
        run.lastPromptTokens !== null &&
        run.lastPromptTokens >= 80000 &&
        run.turn - lastCompaction >= 14 &&
        turnTools &&
        images.length === 0 &&
        !turnTools.submitted
      ) {
        const snapshot = targetSession.checkpoint?.();
        const compacted =
          snapshot && compactStudioHistory(messages, snapshot, run.lastPromptTokens, encoder.encode(toolsJson).length);
        if (compacted) {
          messages.splice(0, messages.length, ...compacted);
          // 发送前按整个新请求和全套工具重新做最坏情况预留，绝不沿用旧缓存。
          run.sent = 0;
          run.lastPromptTokens = null;
          previousDesignOnly = false;
          lastCompaction = run.turn;
        }
      }
      // 只保留每个立面最近 1–2 张迭代图；交付消息与非视角图不裁。数组长度不变，run.sent 仍有效。
      const retained = retainViewImages(messages, 2);
      if (retained !== messages) messages.splice(0, messages.length, ...retained);
      const stats = imageStatsOf(messages);
      tool.imageBytes = stats.bytes;
      tool.images = stats.images;
      store.append('facts', run.turn, {
        text: blob(facts),
        measures: blob(JSON.stringify(turnTools?.measures ?? null)),
      });
    };

    /** 一轮；返回 false 表示 run 结束。 */
    const step = async (): Promise<boolean> => {
      run.turn += 1;
      const replayElapsed = deps.replay?.turnStartElapsedMs?.(run.turn);
      if (replayElapsed !== undefined) deps.replay?.syncElapsedMs?.(replayElapsed);
      const elapsedMs = replayElapsed ?? run.nextElapsed ?? elapsed();
      run.nextElapsed = null;
      store.append('turn.start', run.turn, { elapsedMs, spentCny: spentCny() });

      // 观察者不继承作者的任务、对话、工具、代码或缓存计量。下一轮作者仍会完整收到看图回执。
      const outsider =
        !unmetered &&
        !tool.inWindow &&
        elapsedMs < limits.wallMs * 0.7 &&
        (limits.maxCostCny === 0 || spentCny() < limits.maxCostCny * 0.55)
          ? targetSession.observer?.()
          : undefined;
      const outcome = await request(elapsedMs, outsider?.messages);
      if (outcome === null) return false;
      if (outcome.kind === 'failed') {
        if (run.stopReason === null) {
          run.stopReason = 'llm-error';
          run.failure = outcome.failure;
        }
        return false;
      }

      let turnTools: TargetTurn | null = null;
      let abortedDegenerate = false;
      if (outcome.kind === 'aborted-by-caller') {
        // C11：截断的 assistant 文本，不带 tool_calls
        abortedDegenerate = true;
        store.append('llm.response', run.turn, {
          outcome: 'aborted-by-caller',
          reason: 'degenerate',
          partial: blob(JSON.stringify(outcome.partial)),
          settledCny: unmetered ? null : (run.recentCosts.at(-1) ?? 0),
        });
        if (outsider) {
          appendFacts(null, true, [], outsider.note(''));
          return true;
        }
        messages.push({ role: 'assistant', content: degenerateContent(outcome.partial.content) });
      } else {
        const r = outcome.response;
        const u = r.usage;
        totals.prompt += u.prompt_tokens;
        totals.hit =
          totals.hit === null || u.prompt_cache_hit_tokens === undefined
            ? null
            : totals.hit + u.prompt_cache_hit_tokens;
        totals.miss =
          totals.miss === null || u.prompt_cache_miss_tokens === undefined
            ? null
            : totals.miss + u.prompt_cache_miss_tokens;
        totals.completion += u.completion_tokens;
        totals.reasoning += u.completion_tokens_details?.reasoning_tokens ?? 0;
        if (!outsider) run.lastPromptTokens = u.prompt_tokens;
        store.append('llm.response', run.turn, {
          outcome: 'ok',
          response: blob(JSON.stringify(r)),
          finishReason: r.finishReason,
          usage: u,
          cny: unmetered ? null : costOf(u),
          model: r.model,
          systemFingerprint: r.systemFingerprint,
          timing: r.timing,
          usageMismatch: r.usageMismatch,
          ...(r.rawArguments.length === 0 ? {} : { rawArguments: blob(JSON.stringify(r.rawArguments)) }),
        });
        if (outsider) {
          appendFacts(null, false, [], outsider.note(r.message.content ?? ''));
          return true;
        }
        // 防御性校验/修复 tool_calls 结构（A2 SSE 校验之外的兜底层）：消息历史与事件都只用安全 id/name。
        const rawCalls = r.message.tool_calls ?? [];
        const prepared = rawCalls.length === 0 ? null : normalizeToolCalls(rawCalls);
        const safeCalls = prepared === null ? rawCalls : prepared.calls;
        const safeMessage: Message = prepared === null ? r.message : { ...r.message, tool_calls: [...prepared.calls] };
        messages.push(safeMessage); // 已做 C12 替换：坏参数为 "{}"
        const invalid = new Set(r.rawArguments.map((x) => x.index));
        deps.replay?.onToolStageStart?.(run.turn);
        const stage = await runToolStage(
          targetSession,
          safeCalls,
          invalid,
          toolContext(),
          {
            elapsed: () => deps.clock() - t0,
            wallMs: limits.wallMs,
            ...(deps.sleep === undefined ? {} : { sleep: deps.sleep }),
          },
          prepared?.errors,
        );
        turnTools = stage.turn;
        if (turnTools !== null) {
          messages.push(...turnTools.toolMessages);
        } else if (stage.stop !== null && safeCalls.length > 0) {
          // 工具阶段在分发前就因墙钟/取消/异常结束：仍按原顺序补齐未执行调用的消息与事件，保持配对。
          const text = notExecutedStopped(stage.stop);
          for (const [index, call] of safeCalls.entries()) {
            const parse = invalid.has(index) ? 'invalid-json' : 'ok';
            store.append('tool.call', run.turn, {
              callId: call.id,
              name: call.function.name,
              arguments: blob(call.function.arguments),
              parse,
            });
            store.append('tool.result', run.turn, {
              callId: call.id,
              name: call.function.name,
              text: blob(text),
              status: 'stopped',
              wallMs: 0,
            });
            messages.push({ role: 'tool', tool_call_id: call.id, content: text });
          }
        }
        if (stage.stop !== null) {
          run.stopReason = stage.stop;
          if (stage.stop === 'cancelled') {
            run.cancel = toolCancelRecord(run.turn, stage.turn, safeCalls);
          }
          return false;
        }
        if (turnTools?.submitted === true) {
          deps.replay?.onDeliverStart?.(run.turn);
          return await deliverSubmitted(targetSession);
        }
      }

      if (turnTools !== null && turnTools.images.length > 0) {
        // 先按 retainViewImages 的规则投影本回合追加后的实际保留量，轮末护栏与下一轮看图预算
        // 都用当前请求体真实图片量，不因缓存命中/重复看图或已淘汰旧图误计。
        const projected = retainViewImages(
          [...messages, { role: 'user', content: [...turnTools.images] as (TextPart | ImagePart)[] }],
          2,
        );
        const stats = imageStatsOf(projected);
        tool.imageBytes = stats.bytes;
        tool.images = stats.images;
      }
      const calls = turnTools?.summaries ?? [];
      const after = guardState(run.turn + 1, elapsedMs, null);
      const summary: TurnSummary = { calls, abortedDegenerate };
      const post = runGuards(GUARDS, after, (g) => g.afterTurn(after, summary), calls);
      if (post.stop !== null) {
        run.stopReason = post.stop;
        return false;
      }
      run.consecutiveDegenerate = abortedDegenerate ? run.consecutiveDegenerate + 1 : 0;
      run.consecutiveNoTool = calls.length === 0 ? run.consecutiveNoTool + 1 : 0;
      run.callsBefore = [...run.callsBefore, ...calls].slice(-STUCK_HISTORY_CALLS);
      appendFacts(turnTools, abortedDegenerate, post.warnings);
      return true;
    };

    while (await step()) {
      // 每轮的工作都在 step 里；这里只判断是否继续
    }
  } catch (error) {
    // 不可预期的异常（含初始化阶段）：记录原始错误，仍走幂等收尾（run.end internal-error / close / trace）。
    failed = true;
    failure = error;
    run.stopReason = 'internal-error';
  }
  try {
    finish();
  } catch (error) {
    finishError = error;
  }
  if (failed) throw asError(failure);
  if (finishError !== undefined) throw asError(finishError);
  return {
    runId: store.runId,
    dir: store.dir,
    stopReason: run.delivery === null ? (run.stopReason ?? 'internal-error') : null,
    ...(run.failure === undefined ? {} : { failure: run.failure }),
    delivery: run.delivery,
    costCny: unmetered ? null : spentCny(),
    turns: run.turn,
  };
}

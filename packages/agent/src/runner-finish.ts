/**
 * runner 的外圈接线（runner.ts 的一部分，拆出以控制文件长度）：
 * 工具上下文（store / turn / seed / 预算 / 合并信号 / 子运行宿主）与 run.end + trace.json 收尾。
 *
 * 不负责：主循环、护栏、请求与工具分发（runner.ts）；trace 派生规则（@pg/store/derive）。
 * 本文件不做决策，只把参数拼成 runner 需要的形状。
 */

import { randomBytes } from 'node:crypto';
import { renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { ChatClient } from '@pg/llm/client';
import type { LlmFailure } from '@pg/llm/schema';
import { deriveTrace } from '@pg/store/derive';
import type { Event, EventBody, RunCancel, StopReason } from '@pg/store/events';
import { openRunDir } from '@pg/store/run-dir';
import type { RunWriter } from '@pg/store/run-dir';

import type { MassingHostDeps, MassingToolHost } from './massing/host.ts';
import type { RunnerInput } from './runner.ts';
import type { TargetBudget, TargetContext } from './target.ts';

/** 工具上下文所需的 runner 状态；可选键显式允许 undefined（exactOptionalPropertyTypes）。 */
export interface TargetContextInput {
  readonly store: RunWriter;
  readonly turn: number;
  readonly seed: number;
  readonly clock: () => number;
  readonly budget: TargetBudget;
  readonly remainingWallMs: () => number;
  readonly signal?: AbortSignal | undefined;
  readonly sleep?: ((ms: number, signal: AbortSignal) => Promise<void>) | undefined;
  readonly massing?: MassingHostDeps | undefined;
  /** 父 ChatClient（子运行缺省复用它）；mock / 回放由调用方给得进来。 */
  readonly massingClient: ChatClient;
  readonly countTokens: (text: string) => number;
  readonly mode: RunnerInput['mode'];
  readonly config: RunnerInput['config'];
  /** 回放取消触发点：工具调用分发前 / 进入执行前（由 ReplayTiming 接线）。 */
  readonly onToolBeforeCall?: ((index: number, callId: string) => void) | undefined;
  readonly onToolBeforeExecute?: ((index: number, callId: string) => void) | undefined;
}

/** 组装工具阶段的上下文；`massing` 未接线时字段缺席，massing 工具据此回 no-host。 */
export function targetContext(input: TargetContextInput): TargetContext {
  const massing: MassingToolHost | undefined =
    input.massing === undefined
      ? undefined
      : {
          deps: input.massing,
          client: input.massing.client ?? input.massingClient,
          clock: input.clock,
          countTokens: input.countTokens,
          mode: input.mode,
          config: input.config,
        };
  return {
    store: input.store,
    turn: input.turn,
    seed: input.seed,
    clock: input.clock,
    budget: input.budget,
    remainingWallMs: input.remainingWallMs,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
    ...(input.sleep === undefined ? {} : { sleep: input.sleep }),
    ...(massing === undefined ? {} : { massing }),
    ...(input.onToolBeforeCall === undefined ? {} : { onToolBeforeCall: input.onToolBeforeCall }),
    ...(input.onToolBeforeExecute === undefined ? {} : { onToolBeforeExecute: input.onToolBeforeExecute }),
  };
}

/** run.end 与 trace.json 的输入；totals 是 runner 累计的 token / 尝试计数。 */
export interface RunEndState {
  readonly store: RunWriter;
  readonly stopReason: StopReason | null;
  readonly failure: LlmFailure | undefined;
  /** 外部取消记录（旧记录/未取消时缺省）。 */
  readonly cancel?: RunCancel | undefined;
  readonly totals: {
    readonly requests: number;
    readonly attempts: number;
    readonly prompt: number;
    readonly hit: number | null;
    readonly miss: number | null;
    readonly completion: number;
    readonly reasoning: number;
  };
  readonly turns: number;
  readonly costCny: number | null;
  readonly wallMs: number;
  readonly images: number;
  readonly imageBytes: number;
  /** 目标产物引用（`lastArchive` / `lastModel`），由 TargetSession.finish 给。 */
  readonly finish: () => Pick<EventBody<'run.end'>, 'lastArchive' | 'lastModel'>;
}

/** trace.json 先写同目录临时文件再 rename，失败不留下半截 trace；失败时清理临时文件。 */
function writeTraceAtomic(path: string, trace: unknown): void {
  const tmp = `${path}.${String(process.pid)}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(trace, null, 2)}\n`, { flag: 'wx' });
    renameSync(tmp, path);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // 临时文件可能尚未创建；清理失败不能覆盖原始错误。
    }
    throw error;
  }
}

function readEvents(store: RunEndState['store']): readonly Event[] | null {
  try {
    return openRunDir(store.dir).events();
  } catch {
    // events.jsonl 尚不存在或不可解析（早失败 / Append 校验失败）：视为没有有效事件流。
    return null;
  }
}

/**
 * 写 run.end、派生并落盘 trace.json、关闭 store（顺序保证三者都会尝试，首错最后抛出）。
 * 只有 run.start 已成功写入的有效 run 才写 run.end 与 trace；run.start 之前的早失败只关闭 store，
 * 不产生孤立 run.end / 不可派生 trace 的事件流。重复调用安全：已有 run.end 时不再追加第二条；
 * trace 仍按现有事件重写并再次 close（close 幂等）。
 */
export function finishRun(state: RunEndState): void {
  let firstError: unknown;
  let runStarted = false;
  const attempt = (action: () => void): void => {
    try {
      action();
    } catch (error) {
      if (firstError === undefined) firstError = error;
    }
  };
  attempt(() => {
    const events = readEvents(state.store);
    if (!events?.some((event) => event.type === 'run.start')) return;
    runStarted = true;
    if (events.some((event) => event.type === 'run.end')) return;
    state.store.append('run.end', null, {
      stopReason: state.stopReason,
      ...(state.failure === undefined ? {} : { failure: state.failure }),
      ...(state.cancel === undefined ? {} : { cancel: state.cancel }),
      totals: {
        turns: state.turns,
        requests: state.totals.requests,
        attempts: state.totals.attempts,
        promptTokens: state.totals.prompt,
        hitTokens: state.totals.hit,
        missTokens: state.totals.miss,
        completionTokens: state.totals.completion,
        reasoningTokens: state.totals.reasoning,
        costCny: state.costCny,
        wallMs: state.wallMs,
        images: state.images,
        imageBytes: state.imageBytes,
      },
      ...state.finish(),
    });
  });
  attempt(() => {
    if (!runStarted) return;
    const trace = deriveTrace(openRunDir(state.store.dir).events());
    writeTraceAtomic(join(state.store.dir, 'trace.json'), trace);
  });
  attempt(() => {
    state.store.close();
  });
  if (firstError !== undefined) throw asError(firstError);
}

function asError(error: unknown): Error {
  if (error instanceof Error) return error;
  return new Error(typeof error === 'string' ? error : '非 Error 异常');
}

/** 体素工具到共享 runner 的适配；保留既有工具行为、提示和事实格式，不实现第二个请求循环。 */
import { colorCandidates } from '@pg/blocks/color';
import type { MassingColorCandidate } from '@pg/blocks/color';

import { FACTS_FORMAT_VERSION, formatFacts, WINDOW_TOOLS } from './facts.ts';
import { systemPrompt } from './prompt/system.ts';
import type { RunnerDeps, RunnerInput, TargetRunnerDeps } from './runner.ts';
import type { RunnerTarget, TargetContext, TargetSession } from './target.ts';
import { toolDefs } from './tools/schemas.ts';
import type { ViewImage } from './tools/view.ts';
import { deliver, draftVersion, initialToolState, runToolCalls } from './turn-tools.ts';
import type { ToolContext, TurnTools } from './turn-tools.ts';

/** 图片计数与窗口状态的纯数据部分；同步时只搬这三个字段，预算方法留在 runner 的对象上。 */
interface BudgetCounters {
  imageBytes: number;
  images: number;
  inWindow: boolean;
}

/** 可省略 target 的旧调用方仍走体素；草模调用方无需提供 check/render/worldDts。 */
export function resolveTarget(input: RunnerInput, deps: RunnerDeps | TargetRunnerDeps): Omit<RunnerTarget, 'kind'> {
  if (deps.target !== undefined) {
    if (deps.versions.target !== deps.target.kind) throw new Error('target 与 versions.target 不一致');
    return deps.target;
  }
  if (deps.versions.target === 'modeling') throw new Error('草模版本需要提供 modeling target');
  // 草模 host 是否接线决定实验公平性（决策 #112）：未接线时不暴露 massing / read_massing。
  const massingEnabled = deps.massing !== undefined;
  return {
    factsFormat: FACTS_FORMAT_VERSION,
    tools: toolDefs(massingEnabled),
    system: (_, limits) =>
      systemPrompt({
        worldDts: deps.worldDts,
        maxTurns: limits.maxTurns,
        submitWindow: limits.submitWindow,
        windowTools: WINDOW_TOOLS,
        variant: input.variant,
        ...(input.designAuthority === undefined ? {} : { designAuthority: input.designAuthority }),
        massingEnabled,
      }),
    create: (_, budget): TargetSession => {
      const state = initialToolState(input.initialDraft?.code);
      const viewCache = new Map<string, readonly ViewImage[]>();
      /** 颜色候选每次 run 只从注册表构建一次（MASSING-CONVERSION-SPEC §5.2），check 透传时惰性取用。 */
      let candidates: readonly MassingColorCandidate[] | undefined;
      let submitted: TurnTools['submitted'] = null;
      const context = (ctx: TargetContext): ToolContext => ({
        store: ctx.store,
        turn: ctx.turn,
        seed: ctx.seed,
        clock: ctx.clock,
        check: {
          ...deps.check,
          clock: ctx.clock,
          massingColorCandidates: () => (candidates ??= colorCandidates(deps.check.registry)),
        },
        render: deps.render,
        cache: { get: (k) => viewCache.get(k), set: (k, v) => viewCache.set(k, v) },
        requireDesign: input.requireDesign ?? false,
        budget: ctx.budget,
        ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
        ...(ctx.sleep === undefined ? {} : { sleep: ctx.sleep }),
        ...(ctx.remainingWallMs === undefined ? {} : { remainingWallMs: ctx.remainingWallMs }),
        ...(ctx.massing === undefined ? {} : { massing: ctx.massing }),
        ...(deps.deliveryNote === undefined ? {} : { deliveryNote: deps.deliveryNote }),
      });
      const sync = (from: BudgetCounters, to: BudgetCounters): void => {
        to.imageBytes = from.imageBytes;
        to.images = from.images;
        to.inWindow = from.inWindow;
      };
      return {
        runTools: async (calls, invalid, ctx) => {
          sync(budget, state);
          const out = await runToolCalls(calls, invalid, state, context(ctx));
          sync(state, budget);
          submitted = out.submitted;
          return { ...out, submitted: submitted !== null };
        },
        formatFacts: (facts) =>
          formatFacts({
            ...facts,
            draftVersion: draftVersion(state),
            hasDraftCode: state.draft.code.trim() !== '',
            lastCheck: state.lastCheck,
            lastViewVersion: state.lastViewVersion,
            plan: state.plan,
          }),
        deliver: async (ctx) => {
          if (submitted === null) throw new Error('尚未接受提交，不能交付');
          return deliver(submitted, state, context(ctx));
        },
        finish: () => (state.lastOk === null ? {} : { lastArchive: state.lastOk.ref }),
      };
    },
  };
}

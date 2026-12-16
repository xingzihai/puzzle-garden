/** 体素工具到共享 runner 的适配；保留既有工具行为、提示和事实格式，不实现第二个请求循环。 */
import { colorCandidates } from '@pg/blocks/color';
import type { MassingColorCandidate } from '@pg/blocks/color';

import { FACTS_FORMAT_VERSION, formatFacts, windowToolsFor } from './facts.ts';
import { progressNotice } from './progress.ts';
import { REFINEMENT_TOOLS } from './prompt/studio.ts';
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
  const fixed = input.designAuthority === 'fixed';
  const refineSeed =
    input.variant === 'studio' &&
    !fixed &&
    !input.requireDesign &&
    Boolean(input.initialDraft?.code.trim()) &&
    input.initialDesign === undefined &&
    input.initialBuildSheet === undefined &&
    input.initialImages === undefined;
  const massingEnabled = deps.massing !== undefined && !refineSeed;
  const available = (name: string): boolean =>
    refineSeed ? REFINEMENT_TOOLS.includes(name) : !fixed || name !== 'write_design';
  const tools = toolDefs(massingEnabled)
    .filter((tool) => available(tool.function.name))
    .map((tool) => {
      if (!refineSeed) return tool;
      // 默认的检查与提交说明指向精修时不可用的整稿写入工具。
      const name = tool.function.name;
      if (name !== 'check_code' && name !== 'submit') return tool;
      const description =
        name === 'check_code'
          ? '检查并执行当前稿，报告测量与质量事实。edit_code 后自动执行。'
          : '提交精修后的当前版本。收到并核对本稿全景图、确认动线要求和执行结果后再提交。';
      return { ...tool, function: { ...tool.function, description } };
    });
  return {
    factsFormat: FACTS_FORMAT_VERSION,
    tools,
    system: (_, limits) =>
      systemPrompt({
        worldDts: deps.worldDts,
        maxTurns: limits.maxTurns,
        submitWindow: limits.submitWindow,
        windowTools: windowToolsFor(massingEnabled).filter(available),
        variant: input.variant,
        refineSeed,
        ...(input.designAuthority === undefined ? {} : { designAuthority: input.designAuthority }),
        massingEnabled,
      }),
    create: (_, budget): TargetSession => {
      const state = initialToolState(input.initialDraft?.code);
      let readSeed = false;
      const untouched = (): boolean => state.draft.code === input.initialDraft?.code;
      if (fixed) state.design = input.initialDesign ?? '';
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
          inspectAssembly: input.variant === 'studio',
          clock: ctx.clock,
          ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
          massingColorCandidates: () => (candidates ??= colorCandidates(deps.check.registry)),
        },
        render: deps.render,
        cache: { get: (k) => viewCache.get(k), set: (k, v) => viewCache.set(k, v) },
        fixedDesign: fixed,
        studio: input.variant === 'studio',
        requireRoute: input.requireRoute ?? false,
        requireDesign: (input.variant === 'studio' && !fixed && !refineSeed) || (input.requireDesign ?? false),
        budget: ctx.budget,
        ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
        ...(ctx.sleep === undefined ? {} : { sleep: ctx.sleep }),
        ...(ctx.remainingWallMs === undefined ? {} : { remainingWallMs: ctx.remainingWallMs }),
        ...(ctx.massing === undefined ? {} : { massing: ctx.massing }),
        ...(ctx.onToolBeforeCall === undefined ? {} : { onToolBeforeCall: ctx.onToolBeforeCall }),
        ...(ctx.onToolBeforeExecute === undefined ? {} : { onToolBeforeExecute: ctx.onToolBeforeExecute }),
        ...(deps.deliveryNote === undefined ? {} : { deliveryNote: deps.deliveryNote }),
      });
      const sync = (from: BudgetCounters, to: BudgetCounters): void => {
        to.imageBytes = from.imageBytes;
        to.images = from.images;
        to.inWindow = from.inWindow;
      };
      return {
        requestThinking: () =>
          input.variant === 'studio' &&
          !fixed &&
          (state.lastViewVersion !== null || (state.repairs?.recent.length ?? 0) >= 2),
        runTools: async (calls, invalid, ctx, callErrors) => {
          sync(budget, state);
          // 隐藏工具无法保证模型不会尝试调用。在原有分发器执行前拦截，失败仍进入调用记录。
          let errors = callErrors;
          if (refineSeed) {
            const rejected = new Map(callErrors);
            const waiting =
              state.draft.version === 1 &&
              (!readSeed || state.panorama?.version !== 1 || state.panorama.turn >= ctx.turn);
            for (const [index, call] of calls.entries()) {
              if (rejected.has(index)) continue;
              const name = call.function.name;
              if (!available(name)) rejected.set(index, '精修阶段只允许用 edit_code 局部改稿。');
              else if (name === 'edit_code' && waiting)
                rejected.set(
                  index,
                  '请先 read_code、check_code 并用 view_building 看原稿两个对角全景，等结果返回后再改。',
                );
              else if (name === 'submit' && untouched())
                rejected.set(index, '原稿未经修改，不可直接提交。请对照原稿画面用 edit_code 局部精修。');
            }
            errors = rejected;
          }
          const out = await runToolCalls(calls, invalid, state, context(ctx), errors);
          if (
            refineSeed &&
            state.draft.version === 1 &&
            out.summaries.some((s) => s.name === 'read_code' && s.status === 'ok')
          )
            readSeed = true;
          sync(state, budget);
          submitted = out.submitted;
          return { ...out, submitted: submitted !== null };
        },
        formatFacts: (facts) => {
          const version = draftVersion(state);
          const progress = progressNotice(state.progress, facts.nextTurn - 1) ?? undefined;
          const viewFreshness =
            version !== null &&
            state.lastCheck !== null &&
            state.lastCheck.version === version &&
            state.lastCheck.outcome === 'ok'
              ? { version, lastViewVersion: state.lastViewVersion }
              : undefined;
          const notice = formatFacts({
            ...facts,
            // 普通提交窗口会列出整稿写入工具，精修窗口单独列出实际可用的工具。
            ...(refineSeed ? { window: null } : {}),
            draftVersion: version,
            hasDraftCode: state.draft.code.trim() !== '',
            massingEnabled,
            lastCheck: state.lastCheck,
            lastViewVersion: state.lastViewVersion,
            plan: state.plan,
            ...(progress === undefined ? {} : { progress }),
            ...(viewFreshness === undefined ? {} : { viewFreshness }),
          });
          const hint =
            state.routeHint?.version === version && state.routeHint.turn === facts.nextTurn - 1
              ? '\n' + state.routeHint.text
              : '';
          const needsRoute = input.requireRoute && state.route?.version !== version;
          const route = needsRoute
            ? '本任务还需 probe({route:[[x,y,z],…]}) 实测当前稿从入口经各功能区到目的地的脚部坐标，楼板上方一格，按序 2–8 点。与 view_building 同轮可做。' +
              (input.requireRoute === 'built'
                ? '本任务禁止依赖隐含地表，每一步脚下都必须有实际可站的实体，不能借水面、虚空或未建造的地面绕行。'
                : '')
            : '';
          if (input.variant !== 'studio') return notice + (route ? '\n' + route : '') + hint;
          const checked = viewFreshness !== undefined && state.lastCheck?.gates?.passed !== false;
          const reviewed = checked && state.panorama?.version === version;
          const closing =
            facts.window !== null ||
            (facts.maxCostCny > 0 && facts.spentCny >= facts.maxCostCny * 0.55) ||
            facts.elapsedMs >= facts.wallMs * 0.7;
          const steps = [notice];
          if (refineSeed && facts.window)
            steps.push(
              '提交窗口' +
                (facts.window.remaining === null ? '' : '剩余 ' + String(facts.window.remaining) + ' 轮') +
                '，仅可用 ' +
                REFINEMENT_TOOLS.join('、') +
                '。',
            );
          if (refineSeed && untouched()) {
            if (!readSeed) steps.push('先 read_code 读取原稿。');
            if (state.lastCheck?.version !== version) steps.push('先 check_code 执行原稿。');
            if (state.panorama?.version !== version) steps.push('用 view_building 查看原稿两个对角全景及待查部位。');
            else if (readSeed)
              steps.push(
                '已返回原稿全景。核实待改部位，只用 edit_code 局部精修，保留原题功能和动线。每次改稿后同角复看并重测。',
              );
            return steps.join('\n');
          }
          if (closing) steps.push('预留复核与提交费用。停止可选修改。');
          if (!fixed && !refineSeed && !state.design.trim())
            steps.push('下一步仅需 write_design，选定创意和可实施的空间方案。');
          else if (!version)
            steps.push(
              '下一步 write_code 后 check_code。' +
                (input.requireRoute === 'built' ? '从起点起就铺设实际可站的路面，不能借隐含地表。' : ''),
            );
          else if (state.lastCheck?.version !== version) steps.push('当前稿还未检查。下一步 check_code。');
          else if (!checked)
            steps.push(state.repairs?.advice.length ? state.repairs.advice : '先解决当前稿的检查和门槛。');
          else {
            if (needsRoute) {
              steps.push(route + '只选有明确用途的停留点，完整路径由寻路器自动计算。');
              if (hint) steps.push(hint.trim());
            }
            const misses = state.failedItineraries ?? 0;
            if (needsRoute && misses >= (closing ? 1 : 3) && state.itinerary && state.itineraryVersion === version) {
              steps.push(
                '已连续 ' +
                  String(misses) +
                  ' 次路线失败。先对照玩家原话，分清必达地点与自加支线。当前稿仍走得通 ' +
                  JSON.stringify(state.itinerary) +
                  '。逐项核对这条路线。若已覆盖玩家要求的全部地点，立即用 probe.route 复验它，不再扩展，提交时如实说明未通支线。若遗漏任何必达地点，先修通，禁止删点过检。',
              );
            } else if (input.requireRoute && state.inspections?.version === version && state.inspections.count >= 4) {
              steps.push(
                '本稿已探查 ' +
                  String(state.inspections.count) +
                  ' 次。不要重复试点。' +
                  (needsRoute
                    ? '如果目的地站位无误仍走不到，现在动手修复最先断开的路段。若中间多余的台阶点有误，直接验证题中必达位置。'
                    : '已走通。无需重新检查中间每一步，核实走过题中全部地点即可。'),
              );
            }
            if (!reviewed) {
              const side = state.lastCheckResult?.elevation?.view;
              steps.push(
                refineSeed
                  ? '本稿待复查。请用一次不带 focus 的 view_building 看两个对角全景和原稿中改动部位的同一视角，对照局部与整体。'
                  : side && !closing
                    ? '本稿待复查。看两个对角全景及建议复查的正立面，调用 view_building({"views":["iso-se","iso-nw","' +
                      side +
                      '"]})。'
                    : '本稿待复查。用默认 view_building 看两个对角全景。',
              );
            } else if (refineSeed && !needsRoute)
              steps.push('当前稿已通过检查并返回全景。与原稿同角度核对改动、功能和动线，确认无退步后立即 submit。');
            else if (!needsRoute)
              steps.push(
                closing
                  ? '执行、动线要求及双视角验看条件均已满足。核对题意后立即 submit。'
                  : '本稿已返回双视角全景，已满足本任务设定的检查。先对照题意审视画面，集中精修最薄弱处后重验，完成则 submit。',
              );
          }
          return steps.join('\n');
        },
        deliver: async (ctx) => {
          if (submitted === null) throw new Error('尚未接受提交，不能交付');
          return deliver(submitted, state, context(ctx));
        },
        finish: () => (state.lastOk === null ? {} : { lastArchive: state.lastOk.ref }),
      };
    },
  };
}

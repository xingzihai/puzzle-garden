/**
 * 花费护栏（AGENT-SPEC §6.2、MODEL-SPEC §4.3）：预留算出的 max_tokens < 2000 时不发请求。
 *
 * 预留本身在 runner 里用 `@pg/llm/cost` 的 `reserveFor` 算；本护栏只做判断。
 * `limitCny === 0` 表示关闭花费护栏（MODEL-SPEC §4.3 第 3 条）。纯函数。
 */

import type { Guard, GuardAction, GuardState } from '@pg/agent/guards/types';

/** 低于它一次有效的局部编辑也写不完（MODEL-SPEC §4.3）。 */
export const MIN_MAX_TOKENS = 2000;

function check(state: GuardState): GuardAction {
  if (state.limitCny === 0) return 'continue';
  if (state.plannedMaxTokens !== null && state.plannedMaxTokens < MIN_MAX_TOKENS) {
    return { stop: 'cost-budget' };
  }
  return 'continue';
}

export const costGuard: Guard = {
  name: 'cost',
  beforeRequest: check,
  afterTurn: () => 'continue',
  beforeRetry: check,
};

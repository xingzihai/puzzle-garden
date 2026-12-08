import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { MIN_MAX_TOKENS, costGuard } from './cost.ts';
import type { GuardState } from './types.ts';

const state = (over: Partial<GuardState> = {}): GuardState => ({
  elapsedMs: 0,
  wallMs: 1000,
  limitCny: 3.5,
  spentCny: 0,
  plannedMaxTokens: null,
  nextTurn: 1,
  maxTurns: 60,
  submitWindow: 3,
  inWindow: false,
  recentCostsCny: [],
  lastPromptTokens: null,
  imageBytes: 0,
  imageBytesSoft: 32,
  imageBytesHard: 40,
  consecutiveAbortedDegenerate: 0,
  consecutiveNoTool: 0,
  callsBefore: [],
  ...over,
});

describe('costGuard', () => {
  it('触发：max_tokens < 2000 → stop cost-budget', () => {
    assert.deepEqual(costGuard.beforeRequest(state({ plannedMaxTokens: MIN_MAX_TOKENS - 1 })), { stop: 'cost-budget' });
    assert.deepEqual(costGuard.beforeRetry?.(state({ plannedMaxTokens: 0 })), { stop: 'cost-budget' });
  });

  it('不触发：max_tokens ≥ 2000，或还没预留', () => {
    assert.equal(costGuard.beforeRequest(state({ plannedMaxTokens: MIN_MAX_TOKENS })), 'continue');
    assert.equal(costGuard.beforeRequest(state({ plannedMaxTokens: 40000 })), 'continue');
    assert.equal(costGuard.beforeRequest(state({ plannedMaxTokens: null })), 'continue');
  });

  it('limitCny === 0 时关闭护栏，即使 max_tokens 很低', () => {
    assert.equal(costGuard.beforeRequest(state({ limitCny: 0, plannedMaxTokens: 1 })), 'continue');
  });

  it('afterTurn 不做事', () => {
    assert.equal(costGuard.afterTurn(state(), { calls: [], abortedDegenerate: false }), 'continue');
  });
});

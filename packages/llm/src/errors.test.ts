/**
 * errors.ts 的测试（MODEL-SPEC §5.2）。
 * 覆盖每类失败的 class / code / retriable，以及 LlmError 的识别与脱敏长度上限。
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  cancelledFailure,
  httpFailure,
  invalidResponse,
  isLlmError,
  LlmError,
  serverFailure,
  transportFailure,
  truncatedFailure,
} from './errors.ts';

describe('transportFailure', () => {
  it('network / timeout / idle-timeout 都可重试、status 为 null', () => {
    for (const code of ['network', 'timeout', 'idle-timeout'] as const) {
      const f = transportFailure(code, '连接失败');
      assert.equal(f.class, 'transport');
      assert.equal(f.code, code);
      assert.equal(f.status, null);
      assert.equal(f.retriable, true);
    }
  });
});

describe('httpFailure', () => {
  it('429 可重试', () => {
    const f = httpFailure(429);
    assert.equal(f.code, 'http_429');
    assert.equal(f.retriable, true);
    assert.equal(f.status, 429);
  });

  it('400 / 401 / 402 / 422 不可重试', () => {
    for (const status of [400, 401, 402, 422]) {
      const f = httpFailure(status);
      assert.equal(f.code, 'http_4xx');
      assert.equal(f.retriable, false);
      assert.equal(f.status, status);
    }
  });

  it('500 / 503 可重试', () => {
    for (const status of [500, 503]) {
      const f = httpFailure(status);
      assert.equal(f.code, 'http_5xx');
      assert.equal(f.retriable, true);
      assert.equal(f.status, status);
    }
  });
});

describe('serverFailure', () => {
  it('可重试 / 未知归 transport/network；永久错误归 invalid-response/server-error', () => {
    const retriable = serverFailure({ message: 'SSE 服务端返回错误：busy', retriable: true });
    assert.equal(retriable.class, 'transport');
    assert.equal(retriable.code, 'network');
    assert.equal(retriable.retriable, true);

    const permanent = serverFailure({ message: 'SSE 服务端返回错误：bad key', retriable: false });
    assert.equal(permanent.class, 'invalid-response');
    assert.equal(permanent.code, 'server-error');
    assert.equal(permanent.retriable, false);
  });

  it('带 HTTP 状态时沿用 429 / 4xx / 5xx 分类', () => {
    const limited = serverFailure({ message: 'rate limited', status: 429, retriable: true });
    assert.equal(limited.class, 'http');
    assert.equal(limited.code, 'http_429');
    assert.equal(limited.retriable, true);

    const forbidden = serverFailure({ message: 'forbidden', status: 403, retriable: false });
    assert.equal(forbidden.class, 'http');
    assert.equal(forbidden.code, 'http_4xx');
    assert.equal(forbidden.status, 403);
    assert.equal(forbidden.retriable, false);

    const busy = serverFailure({ message: 'busy', status: 503, retriable: true });
    assert.equal(busy.class, 'http');
    assert.equal(busy.code, 'http_5xx');
    assert.equal(busy.status, 503);
    assert.equal(busy.retriable, true);
  });
});

describe('invalidResponse / truncated / cancelled', () => {
  it('invalid-response 不可重试，默认 code', () => {
    const f = invalidResponse('JSON 坏了');
    assert.equal(f.class, 'invalid-response');
    assert.equal(f.code, 'invalid-response');
    assert.equal(f.retriable, false);
  });

  it('[DONE] 无 usage 用 no-usage code', () => {
    assert.equal(invalidResponse('没有 usage', 'no-usage').code, 'no-usage');
  });

  it('truncated 的两种 code 都可重试', () => {
    for (const code of ['insufficient_system_resource', 'aborted'] as const) {
      const f = truncatedFailure(code);
      assert.equal(f.class, 'truncated');
      assert.equal(f.code, code);
      assert.equal(f.retriable, true);
    }
  });

  it('cancelled 不可重试', () => {
    const f = cancelledFailure();
    assert.equal(f.class, 'cancelled');
    assert.equal(f.code, 'cancelled');
    assert.equal(f.retriable, false);
  });

  it('message 截到 400 字符', () => {
    const f = invalidResponse('x'.repeat(500));
    assert.equal(f.message.length, 400);
  });
});

describe('LlmError', () => {
  it('携带 failure 且 name 正确', () => {
    const failure = httpFailure(503);
    const error = new LlmError(failure);
    assert.equal(error.name, 'LlmError');
    assert.equal(error.message, failure.message);
    assert.deepEqual(error.failure, failure);
  });

  it('isLlmError 只认 LlmError', () => {
    assert.equal(isLlmError(new LlmError(cancelledFailure())), true);
    assert.equal(isLlmError(new Error('x')), false);
    assert.equal(isLlmError('x'), false);
  });
});

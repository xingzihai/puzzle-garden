/** 取消辅助：AbortError 形状、已中止检查与 raceWithAbort 的清理。 */
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { describe, it } from 'node:test';

import { abortError, isAbortError, raceWithAbort, throwIfAborted } from './abort.ts';

describe('abort helpers', () => {
  it('abortError 生成 name=AbortError 的 Error；isAbortError 也识别 DOMException', () => {
    const error = abortError('取消');
    assert.equal(error.name, 'AbortError');
    assert.equal(error.message, '取消');
    assert.equal(isAbortError(error), true);
    assert.equal(isAbortError(new DOMException('x', 'AbortError')), true);
    assert.equal(isAbortError(new Error('x')), false);
    assert.equal(isAbortError(null), false);
  });

  it('throwIfAborted：未中止不抛，已中止抛 AbortError', () => {
    const controller = new AbortController();
    assert.doesNotThrow(() => {
      throwIfAborted(controller.signal);
    });
    controller.abort();
    assert.throws(
      () => {
        throwIfAborted(controller.signal, '停了');
      },
      (error: unknown) => {
        return isAbortError(error) && (error as Error).message === '停了';
      },
    );
  });

  it('raceWithAbort：正常完成并移除监听；中止立刻拒绝且不等待原 promise', async () => {
    const controller = new AbortController();
    assert.equal(await raceWithAbort(Promise.resolve(7), controller.signal), 7);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);

    const never = new Promise<number>(() => undefined);
    const pending = raceWithAbort(never, controller.signal);
    controller.abort();
    await assert.rejects(pending, (error: unknown) => isAbortError(error));

    const already = new AbortController();
    already.abort();
    await assert.rejects(raceWithAbort(Promise.reject(new Error('迟到')), already.signal), (error: unknown) =>
      isAbortError(error),
    );
  });

  it('raceWithAbort：原 promise 拒绝时透传 Error，并移除监听', async () => {
    const controller = new AbortController();
    await assert.rejects(raceWithAbort(Promise.reject(new Error('boom')), controller.signal), /boom/);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  });
});

/**
 * 取消工具：把 AbortSignal 转成可识别的 AbortError，并让不直接接受 signal 的 Promise 可被取消等待。
 *
 * 负责：生成/识别 AbortError、已中止立即抛出、raceWithAbort（中止时先结束等待，并消费原 Promise 的后续拒绝）。
 * 不负责：真正终止底层进程或渲染（由 sandbox/render 各自的 signal 实现负责）。
 */

export function abortError(message = '操作已中止'): Error {
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

export function isAbortError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    (error as { readonly name?: unknown }).name === 'AbortError'
  );
}

export function throwIfAborted(signal: AbortSignal | undefined, message?: string): void {
  if (signal?.aborted === true) throw abortError(message);
}

/**
 * 等待 promise；signal 中止时立即以 AbortError 拒绝。
 * 原 promise 之后才 settle 也不会产生未处理拒绝；正常完成时移除 abort 监听。
 */
export function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined, message?: string): Promise<T> {
  if (signal === undefined) return promise;
  if (signal.aborted) {
    promise.catch(() => undefined);
    return Promise.reject(abortError(message));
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
      reject(abortError(message));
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

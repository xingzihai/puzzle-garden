/**
 * sse.ts 的测试（MODEL-SPEC §9）。
 * 覆盖：官方流式样例逐字拼装、CRLF / keep-alive / 多字节跨块、[DONE] 语义、非法输入、§3.3 替换。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import { LlmError } from './errors.ts';
import { createSseAssembler } from './sse.ts';
import type { ChatRequest, Delta } from './schema.ts';

const encoder = new TextEncoder();
const USAGE = {
  prompt_tokens: 10,
  completion_tokens: 3,
  total_tokens: 13,
  prompt_cache_hit_tokens: 1,
  prompt_cache_miss_tokens: 9,
};

function chunk(delta: Record<string, unknown>, finish: string | null, usage?: Record<string, number>): string {
  const body: Record<string, unknown> = { id: 'i', model: 'm', choices: [{ index: 0, delta, finish_reason: finish }] };
  if (usage !== undefined) body['usage'] = usage;
  return `data: ${JSON.stringify(body)}\n\n`;
}

const DONE = 'data: [DONE]\n\n';

function feed(bytes: Uint8Array, size: number): ReturnType<typeof createSseAssembler> {
  const assembler = createSseAssembler(() => 0);
  for (let i = 0; i < bytes.length; i += size) assembler.push(bytes.subarray(i, i + size));
  return assembler;
}

function expectLlmError(fn: () => void, code: string): void {
  assert.throws(fn, (error: unknown) => error instanceof LlmError && error.failure.code === code);
}

describe('官方流式样例（MODEL-SPEC §6.3）', () => {
  it('逐字节喂入也能拼出 content 与 usage', () => {
    const raw = readFileSync(new URL('../fixtures/official/stream.txt', import.meta.url), 'utf8');
    const assembler = feed(encoder.encode(raw), 1);
    const outcome = assembler.finish();
    assert.equal(outcome.kind, 'ok');
    const response = outcome.response;
    assert.equal(response.id, '1f633d8bfc032625086f14113c411638');
    assert.equal(response.model, 'deepseek-flash');
    assert.equal(response.systemFingerprint, 'fp_a49d71b8a1');
    assert.equal(response.message.content, 'Hello! How can I assist you today?');
    assert.equal(response.message.tool_calls, undefined);
    assert.equal(response.finishReason, 'stop');
    assert.partialDeepStrictEqual(response.usage, {
      completion_tokens: 9,
      prompt_tokens: 17,
      total_tokens: 26,
      prompt_cache_hit_tokens: 0,
      prompt_cache_miss_tokens: 17,
    });
    assert.equal(response.usageMismatch, false);
    assert.deepEqual(response.rawArguments, []);
    assert.equal(response.timing.firstByteMs, 0);
    assert.equal(response.timing.firstTokenMs, 0);
    assert.equal(response.timing.totalMs, 0);
  });
});

describe('行解析', () => {
  it('GPT工具交错分片与独立末尾usage：缺省缓存不补零，原始usage不丢', () => {
    const raw =
      [
        {
          id: 'sol',
          model: 'gpt-6.1-sol',
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  { index: 0, id: 'a', type: 'function', function: { name: 'check_code', arguments: '{' } },
                  { index: 1, id: 'b', type: 'function', function: { name: 'read_code', arguments: '{' } },
                ],
              },
              finish_reason: null,
            },
          ],
        },
        {
          id: 'sol',
          model: 'gpt-6.1-sol',
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  { index: 1, function: { arguments: '"from":1}' } },
                  { index: 0, function: { arguments: '}' } },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
        },
        {
          id: 'sol',
          model: 'gpt-6.1-sol',
          choices: [],
          usage: {
            prompt_tokens: 10,
            completion_tokens: 3,
            total_tokens: 13,
            prompt_tokens_details: { cached_tokens: 8 },
          },
        },
      ]
        .map((c) => `data: ${JSON.stringify(c)}\n\n`)
        .join('') + DONE;
    const outcome = feed(encoder.encode(raw), 1).finish();
    assert.equal(outcome.kind, 'ok');
    assert.deepEqual(
      outcome.response.message.tool_calls?.map((c) => c.function.arguments),
      ['{}', '{"from":1}'],
    );
    assert.equal(outcome.response.usage.prompt_cache_hit_tokens, undefined);
    assert.deepEqual(outcome.response.usage['prompt_tokens_details'], { cached_tokens: 8 });
  });
  it('兼容 CRLF，keep-alive 注释跳过但算活动', () => {
    const bytes = encoder.encode(
      ': keep-alive\r\n\r\n' +
        chunk({ role: 'assistant', content: 'Hi' }, null).replace('\n\n', '\r\n\r\n') +
        chunk({ content: '' }, 'stop', USAGE).replace('\n\n', '\r\n\r\n') +
        'data: [DONE]\r\n\r\n',
    );
    const assembler = feed(bytes, 7);
    const outcome = assembler.finish();
    assert.equal(outcome.kind, 'ok');
    assert.equal(outcome.response.message.content, 'Hi');
  });

  it('data: 后可以不跟空格', () => {
    const body = {
      id: 'i',
      model: 'm',
      choices: [{ index: 0, delta: { content: 'x' }, finish_reason: 'stop' }],
      usage: USAGE,
    };
    const assembler = feed(encoder.encode(`data:${JSON.stringify(body)}\n\n${DONE}`), 64);
    const outcome = assembler.finish();
    assert.equal(outcome.kind, 'ok');
    assert.equal(outcome.response.message.content, 'x');
  });

  it('按 SSE 规范忽略 event: / id: / retry: 与未知字段行，合法流行为不变', () => {
    const body = {
      id: 'i',
      model: 'm',
      choices: [{ index: 0, delta: { content: 'x' }, finish_reason: 'stop' }],
      usage: USAGE,
    };
    const raw =
      'event: message\nid: 7\nretry: 1000\nfoo: ignored\n: keep-alive\n' +
      `data: ${JSON.stringify(body)}\n\n` +
      'event: ping\nid: 8\n' +
      DONE;
    const outcome = feed(encoder.encode(raw), 5).finish();
    assert.equal(outcome.kind, 'ok');
    assert.equal(outcome.response.message.content, 'x');
  });

  it('event: error 与服务端 error data 归为可重试 transport 失败', () => {
    const viaEvent = createSseAssembler(() => 0);
    assert.throws(
      () => viaEvent.push(encoder.encode('event: error\ndata: {"error":{"message":"boom"}}\n\n')),
      (error: unknown) =>
        error instanceof LlmError &&
        error.failure.class === 'transport' &&
        error.failure.code === 'network' &&
        error.failure.retriable,
    );
    const viaData = createSseAssembler(() => 0);
    assert.throws(
      () => viaData.push(encoder.encode('data: {"error":{"message":"上游失败"}}\n\n')),
      (error: unknown) => error instanceof LlmError && error.failure.class === 'transport' && error.failure.retriable,
    );
  });

  it('error:null 不算服务端错误；普通块带 error:null 可解析，单独的 error:null 按 invalid-response', () => {
    const okRaw =
      `data: ${JSON.stringify({ id: 'i', model: 'm', choices: [{ index: 0, delta: { content: 'x' }, finish_reason: 'stop' }], usage: USAGE, error: null })}\n\n` +
      DONE;
    const ok = feed(encoder.encode(okRaw), 64).finish();
    assert.equal(ok.kind, 'ok');
    assert.equal(ok.response.message.content, 'x');

    const bad = createSseAssembler(() => 0);
    assert.throws(
      () => bad.push(encoder.encode('data: {"error":null}\n\n')),
      (error: unknown) =>
        error instanceof LlmError &&
        error.failure.class === 'invalid-response' &&
        error.failure.code === 'invalid-response' &&
        !error.failure.retriable,
    );
  });

  it('可重试 / 不可重试服务端错误按 code / type / status / 文本分类', () => {
    const failures = (payload: unknown): ReturnType<typeof createSseAssembler> => {
      const assembler = createSseAssembler(() => 0);
      assembler.push(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
      return assembler;
    };
    assert.throws(
      () => failures({ error: { message: 'overloaded', type: 'server_error' } }),
      (error: unknown) => error instanceof LlmError && error.failure.class === 'transport' && error.failure.retriable,
    );
    assert.throws(
      () => failures({ error: { message: 'limit', code: 'rate_limit_exceeded' } }),
      (error: unknown) => error instanceof LlmError && error.failure.retriable,
    );
    assert.throws(
      () => failures({ error: { message: 'busy', status: 503 } }),
      (error: unknown) =>
        error instanceof LlmError &&
        error.failure.class === 'http' &&
        error.failure.code === 'http_5xx' &&
        error.failure.status === 503 &&
        error.failure.retriable,
    );
    assert.throws(
      () => failures({ error: { message: 'invalid api key', type: 'authentication_error', code: 'invalid_api_key' } }),
      (error: unknown) =>
        error instanceof LlmError &&
        !error.failure.retriable &&
        error.failure.class === 'invalid-response' &&
        error.failure.code === 'server-error',
    );
    assert.throws(
      () => failures({ error: { message: 'forbidden', status: 403 } }),
      (error: unknown) =>
        error instanceof LlmError &&
        error.failure.class === 'http' &&
        error.failure.code === 'http_4xx' &&
        error.failure.status === 403 &&
        !error.failure.retriable,
    );
    const viaEvent = createSseAssembler(() => 0);
    assert.throws(
      () =>
        viaEvent.push(
          encoder.encode('event: error\ndata: {"error":{"message":"invalid key","code":"invalid_api_key"}}\n\n'),
        ),
      (error: unknown) => error instanceof LlmError && !error.failure.retriable,
    );
  });

  it('缺 id / model / finish_reason / choices 的块补结构缺省后继续解析', () => {
    const raw =
      `data: ${JSON.stringify({ choices: [{ delta: { content: '你' } }] })}\n\n` +
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '好' }, finish_reason: 'stop' }] })}\n\n` +
      `data: ${JSON.stringify({ usage: USAGE })}\n\n` +
      DONE;
    const outcome = feed(encoder.encode(raw), 3).finish();
    assert.equal(outcome.kind, 'ok');
    assert.equal(outcome.response.message.content, '你好');
    assert.equal(outcome.response.finishReason, 'stop');
    assert.partialDeepStrictEqual(outcome.response.usage, {
      completion_tokens: 3,
      prompt_tokens: 10,
      total_tokens: 13,
      prompt_cache_hit_tokens: 1,
      prompt_cache_miss_tokens: 9,
    });
  });

  it('明显畸形的块按 invalid-response 拒绝，不静默补成空块', () => {
    const cases: readonly unknown[] = [
      { object: 'x' },
      { object: 'x', id: 'i', model: 'm', choices: [] },
      { choices: null },
      { id: 'i', model: 'm', choices: null },
      { id: null, model: null, choices: null, usage: USAGE },
      { choices: [{ foo: 'bar' }] },
    ];
    for (const payload of cases) {
      const assembler = createSseAssembler(() => 0);
      expectLlmError(() => assembler.push(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`)), 'invalid-response');
    }
  });

  it('畸形 choice / tool_calls / usage 字段按 invalid-response 拒绝', () => {
    const cases: readonly unknown[] = [
      { id: 'i', model: 'm', choices: [{ index: 1, delta: { content: 'x' }, finish_reason: null }] },
      { id: 'i', model: 'm', choices: [{ index: 0, delta: { content: 'x' }, finish_reason: 'weird' }] },
      {
        id: 'i',
        model: 'm',
        choices: [
          { index: 0, delta: { content: 'x' }, finish_reason: null },
          { index: 0, delta: {}, finish_reason: null },
        ],
      },
      { id: 'i', model: 'm', choices: [null] },
      { id: 'i', model: 'm', choices: [{ index: 0, delta: { tool_calls: 'not-array' }, finish_reason: null }] },
      { id: 'i', model: 'm', choices: [{ index: 0, delta: { tool_calls: [null] }, finish_reason: null }] },
      {
        id: 'i',
        model: 'm',
        choices: [
          {
            index: 0,
            delta: { tool_calls: [{ index: 0, id: 'a', type: 'function', function: null }] },
            finish_reason: null,
          },
        ],
      },
      {
        id: 'i',
        model: 'm',
        choices: [{ index: 0, delta: { content: 'x' }, finish_reason: null }],
        usage: { prompt_tokens: '10', completion_tokens: 1, total_tokens: 11 },
      },
    ];
    for (const payload of cases) {
      const assembler = createSseAssembler(() => 0);
      expectLlmError(() => assembler.push(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`)), 'invalid-response');
    }
  });

  it('data 不是合法 JSON 报 invalid-response', () => {
    const assembler = createSseAssembler(() => 0);
    expectLlmError(() => assembler.push(encoder.encode('data: {oops\n\n')), 'invalid-response');
  });

  it('流块不符合 StreamChunk 报 invalid-response', () => {
    const assembler = createSseAssembler(() => 0);
    expectLlmError(() => assembler.push(encoder.encode('data: {"no":"id"}\n\n')), 'invalid-response');
  });
});

describe('[DONE] 语义', () => {
  it('[DONE] 之前没有 usage → no-usage', () => {
    const assembler = createSseAssembler(() => 0);
    expectLlmError(() => assembler.push(encoder.encode(chunk({ content: '' }, 'stop') + DONE)), 'no-usage');
  });

  it('[DONE] 之前没有 finish_reason → invalid-response', () => {
    const assembler = createSseAssembler(() => 0);
    expectLlmError(
      () => assembler.push(encoder.encode(chunk({ content: '' }, null, USAGE) + DONE)),
      'invalid-response',
    );
  });

  it('[DONE] 之后还有数据 → invalid-response；但标准元数据行可忽略', () => {
    const assembler = createSseAssembler(() => 0);
    assembler.push(encoder.encode(chunk({ content: 'x' }, 'stop', USAGE) + DONE + 'id: 9\nevent: done\n'));
    expectLlmError(() => assembler.push(encoder.encode(chunk({ content: 'y' }, 'stop', USAGE))), 'invalid-response');
  });

  it('[DONE] 之前断流 → transport/network，可重试', () => {
    const assembler = feed(encoder.encode(chunk({ content: '半截' }, null)), 64);
    const outcome = assembler.finish();
    assert.equal(outcome.kind, 'failed');
    assert.equal(outcome.failure.class, 'transport');
    assert.equal(outcome.failure.code, 'network');
    assert.equal(outcome.failure.retriable, true);
  });

  it('最后一整行没有换行符时，finish 也能解析出来', () => {
    const body = { id: 'i', model: 'm', choices: [{ index: 0, delta: { content: '尾行' }, finish_reason: null }] };
    const assembler = createSseAssembler(() => 0);
    assembler.push(encoder.encode(`data: ${JSON.stringify(body)}`)); // 故意不带 \n
    const outcome = assembler.finish();
    assert.equal(outcome.kind, 'failed');
    assert.equal(outcome.failure.code, 'network');
    assert.equal(assembler.partial().content, '尾行');
  });

  it('[DONE] 之前断在半行 JSON 中间 → transport/network（断流，可重试）', () => {
    const assembler = createSseAssembler(() => 0);
    assembler.push(encoder.encode('data: {oops')); // 无换行，留给 finish
    const outcome = assembler.finish();
    assert.equal(outcome.kind, 'failed');
    assert.equal(outcome.failure.code, 'network');
    assert.equal(outcome.failure.retriable, true);
  });

  it('[DONE] 之后的残余半行 → invalid-response', () => {
    const assembler = createSseAssembler(() => 0);
    assembler.push(encoder.encode(chunk({ content: 'x' }, 'stop', USAGE) + DONE + 'data: {oops'));
    const outcome = assembler.finish();
    assert.equal(outcome.kind, 'failed');
    assert.equal(outcome.failure.code, 'invalid-response');
  });

  it('非法 UTF-8 报 invalid-response；断在多字节字符中间按断流处理', () => {
    const mid = createSseAssembler(() => 0);
    expectLlmError(() => mid.push(Uint8Array.of(0xff, 0xfe)), 'invalid-response');

    // [DONE] 之前连接关闭在半个多字节字符上：是断流，不是服务端发了坏字节
    const tail = createSseAssembler(() => 0);
    tail.push(encoder.encode(chunk({ content: 'x' }, null)));
    tail.push(new Uint8Array([...encoder.encode(chunk({ content: 'y' }, null)), 0xe4]));
    const cut = tail.finish();
    assert.equal(cut.kind, 'failed');
    assert.equal(cut.failure.code, 'network');

    const afterDone = createSseAssembler(() => 0);
    afterDone.push(new Uint8Array([...encoder.encode(chunk({ content: 'x' }, 'stop', USAGE) + DONE), 0xe4]));
    const outcome = afterDone.finish();
    assert.equal(outcome.kind, 'failed');
    assert.equal(outcome.failure.code, 'invalid-response');
  });
});

describe('tool_call 拼装与 §3.3 替换', () => {
  it('多字节字符跨字节块也不出错，partial 能看到已拼内容', () => {
    const assembler = createSseAssembler(() => 0);
    assembler.push(encoder.encode(chunk({ role: 'assistant', content: '中' }, null)));
    const partial = assembler.partial();
    assert.equal(partial.content, '中');
    assert.equal(partial.timing.firstByteMs, 0);
    assert.equal(partial.timing.totalMs, 0);
    assembler.push(encoder.encode(chunk({ content: '' }, 'stop', USAGE) + DONE));
    const outcome = assembler.finish();
    assert.equal(outcome.kind, 'ok');
    assert.equal(outcome.response.message.content, '中');
  });

  it('两个 tool_call 按 index 归并，参数片段按序拼接', () => {
    const first = chunk(
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { index: 0, id: 'call_00_a', type: 'function', function: { name: 'write_code', arguments: '' } },
          { index: 1, id: 'call_01_b', type: 'function', function: { name: 'check_code', arguments: '' } },
        ],
      },
      null,
    );
    const frag1 = chunk({ tool_calls: [{ index: 1, function: { arguments: '{"a":' } }] }, null);
    const frag2 = chunk({ tool_calls: [{ index: 1, function: { arguments: '1}' } }] }, null);
    const frag0 = chunk({ tool_calls: [{ index: 0, function: { arguments: '{"code":"x"}' } }] }, null);
    const final = chunk({}, 'tool_calls', USAGE);
    const assembler = feed(encoder.encode(first + frag1 + frag2 + frag0 + final + DONE), 3);
    const outcome = assembler.finish();
    assert.equal(outcome.kind, 'ok');
    const calls = outcome.response.message.tool_calls ?? [];
    assert.equal(calls.length, 2);
    const call0 = calls[0];
    const call1 = calls[1];
    assert.ok(call0 !== undefined && call1 !== undefined);
    assert.equal(call0.id, 'call_00_a');
    assert.equal(call0.function.arguments, '{"code":"x"}');
    assert.equal(call1.function.arguments, '{"a":1}');
    assert.equal(outcome.response.message.content, null);
  });

  it('非法 arguments 替换为 "{}" 并把原文放进 rawArguments（截断场景）', () => {
    const first = chunk(
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ index: 0, id: 'call_00_a', type: 'function', function: { name: 'write_code', arguments: '' } }],
      },
      null,
    );
    const frag = chunk({ tool_calls: [{ index: 0, function: { arguments: '{oops' } }] }, null);
    const final = chunk({}, 'length', USAGE);
    const assembler = feed(encoder.encode(first + frag + final + DONE), 64);
    const outcome = assembler.finish();
    assert.equal(outcome.kind, 'ok');
    const calls = outcome.response.message.tool_calls ?? [];
    const call0 = calls[0];
    assert.ok(call0 !== undefined);
    assert.equal(call0.function.arguments, '{}');
    assert.deepEqual(outcome.response.rawArguments, [{ index: 0, text: '{oops' }]);
    assert.equal(outcome.response.finishReason, 'length');
  });

  it('首块缺 id 或 function.name 报 invalid-response', () => {
    const missingId = createSseAssembler(() => 0);
    expectLlmError(
      () =>
        missingId.push(
          encoder.encode(chunk({ tool_calls: [{ index: 0, function: { name: 'n', arguments: '' } }] }, null)),
        ),
      'invalid-response',
    );
    const missingName = createSseAssembler(() => 0);
    expectLlmError(
      () =>
        missingName.push(
          encoder.encode(chunk({ tool_calls: [{ index: 0, id: 'a', function: { arguments: '' } }] }, null)),
        ),
      'invalid-response',
    );
  });

  it('后续块 id / name 前后不一致报 invalid-response', () => {
    const first = chunk(
      { tool_calls: [{ index: 0, id: 'a', type: 'function', function: { name: 'n', arguments: '' } }] },
      null,
    );
    const idMismatch = createSseAssembler(() => 0);
    idMismatch.push(encoder.encode(first));
    expectLlmError(
      () => idMismatch.push(encoder.encode(chunk({ tool_calls: [{ index: 0, id: 'b' }] }, null))),
      'invalid-response',
    );
    const nameMismatch = createSseAssembler(() => 0);
    nameMismatch.push(encoder.encode(first));
    expectLlmError(
      () => nameMismatch.push(encoder.encode(chunk({ tool_calls: [{ index: 0, function: { name: 'm' } }] }, null))),
      'invalid-response',
    );
  });

  it('content_filter 时 content 写 ""，tool_calls 保留', () => {
    const first = chunk(
      {
        role: 'assistant',
        content: '将被过滤',
        tool_calls: [{ index: 0, id: 'a', type: 'function', function: { name: 'n', arguments: '{}' } }],
      },
      null,
    );
    const final = chunk({}, 'content_filter', USAGE);
    const assembler = feed(encoder.encode(first + final + DONE), 64);
    const outcome = assembler.finish();
    assert.equal(outcome.kind, 'ok');
    assert.equal(outcome.response.message.content, '');
    assert.equal(outcome.response.message.tool_calls?.length, 1);
  });

  it('只有 reasoning_content 时 content 写 ""，reasoning 保留', () => {
    const first = chunk({ role: 'assistant', reasoning_content: '想一想' }, null);
    const final = chunk({ content: '' }, 'stop', USAGE);
    const assembler = feed(encoder.encode(first + final + DONE), 64);
    const outcome = assembler.finish();
    assert.equal(outcome.kind, 'ok');
    assert.equal(outcome.response.message.content, '');
    assert.equal(outcome.response.message.reasoning_content, '想一想');
  });

  it('既没有 content 也没有 tool_calls 时 content 写 ""', () => {
    const first = chunk({ role: 'assistant' }, null);
    const final = chunk({}, 'stop', USAGE);
    const assembler = feed(encoder.encode(first + final + DONE), 64);
    const outcome = assembler.finish();
    assert.equal(outcome.kind, 'ok');
    assert.equal(outcome.response.message.content, '');
    assert.equal(outcome.response.message.reasoning_content, undefined);
  });

  it('hit + miss ≠ prompt 时 usageMismatch 为 true，且照常返回', () => {
    const usage = { ...USAGE, prompt_tokens: 100 };
    const assembler = feed(encoder.encode(chunk({ content: 'x' }, 'stop', usage) + DONE), 64);
    const outcome = assembler.finish();
    assert.equal(outcome.kind, 'ok');
    assert.equal(outcome.response.usageMismatch, true);
  });

  it('拼装出的 assistant 消息能被下一步请求接受', () => {
    const first = chunk(
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ index: 0, id: 'a', type: 'function', function: { name: 'n', arguments: '{bad' } }],
      },
      null,
    );
    const final = chunk({}, 'tool_calls', USAGE);
    const assembler = feed(encoder.encode(first + final + DONE), 64);
    const outcome = assembler.finish();
    assert.equal(outcome.kind, 'ok');
    // ChatResponse.message 的类型就是 ChatRequest.messages 的元素类型，可直接追加。
    const message: ChatRequest['messages'][number] = outcome.response.message;
    assert.equal(message.role, 'assistant');
  });

  it('首块 id 为空/空白/缺省或非字符串、function.name 为空/非法/缺省或非字符串都报 invalid-response', () => {
    const badCalls: readonly Record<string, unknown>[] = [
      { index: 0, type: 'function', function: { name: 'read_code', arguments: '{}' } },
      { index: 0, id: '', type: 'function', function: { name: 'read_code', arguments: '{}' } },
      { index: 0, id: '   ', type: 'function', function: { name: 'read_code', arguments: '{}' } },
      { index: 0, id: 42, type: 'function', function: { name: 'read_code', arguments: '{}' } },
      { index: 0, id: 'a', type: 'function', function: { arguments: '{}' } },
      { index: 0, id: 'a', type: 'function', function: { name: '', arguments: '{}' } },
      { index: 0, id: 'a', type: 'function', function: { name: '   ', arguments: '{}' } },
      { index: 0, id: 'a', type: 'function', function: { name: 123, arguments: '{}' } },
      { index: 0, id: 'a', type: 'function', function: { name: 'ReadCode', arguments: '{}' } },
      { index: 0, id: 'a', type: 'function', function: { name: 'write-code', arguments: '{}' } },
      { index: 0, id: 'a', type: 'function', function: { name: 'a'.repeat(65), arguments: '{}' } },
    ];
    for (const call of badCalls) {
      const assembler = createSseAssembler(() => 0);
      expectLlmError(() => assembler.push(encoder.encode(chunk({ tool_calls: [call] }, null))), 'invalid-response');
    }
  });

  it('tool_call 缺少 index 或 index 非法报 invalid-response', () => {
    const badCalls: readonly Record<string, unknown>[] = [
      { id: 'a', type: 'function', function: { name: 'write_code', arguments: '{}' } },
      { index: -1, id: 'a', type: 'function', function: { name: 'write_code', arguments: '{}' } },
      { index: 1.5, id: 'a', type: 'function', function: { name: 'write_code', arguments: '{}' } },
      { index: '0', id: 'a', type: 'function', function: { name: 'write_code', arguments: '{}' } },
    ];
    for (const call of badCalls) {
      const assembler = createSseAssembler(() => 0);
      expectLlmError(() => assembler.push(encoder.encode(chunk({ tool_calls: [call] }, null))), 'invalid-response');
    }
  });

  it('tool_call arguments 不是字符串报 invalid-response', () => {
    const badArguments: readonly unknown[] = [{}, [], 42, null, true];
    for (const args of badArguments) {
      const assembler = createSseAssembler(() => 0);
      expectLlmError(
        () =>
          assembler.push(
            encoder.encode(
              chunk(
                {
                  tool_calls: [
                    { index: 0, id: 'a', type: 'function', function: { name: 'write_code', arguments: args } },
                  ],
                },
                null,
              ),
            ),
          ),
        'invalid-response',
      );
    }
  });

  it('不同 index 的 tool_call id 重复报 invalid-response；同一 index 后续重复同一 id/name 仍可拼接', () => {
    const duplicate = createSseAssembler(() => 0);
    expectLlmError(
      () =>
        duplicate.push(
          encoder.encode(
            chunk(
              {
                tool_calls: [
                  { index: 0, id: 'dup', type: 'function', function: { name: 'write_code', arguments: '{}' } },
                  { index: 1, id: 'dup', type: 'function', function: { name: 'read_code', arguments: '{}' } },
                ],
              },
              null,
            ),
          ),
        ),
      'invalid-response',
    );

    const first = chunk(
      {
        tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'read_code', arguments: '' } }],
      },
      null,
    );
    const repeated = chunk(
      {
        tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'read_code', arguments: '{}' } }],
      },
      'tool_calls',
      USAGE,
    );
    const outcome = feed(encoder.encode(first + repeated + DONE), 64).finish();
    assert.equal(outcome.kind, 'ok');
    const calls = outcome.response.message.tool_calls ?? [];
    const call = calls[0];
    assert.ok(call !== undefined);
    assert.equal(call.id, 'call_a');
    assert.equal(call.function.arguments, '{}');
  });

  it('同一 delta 内 tool_call index 重复报 invalid-response', () => {
    const assembler = createSseAssembler(() => 0);
    expectLlmError(
      () =>
        assembler.push(
          encoder.encode(
            chunk(
              {
                tool_calls: [
                  { index: 0, id: 'a', type: 'function', function: { name: 'write_code', arguments: '{' } },
                  { index: 0, function: { arguments: '}' } },
                ],
              },
              null,
            ),
          ),
        ),
      'invalid-response',
    );
  });

  it('乱序/稀疏 index 按 index 升序输出，rawArguments.index 对齐最终 tool_calls 数组位置', () => {
    const first = chunk(
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { index: 5, id: 'call_5', type: 'function', function: { name: 'read_code', arguments: '' } },
          { index: 2, id: 'call_2', type: 'function', function: { name: 'write_code', arguments: '' } },
        ],
      },
      null,
    );
    const frag = chunk(
      {
        tool_calls: [
          { index: 5, function: { arguments: '{oops' } },
          { index: 2, function: { arguments: '{"code":' } },
        ],
      },
      null,
    );
    const frag2 = chunk({ tool_calls: [{ index: 2, function: { arguments: '"x"}' } }] }, null);
    const final = chunk({}, 'length', USAGE);
    const assembler = createSseAssembler(() => 0);
    const deltas: Delta[] = [
      ...assembler.push(encoder.encode(first)),
      ...assembler.push(encoder.encode(frag)),
      ...assembler.push(encoder.encode(frag2)),
      ...assembler.push(encoder.encode(final + DONE)),
    ];
    const outcome = assembler.finish();
    assert.equal(outcome.kind, 'ok');
    assert.deepEqual(
      outcome.response.message.tool_calls?.map((call) => [call.id, call.function.arguments]),
      [
        ['call_2', '{"code":"x"}'],
        ['call_5', '{}'],
      ],
    );
    assert.deepEqual(outcome.response.rawArguments, [{ index: 1, text: '{oops' }]);
    assert.deepEqual(
      deltas
        .filter((delta): delta is Extract<Delta, { kind: 'arguments' }> => delta.kind === 'arguments')
        .map((delta) => [delta.index, delta.text]),
      [
        [5, '{oops'],
        [2, '{"code":'],
        [2, '"x"}'],
      ],
    );
  });

  it('稀疏 index 的非法 arguments 记录在最终位置 0，避免下游全可选 schema 误执行 "{}"', () => {
    const first = chunk(
      {
        tool_calls: [{ index: 3, id: 'call_read', type: 'function', function: { name: 'read_code', arguments: '' } }],
      },
      null,
    );
    const final = chunk({}, 'length', USAGE);
    const outcome = feed(encoder.encode(first + final + DONE), 64).finish();
    assert.equal(outcome.kind, 'ok');
    const call = outcome.response.message.tool_calls?.[0];
    assert.ok(call !== undefined);
    assert.equal(call.function.arguments, '{}');
    assert.deepEqual(outcome.response.rawArguments, [{ index: 0, text: '' }]);
  });

  it('多个并行 tool_call 乱序到达时都保留并按 index 稳定排序', () => {
    const parts = [
      chunk(
        { tool_calls: [{ index: 4, id: 'd', type: 'function', function: { name: 'read_code', arguments: '{}' } }] },
        null,
      ),
      chunk(
        { tool_calls: [{ index: 1, id: 'a', type: 'function', function: { name: 'write_code', arguments: '{}' } }] },
        null,
      ),
      chunk(
        { tool_calls: [{ index: 2, id: 'b', type: 'function', function: { name: 'check_code', arguments: '{}' } }] },
        null,
      ),
      chunk({ tool_calls: [{ index: 1, function: { arguments: '' } }] }, 'tool_calls', USAGE),
    ];
    const outcome = feed(encoder.encode(parts.join('') + DONE), 5).finish();
    assert.equal(outcome.kind, 'ok');
    assert.deepEqual(
      outcome.response.message.tool_calls?.map((call) => call.id),
      ['a', 'b', 'd'],
    );
  });

  it('首块省略 type 时归一化为 function', () => {
    const first = chunk(
      { tool_calls: [{ index: 0, id: 'a', function: { name: 'read_code', arguments: '{}' } }] },
      'tool_calls',
      USAGE,
    );
    const outcome = feed(encoder.encode(first + DONE), 64).finish();
    assert.equal(outcome.kind, 'ok');
    assert.equal(outcome.response.message.tool_calls?.[0]?.type, 'function');
  });
});

/** 无题面单稿与有题面对照评审共用的原图验证、单次请求与费用证据。 */
import { createHash } from 'node:crypto';
import { readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { crc32 } from 'node:zlib';

import { loadConfigFromProcess, type Config } from '@pg/config';
import { createClient, type AttemptRecord } from '@pg/llm/client';
import { costOf, reserveFor } from '@pg/llm/cost';
import { PRICING, PRICING_VERSION } from '@pg/llm/pricing';
import { serializeRequest, type ChatRequest, type ImagePart, type TextPart } from '@pg/llm/schema';
import { z } from 'zod';

export interface ReviewFixture {
  config: Config;
  fetch: typeof fetch;
}

export const reviewComment = z
  .string()
  .trim()
  .min(2)
  .max(500)
  .regex(/\p{Script=Han}/u)
  .refine((text) => !/[`{}]|=>|\bfunction\s*\(|<\/?(?:script|think)>/iu.test(text));

export function sha(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

/** 本项目导出的原始 PNG 不含附加元数据。拒绝来自题面、文件路径或作者的隐式标签，不重编码图像。 */
function dimensions(bytes: Buffer) {
  if (
    bytes.length < 57 ||
    bytes.subarray(0, 16).toString('hex') !== '89504e470d0a1a0a0000000d49484452' ||
    bytes.subarray(-12).toString('hex') !== '0000000049454e44ae426082'
  )
    throw new Error('无效 PNG');
  const width = bytes.readUInt32BE(16),
    height = bytes.readUInt32BE(20);
  if (!width || !height || width > 1024 || height > 1024) throw new Error('图像尺寸超限');
  let payload = 0;
  for (let at = 8; at < bytes.length - 12;) {
    if (at + 12 > bytes.length - 12) throw new Error('PNG 块不完整');
    const n = bytes.readUInt32BE(at);
    const end = at + 8 + n;
    if (
      end + 4 > bytes.length - 12 ||
      (at !== 8 && bytes.readUInt32BE(at + 4) !== 0x49444154) ||
      crc32(bytes.subarray(at + 4, end)) !== bytes.readUInt32BE(end)
    )
      throw new Error('PNG 内容损坏或含有多余信息');
    if (at !== 8) payload += n;
    at = end + 4;
  }
  if (!payload) throw new Error('缺少图像数据');
  return { width, height };
}

interface ImageDigest {
  view: string;
  width: number;
  height: number;
  bytes: number;
  sha256: string;
}

/**
 * 每次评审各自创建。多稿时也须同一分辨率，避免画幅偏向某一稿件。
 * 仅允许向评审发送确定的视角名和可选匿名编号。
 */
export function makeImageAppender(
  parts: (TextPart | ImagePart)[],
  views: readonly string[],
): (images: readonly { view: string; png: Uint8Array }[], id?: string) => ImageDigest[] {
  let imageSize = '';
  return (images, id) => {
    if (images.length !== views.length) throw new Error('视角数量不一致');
    return views.map((view) => {
      const im = images.find((item) => item.view === view);
      if (!im || !(im.png instanceof Uint8Array) || im.png.byteLength > 4_500_000) throw new Error('缺图或图像过大');
      const bytes = Buffer.from(im.png);
      const { width, height } = dimensions(bytes);
      const size = String(width) + '×' + String(height);
      if (imageSize && imageSize !== size) throw new Error('图像尺寸不一致');
      imageSize = size;
      parts.push(
        { type: 'text', text: JSON.stringify({ id, view }) },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,' + bytes.toString('base64') } },
      );
      return { view, width, height, bytes: bytes.length, sha256: sha(bytes) };
    });
  };
}

interface ReviewRequest<T> {
  system: string;
  maxTokens: number;
  prepare: () => {
    parts: (TextPart | ImagePart)[];
    entries: readonly { images: ImageDigest[]; id?: string; observationsSha256?: string }[];
    taskSha256?: string;
    parse: (text: string) => T;
  };
}

function account(attempt: AttemptRecord, reservedCny: number) {
  const { outcome, charge, failure, timing, usage: u } = attempt;
  const usage = u && {
    prompt_tokens: u.prompt_tokens,
    prompt_cache_hit_tokens: u.prompt_cache_hit_tokens,
    prompt_cache_miss_tokens: u.prompt_cache_miss_tokens,
    completion_tokens: u.completion_tokens,
    total_tokens: u.total_tokens,
  };
  const consistent =
    usage?.prompt_cache_hit_tokens !== undefined &&
    usage.prompt_cache_miss_tokens !== undefined &&
    usage.prompt_cache_hit_tokens + usage.prompt_cache_miss_tokens === usage.prompt_tokens;
  const costCny =
    charge === 'none'
      ? 0
      : charge === 'usage' && usage
        ? costOf(
            consistent
              ? usage
              : {
                  prompt_cache_hit_tokens: 0,
                  prompt_cache_miss_tokens: usage.prompt_tokens,
                  completion_tokens: usage.completion_tokens,
                },
          )
        : reservedCny;
  return {
    outcome,
    charge,
    timing,
    usage,
    costCny,
    failure: failure && { code: failure.code, status: failure.status, class: failure.class },
  };
}

/** 依赖注入只用于无网测试，记录与真实请求分列。失败后不会自动重试。 */
export async function reviewImages<T extends object>(
  input: { out: string; budgetCny: number },
  review: ReviewRequest<T>,
  fixture?: ReviewFixture,
): Promise<T & { costCny: number }> {
  const { out } = input;
  if (readdirSync(out).length) throw new Error('评审目录必须为空，已有证据不可覆盖');
  const write = (file: string, data: unknown): void => {
    writeFileSync(join(out, file), JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  };
  const mode = fixture ? 'fixture' : 'live';
  let stage = 'config';
  let costCny = 0;
  let key = '';
  let content = '';
  let attempt: ReturnType<typeof account> | undefined;
  let response: { id: string; model: string; finishReason: string; usageMismatch: boolean } | undefined;
  const safe = (s: string): string => (key ? s.replaceAll(key, '[REDACTED]') : s);
  try {
    const config = fixture ? fixture.config : loadConfigFromProcess();
    const transport = fixture ? fixture.fetch : globalThis.fetch;
    const { llm, liveConfirm, maxRunCostCny } = config;
    if (
      typeof transport !== 'function' ||
      !liveConfirm ||
      !llm.apiKey ||
      llm.model !== PRICING.model ||
      !/^https:\/\/api\.deepseek\.com(?:\/v1)?$/u.test(llm.baseUrl)
    )
      throw new Error('需要显式确认及官方 DeepSeek 配置');
    key = llm.apiKey;
    stage = 'input';
    const { parts, entries, taskSha256, parse } = review.prepare();
    const messages: ChatRequest['messages'] = [
      { role: 'system', content: review.system },
      { role: 'user', content: parts },
    ];
    // 图像按视觉 token 上界预留，不能再把同一张图的 base64 传输字节算成文本 token。
    const newBytes = Buffer.byteLength(JSON.stringify(messages, (key, value: unknown) => (key === 'url' ? '' : value)));

    stage = 'budget';
    if (!Number.isFinite(input.budgetCny)) throw new Error('预算无效');
    const cap = Math.min(input.budgetCny, maxRunCostCny || input.budgetCny);
    const limitCny = Math.floor(cap * 1e8) / 1e8;
    if (!(limitCny > 0) || !Number.isSafeInteger(Math.floor(cap * 1e8))) throw new Error('预算无效');
    const reserve = reserveFor({
      first: true,
      prevPromptTokens: 0,
      newBytes,
      newImages: parts.filter((part) => part.type === 'image_url').length,
      newMessages: messages.length,
      spentCny: 0,
      limitCny,
    });
    if ('stop' in reserve) throw new Error('评审预算不足');
    const maxTokens = Math.min(review.maxTokens, reserve.maxTokens);
    const reservedCny = costOf({
      prompt_cache_hit_tokens: 0,
      prompt_cache_miss_tokens: reserve.inputUpper,
      completion_tokens: maxTokens,
    });
    if (reservedCny > limitCny) throw new Error('预留超限');
    const request: ChatRequest = {
      model: PRICING.model,
      messages,
      tools: [],
      thinking: { type: 'disabled' },
      max_tokens: maxTokens,
      response_format: { type: 'json_object' },
      stream: true,
      stream_options: { include_usage: true },
    };
    stage = 'request';
    write('request.json', {
      mode,
      startedAt: new Date(),
      model: request.model,
      pricing: PRICING_VERSION,
      ...(taskSha256 ? { taskSha256 } : { purpose: 'first-impression' }),
      systemSha256: sha(review.system),
      entries,
      requestSha256: sha(serializeRequest(request)),
      limitCny,
      inputUpper: reserve.inputUpper,
      maxTokens,
      reservedCny,
    });
    const client = createClient({
      config: llm,
      // 不允许重定向将原图或建造需求转发至未经授权的地址。
      fetch: (url, init) => transport(url, { ...init, redirect: 'error' }),
      clock: Date.now,
      sleep: (ms, signal) => sleep(ms, undefined, { signal }),
    });
    stage = 'api';
    costCny = reservedCny;
    const result = await client.complete(request, {
      signal: new AbortController().signal,
      beforeRetry: () => 'stop',
      onDelta: (delta) => {
        if (delta.kind === 'content') content += delta.text;
        return 'continue';
      },
      onAttempt: (a) => {
        attempt = account(a, reservedCny);
        costCny = attempt.costCny;
      },
    });
    if (result.kind !== 'ok') throw new Error('未取得完整返回');
    const r = result.response;
    response = { id: safe(r.id), model: safe(r.model), finishReason: r.finishReason, usageMismatch: r.usageMismatch };
    content = r.message.content ?? '';
    stage = 'response';
    if (
      r.finishReason !== 'stop' ||
      r.message.tool_calls ||
      r.usageMismatch ||
      costCny > reservedCny ||
      content !== safe(content)
    )
      throw new Error('评审响应异常');
    stage = 'verdict';
    const parsed = parse(content);
    stage = 'result';
    write('result.json', { mode, status: 'ok', endedAt: new Date(), attempt, response, content, costCny });
    return { ...parsed, costCny };
  } catch {
    // 不写入客户端异常原文、网络响应头、reasoning_content 或任意透传的 usage 字段。
    write('result.json', {
      mode,
      status: 'failed',
      stage,
      endedAt: new Date(),
      attempt,
      response,
      content: safe(content),
      costCny,
    });
    throw new Error('独立视觉评审失败（' + stage + '），详见 result.json');
  }
}

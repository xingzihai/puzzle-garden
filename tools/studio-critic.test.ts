/** 仅测试评审协议与计费，不使用模型或真实作品。 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { crc32 } from 'node:zlib';

import { loadConfig } from '@pg/config';
import { costOf } from '@pg/llm/cost';
import { ChatRequest } from '@pg/llm/schema';

import { pngOf } from './mc/png-fixture.ts';
import { reviewStudio } from './studio-critic.ts';

const config = loadConfig({
  PG_LLM_BASE_URL: 'https://api.deepseek.com',
  PG_LIVE_CONFIRM: '1',
  PG_LLM_API_KEY: 'fixture-key-never-persist',
});
const views = ['iso-se', 'iso-nw', 'top', 'interior', 'north', 'south', 'east', 'west'];
const ids = ['J013', 'J002', 'J047'];
const usage = {
  prompt_tokens: 500,
  prompt_cache_hit_tokens: 100,
  prompt_cache_miss_tokens: 400,
  completion_tokens: 100,
  total_tokens: 600,
};
const row = {
  scores: [2, 4, 1, 0, 3],
  strength: 'iso-se 近处轮廓清楚',
  weakness: 'iso-nw 后侧转折不明',
  requirements: '使用体验待核',
  fix: 'iso-nw 后侧转折缺乏层次，优先梳理相邻部位的明暗关系，复看边界是否易辨。',
};
const decision = { winner: ids[1], reviews: ids.map((id) => ({ ...row, id })), why: '本条为离线协议测试' };

function png(index: number): Buffer {
  const result = Buffer.from(pngOf(1, 1, Uint8Array.of(index, 0, 0, 255)));
  // 公用测试夹具省略 CRC，补齐后按原图传输。
  for (let at = 8; at < result.length;) {
    const end = at + 8 + result.readUInt32BE(at);
    result.writeUInt32BE(crc32(result.subarray(at + 4, end)), end);
    at = end + 4;
  }
  return result;
}

function sample(t: TestContext) {
  const out = mkdtempSync(join(tmpdir(), 'studio-critic-'));
  t.after(() => {
    rmSync(out, { recursive: true, force: true });
  });
  const entries = ids.map((id, i) => ({
    id,
    images: views.map((view, j) => ({ view, png: png(i * 8 + j) })),
    observations: ['测试观测 ' + id],
  }));
  return { task: '离线测试题', out, entries, budgetCny: 0.2 };
}

function stream(content: string, finish = 'stop', billing: unknown = usage): Response {
  const chunk = {
    id: 'test-id',
    model: 'deepseek-flash',
    choices: [
      { index: 0, finish_reason: finish, delta: { role: 'assistant', content, reasoning_content: 'do-not-persist' } },
    ],
    usage: billing,
  };
  return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n');
}

function transport(reply: () => Response) {
  const bodies: string[] = [];
  const fetch: typeof globalThis.fetch = (_url, init) => {
    assert.ok(typeof init?.body === 'string');
    bodies.push(init.body);
    return Promise.resolve(reply());
  };
  return { config, fetch, bodies };
}

function read(dir: string, file = 'result.json'): string {
  return readFileSync(join(dir, file), 'utf8');
}
function sha(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

test('独立 JSON 请求逐视角绑定原图、编号及哈希，保留原文和费用，不保存隐藏字段', async (t) => {
  const input = sample(t);
  input.entries[1]?.images.reverse();
  const content = JSON.stringify(decision, null, 1);
  const fixture = transport(() => stream(content, 'stop', { ...usage, private: 'do-not-persist' }));
  const result = await reviewStudio(input, fixture);
  assert.deepEqual(result, { ...decision, costCny: costOf(usage) });
  assert.equal(fixture.bodies.length, 1);
  const body = fixture.bodies[0] ?? '';
  const request = ChatRequest.parse(JSON.parse(body));
  assert.equal(request.model, 'deepseek-flash');
  assert.deepEqual(request.tools, []);
  assert.equal(request.response_format?.type, 'json_object');
  assert.deepEqual(
    request.messages.map((m) => m.role),
    ['system', 'user'],
  );
  const user = request.messages[1];
  assert.ok(user?.role === 'user' && Array.isArray(user.content));
  const parts = [...user.content];
  assert.deepEqual(parts.shift(), { type: 'text', text: JSON.stringify({ task: input.task }) });
  const reminder = parts.pop();
  assert.ok(reminder?.type === 'text' && reminder.text.includes('winner 必填'));
  assert.match(reminder.text, /格式如下 \{"winner":/u);
  const log = read(input.out, 'request.json');
  const manifest = JSON.parse(log) as {
    requestSha256: string;
    entries: { id: string; images: { view: string; sha256: string }[] }[];
    reservedCny: number;
  };
  assert.equal(manifest.requestSha256, sha(body));
  assert.ok(manifest.reservedCny <= input.budgetCny);
  for (const [i, entry] of input.entries.entries()) {
    assert.deepEqual(parts.shift(), {
      type: 'text',
      text: JSON.stringify({ id: entry.id, observations: entry.observations }),
    });
    const record = manifest.entries[i];
    assert.equal(record?.id, entry.id);
    for (const [j, view] of views.entries()) {
      const image = entry.images.find((im) => im.view === view);
      assert.ok(image);
      assert.equal(record.images[j]?.view, view);
      assert.equal(record.images[j].sha256, sha(image.png));
      assert.deepEqual(parts.shift(), { type: 'text', text: JSON.stringify({ id: entry.id, view }) });
      assert.deepEqual(parts.shift(), {
        type: 'image_url',
        image_url: { url: 'data:image/png;base64,' + image.png.toString('base64') },
      });
    }
  }
  assert.equal(parts.length, 0);
  const saved = read(input.out);
  const audit = JSON.parse(saved) as {
    mode: string;
    status: string;
    content: string;
    attempt: { usage: unknown };
    costCny: number;
  };
  assert.equal(audit.content, content);
  assert.equal(audit.status, 'ok');
  assert.equal(audit.mode, 'fixture');
  assert.equal(audit.costCny, result.costCny);
  assert.deepEqual(audit.attempt.usage, usage);
  assert.doesNotMatch(log + saved, /fixture-key|do-not-persist|reasoning_content|base64|离线测试题/u);
  await assert.rejects(reviewStudio(input, fixture), /不可覆盖/u);
  assert.equal(fixture.bodies.length, 1);
  assert.equal(read(input.out), saved);
});

test('两案四角度预算收紧时只下调输出，预留不足 2000 token 则不发', async (t) => {
  const data = sample(t);
  const entries = data.entries.slice(0, 2).map((entry) => ({ ...entry, images: entry.images.slice(0, 4) }));
  const fixture = transport(() => stream(JSON.stringify({ ...decision, reviews: decision.reviews.slice(0, 2) })));
  await reviewStudio({ ...data, entries }, fixture);
  const { inputUpper } = JSON.parse(read(data.out, 'request.json')) as { inputUpper: number };
  const budget = (tokens: number) =>
    costOf({ prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: inputUpper, completion_tokens: tokens });
  const input = { ...sample(t), entries, budgetCny: budget(2400) };
  await reviewStudio(input, fixture);
  const request = ChatRequest.parse(JSON.parse(fixture.bodies[1] ?? ''));
  assert.ok(request.max_tokens && request.max_tokens >= 2000 && request.max_tokens <= 2400);
  const record = JSON.parse(read(input.out, 'request.json')) as { reservedCny: number };
  assert.equal(record.reservedCny, budget(request.max_tokens));
  assert.ok(record.reservedCny <= input.budgetCny);
  await assert.rejects(reviewStudio({ ...sample(t), entries, budgetCny: budget(1999) }, fixture), /budget/u);
  assert.equal(fixture.bodies.length, 2);
});

test('无确认、预算不可用、重复编号、视角缺失及无效原图时不发起请求', async (t) => {
  const fixture = transport(() => stream(''));
  for (const budgetCny of [0, 0.02, NaN, Infinity, -1]) {
    const input = sample(t);
    await assert.rejects(reviewStudio({ ...input, budgetCny }, fixture), /budget/u);
    assert.match(read(input.out), /"costCny": 0/u);
  }
  await assert.rejects(reviewStudio(sample(t), { ...fixture, config: { ...config, maxRunCostCny: 0.01 } }), /budget/u);
  await assert.rejects(reviewStudio(sample(t), { ...fixture, config: { ...config, liveConfirm: false } }), /config/u);
  const a = sample(t);
  const [first, second] = a.entries;
  assert.ok(first && second);
  await assert.rejects(reviewStudio({ ...sample(t), entries: [first, first] }, fixture), /input/u);
  await assert.rejects(
    reviewStudio({ ...sample(t), entries: [first, { ...second, images: second.images.slice(1) }] }, fixture),
    /input/u,
  );
  second.images.splice(0, 1, { view: 'iso-se', png: Buffer.alloc(3) });
  await assert.rejects(reviewStudio(a, fixture), /input/u);
  assert.equal(fixture.bodies.length, 0);
});

test('无效 JSON、评分、归属、无图像定位或输出代码均不选稿，记录原文和已付费用', async (t) => {
  const broken = [
    { winner: 'J000' },
    { why: '两个方案各有长处，故优先推荐 J013 继续修改。' },
    { reviews: decision.reviews.slice(1) },
    { reviews: [...decision.reviews, ...decision.reviews] },
    ...[
      { scores: [5, 2, 3, 4, 1] },
      { scores: [1, 2, 3, 2.2, 4] },
      { fix: '没有视角定位的无效意见，无可用证据。' },
      { fix: 'top 此处输出 function() {}' },
      { weakness: 'iso-se 只看单角度' },
    ].map((change) => ({ reviews: decision.reviews.map((r) => ({ ...r, ...change })) })),
  ];
  for (const content of ['{', ...broken.map((change) => JSON.stringify({ ...decision, ...change }))]) {
    const input = sample(t);
    const fixture = transport(() => stream(content));
    await assert.rejects(reviewStudio(input, fixture), /verdict/u);
    assert.equal(fixture.bodies.length, 1);
    const audit = JSON.parse(read(input.out)) as { content: string; costCny: number; status: string };
    assert.equal(audit.content, content);
    assert.equal(audit.status, 'failed');
    assert.equal(audit.costCny, costOf(usage));
  }
});

test('429 不重试，残流按预留结算，拒绝截断与计费异常并脱敏', async (t) => {
  for (const [reply, stage, charge] of [
    [() => new Response(null, { status: 429 }), /api/u, 'none'],
    [() => new Response('data: {}\n\n'), /api/u, 'reserve'],
    [() => stream(JSON.stringify(decision), 'length'), /response/u, 'usage'],
    [() => stream(config.llm.apiKey), /response/u, 'usage'],
    [() => stream(JSON.stringify(decision), 'stop', { ...usage, prompt_cache_hit_tokens: 0 }), /response/u, 'usage'],
  ] as const) {
    const input = sample(t);
    const fixture = transport(reply);
    await assert.rejects(reviewStudio(input, fixture), stage);
    assert.equal(fixture.bodies.length, 1);
    const saved = read(input.out);
    assert.doesNotMatch(saved, /fixture-key|do-not-persist/u);
    const audit = JSON.parse(saved) as { costCny: number; attempt: { charge: string } };
    assert.equal(audit.attempt.charge, charge);
    if (charge === 'none') assert.equal(audit.costCny, 0);
    if (charge === 'reserve')
      assert.equal(audit.costCny, (JSON.parse(read(input.out, 'request.json')) as { reservedCny: number }).reservedCny);
  }
});

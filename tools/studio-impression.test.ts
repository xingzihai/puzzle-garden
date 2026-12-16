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
import { firstImpression } from './studio-impression.ts';

const config = loadConfig({
  PG_LLM_BASE_URL: 'https://api.deepseek.com',
  PG_LIVE_CONFIRM: '1',
  PG_LLM_API_KEY: 'fixture-key-never-persist',
});
const views = ['iso-se', 'iso-nw', 'north', 'east', 'south', 'west', 'top', 'interior'];
const usage = {
  prompt_tokens: 500,
  prompt_cache_hit_tokens: 100,
  prompt_cache_miss_tokens: 400,
  completion_tokens: 100,
  total_tokens: 600,
};
const decision = {
  identity: 'iso-se 只看见轮廓，无法判定',
  entrance: '入口位置被遮挡',
  inhabitant: '无法判断具体用途',
  story: 'interior 无法看清室内',
  weakness: '近处视野受限',
  confidence: 0,
};

function png(index: number, width = 1): Buffer {
  const result = Buffer.from(pngOf(width, 1, new Uint8Array(width * 4).fill(index)));
  // 公用测试夹具省略 CRC，补齐后按原图传输。
  for (let at = 8; at < result.length;) {
    const end = at + 8 + result.readUInt32BE(at);
    result.writeUInt32BE(crc32(result.subarray(at + 4, end)), end);
    at = end + 4;
  }
  return result;
}

function sample(t: TestContext) {
  const out = mkdtempSync(join(tmpdir(), 'studio-impression-'));
  t.after(() => {
    rmSync(out, { recursive: true, force: true });
  });
  const images = views.map((view, i) => ({ view, png: png(i), label: '不可外泄' }));
  return { task: '离线测试题', out, images, budgetCny: 0.12 };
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
  const fetch: typeof globalThis.fetch = (url, init) => {
    assert.equal(url, 'https://api.deepseek.com/chat/completions');
    assert.equal(init?.redirect, 'error');
    assert.ok(typeof init.body === 'string');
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

test('无题面单稿只传固定八视角的原图，顺序与身份元数据无法影响评审', async (t) => {
  const input = sample(t);
  input.images.reverse();
  const content = JSON.stringify(decision, null, 1);
  const fixture = transport(() => stream(content, 'stop', { ...usage, private: 'do-not-persist' }));
  const result = await firstImpression(input, fixture);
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
  const reminder = parts.pop();
  assert.ok(reminder?.type === 'text' && reminder.text.includes('interior'));
  const log = read(input.out, 'request.json');
  const manifest = JSON.parse(log) as {
    requestSha256: string;
    entries: { images: { view: string; sha256: string }[] }[];
    reservedCny: number;
  };
  assert.equal(manifest.requestSha256, sha(body));
  assert.ok(manifest.reservedCny <= input.budgetCny);
  assert.equal(manifest.entries.length, 1);
  const record = manifest.entries[0];
  assert.ok(record);
  for (const [j, view] of views.entries()) {
    const image = input.images.find((im) => im.view === view);
    assert.ok(image);
    assert.equal(record.images[j]?.view, view);
    assert.equal(record.images[j].sha256, sha(image.png));
    assert.deepEqual(parts.shift(), { type: 'text', text: JSON.stringify({ view }) });
    assert.deepEqual(parts.shift(), {
      type: 'image_url',
      image_url: { url: 'data:image/png;base64,' + image.png.toString('base64') },
    });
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
  assert.doesNotMatch(body + log + saved, /不可外泄|离线测试题|studio-impression-|taskSha256/u);
  assert.doesNotMatch(log + saved, /fixture-key|do-not-persist|reasoning_content|base64|离线测试题/u);
  await assert.rejects(firstImpression(input, fixture), /不可覆盖/u);
  assert.equal(fixture.bodies.length, 1);
  assert.equal(read(input.out), saved);
});

test('未确认、配置不受信任、预算不足不发送，不可借图像附带信息泄题', async (t) => {
  const fixture = transport(() => stream(''));
  for (const budgetCny of [0, 0.001, NaN, Infinity, -1]) {
    const input = sample(t);
    await assert.rejects(firstImpression({ ...input, budgetCny }, fixture), /budget/u);
    assert.match(read(input.out), /"costCny": 0/u);
  }
  await assert.rejects(
    firstImpression(sample(t), { ...fixture, config: { ...config, maxRunCostCny: 0.001 } }),
    /budget/u,
  );
  for (const invalid of [
    { ...config, liveConfirm: false },
    { ...config, llm: { ...config.llm, apiKey: '' } },
    { ...config, llm: { ...config.llm, baseUrl: 'https://api.deepseek.com.untrusted.test' } },
  ])
    await assert.rejects(firstImpression(sample(t), { ...fixture, config: invalid }), /config/u);
  const rest = sample(t).images.slice(1);
  const p = png(0);
  const label = Buffer.from('tEXtTitle\x00fixture');
  const tag = Buffer.alloc(label.length + 8);
  tag.writeUInt32BE(label.length - 4);
  label.copy(tag, 4);
  tag.writeUInt32BE(crc32(label), tag.length - 4);
  const tagged = Buffer.concat([p.subarray(0, -12), tag, p.subarray(-12)]);
  const corrupt = Buffer.from(p);
  corrupt[30] = corrupt.readUInt8(30) ^ 1;
  for (const images of [
    rest,
    [...rest, { view: 'iso-nw', png: p }],
    [...rest, { view: 'iso-se-metadata', png: p }],
    [...rest, { view: 'iso-se', png: png(1, 2) }],
    [...rest, { view: 'iso-se', png: tagged }],
    [...rest, { view: 'iso-se', png: corrupt }],
    [...rest, { view: 'iso-se', png: p.subarray(0, -1) }],
  ])
    await assert.rejects(firstImpression({ ...sample(t), images }, fixture), /input/u);
  assert.equal(fixture.bodies.length, 0);
});

test('证据视角、置信度和字段逐项核实，失败保留原文和费用', async (t) => {
  const broken = [
    { identity: '外观不明确' },
    { identity: 'interior 视野不清' },
    { story: 'top 视野不清' },
    { inhabitant: '' },
    { weakness: undefined },
    { confidence: 4.1 },
    { confidence: -1 },
    { confidence: '3' },
    { entrance: '此处有 function() {}' },
    { plan: '改法' },
  ];
  for (const content of ['{', ...broken.map((change) => JSON.stringify({ ...decision, ...change }))]) {
    const input = sample(t);
    const fixture = transport(() => stream(content));
    await assert.rejects(firstImpression(input, fixture), /verdict/u);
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
    await assert.rejects(firstImpression(input, fixture), stage);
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

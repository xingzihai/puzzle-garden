/**
 * view_building 的单元测试（AGENT-SPEC §4.3）：用假 render 覆盖成功、缓存、预算与每种失败。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { ChatRequest, serializeRequest } from '@pg/llm/schema';
import type { RenderRequest, RenderResult, RenderedView } from '@pg/render/render';

import { IMAGE_BYTES_HARD, IMAGE_BYTES_SOFT } from '../guards/image.ts';
import { imageStatsOf } from '../request-content.ts';
import { TOOL_DEFS } from './schemas.ts';
import { retainViewImages } from './view-retention.ts';
import { DEFAULT_VIEWS, VIEW_NAMES, viewBuilding } from './view.ts';
import type { ViewCache, ViewDeps, ViewImage, ViewInput } from './view.ts';

const camera: RenderedView['camera'] = {
  position: [0, 0, 0],
  target: [0, 0, 0],
  up: [0, 1, 0],
  left: -1,
  right: 1,
  top: 1,
  bottom: -1,
  near: 0.1,
  far: 10,
};

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

function image(view: RenderedView['view'], png = PNG): RenderedView {
  return {
    view,
    png,
    sha256: 'a'.repeat(64),
    camera,
    pixelsPerCell: 11.4,
    bbox: [0, 0, 100, 100],
    frameFill: 0.5,
  };
}

function okResult(views: readonly RenderedView['view'][]): Extract<RenderResult, { kind: 'ok' }> {
  return {
    kind: 'ok',
    images: views.map((v) => image(v)),
    scene: {
      cells: 1,
      faces: 6,
      belowGround: 0,
      skipped: 0,
      fallbackColor: [],
      simplified: {},
      blockedRequests: 0,
      officialCells: 0,
      assets: {
        source: 'fallback',
        mcVersion: null,
        models: 0,
        coveredBlocks: 0,
        states: 0,
        textures: 0,
        reason: 'test',
      },
    },
    version: {
      protocol: 1,
      chrome: 'c',
      puppeteer: 'p',
      three: 't',
      flags: [],
      webglRenderer: 'SwiftShader',
      cpuModel: 'cpu',
      assets: {
        source: 'fallback',
        mcVersion: null,
        models: 0,
        coveredBlocks: 0,
        states: 0,
        textures: 0,
        reason: 'test',
      },
    },
    wallMs: 40,
  };
}

function input(overrides: Partial<ViewInput> = {}): ViewInput {
  return {
    archive: Uint8Array.from([1, 2, 3]),
    archiveVersion: 6,
    archiveHash: 'f'.repeat(64),
    draftVersion: 6,
    imageBytes: 0,
    ...overrides,
  };
}

function depsOf(
  result: RenderResult | (() => Promise<RenderResult>),
  cache?: ViewCache,
): {
  readonly deps: ViewDeps;
  readonly calls: () => readonly RenderRequest[];
} {
  const calls: RenderRequest[] = [];
  let now = 0;
  return {
    deps: {
      render: (_archive, request) => {
        calls.push(request);
        return typeof result === 'function' ? result() : Promise.resolve(result);
      },
      clock: () => {
        now += 5;
        return now;
      },
      ...(cache === undefined ? {} : { cache }),
    },
    calls: () => calls,
  };
}

function mapCache(initial: readonly ViewImage[] = []): { cache: ViewCache; stored: () => readonly ViewImage[] } {
  let stored = initial;
  return {
    cache: {
      get: () => stored,
      set: (_key, images) => {
        stored = images;
      },
    },
    stored: () => stored,
  };
}

describe('viewBuilding 成功', () => {
  it('默认两张斜视：请求画幅、图片块顺序、data URL 与文本', async () => {
    const { deps, calls } = depsOf(okResult(['iso-se', 'iso-nw']));
    const result = await viewBuilding(input(), deps);
    assert.ok(result.kind === 'ok');
    assert.deepEqual(calls()[0], { views: ['iso-se', 'iso-nw'], width: 1024, height: 768 });
    assert.equal(result.images.length, 2);
    assert.deepEqual(
      result.content.map((p) => p.type),
      ['text', 'image_url', 'text', 'image_url'],
    );
    const firstText = result.content[0];
    assert.ok(firstText?.type === 'text');
    assert.equal(firstText.text, 'iso-se（东南斜上 30°，正交，1 格 ≈ 11 像素）');
    const firstImage = result.content[1];
    assert.ok(firstImage?.type === 'image_url');
    assert.equal(firstImage.image_url.url, `data:image/png;base64,${Buffer.from(PNG).toString('base64')}`);
    assert.equal(result.images[0]?.imageBytes, Buffer.from(PNG).toString('base64').length);
    assert.equal(result.text, '已渲染第 v6 版 2 张，图附在本轮末尾。');
    assert.equal(result.rendered, true);
    assert.equal(result.version?.chrome, 'c');
  });

  it('11 个视角：interior / cutaway 有独立说明，默认两张斜视不变', async () => {
    const { deps, calls } = depsOf(okResult(['interior', 'cutaway']));
    const result = await viewBuilding(input({ views: ['interior', 'cutaway'] }), deps);
    assert.ok(result.kind === 'ok');
    assert.deepEqual(calls()[0], { views: ['interior', 'cutaway'], width: 1024, height: 768 });
    assert.deepEqual(
      [...VIEW_NAMES],
      ['south', 'east', 'north', 'west', 'top', 'iso-se', 'iso-nw', 'iso-sw', 'iso-ne', 'interior', 'cutaway'],
    );
    const texts = result.content.filter((p) => p.type === 'text').map((p) => p.text);
    assert.deepEqual(texts, [
      'interior（室内站立高度，横看主空间，正交，1 格 ≈ 11 像素）',
      'cutaway（剖视，移除屋面上部与近侧外墙，正交，1 格 ≈ 11 像素）',
    ]);
    assert.deepEqual(DEFAULT_VIEWS, ['iso-se', 'iso-nw']);
  });

  it('按需选择西南与东北斜视，图前说明方向正确', async () => {
    const views = ['iso-sw', 'iso-ne'] as const;
    const { deps, calls } = depsOf(okResult(views));
    const result = await viewBuilding(input({ views }), deps);
    assert.equal(result.kind, 'ok');
    assert.deepEqual(calls()[0]?.views, views);
    assert.match(result.images[0]?.description ?? '', /^iso-sw（西南斜上 30°/);
    assert.match(result.images[1]?.description ?? '', /^iso-ne（东北斜上 30°/);
  });

  it('当前稿比存档新时注明图是旧版', async () => {
    const { deps } = depsOf(okResult(['iso-se']));
    const result = await viewBuilding(input({ draftVersion: 8, views: ['iso-se'] }), deps);
    assert.ok(result.kind === 'ok');
    assert.equal(result.text, '已渲染第 v6 版 1 张，图附在本轮末尾。图是第 v6 版（当前稿第 v8 版尚未检查）。');
  });

  it('命中缓存时不调 render、不重复写版本，但仍生成新图片块', async () => {
    const { deps, calls } = depsOf(okResult(['iso-se', 'iso-nw']));
    const fresh = await viewBuilding(input(), deps);
    assert.ok(fresh.kind === 'ok');
    const cache = mapCache(fresh.images);
    const second = await viewBuilding(input(), { ...deps, cache: cache.cache });
    assert.equal(calls().length, 1);
    assert.ok(second.kind === 'ok');
    assert.equal(second.rendered, false);
    assert.equal(second.version, undefined);
    assert.equal(second.content.length, 4);
    assert.equal(second.images.length, 2);
  });

  it('图片累计超过软上限时拒绝，不调 render', async () => {
    const { deps, calls } = depsOf(okResult(['iso-se']));
    const result = await viewBuilding(input({ imageBytes: 32 * 1024 * 1024 + 1 }), deps);
    assert.ok(result.kind === 'failed');
    assert.equal(result.status, 'image-budget');
    assert.match(result.text, /view_building 不再可用/);
    assert.equal(result.internal, false);
    assert.equal(calls().length, 0);
  });

  it('views 数量非法直接抛 RangeError', async () => {
    const { deps } = depsOf(okResult(['iso-se']));
    await assert.rejects(() => viewBuilding(input({ views: [] }), deps), RangeError);
    await assert.rejects(
      () => viewBuilding(input({ views: ['iso-se', 'iso-nw', 'south', 'east', 'top'] }), deps),
      RangeError,
    );
    assert.deepEqual(DEFAULT_VIEWS, ['iso-se', 'iso-nw']);
  });
});

describe('viewBuilding 局部取景', () => {
  const focus = { min: [-3, 150, 8], max: [5, 156, 16] } as const;
  const selected = input({ views: ['top'], focus });
  const local = { ...okResult(['top']), images: [{ ...image('top'), focus }] };

  it('全景和不同焦点的缓存相互独立，相同坐标命中', async () => {
    const cache = new Map<string, readonly ViewImage[]>();
    const deps: ViewDeps = {
      cache,
      clock: () => 0,
      render: (_archive, request) =>
        Promise.resolve({
          ...okResult(request.views),
          images: request.views.map((view) => ({
            ...image(view),
            ...(request.focus === undefined ? {} : { focus: request.focus }),
          })),
        }),
    };
    const full = input({ views: ['top'] });
    const other = input({ views: ['top'], focus: { min: [-4, 150, 8], max: focus.max } });
    for (const query of [full, selected, other]) {
      const result = await viewBuilding(query, deps);
      assert.equal(result.kind, 'ok');
      assert.equal(result.rendered, true);
      assert.deepEqual(result.images[0]?.focus, query.focus);
    }
    assert.equal(cache.size, 3);
    for (const query of [other, full, selected]) {
      const result = await viewBuilding(structuredClone(query), deps);
      assert.equal(result.kind, 'ok');
      assert.equal(result.rendered, false);
      assert.deepEqual(result.images[0]?.focus, query.focus);
    }
  });

  it('局部说明紧挨图片，按原视角淘汰，DeepSeek 请求保留坐标与 data URL', async () => {
    const { deps, calls } = depsOf(local);
    const result = await viewBuilding(selected, deps);
    assert.equal(result.kind, 'ok');
    assert.deepEqual(calls()[0]?.focus, focus);
    assert.match(result.text, /局部裁剪（非全景）/);
    const request = ChatRequest.parse({
      model: 'deepseek-flash',
      thinking: { type: 'enabled' },
      max_tokens: 512,
      stream: true,
      stream_options: { include_usage: true },
      tools: TOOL_DEFS,
      messages: retainViewImages(
        [
          { role: 'user', content: [...result.content] },
          { role: 'user', content: [...result.content] },
        ],
        1,
      ),
    });
    const wire = ChatRequest.parse(JSON.parse(serializeRequest(request)));
    assert.deepEqual(imageStatsOf(wire.messages), { images: 1, bytes: result.images[0]?.imageBytes });
    const current = wire.messages[1];
    assert.ok(current?.role === 'user' && Array.isArray(current.content));
    const [label, block] = current.content;
    assert.ok(label?.type === 'text' && block?.type === 'image_url');
    assert.match(label.text, /^top（.*局部裁剪（非全景）.*\[-3,150,8\].*\[5,156,16\]/);
    assert.equal(block.image_url.url, `data:image/png;base64,${Buffer.from(PNG).toString('base64')}`);
  });

  it('渲染器忽略 focus 时拒绝误标，空局部提示调整范围', async () => {
    const mismatch = await viewBuilding(selected, depsOf(okResult(['top'])).deps);
    assert.equal(mismatch.status, 'page-error');
    const empty = await viewBuilding(selected, depsOf({ kind: 'empty', belowGround: 0 }).deps);
    assert.equal(empty.status, 'empty');
    assert.match(empty.text, /局部.*调整 focus/);
    await assert.rejects(() => viewBuilding({ ...selected, views: ['cutaway'] }, depsOf(local).deps), RangeError);
  });

  it('外部缓存错误地把局部图返回给全景请求时重新渲染', async () => {
    const cropped = await viewBuilding(selected, depsOf(local).deps);
    assert.equal(cropped.kind, 'ok');
    const { deps, calls } = depsOf(okResult(['top']), mapCache(cropped.images).cache);
    const full = await viewBuilding(input({ views: ['top'] }), deps);
    assert.equal(full.kind, 'ok');
    assert.equal(calls().length, 1);
    assert.equal(full.images[0]?.focus, undefined);
    assert.doesNotMatch(full.text, /局部/);
  });

  it('软限先于缓存，新增与命中均拒绝越过硬限的图片', async () => {
    const { deps, calls } = depsOf(local);
    const soft = await viewBuilding(
      { ...selected, imageBytes: IMAGE_BYTES_SOFT + 1 },
      { ...deps, cache: { get: () => assert.fail('不应查缓存'), set: () => assert.fail('不应写缓存') } },
    );
    assert.equal(soft.status, 'image-budget');
    assert.equal(calls().length, 0);
    const size = IMAGE_BYTES_HARD - IMAGE_BYTES_SOFT + 4;
    const boundary = { ...selected, imageBytes: IMAGE_BYTES_SOFT };
    const cache = new Map<string, readonly ViewImage[]>();
    const png = new Uint8Array((size / 4) * 3 - 2);
    const fresh = await viewBuilding(
      boundary,
      depsOf({ ...local, images: [{ ...image('top', png), focus }] }, cache).deps,
    );
    assert.equal(fresh.status, 'image-budget');
    assert.equal(cache.size, 0);
    const first = await viewBuilding(selected, deps);
    assert.equal(first.kind, 'ok');
    const one = first.images[0];
    assert.ok(one);
    const cached = mapCache([{ ...one, png, dataUrl: 'data:image/png;base64,' + 'A'.repeat(size), imageBytes: size }]);
    assert.equal((await viewBuilding(boundary, { ...deps, cache: cached.cache })).status, 'image-budget');
    assert.equal(calls().length, 1);
  });
});

describe('viewBuilding 渲染失败', () => {
  const cases: readonly { readonly result: RenderResult; readonly status: string; readonly internal: boolean }[] = [
    { result: { kind: 'timeout', detail: 'x', wallMs: 30_000 }, status: 'timeout', internal: false },
    { result: { kind: 'crashed', detail: 'x', wallMs: 1 }, status: 'crashed', internal: false },
    { result: { kind: 'unsupported', reason: '没有 Chrome' }, status: 'unsupported', internal: false },
    { result: { kind: 'too-large', what: 'faces', value: 9, limit: 8 }, status: 'too-large', internal: false },
    { result: { kind: 'empty', belowGround: 0 }, status: 'empty', internal: false },
    { result: { kind: 'invalid-archive', message: 'bad' }, status: 'invalid-archive', internal: true },
    { result: { kind: 'page-error', detail: 'boom', wallMs: 2 }, status: 'page-error', internal: true },
    { result: { kind: 'closed' }, status: 'closed', internal: true },
  ];
  for (const c of cases) {
    it(`${c.status}：一行文字、internal=${String(c.internal)}`, async () => {
      const { deps } = depsOf(c.result);
      const result = await viewBuilding(input(), deps);
      assert.ok(result.kind === 'failed');
      assert.equal(result.status, c.status);
      assert.equal(result.internal, c.internal);
      assert.ok(result.text.length > 0);
    });
  }
});

it('室内图注明推测机位与未能定位的参考图，复用缓存仍可辨认', async () => {
  for (const source of ['geometry', 'unavailable'] as const) {
    const result = okResult(['interior']);
    const cache = new Map<string, readonly ViewImage[]>();
    const { deps, calls } = depsOf({ ...result, images: [{ ...image('interior'), interiorSource: source }] }, cache);
    for (let i = 0; i < 2; i++) {
      const r = await viewBuilding(input({ views: ['interior'] }), deps);
      assert.equal(r.kind, 'ok');
      assert.match(
        r.images[0]?.description ?? '',
        source === 'geometry' ? /^interior.*推测.*未验证通行/u : /^interior.*未能可靠定位.*focus/u,
      );
    }
    assert.equal(calls().length, 1);
  }
});

it('玩家机位只用于同一稿的 interior，缓存隔离自动室内与不同前进方向', async () => {
  const cache = new Map<string, readonly ViewImage[]>();
  const fake = depsOf(okResult(['interior']), cache);
  const at = [0, 2, 0] as const;
  const walk = { at, next: [1, 2, 0] } as const;
  for (const options of [
    {},
    { walk },
    { walk },
    { walk: { at, next: [-1, 2, 0] } as const },
    { walk, draftVersion: 7 },
  ]) {
    await viewBuilding(input({ views: ['interior'], ...options }), fake.deps);
  }
  assert.deepEqual(
    fake.calls().map((c) => c.walk),
    [undefined, walk, { at, next: [-1, 2, 0] }],
  );
});

it('光照模式与默认渲染分开缓存，回执须逐图匹配', async () => {
  const cache = mapCache();
  const base = okResult(['iso-se', 'iso-nw']);
  const test = depsOf(base, cache.cache);
  await viewBuilding(input(), test.deps);
  const bad = await viewBuilding(input({ illumination: true }), test.deps);
  assert.equal(bad.kind, 'failed');
  assert.deepEqual(test.calls()[1]?.conditions, ['day', 'night']);
  const light = depsOf(
    {
      ...base,
      images: [
        { ...image('iso-se'), lighting: 'day' },
        { ...image('iso-nw'), lighting: 'night' },
      ],
    },
    cache.cache,
  );
  const result = await viewBuilding(input({ illumination: true }), light.deps);
  assert.ok(result.kind === 'ok');
  assert.match(result.images[1]?.description ?? '', /夜景/u);
  await viewBuilding(input({ illumination: true }), light.deps);
  assert.equal(light.calls().length, 1);
});

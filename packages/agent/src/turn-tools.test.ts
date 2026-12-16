/* check 缓存与分发测试集中在一个文件，便于对照事件顺序。 */
/**
 * turn-tools 的单元测试：剧本测试（runner.test.ts）没走到的分支——未知工具、参数不合 schema、
 * 同轮多次看图、没有存档时看图、没有代码时检查、宿主缺陷停止、交付图失败。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import { loadRegistry } from '@pg/blocks/load';
import { writeArchive } from '@pg/core/archive';
import { hashGrid } from '@pg/core/hash';
import { API_VERSION, createWorld, rect } from '@pg/geometry';
import type { ToolCall } from '@pg/llm/schema';
import type { RenderResult } from '@pg/render/render';
import { SandboxError } from '@pg/sandbox/precheck';
import type { RunResult } from '@pg/sandbox/run';
import type { Event } from '@pg/store/events';
import { createRunDir, openRunDir } from '@pg/store/run-dir';
import type { RunWriter } from '@pg/store/run-dir';

import { deliver, initialToolState, runToolCalls, VIEW_SUPERSEDED } from './turn-tools.ts';
import type { ToolContext, ToolState } from './turn-tools.ts';

const registry = loadRegistry();
const ROOT = mkdtempSync(join(tmpdir(), 'pg-turn-tools-'));
after(() => {
  rmSync(ROOT, { recursive: true, force: true });
});

const BUILT = (() => {
  const host = createWorld(registry.table);
  host.world.plinth({ footprint: rect(-2, -2, 2, 2), height: 1, material: 'stone_bricks' });
  const { grid } = host.compose();
  return { grid, archive: writeArchive(grid, API_VERSION), hash: hashGrid(grid) };
})();

const okRun: RunResult = {
  kind: 'ok',
  grid: BUILT.grid,
  archive: BUILT.archive,
  hash: BUILT.hash,
  report: { status: 'ok', hash: BUILT.hash, calls: 1, overlaps: [], console: [], consoleTruncated: 0 },
  wallMs: 1,
};

/** 含一块悬空格的样本：用于验证 submit / 交付注记的非阻断检查提示。 */
const FLOATING = (() => {
  const host = createWorld(registry.table);
  host.world.set(0, 1, 0, 'stone_bricks');
  host.world.set(0, 5, 0, 'stone_bricks');
  const { grid } = host.compose();
  return { grid, archive: writeArchive(grid, API_VERSION), hash: hashGrid(grid) };
})();
const floatingRun: RunResult = {
  kind: 'ok',
  grid: FLOATING.grid,
  archive: FLOATING.archive,
  hash: FLOATING.hash,
  report: {
    status: 'ok',
    hash: FLOATING.hash,
    calls: FLOATING.grid.calls().length,
    overlaps: [],
    console: [],
    consoleTruncated: 0,
  },
  wallMs: 1,
};

const renderOk = (views: readonly string[]): RenderResult => ({
  kind: 'ok',
  images: views.map((view) => ({
    view: view as 'iso-se',
    png: Uint8Array.from([1, 2, 3]),
    sha256: 'c'.repeat(64),
    camera: {
      position: [0, 0, 0],
      target: [0, 0, 0],
      up: [0, 1, 0],
      left: -1,
      right: 1,
      top: 1,
      bottom: -1,
      near: 0,
      far: 1,
    },
    pixelsPerCell: 10,
    bbox: [0, 0, 1, 1],
    frameFill: 0.4,
  })),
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
    flags: ['x'],
    webglRenderer: 'w',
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
  wallMs: 2,
});

const counter = { n: 0 };
function context(
  overrides: Partial<
    Pick<ToolContext, 'render' | 'check' | 'requireDesign' | 'deliveryNote' | 'seed' | 'signal' | 'remainingWallMs'>
  > = {},
): {
  ctx: ToolContext;
  store: RunWriter;
} {
  counter.n += 1;
  const store = createRunDir(ROOT, `t${String(counter.n)}`);
  return {
    store,
    ctx: {
      store,
      turn: 1,
      seed: overrides.seed ?? 0,
      check: overrides.check ?? {
        prechecker: { check: () => Promise.resolve({ kind: 'ok' }) },
        runCode: () => Promise.resolve(okRun),
        registry,
        clock: () => 0,
      },
      render: overrides.render ?? ((_a, req) => Promise.resolve(renderOk(req.views))),
      clock: () => 0,
      cache: {
        get: () => undefined,
        set: () => {
          // 测试不复用缓存
        },
      },
      requireDesign: overrides.requireDesign ?? false,
      budget: {
        imageBytes: 0,
        images: 0,
        inWindow: false,
        remainingCny: () => Number.POSITIVE_INFINITY,
        reserveSubrun: () => true,
        settleSubrun: () => undefined,
      },
      ...(overrides.deliveryNote === undefined ? {} : { deliveryNote: overrides.deliveryNote }),
      ...(overrides.signal === undefined ? {} : { signal: overrides.signal }),
      ...(overrides.remainingWallMs === undefined ? {} : { remainingWallMs: overrides.remainingWallMs }),
    },
  };
}

const call = (name: string, args: unknown, i = 0): ToolCall => ({
  id: `call_${String(i)}`,
  type: 'function',
  function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) },
});

function texts(out: Awaited<ReturnType<typeof runToolCalls>>): string[] {
  return out.toolMessages.map((m) => m.content);
}

function clearCheckState(state: ToolState): void {
  state.lastCheck = null;
  state.lastOk = null;
}

describe('initialToolState', () => {
  it('无种子稿：版本 0、空代码', () => {
    const state = initialToolState();
    assert.deepEqual(state.draft, { code: '', version: 0 });
    assert.equal(state.lastCheck, null);
    assert.equal(state.lastOk, null);
  });

  it('空串/纯空白种子稿等同无种子稿', () => {
    assert.deepEqual(initialToolState('').draft, { code: '', version: 0 });
    assert.deepEqual(initialToolState(' \n\t').draft, { code: '', version: 0 });
  });

  it('给种子稿：版本 1、代码即该内容（分段实验第 2 段）', () => {
    const state = initialToolState('export default function build(w: World): void {}\n');
    assert.equal(state.draft.version, 1);
    assert.equal(state.draft.code, 'export default function build(w: World): void {}\n');
  });
});

describe('runToolCalls 参数与分发', () => {
  it('未知工具、参数不合 schema、非 JSON 都不执行；tool.call 记 parse', async () => {
    const { ctx, store } = context();
    const state = initialToolState();
    const out = await runToolCalls(
      [call('make_coffee', {}, 0), call('write_code', { code: 1 }, 1), call('read_code', '{oops', 2)],
      new Set(),
      state,
      ctx,
    );
    store.close();
    const [unknown, invalid, broken] = texts(out);
    assert.match(unknown ?? '', /没有名为 make_coffee 的工具/);
    assert.match(invalid ?? '', /^参数不合法，没有执行：code：/);
    assert.match(broken ?? '', /参数不是合法 JSON/);
    const parses = openRunDir(store.dir)
      .events()
      .flatMap((e) => (e.type === 'tool.call' ? [e.body.parse] : []));
    assert.deepEqual(parses, ['invalid-args', 'invalid-args', 'invalid-json']);
    assert.equal(state.draft.version, 0);
  });

  it('没有代码时 check_code、没有存档时 view_building 都给出提示', async () => {
    const { ctx, store } = context();
    const out = await runToolCalls(
      [call('check_code', {}), call('view_building', {}, 1)],
      new Set(),
      initialToolState(),
      ctx,
    );
    store.close();
    assert.deepEqual(texts(out), ['当前稿还没有代码，先 write_code。', '还没有执行成功的版本，先 check_code。']);
  });

  it('成功 check 更新确定性进度状态；同指标新版本计入未改善检查', async () => {
    const { ctx, store } = context();
    const state = initialToolState();
    await runToolCalls(
      [call('write_code', { code: 'const x = 1;\n' }), call('check_code', {}, 1)],
      new Set(),
      state,
      ctx,
    );
    assert.ok(state.progress.latest !== null);
    assert.equal(state.progress.latest.version, 1);
    assert.equal(state.progress.latest.cells, BUILT.grid.size);
    assert.equal(state.progress.lastProgressTurn, 1);
    assert.equal(state.progress.checksSinceProgress, 0);
    await runToolCalls([call('edit_code', { edits: [{ find: '1', replace: '2' }] }, 0)], new Set(), state, {
      ...ctx,
      turn: 2,
    });
    assert.equal(state.progress.latest.version, 2);
    assert.equal(state.progress.checksSinceProgress, 1);
    store.close();
  });

  it('配了 gates：成功 check 后 lastCheck 带上门槛判定', async () => {
    const { ctx, store } = context({
      check: {
        prechecker: { check: () => Promise.resolve({ kind: 'ok' }) },
        runCode: () => Promise.resolve(okRun),
        registry,
        gates: { forbidApis: ['plinth'] },
        clock: () => 0,
      },
    });
    const state = initialToolState();
    await runToolCalls([call('write_code', { code: 'x' }), call('check_code', {}, 1)], new Set(), state, ctx);
    store.close();
    assert.ok(state.lastCheck !== null);
    assert.ok(state.lastCheck.gates !== undefined);
    assert.equal(state.lastCheck.gates.passed, false);
    assert.match(state.lastCheck.gates.failed[0] ?? '', /^只用构件：plinth /);
  });

  it('同一轮多次看图只渲染最后一次；图片块与累计字节入状态；versions.render 只写一次', async () => {
    const { ctx, store } = context();
    const state: ToolState = initialToolState();
    await runToolCalls([call('write_code', { code: 'x' }), call('check_code', {}, 1)], new Set(), state, ctx);
    const out = await runToolCalls(
      [call('view_building', {}, 0), call('view_building', { views: ['top'] }, 1)],
      new Set(),
      state,
      ctx,
    );
    await runToolCalls([call('view_building', { views: ['south'] }, 0)], new Set(), state, ctx);
    store.close();
    assert.equal(texts(out)[0], VIEW_SUPERSEDED);
    assert.match(texts(out)[1] ?? '', /已渲染第 v1 版 1 张/);
    assert.equal(out.images.filter((p) => p.type === 'image_url').length, 1);
    assert.equal(state.images, 2);
    assert.ok(state.imageBytes > 0);
    assert.equal(state.lastViewVersion, 1);
    const kinds = openRunDir(store.dir)
      .events()
      .map((e) => e.type);
    assert.equal(kinds.filter((k) => k === 'versions.render').length, 1);
  });

  it('提交窗口内只停用 massing；write_code / view_building / probe / plan / 检查仍可用', async () => {
    const { ctx, store } = context();
    const state = { ...initialToolState('const x = 1;\n'), inWindow: true };
    const out = await runToolCalls(
      [
        call('check_code', {}, 0),
        call('view_building', {}, 1),
        call('probe', { points: [[0, 0, 0]] }, 2),
        call('plan', { action: 'read' }, 3),
        call('write_code', { code: 'const x = 2;\n' }, 4),
        call('massing', { brief: '窗口内' }, 5),
        call('read_massing', { id: 'massing#1' }, 6),
      ],
      new Set(),
      state,
      ctx,
    );
    store.close();
    const statuses = openRunDir(store.dir)
      .events()
      .flatMap((event) => (event.type === 'tool.result' ? [[event.body.name, event.body.status]] : []));
    assert.deepEqual(statuses, [
      ['check_code', 'ok'],
      ['view_building', 'ok'],
      ['probe', 'ok'],
      ['plan', 'ok'],
      ['write_code', 'ok'],
      ['massing', 'window-blocked'],
      ['read_massing', 'unknown-id'],
    ]);
    assert.equal(state.draft.version, 2);
    assert.equal(texts(out)[5], '提交窗口内不可用');
    assert.match(texts(out)[1] ?? '', /已渲染第 v1 版 2 张/);
    assert.match(texts(out)[6] ?? '', /没有草模引用 massing#1/);
  });

  it('窗口先于首稿进入：预稿序列全程不被 window-blocked（fc7468 回归）', async () => {
    const { ctx, store } = context();
    const state = { ...initialToolState(), inWindow: true };
    assert.equal(state.draft.version, 0);
    await runToolCalls(
      [
        call('read_design', {}, 0),
        call('plan', { action: 'read' }, 1),
        call('write_design', { content: '# 设计\n- 窗内先建立初稿' }, 2),
        call('write_code', { code: 'const N = 0;\n' }, 3),
      ],
      new Set(),
      state,
      ctx,
    );
    // 窗口内 v0 仍可整份写入，且立即得到 v1；否则后续 edit/check/submit 全被卡死。
    assert.equal(state.draft.version, 1);
    assert.equal(state.draft.code, 'const N = 0;\n');
    const out = await runToolCalls(
      [
        call('check_code', {}, 4),
        call('edit_code', { edits: [{ find: 'const N = 0;', replace: 'const N = 1;' }] }, 5),
        call('submit', { note: '' }, 6),
      ],
      new Set(),
      state,
      ctx,
    );
    store.close();
    assert.equal(state.draft.version, 2);
    assert.equal(state.draft.code, 'const N = 1;\n');
    assert.ok(out.submitted !== null);

    const events = openRunDir(store.dir).events();
    const results = events.flatMap((e) => (e.type === 'tool.result' ? [e.body] : []));
    assert.deepEqual(
      results.map((r) => `${r.name}:${r.status}`),
      [
        'read_design:ok',
        'plan:ok',
        'write_design:ok',
        'write_code:ok',
        'check_code:ok',
        'edit_code:ok',
        'submit:accepted',
      ],
    );
    assert.ok(results.every((r) => r.status !== 'window-blocked'));
    const versions = events.flatMap((e) =>
      e.type === 'code.version' ? [{ version: e.body.version, via: e.body.via }] : [],
    );
    assert.deepEqual(versions, [
      { version: 1, via: 'write_code' },
      { version: 2, via: 'edit_code' },
    ]);
  });

  it('最后检查仍有悬空：submit 照常接受，结果与交付注记附非阻断提示', async () => {
    const { ctx, store } = context({
      check: {
        prechecker: { check: () => Promise.resolve({ kind: 'ok' }) },
        runCode: () => Promise.resolve(floatingRun),
        registry,
        clock: () => 0,
      },
    });
    const state = initialToolState();
    const out = await runToolCalls(
      [call('write_code', { code: 'x' }, 0), call('check_code', {}, 1), call('submit', { note: '自述' }, 2)],
      new Set(),
      state,
      ctx,
    );
    assert.ok(out.submitted !== null);
    assert.match(texts(out)[2] ?? '', /^已提交第 v1 版。\n最后检查尚有悬空 1 格（不阻止提交）。/);
    await deliver(out.submitted, state, ctx);
    store.close();
    const note = readFileSync(join(store.dir, 'delivery', 'note.md'), 'utf8');
    assert.match(note, /^自述\n\n## 最后检查提示（非阻断）\n- 第 v1 版成功检查：尚有悬空 1 格。/);
    const delivery = openRunDir(store.dir)
      .events()
      .find((event) => event.type === 'delivery');
    assert.ok(delivery?.type === 'delivery');
    assert.equal(delivery.body.note, note);
  });

  it('没有代码时 submit 被拒、不写 submit 事件', async () => {
    const { ctx, store } = context();
    const out = await runToolCalls([call('submit', { note: '' })], new Set(), initialToolState(), ctx);
    store.close();
    assert.equal(out.submitted, null);
    assert.match(texts(out)[0] ?? '', /还没有代码/);
    assert.ok(
      !openRunDir(store.dir)
        .events()
        .some((e) => e.type === 'submit'),
    );
  });
});

describe('runToolCalls plan + edit auto-check', () => {
  it('plan update/read 同轮分发，edit_code 成功后自动 check 并更新 lastCheck', async () => {
    const { ctx, store } = context();
    const state = initialToolState('const value = 1;\n');
    const out = await runToolCalls(
      [
        call(
          'plan',
          {
            action: 'update',
            phase: 'roof',
            items: [
              { id: 'must-roof', status: 'doing' },
              { id: 'must-slab', status: 'verified', evidence: 'slab bounds' },
            ],
          },
          0,
        ),
        call('plan', { action: 'read' }, 1),
        call('edit_code', { edits: [{ find: '1', replace: '2' }] }, 2),
      ],
      new Set(),
      state,
      ctx,
    );
    store.close();
    assert.equal(state.plan.phase, 'roof');
    assert.equal(state.plan.items.length, 2);
    assert.match(texts(out)[0] ?? '', /已更新计划/);
    assert.match(texts(out)[1] ?? '', /阶段 roof/);
    assert.match(texts(out)[2] ?? '', /自动检查（edit_code 后）/);
    assert.equal(state.lastCheck?.outcome, 'ok');
    assert.equal(state.lastCheck.version, state.draft.version);
    const checks = openRunDir(store.dir)
      .events()
      .filter((event) => event.type === 'check.result');
    assert.equal(checks.length, 1);
    // plan 只是记录，不改变 submit 条件。
    assert.equal('conflicts' in state.plan, true);
  });
});

describe('runToolCalls check 去重', () => {
  it('edit_code 自动检查后同轮 check_code 复用结果：只执行一次，但每次 check 都写 check.result 事件', async () => {
    let runs = 0;
    const { ctx, store } = context({
      check: {
        prechecker: { check: () => Promise.resolve({ kind: 'ok' }) },
        runCode: () => {
          runs += 1;
          return Promise.resolve(okRun);
        },
        registry,
        clock: () => 0,
      },
    });
    const state = initialToolState('const value = 1;\n');
    const out = await runToolCalls(
      [call('edit_code', { edits: [{ find: '1', replace: '2' }] }, 0), call('check_code', {}, 1)],
      new Set(),
      state,
      ctx,
    );
    store.close();
    assert.equal(runs, 1);
    const events = openRunDir(store.dir).events();
    const checks = events.filter((event) => event.type === 'check.result');
    assert.equal(checks.length, 2);
    assert.deepEqual(checks[0]?.body, checks[1]?.body);
    assert.match(texts(out)[0] ?? '', /自动检查（edit_code 后）：\n第 v2 版：执行成功/);
    assert.equal(texts(out)[1], texts(out)[0]?.split('自动检查（edit_code 后）：\n')[1]);
    assert.notEqual(out.measures, null);
    assert.equal(state.lastCheck?.version, 2);
    assert.equal(events.filter((event) => event.type === 'tool.result' && event.body.status === 'ok').length, 2);
  });

  it('缓存命中仍写 check.result 并恢复 lastCheck / lastOk；submit 随后可接受', async () => {
    let runs = 0;
    const { ctx, store } = context({
      check: {
        prechecker: { check: () => Promise.resolve({ kind: 'ok' }) },
        runCode: () => {
          runs += 1;
          return Promise.resolve(okRun);
        },
        registry,
        clock: () => 0,
      },
    });
    const state = initialToolState('const value = 1;\n');
    await runToolCalls([call('check_code', {}, 0)], new Set(), state, ctx);
    const events1 = openRunDir(store.dir).events();
    const firstCheck = events1.find((event) => event.type === 'check.result');
    assert.ok(firstCheck !== undefined);
    clearCheckState(state);
    const out = await runToolCalls([call('check_code', {}, 0)], new Set(), state, ctx);
    assert.equal(runs, 1);
    const events = openRunDir(store.dir).events();
    const checks = events.filter(
      (event): event is Extract<Event, { readonly type: 'check.result' }> => event.type === 'check.result',
    );
    assert.equal(checks.length, 2);
    assert.deepEqual(checks[0]?.body, checks[1]?.body);
    assert.deepEqual(
      checks.map((event) => event.body.status),
      ['ok', 'ok'],
    );
    const lastCheck = state.lastCheck;
    assert.ok(lastCheck !== null);
    assert.equal(lastCheck.version, 1);
    assert.equal(lastCheck.outcome, 'ok');
    assert.equal(lastCheck.hash, BUILT.hash);
    assert.ok(state.lastOk !== null);
    assert.match(texts(out)[0] ?? '', /第 v1 版：执行成功/);
    const submitted = await runToolCalls([call('submit', { note: '' }, 0)], new Set(), state, ctx);
    assert.ok(submitted.submitted !== null);
    store.close();
  });

  it('同版本跨轮重复 check_code 复用；改草稿 / seed / 草模文档内容 / gates / expectedObjects 变化后重新执行', async () => {
    let runs = 0;
    const makeCheck = (gates?: { forbidApis: string[] }, expectedObjects?: readonly unknown[]) => ({
      prechecker: { check: () => Promise.resolve({ kind: 'ok' }) },
      runCode: () => {
        runs += 1;
        return Promise.resolve(okRun);
      },
      registry,
      clock: () => 0,
      ...(gates === undefined ? {} : { gates }),
      ...(expectedObjects === undefined ? {} : { expectedObjects }),
    });
    const { ctx, store } = context({
      check: makeCheck({ forbidApis: ['plinth'] }) as ToolContext['check'],
    });
    const state = initialToolState('const value = 1;\n');
    await runToolCalls([call('check_code', {}, 0)], new Set(), state, ctx);
    const second = await runToolCalls([call('check_code', {}, 0)], new Set(), state, ctx);
    assert.equal(runs, 1);
    assert.match(texts(second)[0] ?? '', /第 v1 版：执行成功/);
    await runToolCalls(
      [call('edit_code', { edits: [{ find: '1', replace: '2' }] }, 0), call('check_code', {}, 1)],
      new Set(),
      state,
      ctx,
    );
    assert.equal(runs, 2);
    await runToolCalls([call('check_code', {}, 0)], new Set(), state, { ...ctx, seed: 7 });
    assert.equal(runs, 3);
    const gatesChanged = { ...ctx, check: makeCheck({ forbidApis: ['set'] }) as ToolContext['check'] };
    await runToolCalls([call('check_code', {}, 0)], new Set(), state, gatesChanged);
    assert.equal(runs, 4);
    const expectedChanged = {
      ...ctx,
      check: makeCheck({ forbidApis: ['plinth'] }, []) as ToolContext['check'],
    };
    await runToolCalls([call('check_code', {}, 0)], new Set(), state, expectedChanged);
    assert.equal(runs, 5);
    state.massingDocuments = [{ id: 'massing#1', document: { version: 2, parts: [] } }];
    await runToolCalls([call('check_code', {}, 0)], new Set(), state, ctx);
    assert.equal(runs, 6);
    state.massingDocuments = [{ id: 'massing#1', document: { version: 1, parts: [] } }];
    await runToolCalls([call('check_code', {}, 0)], new Set(), state, ctx);
    assert.equal(runs, 7);
    await runToolCalls([call('check_code', {}, 0)], new Set(), state, ctx);
    store.close();
    assert.equal(runs, 7);
  });

  it('缓存命中保留 gates 判定并更新 lastCheck', async () => {
    const { ctx, store } = context({
      check: {
        prechecker: { check: () => Promise.resolve({ kind: 'ok' }) },
        runCode: () => Promise.resolve(okRun),
        registry,
        gates: { forbidApis: ['plinth'] },
        clock: () => 0,
      },
    });
    const state = initialToolState('const value = 1;\n');
    await runToolCalls([call('check_code', {}, 0)], new Set(), state, ctx);
    const firstCheck = state.lastCheck;
    assert.ok(firstCheck !== null);
    assert.equal(firstCheck.gates?.passed, false);
    clearCheckState(state);
    await runToolCalls([call('check_code', {}, 0)], new Set(), state, ctx);
    store.close();
    const lastCheck = state.lastCheck;
    assert.ok(lastCheck !== null);
    const gates = lastCheck.gates;
    assert.ok(gates !== undefined);
    assert.equal(gates.passed, false);
    assert.match(gates.failed[0] ?? '', /^只用构件：plinth /);
  });

  it('同稿检查缓存按墙面、配对约束隔离，反复检查不能绕过失配门禁，修正方向后才能提交', async () => {
    const { ctx, store } = context();
    const state = initialToolState('x');
    let runs = 0;
    const run = (turn: number, requireWallSupport: boolean, requireRetention: boolean, ...calls: ToolCall[]) =>
      runToolCalls(calls, new Set(), state, {
        ...ctx,
        turn,
        requireStableSupport: true,
        check: {
          ...ctx.check,
          inspectAssembly: true,
          requireWallSupport,
          requireRetention,
          runCode: (input) => {
            runs++;
            const host = createWorld(registry.table);
            const w = host.world;
            w.set(0, 0, 0, 'stone');
            w.set(0, 0, 1, 'stone');
            const facing = input.code === 'x' ? 'north' : 'south';
            w.set(0, 1, 0, 'red_bed[facing=' + facing + ',part=foot]');
            w.set(0, 1, 1, 'red_bed[facing=' + facing + ',part=head]');
            const { grid } = host.compose();
            const hash = hashGrid(grid);
            return Promise.resolve({
              ...okRun,
              grid,
              hash,
              archive: writeArchive(grid, API_VERSION),
              report: { ...okRun.report, hash, calls: grid.calls().length },
            });
          },
        },
      });
    const check = call('check_code', {}, 0);
    const save = call('submit', { note: '' }, 1);
    await run(1, false, false, check);
    await run(2, true, false, check);
    assert.equal(runs, 2);
    assert.equal(state.lastCheckResult?.unstableSupport, undefined);
    assert.match(state.lastCheckResult?.placementWarning ?? '', /两半无法配对/u);
    const strict = await run(3, true, true, check);
    assert.equal(runs, 3);
    assert.match(texts(strict)[0] ?? '', /facing=south/u);
    clearCheckState(state);
    const rejected = await run(4, true, true, check, save);
    assert.equal(runs, 3);
    assert.equal(rejected.submitted, null);
    assert.match(texts(rejected)[1] ?? '', /失配.*facing=south/su);
    const edit = call('edit_code', { edits: [{ find: 'x', replace: 'xy' }] }, 2);
    const corrected = await run(5, true, true, edit, save);
    assert.equal(runs, 4);
    assert.equal(state.lastCheckResult?.unstableSupport, undefined);
    assert.ok(corrected.submitted);
    store.close();
  });

  it('接缝复查隔离旧版缓存，首个看图请求提示一次，保留有意留空和收尾看图', async () => {
    const { ctx, store } = context();
    const host = createWorld(registry.table);
    for (let x = 0; x < 3; x++) {
      host.world.set(x, 2, 0, 'oak_slab[type=bottom]');
      host.world.set(x, 3, 0, 'oak_slab[type=top]');
    }
    const { grid } = host.compose();
    const hash = hashGrid(grid);
    let runs = 0;
    const run = (state: ToolState, turn: number, inspectSeams: boolean, ...calls: ToolCall[]) =>
      runToolCalls(calls, new Set(), state, {
        ...ctx,
        turn,
        check: {
          ...ctx.check,
          inspectAssembly: true,
          inspectSeams,
          runCode: () => {
            runs++;
            return Promise.resolve({
              ...okRun,
              grid,
              hash,
              archive: writeArchive(grid, API_VERSION),
              report: { ...okRun.report, hash, calls: grid.calls().length },
            });
          },
        },
      });
    const state = initialToolState('x');
    const check = call('check_code', {}, 0);
    const view = call('view_building', {}, 1);
    await run(state, 1, false, check);
    assert.doesNotMatch(state.lastCheckResult?.text ?? '', /半砖接缝/u);
    await run(state, 2, true, check);
    assert.match(state.lastCheckResult?.seamWarning ?? '', /半砖接缝/u);
    clearCheckState(state);
    const first = await run(state, 3, true, check, view);
    assert.equal(runs, 2);
    assert.equal(first.summaries[1]?.status, 'rejected');
    assert.match(texts(first)[1] ?? '', /半砖接缝/u);
    assert.equal((await run(state, 4, true, view)).summaries[0]?.status, 'ok');
    const closing = initialToolState('x');
    closing.mayDefer = true;
    assert.equal((await run(closing, 5, true, check, view)).summaries[1]?.status, 'ok');
    store.close();
  });

  it('测量/门槛异常结果不进入缓存：重复 check_code 会重新执行，且 submit 拒绝', async () => {
    let runs = 0;
    let prechecks = 0;
    const { ctx, store } = context({
      check: {
        prechecker: {
          check: () => {
            prechecks += 1;
            return Promise.resolve({ kind: 'ok' });
          },
        },
        runCode: () => {
          runs += 1;
          return Promise.resolve(okRun);
        },
        registry,
        gates: { symmetry: null } as unknown as NonNullable<ToolContext['check']['gates']>,
        clock: () => 0,
      },
    });
    const state = initialToolState('const value = 1;\n');
    const first = await runToolCalls([call('check_code', {}, 0)], new Set(), state, ctx);
    const second = await runToolCalls([call('check_code', {}, 0)], new Set(), state, ctx);
    assert.equal(prechecks, 2);
    assert.equal(runs, 2);
    assert.match(texts(first)[0] ?? '', /执行成功，但门槛判定不可用/);
    assert.match(texts(second)[0] ?? '', /执行成功，但门槛判定不可用/);
    assert.equal(state.lastCheck?.outcome, 'gates-error');
    assert.equal(state.lastCheckResult, null);
    const events = openRunDir(store.dir).events();
    const checks = events.filter(
      (event): event is Extract<Event, { readonly type: 'check.result' }> => event.type === 'check.result',
    );
    assert.equal(checks.length, 2);
    assert.deepEqual(
      checks.map((event) => event.body.status),
      ['gates-error', 'gates-error'],
    );
    const rejected = await runToolCalls([call('submit', { note: '' }, 0)], new Set(), state, ctx);
    assert.equal(rejected.submitted, null);
    assert.match(texts(rejected)[0] ?? '', /门槛不可用/);
    store.close();
  });

  it('measurement-error 写 check.result 带真实非 ok status，run 仍为 ok 且 submit 拒绝', async () => {
    let tableReads = 0;
    const flaky = new Proxy(registry, {
      get(target, prop, receiver) {
        if (prop === 'table') {
          tableReads += 1;
          if (tableReads > 1) throw new Error('测量读取方块表失败');
        }
        if (prop === 'ids') return () => target.ids();
        return Reflect.get(target, prop, receiver) as unknown;
      },
    });
    const { ctx, store } = context({
      check: {
        prechecker: { check: () => Promise.resolve({ kind: 'ok' }) },
        runCode: () => Promise.resolve(okRun),
        registry: flaky,
        clock: () => 0,
      },
    });
    const state = initialToolState('const value = 1;\n');
    const out = await runToolCalls([call('check_code', {}, 0)], new Set(), state, ctx);
    const checks = openRunDir(store.dir)
      .events()
      .filter((event): event is Extract<Event, { readonly type: 'check.result' }> => event.type === 'check.result');
    assert.equal(checks.length, 1);
    const check = checks[0];
    assert.ok(check !== undefined);
    assert.equal(check.body.status, 'measurement-error');
    assert.equal(check.body.run?.kind, 'ok');
    assert.equal(state.lastCheck?.outcome, 'measurement-error');
    assert.match(texts(out)[0] ?? '', /测量\/分析不可用/);
    const rejected = await runToolCalls([call('submit', { note: '' }, 0)], new Set(), state, ctx);
    assert.equal(rejected.submitted, null);
    assert.match(texts(rejected)[0] ?? '', /测量不可用/);
    store.close();
  });
});

describe('runToolCalls 宿主缺陷', () => {
  it('沙箱内部错误 → stop internal-error，同轮其后调用不执行但补齐配对结果', async () => {
    const { ctx, store } = context({
      check: {
        prechecker: { check: () => Promise.resolve({ kind: 'ok' }) },
        runCode: () => Promise.reject(new SandboxError('protocol-error', '帧坏了')),
        registry,
        clock: () => 0,
      },
    });
    const out = await runToolCalls(
      [call('write_code', { code: 'x' }, 0), call('check_code', {}, 1), call('read_code', {}, 2)],
      new Set(),
      initialToolState(),
      ctx,
    );
    assert.equal(out.stop, 'internal-error');
    assert.equal(out.toolMessages.length, 3);
    assert.match(out.toolMessages[2]?.content ?? '', /本轮已停止（internal-error），未执行/);
    const results = openRunDir(store.dir)
      .events()
      .filter((event) => event.type === 'tool.result');
    assert.deepEqual(
      results.map((event) => event.body.status),
      ['ok', 'internal-error', 'stopped'],
    );
    assert.deepEqual(
      out.toolMessages.map((m) => m.tool_call_id),
      ['call_0', 'call_1', 'call_2'],
    );
    store.close();
  });

  it('工具宿主抛非 Abort 异常：当前调用写 error 结果、后续补 stopped 配对，再原样抛出交 runner internal-error', async () => {
    const { ctx, store } = context({
      check: {
        prechecker: {
          check: () => {
            throw new Error('预检宿主异常');
          },
        },
        runCode: () => Promise.resolve(okRun),
        registry,
        clock: () => 0,
      },
    });
    const state = initialToolState();
    await assert.rejects(
      runToolCalls(
        [call('write_code', { code: 'x' }, 0), call('check_code', {}, 1), call('read_code', {}, 2)],
        new Set(),
        state,
        ctx,
      ),
      /预检宿主异常/,
    );
    const events = openRunDir(store.dir).events();
    assert.equal(events.filter((e) => e.type === 'tool.call').length, 3);
    const results = events.filter((event) => event.type === 'tool.result');
    assert.deepEqual(
      results.map((event) => event.body.status),
      ['ok', 'internal-error', 'stopped'],
    );
    const resultText = (index: number): string => {
      const event = results[index];
      assert.ok(event !== undefined);
      return new TextDecoder().decode(openRunDir(store.dir).blob(event.body.text.sha256));
    };
    assert.match(resultText(1), /工具执行异常（internal-error）：预检宿主异常/);
    assert.match(resultText(2), /本轮已停止（internal-error），未执行/);
    assert.deepEqual(
      results.map((event) => event.body.callId),
      events.filter((e) => e.type === 'tool.call').map((e) => e.body.callId),
    );
    store.close();
  });

  it('没有 bwrap → stop sandbox-unsupported', async () => {
    const { ctx, store } = context({
      check: {
        prechecker: { check: () => Promise.resolve({ kind: 'ok' }) },
        runCode: () => Promise.resolve({ kind: 'unsupported', reason: '没有 bwrap' }),
        registry,
        clock: () => 0,
      },
    });
    const state = initialToolState();
    const out = await runToolCalls(
      [call('write_code', { code: 'x' }), call('check_code', {}, 1)],
      new Set(),
      state,
      ctx,
    );
    store.close();
    assert.equal(out.stop, 'sandbox-unsupported');
    assert.equal(state.lastCheck, null);
  });

  it('渲染页面出错 → stop internal-error', async () => {
    const { ctx, store } = context({
      render: () => Promise.resolve({ kind: 'page-error', detail: 'boom', wallMs: 1 }),
    });
    const state = initialToolState();
    await runToolCalls([call('write_code', { code: 'x' }), call('check_code', {}, 1)], new Set(), state, ctx);
    const out = await runToolCalls([call('view_building', {})], new Set(), state, ctx);
    store.close();
    assert.equal(out.stop, 'internal-error');
  });
});

describe('write_design / read_design（AGENT-SPEC §4.5）', () => {
  it('write_design 写入与整体替换，返回字符数', async () => {
    const { ctx, store } = context();
    const state = initialToolState();
    const first = await runToolCalls([call('write_design', { content: '目标' }, 0)], new Set(), state, ctx);
    assert.deepEqual(texts(first), ['已写入设计文档，2 字符。']);
    assert.equal(state.design, '目标');
    const second = await runToolCalls([call('write_design', { content: '替换后的文档' }, 0)], new Set(), state, ctx);
    assert.deepEqual(texts(second), ['已写入设计文档，6 字符。']);
    assert.equal(state.design, '替换后的文档');
    // 空内容不合 schema，不执行
    const bad = await runToolCalls([call('write_design', { content: '' }, 0)], new Set(), state, ctx);
    assert.match(texts(bad)[0] ?? '', /^参数不合法/);
    assert.equal(state.design, '替换后的文档');
    store.close();
  });

  it('read_design：空给提示；有则原样返回', async () => {
    const { ctx, store } = context();
    const state = initialToolState();
    const empty = await runToolCalls([call('read_design', {}, 0)], new Set(), state, ctx);
    assert.deepEqual(texts(empty), ['还没有设计文档；先 write_design。']);
    await runToolCalls([call('write_design', { content: '# 设计\n- 任务目标' }, 0)], new Set(), state, ctx);
    const read = await runToolCalls([call('read_design', {}, 0)], new Set(), state, ctx);
    assert.deepEqual(texts(read), ['# 设计\n- 任务目标']);
    store.close();
  });

  it('requireDesign：没写文档时 submit 被拒；write_design 后再 submit 通过', async () => {
    const { ctx, store } = context({ requireDesign: true });
    const state = initialToolState();
    await runToolCalls([call('write_code', { code: 'x' }, 0), call('check_code', {}, 1)], new Set(), state, ctx);
    const rejected = await runToolCalls([call('submit', { note: 'n' }, 0)], new Set(), state, ctx);
    assert.equal(rejected.submitted, null);
    assert.deepEqual(texts(rejected), ['还没有设计文档，先 write_design 再 submit。']);
    await runToolCalls([call('write_design', { content: '设计' }, 0)], new Set(), state, ctx);
    const accepted = await runToolCalls([call('submit', { note: 'n' }, 0)], new Set(), state, ctx);
    assert.ok(accepted.submitted !== null);
    assert.equal(texts(accepted)[0], '已提交第 v1 版。');
    store.close();
  });
});

describe('deliver', () => {
  it('交付图失败不阻止交付，写 renderMissing', async () => {
    const { ctx, store } = context({ render: () => Promise.resolve({ kind: 'timeout', detail: 'slow', wallMs: 9 }) });
    const state = initialToolState();
    const out = await runToolCalls(
      [call('write_code', { code: 'x' }), call('check_code', {}, 1), call('submit', { note: '好' }, 2)],
      new Set(),
      state,
      ctx,
    );
    assert.ok(out.submitted !== null);
    const result = await deliver(out.submitted, state, ctx);
    store.close();
    assert.deepEqual(result, { codeVersion: 1, hash: BUILT.hash });
    const delivery = openRunDir(store.dir)
      .events()
      .find((e) => e.type === 'delivery');
    assert.ok(delivery?.type === 'delivery');
    assert.equal(delivery.body.renderMissing, '交付渲染失败：timeout');
    assert.deepEqual(delivery.body.renders, []);
    const json = JSON.parse(readFileSync(join(store.dir, 'delivery', 'delivery.json'), 'utf8')) as { hash: string };
    assert.equal(json.hash, BUILT.hash);
  });

  it('渲染完成后、最终提交前墙钟到点：拒绝交付且不写 delivery 文件/事件', async () => {
    let now = 0;
    const { ctx, store } = context({
      remainingWallMs: () => 100 - now,
      deliveryNote: () => {
        now = 100;
        return '# 证据注记\n';
      },
    });
    const state = initialToolState();
    const out = await runToolCalls(
      [call('write_code', { code: 'x' }, 0), call('check_code', {}, 1), call('submit', { note: 'n' }, 2)],
      new Set(),
      state,
      ctx,
    );
    assert.ok(out.submitted !== null);
    await assert.rejects(deliver(out.submitted, state, ctx), /中止|取消|上限/);
    const events = openRunDir(store.dir).events();
    assert.equal(
      events.some((event) => event.type === 'delivery' || event.type === 'render.result'),
      false,
    );
    assert.equal(existsSync(join(store.dir, 'delivery')), false);
    store.close();
  });

  it('交付带设计文档与 note：写 delivery/design.md、note.md，delivery.json 与事件带字段', async () => {
    const { ctx, store } = context();
    const state = initialToolState();
    const out = await runToolCalls(
      [
        call('write_design', { content: '# 设计文档' }, 0),
        call('write_code', { code: 'x' }, 1),
        call('check_code', {}, 2),
        call('submit', { note: '交付说明' }, 3),
      ],
      new Set(),
      state,
      ctx,
    );
    assert.ok(out.submitted !== null);
    await deliver(out.submitted, state, ctx);
    store.close();
    assert.equal(readFileSync(join(store.dir, 'delivery', 'design.md'), 'utf8'), '# 设计文档');
    assert.equal(readFileSync(join(store.dir, 'delivery', 'note.md'), 'utf8'), '交付说明');
    const delivery = openRunDir(store.dir)
      .events()
      .find((e) => e.type === 'delivery');
    assert.ok(delivery?.type === 'delivery');
    assert.ok(delivery.body.design !== undefined);
    assert.equal(delivery.body.note, '交付说明');
    const json = JSON.parse(readFileSync(join(store.dir, 'delivery', 'delivery.json'), 'utf8')) as {
      design?: unknown;
      note?: string;
    };
    assert.ok(json.design !== undefined);
    assert.equal(json.note, '交付说明');
  });

  it('宿主提供 conformance 注记时覆盖自述，自述另存 designer-note.md，不进入 note', async () => {
    const { ctx, store } = context({
      deliveryNote: () => '# 证据注记\n- blockingCount=1\n- acceptEligible=false\n',
    });
    const state = initialToolState();
    const out = await runToolCalls(
      [
        call('write_code', { code: 'x' }, 0),
        call('check_code', {}, 1),
        call('submit', { note: 'check_code 一致性 5/5 PASS，blocking 0' }, 2),
      ],
      new Set(),
      state,
      ctx,
    );
    assert.ok(out.submitted !== null);
    await deliver(out.submitted, state, ctx);
    store.close();
    assert.equal(
      readFileSync(join(store.dir, 'delivery', 'note.md'), 'utf8'),
      '# 证据注记\n- blockingCount=1\n- acceptEligible=false\n',
    );
    assert.equal(
      readFileSync(join(store.dir, 'delivery', 'designer-note.md'), 'utf8'),
      'check_code 一致性 5/5 PASS，blocking 0',
    );
    const json = JSON.parse(readFileSync(join(store.dir, 'delivery', 'delivery.json'), 'utf8')) as {
      note?: string;
      selfNote?: string;
      noteSource?: string;
    };
    assert.match(json.note ?? '', /blockingCount=1/);
    assert.doesNotMatch(json.note ?? '', /5\/5 PASS|blocking 0/);
    assert.equal(json.selfNote, undefined);
    assert.equal(json.noteSource, 'conformance-evidence');
    const delivery = openRunDir(store.dir)
      .events()
      .find((e) => e.type === 'delivery');
    assert.ok(delivery?.type === 'delivery');
    assert.equal(delivery.body.noteSource, 'conformance-evidence');
    assert.doesNotMatch(delivery.body.note ?? '', /5\/5 PASS|blocking 0/);
  });

  it('生成的证据注记超过 2000 字符仍能写入 delivery 事件', async () => {
    const longNote = `${'x'.repeat(5000)}\n`;
    const { ctx, store } = context({ deliveryNote: () => longNote });
    const state = initialToolState();
    const out = await runToolCalls(
      [call('write_code', { code: 'x' }, 0), call('check_code', {}, 1), call('submit', { note: '自述' }, 2)],
      new Set(),
      state,
      ctx,
    );
    assert.ok(out.submitted !== null);
    await deliver(out.submitted, state, ctx);
    store.close();
    assert.equal(readFileSync(join(store.dir, 'delivery', 'note.md'), 'utf8').length, 5001);
    const delivery = openRunDir(store.dir)
      .events()
      .find((e) => e.type === 'delivery');
    assert.ok(delivery?.type === 'delivery');
    assert.equal(delivery.body.note, longNote);
  });

  it('生成器返回 null 时写不可用说明，绝不回退到自述', async () => {
    const { ctx, store } = context({ deliveryNote: () => null });
    const state = initialToolState();
    const out = await runToolCalls(
      [
        call('write_code', { code: 'x' }, 0),
        call('check_code', {}, 1),
        call('submit', { note: 'check_code 一致性 5/5 PASS，blocking 0' }, 2),
      ],
      new Set(),
      state,
      ctx,
    );
    assert.ok(out.submitted !== null);
    await deliver(out.submitted, state, ctx);
    store.close();
    const note = readFileSync(join(store.dir, 'delivery', 'note.md'), 'utf8');
    assert.match(note, /证据不可用/);
    assert.doesNotMatch(note, /5\/5 PASS|blocking 0/);
    assert.equal(
      readFileSync(join(store.dir, 'delivery', 'designer-note.md'), 'utf8'),
      'check_code 一致性 5/5 PASS，blocking 0',
    );
    const json = JSON.parse(readFileSync(join(store.dir, 'delivery', 'delivery.json'), 'utf8')) as {
      note?: string;
      noteSource?: string;
    };
    assert.doesNotMatch(json.note ?? '', /5\/5 PASS|blocking 0/);
    assert.equal(json.noteSource, undefined);
  });

  it('没有设计文档与 note 时不写这两个文件与字段', async () => {
    const { ctx, store } = context();
    const state = initialToolState();
    const out = await runToolCalls(
      [call('write_code', { code: 'x' }, 0), call('check_code', {}, 1), call('submit', { note: '' }, 2)],
      new Set(),
      state,
      ctx,
    );
    assert.ok(out.submitted !== null);
    await deliver(out.submitted, state, ctx);
    store.close();
    assert.ok(!existsSync(join(store.dir, 'delivery', 'design.md')));
    assert.ok(!existsSync(join(store.dir, 'delivery', 'note.md')));
    const delivery = openRunDir(store.dir)
      .events()
      .find((e) => e.type === 'delivery');
    assert.ok(delivery?.type === 'delivery');
    assert.equal(delivery.body.design, undefined);
    assert.equal(delivery.body.note, undefined);
  });

  it('交付前取消/墙钟已到不渲染也不写 delivery 事件', async () => {
    const { ctx, store } = context();
    const state = initialToolState();
    const out = await runToolCalls(
      [call('write_code', { code: 'x' }, 0), call('check_code', {}, 1), call('submit', { note: 'n' }, 2)],
      new Set(),
      state,
      ctx,
    );
    assert.ok(out.submitted !== null);

    await assert.rejects(deliver(out.submitted, state, { ...ctx, remainingWallMs: () => 0 }), /中止|取消|上限/);
    assert.equal(
      openRunDir(store.dir)
        .events()
        .some((e) => e.type === 'delivery'),
      false,
    );

    const controller = new AbortController();
    let renderSignal: AbortSignal | undefined;
    let resolveRender: ((result: RenderResult) => void) | undefined;
    const pendingRender = (
      _a: Uint8Array,
      _req: unknown,
      options?: { readonly signal?: AbortSignal },
    ): Promise<RenderResult> => {
      renderSignal = options?.signal;
      return new Promise<RenderResult>((resolve) => {
        resolveRender = resolve;
      });
    };
    const work = deliver(out.submitted, state, { ...ctx, signal: controller.signal, render: pendingRender });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(renderSignal, controller.signal);
    controller.abort();
    await assert.rejects(work, /中止|取消/);
    assert.equal(
      openRunDir(store.dir)
        .events()
        .some((e) => e.type === 'delivery'),
      false,
    );
    resolveRender?.(renderOk(['iso-se']));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(
      openRunDir(store.dir)
        .events()
        .some((e) => e.type === 'delivery'),
      false,
    );
    store.close();
  });
});

describe('runToolCalls 取消、非法调用与配对', () => {
  it('已中止时整轮不执行，但按原顺序补齐 tool.call/result 与 tool 消息', async () => {
    const controller = new AbortController();
    controller.abort();
    const { ctx, store } = context({ signal: controller.signal });
    const state = initialToolState('const x = 1;\n');
    const out = await runToolCalls(
      [
        call('write_code', { code: 'const x = 2;\n' }, 0),
        call('read_code', {}, 1),
        call('plan', { action: 'read' }, 2),
      ],
      new Set(),
      state,
      ctx,
    );
    assert.equal(out.stop, 'cancelled');
    assert.deepEqual(
      out.toolMessages.map((m) => m.tool_call_id),
      ['call_0', 'call_1', 'call_2'],
    );
    assert.equal(out.toolMessages[0]?.content, '本轮已取消（cancelled），未执行。');
    assert.match(out.toolMessages[1]?.content ?? '', /本轮已停止（cancelled），未执行/);
    assert.equal(state.draft.code, 'const x = 1;\n');
    const events = openRunDir(store.dir).events();
    assert.equal(events.filter((e) => e.type === 'tool.call').length, 3);
    assert.deepEqual(
      events.filter((e) => e.type === 'tool.result').map((e) => e.body.status),
      ['cancelled', 'stopped', 'stopped'],
    );
    assert.equal(
      events.some((e) => e.type === 'code.version'),
      false,
    );
    store.close();
  });

  it('check 长调用收到 signal，途中取消不写 check.result/不更新状态，后续调用 stopped', async () => {
    let observed: AbortSignal | undefined;
    let started!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const controller = new AbortController();
    const { ctx, store } = context({
      signal: controller.signal,
      check: {
        prechecker: { check: () => Promise.resolve({ kind: 'ok' }) },
        runCode: (_input, options) => {
          observed = options?.signal;
          started();
          return new Promise<RunResult>((_resolve, reject) => {
            options?.signal?.addEventListener(
              'abort',
              () => {
                reject(new DOMException('aborted', 'AbortError'));
              },
              { once: true },
            );
          });
        },
        registry,
        clock: () => 0,
      },
    });
    const state = initialToolState('const x = 1;\n');
    const work = runToolCalls(
      [call('write_code', { code: 'const x = 2;\n' }, 0), call('check_code', {}, 1), call('read_code', {}, 2)],
      new Set(),
      state,
      ctx,
    );
    await startedPromise;
    assert.equal(observed, controller.signal);
    controller.abort();
    const out = await work;
    assert.equal(out.stop, 'cancelled');
    assert.equal(state.lastCheck, null);
    assert.equal(state.lastOk, null);
    const events = openRunDir(store.dir).events();
    assert.equal(
      events.some((e) => e.type === 'check.result'),
      false,
    );
    assert.deepEqual(
      events.filter((e) => e.type === 'tool.result').map((e) => e.body.status),
      ['ok', 'cancelled', 'stopped'],
    );
    assert.deepEqual(
      out.toolMessages.map((m) => m.tool_call_id),
      ['call_0', 'call_1', 'call_2'],
    );
    store.close();
  });

  it('edit_code 自动 check 期间取消：代码版本如实保留，文案说明编辑已生效，不写 check.result/lastCheck', async () => {
    let started!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const controller = new AbortController();
    let observed: AbortSignal | undefined;
    const { ctx, store } = context({
      signal: controller.signal,
      check: {
        prechecker: { check: () => Promise.resolve({ kind: 'ok' }) },
        runCode: (_input, options) => {
          observed = options?.signal;
          started();
          return new Promise<RunResult>((_resolve, reject) => {
            options?.signal?.addEventListener(
              'abort',
              () => {
                reject(new DOMException('aborted', 'AbortError'));
              },
              { once: true },
            );
          });
        },
        registry,
        clock: () => 0,
      },
    });
    const state = initialToolState('const value = 1;\n');
    const work = runToolCalls(
      [call('edit_code', { edits: [{ find: '1', replace: '2' }] }, 0), call('read_code', {}, 1)],
      new Set(),
      state,
      ctx,
    );
    await startedPromise;
    assert.equal(observed, controller.signal);
    controller.abort();
    const out = await work;
    assert.equal(out.stop, 'cancelled');
    assert.equal(state.draft.version, 2);
    assert.equal(state.draft.code, 'const value = 2;\n');
    assert.equal(state.lastCheck, null);
    assert.equal(state.lastOk, null);
    const events = openRunDir(store.dir).events();
    assert.equal(
      events.some((event) => event.type === 'check.result'),
      false,
    );
    assert.deepEqual(
      events.filter((event) => event.type === 'code.version').map((event) => [event.body.version, event.body.via]),
      [[2, 'edit_code']],
    );
    const results = events.filter((event) => event.type === 'tool.result');
    assert.deepEqual(
      results.map((event) => event.body.status),
      ['cancelled', 'stopped'],
    );
    const editResult = results[0];
    assert.ok(editResult !== undefined);
    const editText = new TextDecoder().decode(openRunDir(store.dir).blob(editResult.body.text.sha256));
    assert.match(editText, /已改为第 v2 版/);
    assert.match(editText, /编辑已生效（第 v2 版已记录），自动检查（edit_code 后）因取消未完成/);
    assert.doesNotMatch(editText, /结果未计入/);
    assert.equal(out.toolMessages[0]?.content, editText);
    assert.match(out.toolMessages[1]?.content ?? '', /本轮已停止（cancelled），未执行/);
    store.close();
  });

  it('view_building 收到 signal；render 忽略 signal 时取消后也不写图/事件/状态', async () => {
    const base = context();
    const state = initialToolState('const x = 1;\n');
    await runToolCalls([call('check_code', {}, 0)], new Set(), state, base.ctx);
    const controller = new AbortController();
    let renderSignal: AbortSignal | undefined;
    let renderStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      renderStarted = resolve;
    });
    let resolveLate: ((result: RenderResult) => void) | undefined;
    const render = (_archive: Uint8Array, _request: unknown, options?: { readonly signal?: AbortSignal }) => {
      renderSignal = options?.signal;
      renderStarted();
      return new Promise<RenderResult>((resolve) => {
        resolveLate = resolve;
      });
    };
    const ctx: ToolContext = { ...base.ctx, signal: controller.signal, render };
    const work = runToolCalls(
      [call('view_building', { views: ['iso-se'] }, 0), call('read_code', {}, 1)],
      new Set(),
      state,
      ctx,
    );
    await startedPromise;
    assert.equal(renderSignal, controller.signal);
    controller.abort();
    const out = await work;
    assert.equal(out.stop, 'cancelled');
    assert.equal(out.images.length, 0);
    assert.equal(state.lastViewVersion, null);
    assert.equal(state.images, 0);
    assert.equal(state.imageBytes, 0);
    const eventsBefore = openRunDir(base.store.dir).events();
    assert.equal(
      eventsBefore.some((e) => e.type === 'render.result' || e.type === 'versions.render'),
      false,
    );
    assert.deepEqual(
      eventsBefore.filter((e) => e.type === 'tool.result').map((e) => e.body.status),
      ['ok', 'cancelled', 'stopped'],
    );
    resolveLate?.(renderOk(['iso-se']));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(
      openRunDir(base.store.dir)
        .events()
        .some((e) => e.type === 'render.result' || e.type === 'versions.render'),
      false,
    );
    base.store.close();
  });

  it('tool_call id/name 缺失、重复、非法：不执行、不抛 internal-error，事件与消息配对合法', async () => {
    const { ctx, store } = context();
    const state = initialToolState('const x = 1;\n');
    const missingId = {
      type: 'function',
      function: { name: 'write_code', arguments: JSON.stringify({ code: 'const x = 9;\n' }) },
    } as unknown as ToolCall;
    const dupA: ToolCall = {
      id: 'dup',
      type: 'function',
      function: { name: 'read_code', arguments: '{}' },
    };
    const dupB: ToolCall = {
      id: 'dup',
      type: 'function',
      function: { name: 'write_code', arguments: JSON.stringify({ code: 'const x = 8;\n' }) },
    };
    const badName: ToolCall = {
      id: 'bad',
      type: 'function',
      function: { name: 'Bad-Name', arguments: '{}' },
    };
    const out = await runToolCalls([missingId, dupA, dupB, badName], new Set(), state, ctx);
    store.close();
    assert.equal(out.stop, null);
    assert.equal(out.toolMessages.length, 4);
    assert.equal(new Set(out.toolMessages.map((m) => m.tool_call_id)).size, 4);
    assert.match(out.toolMessages[0]?.content ?? '', /工具调用格式非法.*id 缺失或为空/);
    assert.match(out.toolMessages[2]?.content ?? '', /id 重复/);
    assert.match(out.toolMessages[3]?.content ?? '', /name 不合法/);
    assert.equal(state.draft.code, 'const x = 1;\n');
    const events = openRunDir(store.dir).events();
    assert.equal(events.filter((e) => e.type === 'tool.call').length, 4);
    assert.deepEqual(
      events.filter((e) => e.type === 'tool.result').map((e) => e.body.status),
      ['invalid-tool-call', 'ok', 'invalid-tool-call', 'invalid-tool-call'],
    );
  });
});

it('studio 双视角必须在前轮返回，局部和单视角无效，改稿后动线和看图都要重验', async () => {
  const { ctx, store } = context({
    render: (_a, req) => {
      const result = renderOk(req.views);
      const focus = req.focus;
      if (result.kind === 'ok' && focus !== undefined)
        return Promise.resolve({ ...result, images: result.images.map((im) => ({ ...im, focus })) });
      return Promise.resolve(result);
    },
  });
  const state = initialToolState();
  const turn = (turn: number, ...calls: ToolCall[]) =>
    runToolCalls(calls, new Set(), state, { ...ctx, turn, studio: true, requireRoute: true });
  const save = call('submit', { note: '验收' }, 4);
  const view = call('view_building', {}, 3);
  const route = call(
    'probe',
    {
      route: [
        [-3, 1, -2],
        [-3, 1, -1],
      ],
    },
    2,
  );
  const check = call('check_code', {}, 1);
  await turn(
    1,
    call('write_code', { code: 'x' }),
    check,
    route,
    call('view_building', { focus: { min: [0, 0, 0], max: [2, 2, 2] } }, 3),
  );
  assert.equal(state.route?.version, 1);
  assert.equal(state.panorama, undefined);
  assert.equal((await turn(2, call('view_building', { views: ['top'] }), save)).submitted, null);
  assert.equal((await turn(3, view, save)).submitted, null);
  assert.ok((await turn(4, save)).submitted);
  assert.match(state.note, /动线逐段核对/);
  await turn(5, call('write_code', { code: 'xy' }), check);
  assert.equal(state.route.version, 1, '自动复测不能代替模型显式确认');
  assert.equal(state.routeHint?.version, 2);
  assert.match(state.routeHint.text, /自动复测.*仍可步行/u);
  assert.equal((await turn(6, save)).submitted, null);
  await turn(7, view);
  assert.equal((await turn(8, save)).submitted, null);
  assert.ok((await turn(9, route, save)).submitted);
  const branch = call(
    'probe',
    {
      route: [
        [-3, 1, -2],
        [-3, 50, -1],
      ],
    },
    2,
  );
  await turn(10, branch);
  assert.equal(state.route, undefined);
  assert.equal(state.itineraryVersion, 2);
  await turn(11, call('write_code', { code: 'xyz' }), check);
  assert.equal(state.itineraryVersion, 3);
  await turn(12, branch);
  assert.equal(state.failedItineraries, 2, '同一条主线之后的支线失败跨稿保留');
  await turn(13, view);
  assert.equal((await turn(14, save)).submitted, null, '可供参考的主线不等于当前稿复验凭据');
  assert.ok((await turn(15, route, save)).submitted);
  assert.equal(state.failedItineraries, 0);
  store.close();
});

describe('Studio 竞案与逐稿复核', () => {
  const proposals = call('write_design', { content: '【甲形】形一\n【甲用】动一\n【乙形】形二\n【乙用】动二' });
  const design = '【淘汰】乙，误读\n【保留】甲，更易辨认\n【远认】预测一\n【近读】预测二\n【误认】预测三';
  const select = call('write_design', { content: design }, 1);
  const write = call('write_code', { code: 'x' }, 2);
  const check = call('check_code', {}, 3);
  const route = call(
    'probe',
    {
      route: [
        [0, 2, 0],
        [1, 2, 0],
      ],
    },
    4,
  );
  const view = call('view_building', { views: ['iso-se', 'iso-nw', 'interior'] }, 5);
  const review = (decision: string) =>
    call(
      'write_design',
      {
        content:
          '【复核】' +
          decision +
          '\n【远认】iso-se 形一→用途一\n【误认】iso-nw 形二→用途二\n【近读】interior 物一→物二→动作',
      },
      6,
    );
  const keep = review('保留');
  const submit = call('submit', { note: '验收' }, 7);
  const edit = call('edit_code', { edits: [{ find: 'x', replace: 'xy' }] }, 8);

  function fixture(requireStableSupport = false) {
    const { ctx, store } = context();
    const state = initialToolState();
    const run = (turn: number, ...calls: ToolCall[]) =>
      runToolCalls(calls, new Set(), state, {
        ...ctx,
        turn,
        studio: true,
        selection: true,
        requireStableSupport,
        requireRoute: 'built',
      });
    return { run, state, store };
  }

  it('同稿双项命中才能保留，换机位作废，不能用旧意见或第三次返工绕过', async () => {
    const { run, state, store } = fixture();
    state.requireAlignment = true;
    await run(1, proposals);
    await run(2, select);
    await run(3, write, check, route, view);
    assert.equal((await run(4, keep, submit)).submitted, null);
    const valid = { exterior: '命中', interior: '命中', gap: '弱面', priority: '活动' } as const;
    state.alignment = { version: 2, result: valid };
    assert.equal((await run(5, keep)).summaries[0]?.status, 'rejected');
    state.alignment = { version: 1, result: { ...valid, interior: '泛化' } };
    assert.equal((await run(6, keep)).summaries[0]?.status, 'rejected');
    state.alignment = { version: 1, result: valid };
    assert.equal((await run(7, keep)).summaries[0]?.status, 'reviewed');
    const reverse = call(
      'probe',
      {
        route: [
          [1, 2, 0],
          [0, 2, 0],
        ],
      },
      4,
    );
    assert.equal((await run(8, reverse, submit)).submitted, null);
    assert.equal(state.alignment, undefined);
    await run(9, view);
    state.revisions = 2;
    state.mayDefer = true;
    assert.equal((await run(10, keep)).summaries[0]?.status, 'rejected');
    assert.equal((await run(11, review('返工'))).summaries[0]?.status, 'rejected');
    assert.ok((await run(12, review('待核'), submit)).submitted);
    assert.match(state.note, /未通过展示验收/u);
    store.close();
  });

  it('待核必须明确获准、保留实图观察，交付说明标明尚不满足展示要求', async () => {
    const { run, state, store } = fixture();
    await run(1, proposals);
    await run(2, select);
    await run(3, write, check, route, view);
    assert.equal((await run(4, review('待核'))).summaries[0]?.status, 'rejected');
    state.mayDefer = true;
    const result = await run(5, review('待核'), submit);
    assert.equal(result.summaries[0]?.status, 'pending-review');
    assert.ok(result.submitted);
    assert.match(state.note, /视觉承诺待核/u);
    assert.equal(state.design, design);
    store.close();
  });

  it('存在未支承的重力方块时保留判断不能通过最终校验', async () => {
    const { run, state, store } = fixture(true);
    await run(1, proposals);
    await run(2, select);
    await run(3, write, check, route, view);
    assert.ok(state.lastCheckResult);
    state.lastCheckResult = { ...state.lastCheckResult, unstableSupport: '离线夹具' };
    const result = await run(4, keep, submit);
    assert.equal(result.submitted, null);
    assert.match(texts(result).join(' '), /重力方块/u);
    store.close();
  });

  it('同稿已有路线、全景和待核结论时，缺上半的门在 v16 拦截，v15 保留原有提示策略', async () => {
    const host = createWorld(registry.table);
    const w = host.world;
    w.plinth({ footprint: rect(-2, -2, 2, 2), height: 1, material: 'stone_bricks' });
    w.set(-2, 2, -2, 'oak_door[half=lower]');
    const { grid } = host.compose();
    const hash = hashGrid(grid);
    const snapshot = {
      ...okRun,
      grid,
      hash,
      archive: writeArchive(grid, API_VERSION),
      report: { ...okRun.report, hash, calls: grid.calls().length },
    };
    for (const requireRetention of [false, true]) {
      const { ctx, store } = context();
      const state = initialToolState();
      const run = (turn: number, ...calls: ToolCall[]) =>
        runToolCalls(calls, new Set(), state, {
          ...ctx,
          turn,
          studio: true,
          selection: true,
          requireStableSupport: true,
          requireRoute: 'built',
          check: {
            ...ctx.check,
            inspectAssembly: true,
            requireWallSupport: true,
            requireRetention,
            runCode: () => Promise.resolve(snapshot),
          },
        });
      await run(1, proposals);
      await run(2, select);
      await run(3, write, check, route, view);
      state.mayDefer = true;
      const result = await run(4, review('待核'), submit);
      assert.equal(result.summaries[0]?.status, 'pending-review');
      assert.equal(result.submitted === null, requireRetention);
      if (requireRetention) assert.match(texts(result)[1] ?? '', /oak_door.*upper/u);
      store.close();
    }
  });

  it('竞案、决选、写稿必须分轮执行，同轮越级不保存草稿', async () => {
    const { run, state, store } = fixture();
    const first = await run(1, write, proposals, select, edit);
    assert.deepEqual(
      first.summaries.map((s) => s.status),
      ['rejected', 'ok', 'rejected', 'rejected'],
    );
    assert.equal(state.concept?.winner, undefined);
    const second = await run(2, select, write);
    assert.deepEqual(
      second.summaries.map((s) => s.status),
      ['ok', 'rejected'],
    );
    assert.equal(state.draft.version, 0);
    assert.equal(state.design, design);
    assert.equal(state.predictions, JSON.stringify(['【远认】预测一', '【近读】预测二', '【误认】预测三']));
    await run(3, write);
    assert.equal(state.draft.version, 1);
    store.close();
  });

  it('回图前不可判定，返工后不可口头改判，改稿后须重新拍摄并保留才可提交', async () => {
    const { run, state, store } = fixture();
    await run(1, proposals);
    await run(2, select);
    const draft = await run(3, write, check, route, view, keep, submit);
    assert.ok(state.route?.walk, texts(draft).join('\n'));
    assert.deepEqual(
      draft.summaries.slice(-2).map((s) => s.status),
      ['rejected', 'rejected'],
    );
    assert.equal(draft.submitted, null);
    const revise = await run(4, edit, review('返工'), submit);
    assert.deepEqual(
      revise.summaries.map((s) => s.status),
      ['rejected', 'reviewed', 'rejected'],
    );
    assert.equal(state.draft.version, 1);
    const retry = await run(5, keep, submit);
    assert.deepEqual(
      retry.summaries.map((s) => s.status),
      ['rejected', 'rejected'],
    );
    assert.equal(retry.submitted, null);
    await run(6, edit, route, call('view_building', { views: ['iso-se', 'iso-nw'] }));
    assert.equal(state.draft.version, 2);
    assert.equal(state.route.version, 2);
    assert.equal((await run(7, keep, submit)).submitted, null, '旧稿室内图不能复用');
    const inside = await run(8, call('view_building', { views: ['interior'] }), keep);
    assert.equal(inside.summaries.at(-1)?.status, 'rejected', '本轮室内图尚未送达');
    assert.equal((await run(9, submit)).submitted, null, '收图未复核');
    const accepted = await run(10, keep, submit);
    assert.equal(accepted.submitted?.draft.version, 2, texts(accepted).join('\n'));
    assert.equal(state.design, design, '复核不得重写施工前的承诺');
    store.close();
  });

  it('同稿改动行走机位后，必须重新拍摄沿线视角并复核', async () => {
    const { run, store } = fixture();
    await run(1, proposals);
    await run(2, select);
    await run(3, write, check, route, view);
    assert.equal((await run(4, keep)).summaries[0]?.status, 'reviewed');
    const reverse = call(
      'probe',
      {
        route: [
          [1, 2, 0],
          [0, 2, 0],
        ],
      },
      4,
    );
    assert.equal((await run(5, reverse, submit)).submitted, null);
    await run(6, call('view_building', { views: ['interior'] }));
    assert.equal((await run(7, submit)).submitted, null);
    assert.ok((await run(8, keep, submit)).submitted);
    store.close();
  });
});

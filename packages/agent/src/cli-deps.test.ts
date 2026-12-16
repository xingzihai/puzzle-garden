import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import { createClient } from '@pg/llm/client';
import { createScriptedFetch, createVirtualTime, ScriptSchema } from '@pg/llm/mock';
import { MAX_CODE_BYTES } from '@pg/sandbox/run';

import type { CliOptions } from './cli-args.ts';
import {
  buildRunnerInput,
  originalLimits,
  readGates,
  readSeedCode,
  readSeedDesign,
  readSeedImages,
  readTask,
  replayTimingFromEvents,
  restoreReplayInputs,
} from './cli-deps.ts';
import type { ModelRuntime } from './cli-deps.ts';

const ROOT = mkdtempSync(join(tmpdir(), 'pg-cli-deps-'));
after(() => {
  rmSync(ROOT, { recursive: true, force: true });
});

describe('readSeedCode（--seed-code 种子稿）', () => {
  it('正常：原样读回 UTF-8 内容', () => {
    const path = join(ROOT, 'ok.ts');
    const code = 'export default function build(w: World): void {}\n';
    writeFileSync(path, code);
    assert.equal(readSeedCode(path), code);
  });

  it('空文件或全空白：报错，信息写清路径', () => {
    const empty = join(ROOT, 'empty.ts');
    writeFileSync(empty, '');
    assert.throws(
      () => readSeedCode(empty),
      (e: unknown) => e instanceof Error && e.message.includes(empty),
    );
    const blank = join(ROOT, 'blank.ts');
    writeFileSync(blank, '  \n\t\n');
    assert.throws(() => readSeedCode(blank), /空文件或全空白/);
  });

  it('超过代码字节上限：报错，信息给出实际字节与上限', () => {
    const path = join(ROOT, 'huge.ts');
    writeFileSync(path, 'x'.repeat(MAX_CODE_BYTES + 1));
    assert.throws(
      () => readSeedCode(path),
      (e: unknown) =>
        e instanceof Error &&
        e.message.includes(String(MAX_CODE_BYTES + 1)) &&
        e.message.includes(String(MAX_CODE_BYTES)),
    );
  });

  it('文件读不到：报错并带路径', () => {
    const path = join(ROOT, 'nope.ts');
    assert.throws(
      () => readSeedCode(path),
      (e: unknown) => e instanceof Error && e.message.includes(path),
    );
  });
});

describe('readSeedDesign（--seed-design 骨架设计文档）', () => {
  it('正常：去掉首尾空行后读回', () => {
    const path = join(ROOT, 'design.md');
    writeFileSync(path, '\n\n# 设计文档\n- 任务目标\n\n');
    assert.equal(readSeedDesign(path), '# 设计文档\n- 任务目标');
  });

  it('空文件或全空白：报错并带路径', () => {
    const path = join(ROOT, 'empty-design.md');
    writeFileSync(path, '  \n\t\n');
    assert.throws(
      () => readSeedDesign(path),
      (e: unknown) => e instanceof Error && e.message.includes(path) && e.message.includes('空文件或全空白'),
    );
  });

  it('超过 24000 字符：报错并给出实际与上限', () => {
    const path = join(ROOT, 'huge-design.md');
    writeFileSync(path, 'x'.repeat(24001));
    assert.throws(
      () => readSeedDesign(path),
      (e: unknown) => e instanceof Error && e.message.includes('24001') && e.message.includes('24000'),
    );
  });

  it('文件读不到：报错并带路径', () => {
    const path = join(ROOT, 'nope-design.md');
    assert.throws(
      () => readSeedDesign(path),
      (e: unknown) => e instanceof Error && e.message.includes(path),
    );
  });
});

describe('readSeedImages（--seed-images 骨架渲染图）', () => {
  it('按固定顺序读存在的图', () => {
    const dir = join(ROOT, 'render');
    mkdirSync(dir);
    writeFileSync(join(dir, 'top.png'), Uint8Array.from([2]));
    writeFileSync(join(dir, 'iso-se.png'), Uint8Array.from([1]));
    const images = readSeedImages(dir);
    assert.deepEqual(
      images.map((i) => i.name),
      ['iso-se.png', 'top.png'],
    );
    assert.deepEqual([...images[0]!.png], [1]);
    rmSync(dir, { recursive: true, force: true });
  });

  it('目录里没有任何一张固定名字的图：报错并带目录', () => {
    const dir = join(ROOT, 'empty-render');
    mkdirSync(dir);
    assert.throws(
      () => readSeedImages(dir),
      (e: unknown) => e instanceof Error && e.message.includes(dir) && e.message.includes('iso-se.png'),
    );
    rmSync(dir, { recursive: true, force: true });
  });

  it('目录不存在：报错', () => {
    assert.throws(() => readSeedImages(join(ROOT, 'no-such-dir')), /iso-se\.png/);
  });
});

describe('readGates（--gates 门槛配置）', () => {
  it('正常：JSON.parse + schema 通过，返回解析后的配置', () => {
    const path = join(ROOT, 'gates.json');
    writeFileSync(
      path,
      JSON.stringify({
        forbidApis: ['set', 'box'],
        symmetry: { axis: 'x', at: 0, min: 0.99 },
        reachAll: true,
        floatingAllowApis: ['roof'],
      }),
    );
    assert.deepEqual(readGates(path), {
      forbidApis: ['set', 'box'],
      symmetry: { axis: 'x', at: 0, min: 0.99 },
      reachAll: true,
      floatingAllowApis: ['roof'],
    });
  });

  it('文件不存在：报错并带路径', () => {
    const path = join(ROOT, 'nope.json');
    assert.throws(
      () => readGates(path),
      (e: unknown) => e instanceof Error && e.message.includes(path) && e.message.includes('读不到'),
    );
  });

  it('非法 JSON：报错并带路径与原因', () => {
    const path = join(ROOT, 'bad.json');
    writeFileSync(path, '{ not json');
    assert.throws(
      () => readGates(path),
      (e: unknown) => e instanceof Error && e.message.includes(path) && e.message.includes('不是合法 JSON'),
    );
  });

  it('schema 不过（未知字段 / min=0）：报错并列出问题', () => {
    const unknown = join(ROOT, 'unknown.json');
    writeFileSync(unknown, JSON.stringify({ bogus: 1 }));
    assert.throws(
      () => readGates(unknown),
      (e: unknown) => e instanceof Error && e.message.includes(unknown) && e.message.includes('不合 gatesSchema'),
    );
    const badMin = join(ROOT, 'bad-min.json');
    writeFileSync(badMin, JSON.stringify({ symmetry: { axis: 'x', min: 0 } }));
    assert.throws(() => readGates(badMin), /不合 gatesSchema/);
  });
});

describe('originalLimits（strict 回放取原 run 的上限）', () => {
  it('取 run.start.limits，旧 run 的 maxTurns 数字原样保留', () => {
    const limits = { maxCostCny: 3.5, maxTurns: 60, wallMs: 2_400_000, submitWindow: 3 };
    const events = [
      { type: 'run.start', body: { limits } },
      { type: 'turn.start', body: {} },
    ];
    assert.deepEqual(originalLimits(events), limits);
  });

  it('不限轮数的新 run：maxTurns 为 null', () => {
    const limits = { maxCostCny: 3.5, maxTurns: null, wallMs: 2_400_000, submitWindow: 3 };
    assert.deepEqual(originalLimits([{ type: 'run.start', body: { limits } }]), limits);
  });

  it('没有 run.start 时报错', () => {
    assert.throws(() => originalLimits([{ type: 'turn.start', body: {} }]), /run\.start/);
  });
});

describe('buildRunnerInput（种子稿组装）', () => {
  const vt = createVirtualTime();
  const client = createClient({
    config: { baseUrl: 'https://mock.invalid', apiKey: 'k', timeoutMs: 1000 },
    fetch: createScriptedFetch(
      ScriptSchema.parse({
        name: 'dummy',
        task: '# t\n',
        steps: [{ reply: { kind: 'message', content: '好' } }],
      }),
      1,
    ),
    sleep: vt.sleep,
    clock: vt.clock,
  });
  const model: ModelRuntime = {
    client,
    mode: 'script',
    script: { name: 'dummy', sha256: 'a'.repeat(64) },
    config: null,
    clock: vt.clock,
  };
  const opts: CliOptions = {
    taskPath: 't.md',
    seed: 0,
    maxCny: 3.5,
    outDir: '.work/runs/',
    promptVariant: 'detail',
    requireDesign: false,
    model: { kind: 'script', path: 's.json' },
    limits: { maxCostCny: 3.5, maxTurns: null, wallMs: 2_400_000, submitWindow: 3 },
  };
  const task = { raw: '# t\n', fed: '# t\n', source: null };

  it('给了初稿代码：RunInput 带 initialDraft', () => {
    const input = buildRunnerInput(opts, task, model, 'export default function build(w: World): void {}\n');
    assert.deepEqual(input.initialDraft, { code: 'export default function build(w: World): void {}\n' });
    assert.equal(input.variant, 'detail');
  });

  it('不给初稿代码：RunInput 无 initialDraft', () => {
    assert.equal(buildRunnerInput(opts, task, model).initialDraft, undefined);
  });

  it('requireDesign / initialDesign / initialImages 组装进 RunInput', () => {
    const images = [{ name: 'iso-se.png', png: Uint8Array.from([1, 2]) }];
    const input = buildRunnerInput(opts, task, model, undefined, '# 设计', images);
    assert.equal(input.requireDesign, undefined);
    assert.equal(input.initialDesign, '# 设计');
    assert.equal(input.initialImages, images);

    const required = buildRunnerInput({ ...opts, requireDesign: true }, task, model);
    assert.equal(required.requireDesign, true);
    assert.equal(required.initialDesign, undefined);
    assert.equal(required.initialImages, undefined);
  });
});

describe('restoreReplayInputs（从 run.start 恢复回放输入）', () => {
  const blobs = new Map<string, Uint8Array>();
  const put = (text: string): { sha256: string; bytes: number } => {
    const bytes = new TextEncoder().encode(text);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    blobs.set(sha256, bytes);
    return { sha256, bytes: bytes.length };
  };
  const putBytes = (bytes: Uint8Array): { sha256: string; bytes: number } => {
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    blobs.set(sha256, bytes);
    return { sha256, bytes: bytes.length };
  };
  const readBlob = (sha256: string): Uint8Array => {
    const value = blobs.get(sha256);
    if (value === undefined) throw new Error(`缺少 blob ${sha256}`);
    return value;
  };
  const limits = { maxCostCny: 3.5, maxTurns: null, wallMs: 2_400_000, submitWindow: 3 };

  it('旧版 Studio 实体路线保留首段机位，全程版和未要求实体路线的记录不启用兼容分支', () => {
    const restore = (options: object) =>
      restoreReplayInputs(
        [{ type: 'run.start', body: { seed: 1, limits, replayInputs: { variant: 'studio', ...options } } }],
        readBlob,
      );
    assert.equal(restore({ requireRoute: 'built' }).routeView, 'entry');
    for (const routeView of ['room-v1', 'room-v2', 'room-v3', 'room-v4', 'room-v5']) {
      assert.equal(restore({ requireRoute: 'built', routeView }).routeView, routeView);
    }
    for (const visualProtocol of [
      'selection-v1',
      'selection-v2',
      'selection-v3',
      'selection-v4',
      'selection-v5',
      'selection-v6',
      'selection-v7',
      'selection-v8',
      'selection-v9',
      'selection-v10',
      'selection-v11',
      'selection-v12',
      'selection-v13',
      'selection-v14',
      'selection-v15',
      'selection-v16',
      'selection-v17',
      'selection-v18',
      'selection-v19',
      'selection-v20',
    ]) {
      assert.equal(restore({ requireRoute: 'built', visualProtocol }).visualProtocol, visualProtocol);
    }
    assert.equal(restore({ requireRoute: 'built' }).visualProtocol, undefined);
    assert.throws(() => restore({ requireRoute: 'built', visualProtocol: 'future' }), /未知的回放竞案版本/u);
    assert.equal(restore({}).routeView, undefined);
    assert.throws(() => restore({ requireRoute: 'built', routeView: 'room-next' }), /未知的回放取景版本/);
  });

  it('新记录：解出 variant/model/seed-code/design/build-sheet/designAuthority/requireDesign/images 与 timeout/stopReason', () => {
    const draft = put('export default function build(w: World): void {}\n');
    const design = put('# 设计');
    const buildSheet = put('# BuildSheet');
    const png1 = putBytes(Uint8Array.from([1, 2, 3]));
    const png2 = putBytes(Uint8Array.from([9]));
    const events = [
      {
        type: 'run.start',
        turn: null,
        body: {
          seed: 7,
          versions: { model: 'deepseek-flash', promptVariant: 'base' },
          replayInputs: {
            variant: 'refine',
            model: 'deepseek-flash',
            initialDraft: draft,
            initialDesign: design,
            initialBuildSheet: buildSheet,
            gates: put('{"extent":{"minY":12},"maxBlocks":50000}'),
            requireRoute: true,
            requireDesign: true,
            designAuthority: 'fixed',
            initialImages: [
              { name: 'iso-se.png', png: png1 },
              { name: 'top.png', png: png2 },
            ],
          },
          config: { baseUrl: 'https://api.example', timeoutMs: 123_456 },
          limits,
        },
      },
      { type: 'llm.attempt', turn: 1, body: { failure: { class: 'cancelled' } } },
      { type: 'run.end', turn: null, body: { stopReason: 'cancelled' } },
    ];
    const restored = restoreReplayInputs(events, readBlob);
    assert.equal(restored.seed, 7);
    assert.equal(restored.model, 'deepseek-flash');
    assert.equal(restored.variant, 'refine');
    assert.deepEqual(restored.initialDraft, { code: 'export default function build(w: World): void {}\n' });
    assert.equal(restored.initialDesign, '# 设计');
    assert.equal(restored.initialBuildSheet, '# BuildSheet');
    assert.equal(restored.requireDesign, true);
    assert.equal(restored.requireRoute, true);
    assert.deepEqual(restored.gates, { extent: { minY: 12 }, maxBlocks: 50000 });
    assert.equal(restored.designAuthority, 'fixed');
    assert.deepEqual(
      restored.initialImages?.map((image) => [image.name, [...image.png]]),
      [
        ['iso-se.png', [1, 2, 3]],
        ['top.png', [9]],
      ],
    );
    assert.equal(restored.timeoutMs, 123_456);
    assert.equal(restored.stopReason, 'cancelled');
    assert.equal(restored.hasCancelledAttempt, true);
    assert.equal(restored.hasAnyAttempt, true);
  });

  it('旧记录缺 replayInputs：seed/model/variant 仍可从 run.start 与 versions 恢复，initialDraft 回退 code.version(seed)，其余缺省', () => {
    const draft = put('// old seed');
    const events = [
      {
        type: 'run.start',
        turn: null,
        body: {
          seed: 42,
          versions: { model: 'gpt-6.1-sol', promptVariant: 'craft' },
          limits,
          config: null,
        },
      },
      {
        type: 'code.version',
        turn: null,
        body: { version: 1, code: draft, via: 'seed', lines: 1 },
      },
    ];
    const restored = restoreReplayInputs(events, readBlob);
    assert.equal(restored.seed, 42);
    assert.equal(restored.model, 'gpt-6.1-sol');
    assert.equal(restored.variant, 'craft');
    assert.deepEqual(restored.initialDraft, { code: '// old seed' });
    assert.equal(restored.initialDesign, undefined);
    assert.equal(restored.initialBuildSheet, undefined);
    assert.equal(restored.designAuthority, undefined);
    assert.equal(restored.initialImages, undefined);
    assert.equal(restored.timeoutMs, undefined);
    assert.equal(restored.stopReason, undefined);
    assert.equal(restored.hasCancelledAttempt, false);
    assert.equal(restored.hasAnyAttempt, false);
  });

  it('没有 run.start 时报错', () => {
    assert.throws(() => restoreReplayInputs([{ type: 'turn.start', body: {} }], readBlob), /run\.start/);
  });

  it('run.end.cancel：新记录恢复取消阶段/位置；缺省或坏字段保持旧行为（cancel undefined）', () => {
    const start = {
      type: 'run.start',
      turn: null,
      body: { seed: 1, versions: { model: 'deepseek-flash', promptVariant: 'base' }, limits, config: null },
    };
    const withCancel = restoreReplayInputs(
      [
        start,
        {
          type: 'run.end',
          turn: null,
          body: {
            stopReason: 'cancelled',
            cancel: { turn: 2, phase: 'tool', toolIndex: 1, callId: 'call_2', started: true },
          },
        },
      ],
      readBlob,
    );
    assert.deepEqual(withCancel.cancel, {
      turn: 2,
      phase: 'tool',
      toolIndex: 1,
      callId: 'call_2',
      started: true,
    });
    const invalid = restoreReplayInputs(
      [
        start,
        { type: 'llm.attempt', turn: 1, body: { failure: { class: 'cancelled' } } },
        { type: 'run.end', turn: null, body: { stopReason: 'cancelled', cancel: { turn: 0, phase: 'tool' } } },
      ],
      readBlob,
    );
    assert.equal(invalid.cancel, undefined);
    assert.equal(invalid.hasCancelledAttempt, true);
  });

  it('replayTimingFromEvents：按 turn.start.elapsedMs 给出每轮开始与轮末；调用 sync', () => {
    const events = [
      { type: 'turn.start', turn: 1, body: { elapsedMs: 0 } },
      { type: 'turn.start', turn: 2, body: { elapsedMs: 61_250 } },
      { type: 'turn.start', turn: 3, body: { elapsedMs: 180_000 } },
    ];
    const synced: number[] = [];
    const timing = replayTimingFromEvents(events, (elapsed) => synced.push(elapsed));
    assert.ok(timing !== undefined);
    const start = timing.turnStartElapsedMs;
    const end = timing.turnEndElapsedMs;
    const sync = timing.syncElapsedMs;
    assert.ok(start !== undefined && end !== undefined && sync !== undefined);
    assert.equal(start(1), 0);
    assert.equal(start(2), 61_250);
    assert.equal(start(99), undefined);
    assert.equal(end(1), 61_250);
    assert.equal(end(2), 180_000);
    assert.equal(end(3), undefined);
    sync(61_250);
    assert.deepEqual(synced, [61_250]);
    assert.equal(replayTimingFromEvents([{ type: 'run.start', body: {} }]), undefined);
    // 无 turn.start 时仍可带取消 hooks 返回时序对象。
    const hooksOnly = replayTimingFromEvents([{ type: 'run.start', body: {} }], undefined, {
      onDeliverStart: () => undefined,
    });
    assert.ok(hooksOnly !== undefined);
    assert.equal(hooksOnly.turnStartElapsedMs, undefined);
    assert.equal(hooksOnly.onDeliverStart !== undefined, true);
  });
});

describe('buildRunnerInput（replay 恢复与显式覆盖）', () => {
  const vt = createVirtualTime();
  const client = createClient({
    config: { baseUrl: 'https://mock.invalid', apiKey: 'k', timeoutMs: 1000 },
    fetch: createScriptedFetch(
      ScriptSchema.parse({
        name: 'dummy',
        task: '# t\n',
        steps: [{ reply: { kind: 'message', content: '好' } }],
      }),
      1,
    ),
    sleep: vt.sleep,
    clock: vt.clock,
  });
  const opts: CliOptions = {
    taskPath: 't.md',
    seed: 0,
    maxCny: 3.5,
    outDir: '.work/runs/',
    promptVariant: 'base',
    requireDesign: false,
    model: { kind: 'replay', runDir: 'r' },
    limits: { maxCostCny: 3.5, maxTurns: null, wallMs: 2_400_000, submitWindow: 3 },
  };
  const task = { raw: '# t\n', fed: '# t\n', source: null };
  const image = { name: 'top.png', png: Uint8Array.from([7]) };
  const replayModel: ModelRuntime = {
    client,
    mode: 'replay',
    replayOf: 'r',
    config: null,
    clock: vt.clock,
    seed: 7,
    limits: { maxCostCny: 1.25, maxTurns: 20, wallMs: 120_000, submitWindow: 2 },
    replayInputs: {
      seed: 7,
      model: 'deepseek-flash',
      variant: 'detail',
      initialDraft: { code: '// seed' },
      initialDesign: '# 设计',
      initialBuildSheet: '# BuildSheet',
      requireDesign: true,
      designAuthority: 'fixed',
      initialImages: [image],
    },
  };

  it('无显式 flags：从 replayInputs 恢复全部输入与原 limits', () => {
    const input = buildRunnerInput(opts, task, replayModel);
    assert.equal(input.seed, 7);
    assert.equal(input.model, 'deepseek-flash');
    assert.equal(input.variant, 'detail');
    assert.deepEqual(input.initialDraft, { code: '// seed' });
    assert.equal(input.initialDesign, '# 设计');
    assert.equal(input.initialBuildSheet, '# BuildSheet');
    assert.equal(input.requireDesign, true);
    assert.equal(input.designAuthority, 'fixed');
    assert.deepEqual(input.initialImages, [image]);
    assert.deepEqual(input.limits, replayModel.limits);
    assert.equal(input.mode, 'replay');
    assert.equal(input.replayOf, 'r');
    assert.equal(input.config, null);
  });

  it('显式 flags / 种子文件优先于恢复值；旧记录缺字段回退 CLI 默认行为', () => {
    const explicitOpts: CliOptions = {
      ...opts,
      seed: 9,
      promptVariant: 'craft',
      seedCode: 'x.ts',
      seedDesign: 'x.md',
      seedImages: 'imgs',
      requireDesign: false,
      provided: {
        seed: true,
        promptVariant: true,
        seedCode: true,
        requireDesign: false,
        seedDesign: true,
        seedImages: true,
      },
    };
    const explicit = buildRunnerInput(explicitOpts, task, replayModel, '// explicit seed', '# 显式设计', [image]);
    assert.equal(explicit.seed, 7, 'seed 来自 ModelRuntime 的有效 seed（buildModelSource 对显式 --seed 覆盖）');
    assert.equal(explicit.variant, 'craft');
    assert.deepEqual(explicit.initialDraft, { code: '// explicit seed' });
    assert.equal(explicit.initialDesign, '# 显式设计');
    assert.deepEqual(explicit.initialImages, [image]);

    const oldModel: ModelRuntime = {
      client,
      mode: 'replay',
      replayOf: 'old',
      config: null,
      clock: vt.clock,
    };
    const fallback = buildRunnerInput(opts, task, oldModel);
    assert.equal(fallback.seed, 0);
    assert.equal(fallback.variant, 'base');
    assert.equal(fallback.initialDraft, undefined);
    assert.equal(fallback.initialDesign, undefined);
    assert.equal(fallback.requireDesign, undefined);
    assert.equal(fallback.model, undefined);
  });
});

it('studio 直接读玩家的纯文字，保留原文；原来的四节题面与密封路径限制保持生效', () => {
  const path = join(ROOT, 'brief.txt');
  const raw = '  想要一个能从水上到达的公共空间。\n';
  writeFileSync(path, raw);
  assert.deepEqual(readTask(path, 'studio'), { raw, fed: raw.trim(), source: path });
  assert.throws(() => readTask(path, 'base'));
  assert.throws(() => readTask(join(ROOT, 'sealed', 'brief.txt'), 'studio'), /sealed/);
  for (const text of ['  ', '文'.repeat(12001)]) {
    writeFileSync(path, text);
    assert.throws(() => readTask(path, 'studio'), /12000/);
  }
});

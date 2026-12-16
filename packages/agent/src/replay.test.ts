/**
 * 离线回放集成测试（不读 .env、不联网、不启 Chrome / 真沙箱）：
 * 用 runner + 假 check/render 录一份 run，再通过 CLI 的 replay 组装（buildModelSource + buildRunnerInput）
 * 做 strict 回放；覆盖输入恢复、wall 停止、429 退避不真实等待、外部取消记录与旧 run.start 兼容。
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import { loadRegistry } from '@pg/blocks/load';
import { writeArchive } from '@pg/core/archive';
import { hashGrid } from '@pg/core/hash';
import { API_VERSION, createWorld, rect } from '@pg/geometry';
import { createClient } from '@pg/llm/client';
import type { ChatClient } from '@pg/llm/client';
import { createScriptedFetch, createVirtualTime, ScriptSchema } from '@pg/llm/mock';
import type { Script } from '@pg/llm/mock';
import type { RenderRequest, RenderResult } from '@pg/render/render';
import type { PrecheckResult } from '@pg/sandbox/precheck';
import type { RunResult } from '@pg/sandbox/run';
import type { Event, RunLimits } from '@pg/store/events';
import { createRunDir, MAX_EVENT_BYTES, openRunDir } from '@pg/store/run-dir';
import type { RunWriter } from '@pg/store/run-dir';

import { parseCliArgs } from './cli-args.ts';
import { buildModelSource, buildRunnerInput } from './cli-deps.ts';
import type { ModelRuntime } from './cli-deps.ts';
import { runRun } from './runner.ts';
import type { ExternalVersions, RunnerDeps, RunnerInput, RunOutcome } from './runner.ts';

const registry = loadRegistry();
const ROOT = mkdtempSync(join(tmpdir(), 'pg-replay-'));
after(() => {
  rmSync(ROOT, { recursive: true, force: true });
});

const TASK_PATH = 'packages/agent/fixtures/tasks/small-house.md';
const TASK = {
  raw: '# 离线回放题面\n\n## 1. 目标\n造一座小房子。\n',
  fed: '# 离线回放题面\n\n## 1. 目标\n造一座小房子。\n',
  source: null,
};
const LIMITS: RunLimits = { maxCostCny: 3.5, maxTurns: null, wallMs: 2_400_000, submitWindow: 3 };
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const FALLBACK_ASSETS = {
  source: 'fallback',
  mcVersion: null,
  models: 0,
  coveredBlocks: 0,
  states: 0,
  textures: 0,
} as const;
const WORLD_DTS = 'declare interface World { set(x: number, y: number, z: number, block: string): void }\n';
const SEED_CODE = 'export default function build(w: World): void {}\n';

const BUILT = (() => {
  const host = createWorld(registry.table);
  const w = host.world;
  const base = w.plinth({ footprint: rect(-4, -4, 4, 4), height: 1, material: 'stone_bricks' });
  const hall = w.walls({ on: base, height: 4, material: 'stone_bricks' });
  w.opening({ in: hall.facade('south'), kind: 'door', width: 1, height: 3 });
  w.roof({ on: hall, kind: 'flat', material: 'stone' });
  const { grid } = host.compose();
  return { grid, archive: writeArchive(grid, API_VERSION), hash: hashGrid(grid) };
})();

const VERSIONS: ExternalVersions = {
  git: { commit: 'test', dirty: false, diff: null },
  node: process.version,
  worldApi: API_VERSION,
  worldDts: 'b'.repeat(64),
  precheck: 'p',
  sandbox: 's',
  archiveFormat: 1,
  analysis: 'a',
};

function fakePrecheck(): PrecheckResult {
  return { kind: 'ok' };
}

function fakeRun(): RunResult {
  return {
    kind: 'ok',
    grid: BUILT.grid,
    archive: BUILT.archive,
    hash: BUILT.hash,
    report: {
      status: 'ok',
      hash: BUILT.hash,
      calls: BUILT.grid.calls().length,
      overlaps: [],
      console: [],
      consoleTruncated: 0,
    },
    wallMs: 1,
  };
}

function fakeRender(_archive: Uint8Array, request: RenderRequest): Promise<RenderResult> {
  return Promise.resolve({
    kind: 'ok',
    images: request.views.map((view) => ({
      view,
      png: PNG,
      sha256: createHash('sha256').update(PNG).digest('hex'),
      // prettier-ignore
      camera: { position: [0, 0, 0], target: [0, 0, 0], up: [0, 1, 0], left: -1, right: 1, top: 1, bottom: -1, near: 0.1, far: 9 },
      pixelsPerCell: 11,
      bbox: [0, 0, 10, 10],
      frameFill: 0.5,
    })),
    // prettier-ignore
    scene: { cells: 1, faces: 6, belowGround: 0, skipped: 0, fallbackColor: [], simplified: {}, blockedRequests: 0, officialCells: 0, assets: FALLBACK_ASSETS },
    // prettier-ignore
    version: { protocol: 1, chrome: 'c', puppeteer: 'p', three: 't', flags: [], webglRenderer: 'w', cpuModel: 'cpu', assets: FALLBACK_ASSETS },
    wallMs: 1,
  });
}

function scriptOf(name: string, steps: Script['steps']): Script {
  return ScriptSchema.parse({ name, task: TASK.fed, steps });
}

function inputFor(over: Partial<RunnerInput> = {}): RunnerInput {
  return {
    task: TASK,
    seed: 7,
    limits: LIMITS,
    mode: 'script',
    variant: 'base',
    config: null,
    ...over,
  };
}

function depsFor(
  client: ChatClient,
  store: RunWriter,
  clock: () => number,
  extra: {
    readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
    readonly signal?: AbortSignal;
    readonly replay?: RunnerDeps['replay'];
  } = {},
): RunnerDeps {
  return {
    client,
    check: {
      prechecker: { check: () => Promise.resolve(fakePrecheck()) },
      runCode: () => Promise.resolve(fakeRun()),
      registry,
    },
    render: fakeRender,
    store,
    clock,
    ...(extra.sleep === undefined ? {} : { sleep: extra.sleep }),
    ...(extra.signal === undefined ? {} : { signal: extra.signal }),
    ...(extra.replay === undefined ? {} : { replay: extra.replay }),
    versions: VERSIONS,
    worldDts: WORLD_DTS,
    countTokens: (text) => Math.ceil(text.length / 3),
  };
}

async function recordRun(
  name: string,
  input: RunnerInput,
  fetchImpl: typeof fetch,
  vt = createVirtualTime(),
  signal?: AbortSignal,
): Promise<{ readonly outcome: RunOutcome; readonly events: readonly Event[] }> {
  const client = createClient({
    config: { baseUrl: 'https://mock.invalid', apiKey: 'mock', timeoutMs: 600_000 },
    fetch: fetchImpl,
    sleep: vt.sleep,
    clock: vt.clock,
  });
  const store = createRunDir(ROOT, name);
  const outcome = await runRun(
    input,
    depsFor(client, store, vt.clock, {
      sleep: vt.sleep,
      ...(signal === undefined ? {} : { signal }),
    }),
  );
  return { outcome, events: openRunDir(outcome.dir).events() };
}

function runtimeDeps(model: ModelRuntime, store: RunWriter): RunnerDeps {
  return depsFor(model.client, store, model.clock, {
    ...(model.sleep === undefined ? {} : { sleep: model.sleep }),
    ...(model.signal === undefined ? {} : { signal: model.signal }),
    ...(model.replay === undefined ? {} : { replay: model.replay }),
  });
}

async function replayWithCli(
  runDir: string,
  name: string,
  task: RunnerInput['task'] = TASK,
): Promise<{
  readonly model: ModelRuntime;
  readonly input: RunnerInput;
  readonly outcome: RunOutcome;
  readonly events: readonly Event[];
}> {
  const opts = parseCliArgs([TASK_PATH, '--replay', runDir]);
  const model = buildModelSource(opts, opts.seed);
  const input = buildRunnerInput(opts, task, model);
  const store = createRunDir(ROOT, name);
  const outcome = await runRun(input, runtimeDeps(model, store));
  return { model, input, outcome, events: openRunDir(outcome.dir).events() };
}

function requestShas(events: readonly Event[]): string[] {
  return events.filter((e) => e.type === 'llm.request').map((e) => e.body.requestSha);
}

function attemptSummary(events: readonly Event[]): string[][] {
  return events
    .filter((e) => e.type === 'llm.attempt')
    .map((e) => [
      String(e.body.attempt),
      e.body.outcome,
      e.body.charge,
      e.body.failure?.class ?? '',
      e.body.failure?.code ?? '',
      String(e.body.delayMs ?? ''),
    ]);
}

function toolResultSummary(dir: string, events: readonly Event[]): string[][] {
  const reader = openRunDir(dir);
  const decoder = new TextDecoder();
  return events
    .filter((e) => e.type === 'tool.result')
    .map((e) => [e.body.name, e.body.status, decoder.decode(reader.blob(e.body.text.sha256))]);
}

describe('离线 strict 回放（CLI 组装路径）', () => {
  it('自动恢复 variant/seed-code/design/build-sheet/designAuthority/requireDesign/images：请求 sha 与交付 hash 一致', async () => {
    const script = scriptOf('replay-inputs', [
      {
        reply: {
          kind: 'message',
          content: null,
          toolCalls: [
            { name: 'write_design', arguments: { content: '# 施工设计\n- 保持原方案' } },
            { name: 'check_code', arguments: {} },
            { name: 'submit', arguments: { note: '完成' } },
          ],
        },
      },
    ]);
    const initialImages = [
      { name: 'iso-se.png', png: PNG },
      { name: 'top.png', png: Uint8Array.from([9, 8, 7]) },
    ];
    const original = await recordRun(
      'inputs-original',
      inputFor({
        seed: 7,
        variant: 'refine',
        initialDraft: { code: SEED_CODE },
        initialDesign: '# 原文设计\n- 门开在南侧',
        initialBuildSheet: '# BuildSheet\n- must: 南门',
        designAuthority: 'fixed',
        requireDesign: true,
        initialImages,
        script: { name: script.name, sha256: 'c'.repeat(64) },
      }),
      createScriptedFetch(script, 7),
    );
    assert.equal(original.outcome.stopReason, null);
    assert.ok(original.outcome.delivery !== null);
    const start = original.events.find((e) => e.type === 'run.start');
    assert.ok(start?.type === 'run.start');
    assert.ok(start.body.replayInputs !== undefined, '新 run.start 应持久化 replayInputs');
    assert.equal(start.body.replayInputs.variant, 'refine');
    assert.equal(start.body.replayInputs.model, 'deepseek-flash');
    assert.equal(start.body.replayInputs.requireDesign, true);
    assert.equal(start.body.replayInputs.designAuthority, 'fixed');
    assert.equal(start.body.replayInputs.initialImages?.length, 2);
    assert.equal(JSON.stringify(start.body).includes('mock'), false, 'replayInputs 不保存密钥 / live 配置');
    const seedVersion = original.events.find((e) => e.type === 'code.version' && e.body.via === 'seed');
    assert.ok(seedVersion?.type === 'code.version');
    assert.equal(
      seedVersion.body.code.sha256,
      start.body.replayInputs.initialDraft?.sha256,
      '种子稿 blob 与 code.version(seed) 同 sha',
    );
    const startLine = readFileSync(join(original.outcome.dir, 'events.jsonl'), 'utf8').split('\n')[0] ?? '';
    assert.ok(Buffer.byteLength(startLine, 'utf8') < MAX_EVENT_BYTES, 'run.start 行只放 blob 引用');
    assert.equal(startLine.includes('data:image'), false);

    // 显式 CLI flags 优先于 replayInputs（真实 buildModelSource 读取路径）。
    const flaggedOpts = parseCliArgs([
      TASK_PATH,
      '--replay',
      original.outcome.dir,
      '--seed',
      '99',
      '--prompt-variant',
      'craft',
    ]);
    const flaggedModel = buildModelSource(flaggedOpts, flaggedOpts.seed);
    const flaggedInput = buildRunnerInput(flaggedOpts, TASK, flaggedModel);
    assert.equal(flaggedInput.seed, 99);
    assert.equal(flaggedInput.variant, 'craft');
    assert.equal(flaggedInput.initialDesign, '# 原文设计\n- 门开在南侧');

    const replayed = await replayWithCli(original.outcome.dir, 'inputs-replay');
    assert.equal(replayed.input.seed, 7);
    assert.equal(replayed.input.variant, 'refine');
    assert.deepEqual(replayed.input.initialDraft, { code: SEED_CODE });
    assert.equal(replayed.input.initialDesign, '# 原文设计\n- 门开在南侧');
    assert.equal(replayed.input.initialBuildSheet, '# BuildSheet\n- must: 南门');
    assert.equal(replayed.input.designAuthority, 'fixed');
    assert.equal(replayed.input.requireDesign, true);
    assert.deepEqual(replayed.input.initialImages, initialImages);
    assert.equal(replayed.input.config, null);
    assert.equal(replayed.outcome.stopReason, null);
    assert.ok(replayed.outcome.delivery !== null);
    const originalDelivery = original.outcome.delivery;
    assert.equal(replayed.outcome.delivery.hash, originalDelivery.hash);
    assert.deepEqual(requestShas(replayed.events), requestShas(original.events));
  });

  it('wall 停止回放一致：同 stopReason=wall、attempt 序列与请求 sha；不真实等待', async () => {
    const script = scriptOf('replay-wall', [{ reply: { kind: 'stall', afterBytes: 40 } }]);
    const original = await recordRun(
      'wall-original',
      inputFor({ limits: { ...LIMITS, wallMs: 60_000 } }),
      createScriptedFetch(script, 7),
    );
    assert.equal(original.outcome.stopReason, 'wall');
    assert.equal(attemptSummary(original.events)[0]?.[2], 'reserve');
    const replayed = await replayWithCli(original.outcome.dir, 'wall-replay');
    assert.ok(replayed.model.clock() >= 60_000, '回放虚拟时钟推进到墙钟上限，不真实等待');
    assert.equal(replayed.outcome.stopReason, 'wall');
    assert.deepEqual(attemptSummary(replayed.events), attemptSummary(original.events));
    assert.deepEqual(requestShas(replayed.events), requestShas(original.events));
  });

  it('429 退避重试回放不真实等待，attempt/delay 与请求 sha、交付 hash 一致', async () => {
    const script = scriptOf('replay-backoff', [
      { reply: { kind: 'http-error', status: 429, times: 1 } },
      {
        reply: {
          kind: 'message',
          content: null,
          toolCalls: [
            { name: 'write_code', arguments: { code: SEED_CODE } },
            { name: 'check_code', arguments: {} },
          ],
        },
      },
      { reply: { kind: 'message', content: null, toolCalls: [{ name: 'submit', arguments: { note: '完成' } }] } },
    ]);
    const original = await recordRun('backoff-original', inputFor(), createScriptedFetch(script, 7));
    assert.equal(original.outcome.stopReason, null);
    const firstAttempt = original.events.find((e) => e.type === 'llm.attempt');
    assert.ok(firstAttempt?.type === 'llm.attempt');
    assert.equal(firstAttempt.body.outcome, 'retry');
    assert.equal(firstAttempt.body.delayMs, 5000);

    const replayed = await replayWithCli(original.outcome.dir, 'backoff-replay');
    assert.equal(replayed.outcome.stopReason, null);
    assert.ok(replayed.model.clock() >= 5000, '429 退避 5s 走虚拟时间，虚拟时钟推进退避时长');
    assert.ok(replayed.outcome.delivery !== null);
    assert.ok(original.outcome.delivery !== null);
    const originalDelivery = original.outcome.delivery;
    assert.equal(replayed.outcome.delivery.hash, originalDelivery.hash);
    assert.deepEqual(attemptSummary(replayed.events), attemptSummary(original.events));
    assert.deepEqual(requestShas(replayed.events), requestShas(original.events));
  });

  it('外部取消记录回放：自动在中止尝试处触发取消，stopReason=cancelled 与 attempt 一致', async () => {
    const controller = new AbortController();
    const encoder = new TextEncoder();
    const fetchWithCancel: typeof fetch = (_input, init) => {
      let sent = false;
      const stream = new ReadableStream<Uint8Array>({
        start(streamController) {
          init?.signal?.addEventListener('abort', () => {
            try {
              streamController.error(new DOMException('This operation was aborted', 'AbortError'));
            } catch {
              // 流已关闭：忽略
            }
          });
        },
        pull(streamController) {
          if (!sent) {
            sent = true;
            streamController.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"部分"}}]}\n\n'));
            queueMicrotask(() => {
              controller.abort();
            });
            return;
          }
          return new Promise<never>(() => undefined);
        },
      });
      return Promise.resolve(new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }));
    };
    const original = await recordRun(
      'cancel-original',
      inputFor(),
      fetchWithCancel,
      createVirtualTime(),
      controller.signal,
    );
    assert.equal(original.outcome.stopReason, 'cancelled');
    const originalAttempts = attemptSummary(original.events);
    const firstAttempt = originalAttempts[0];
    assert.ok(firstAttempt !== undefined);
    assert.equal(firstAttempt[2], 'reserve');
    assert.equal(firstAttempt[3], 'cancelled');
    const end = original.events.find((e) => e.type === 'run.end');
    assert.ok(end?.type === 'run.end');
    assert.deepEqual(end.body.cancel, { turn: 1, phase: 'request', attempt: 1 });

    const replayed = await replayWithCli(original.outcome.dir, 'cancel-replay');
    assert.ok(replayed.model.clock() < 600_000, '取消回放不等待客户端超时时钟');
    assert.equal(replayed.outcome.stopReason, 'cancelled');
    assert.deepEqual(attemptSummary(replayed.events), originalAttempts);
    assert.deepEqual(requestShas(replayed.events), requestShas(original.events));

    // 旧记录缺 run.end.cancel：仍按旧行为（hasCancelledAttempt + onRecordedCancel）回放。
    const legacyDir = join(ROOT, 'cancel-legacy');
    mkdirSync(legacyDir);
    cpSync(join(original.outcome.dir, 'blobs'), join(legacyDir, 'blobs'), { recursive: true });
    const legacyLines = readFileSync(join(original.outcome.dir, 'events.jsonl'), 'utf8').trimEnd().split('\n');
    const legacyEnd = JSON.parse(legacyLines.at(-1) ?? '{}') as { body?: Record<string, unknown> };
    if (legacyEnd.body !== undefined) delete legacyEnd.body['cancel'];
    legacyLines[legacyLines.length - 1] = JSON.stringify(legacyEnd);
    writeFileSync(join(legacyDir, 'events.jsonl'), `${legacyLines.join('\n')}\n`);
    const legacy = await replayWithCli(legacyDir, 'cancel-legacy-replay');
    assert.equal(legacy.outcome.stopReason, 'cancelled');
    assert.deepEqual(attemptSummary(legacy.events), originalAttempts);
    assert.deepEqual(requestShas(legacy.events), requestShas(original.events));
  });

  it('大文本 / 图片走 blob 引用：run.start 行不膨胀、种子稿与 code.version(seed) 同 sha、回放请求一致', async () => {
    const largeCode = `${SEED_CODE}// ${'x'.repeat(50_000)}\n`;
    const largeDesign = `# 大设计\n${'- 细节\n'.repeat(2_000)}`;
    const largePng = Uint8Array.from({ length: 30_000 }, (_, i) => i % 251);
    const script = scriptOf('replay-large-blobs', [
      {
        reply: {
          kind: 'message',
          content: null,
          toolCalls: [
            { name: 'check_code', arguments: {} },
            { name: 'submit', arguments: { note: '完成' } },
          ],
        },
      },
    ]);
    const original = await recordRun(
      'large-blobs-original',
      inputFor({
        initialDraft: { code: largeCode },
        initialDesign: largeDesign,
        initialImages: [{ name: 'iso-se.png', png: largePng }],
        script: { name: script.name, sha256: 'e'.repeat(64) },
      }),
      createScriptedFetch(script, 7),
    );
    assert.equal(original.outcome.stopReason, null);
    const start = original.events.find((e) => e.type === 'run.start');
    assert.ok(start?.type === 'run.start');
    const replayInputs = start.body.replayInputs;
    assert.ok(replayInputs !== undefined);
    const seedVersion = original.events.find((e) => e.type === 'code.version' && e.body.via === 'seed');
    assert.ok(seedVersion?.type === 'code.version');
    assert.equal(seedVersion.body.code.sha256, replayInputs.initialDraft?.sha256);
    const rawLines = readFileSync(join(original.outcome.dir, 'events.jsonl'), 'utf8').trimEnd().split('\n');
    for (const line of rawLines) {
      assert.ok(Buffer.byteLength(line, 'utf8') < MAX_EVENT_BYTES);
      assert.equal(line.includes('data:image'), false);
    }
    const reader = openRunDir(original.outcome.dir);
    const decoder = new TextDecoder();
    assert.equal(decoder.decode(reader.blob(seedVersion.body.code.sha256)), largeCode);
    const designRef = replayInputs.initialDesign;
    assert.ok(designRef !== undefined);
    assert.equal(decoder.decode(reader.blob(designRef.sha256)), largeDesign);
    const imageRef = replayInputs.initialImages?.[0]?.png;
    assert.ok(imageRef !== undefined);
    assert.deepEqual([...reader.blob(imageRef.sha256)], [...largePng]);

    const replayed = await replayWithCli(original.outcome.dir, 'large-blobs-replay');
    assert.equal(replayed.outcome.stopReason, null);
    assert.equal(replayed.outcome.delivery?.hash, original.outcome.delivery?.hash);
    assert.deepEqual(replayed.input.initialDraft, { code: largeCode });
    assert.equal(replayed.input.initialDesign, largeDesign);
    assert.deepEqual(replayed.input.initialImages?.[0]?.png, largePng);
    assert.deepEqual(requestShas(replayed.events), requestShas(original.events));
  });

  it('429 退避等待中取消：记录 run.end.cancel=backoff，回放确定性取消且不多发请求', async () => {
    const script = scriptOf('replay-backoff-cancel', [
      { reply: { kind: 'http-error', status: 429, times: 1 } },
      {
        reply: {
          kind: 'message',
          content: null,
          toolCalls: [{ name: 'write_code', arguments: { code: SEED_CODE } }],
        },
      },
    ]);
    const controller = new AbortController();
    const base = createVirtualTime();
    let fired = false;
    const vt = {
      ...base,
      sleep: (ms: number, signal: AbortSignal): Promise<void> => {
        if (ms === 5000 && !fired) {
          fired = true;
          controller.abort();
        }
        return base.sleep(ms, signal);
      },
    };
    const original = await recordRun(
      'backoff-cancel-original',
      inputFor(),
      createScriptedFetch(script, 7),
      vt,
      controller.signal,
    );
    assert.equal(fired, true);
    assert.equal(original.outcome.stopReason, 'cancelled');
    assert.equal(original.outcome.delivery, null);
    const end = original.events.find((e) => e.type === 'run.end');
    assert.ok(end?.type === 'run.end');
    assert.deepEqual(end.body.cancel, { turn: 1, phase: 'backoff', attempt: 1, delayMs: 5000 });
    const attempts = attemptSummary(original.events);
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0]?.[1], 'retry');
    assert.equal(requestShas(original.events).length, 1);

    const replayed = await replayWithCli(original.outcome.dir, 'backoff-cancel-replay');
    assert.equal(replayed.outcome.stopReason, 'cancelled');
    assert.equal(replayed.outcome.delivery, null);
    assert.deepEqual(attemptSummary(replayed.events), attempts);
    assert.deepEqual(requestShas(replayed.events), requestShas(original.events));
    assert.equal(replayed.events.filter((e) => e.type === 'llm.request').length, 1);
    assert.ok(replayed.model.clock() < 5000, '回放在退避开始处触发取消，不推进完整退避');
  });

  it('工具阶段外部取消：记录 run.end.cancel=tool(索引/callId/started)，回放同一调用点取消且工具事件一致', async () => {
    const controller = new AbortController();
    const script = scriptOf('replay-tool-cancel', [
      {
        reply: {
          kind: 'message',
          content: null,
          toolCalls: [
            { name: 'write_code', arguments: { code: SEED_CODE } },
            { name: 'check_code', arguments: {} },
            { name: 'submit', arguments: { note: '完成' } },
          ],
        },
      },
      { reply: { kind: 'message', content: null, toolCalls: [{ name: 'submit', arguments: { note: '不应到达' } }] } },
    ]);
    const vt = createVirtualTime();
    const client = createClient({
      config: { baseUrl: 'https://mock.invalid', apiKey: 'mock', timeoutMs: 600_000 },
      fetch: createScriptedFetch(script, 7),
      sleep: vt.sleep,
      clock: vt.clock,
    });
    const store = createRunDir(ROOT, 'tool-cancel-original');
    const baseDeps = depsFor(client, store, vt.clock, { sleep: vt.sleep, signal: controller.signal });
    const outcome = await runRun(inputFor(), {
      ...baseDeps,
      check: {
        prechecker: {
          check: (_code, options) =>
            new Promise<PrecheckResult>((_resolve, reject) => {
              options?.signal?.addEventListener(
                'abort',
                () => {
                  const error = new Error('预检被中止');
                  error.name = 'AbortError';
                  reject(error);
                },
                { once: true },
              );
              queueMicrotask(() => {
                controller.abort();
              });
            }),
        },
        runCode: () => Promise.resolve(fakeRun()),
        registry,
      },
    });
    assert.equal(outcome.stopReason, 'cancelled');
    const events = openRunDir(outcome.dir).events();
    assert.equal(events.filter((e) => e.type === 'llm.request').length, 1);
    const end = events.find((e) => e.type === 'run.end');
    assert.ok(end?.type === 'run.end');
    const toolCalls = events.filter((e) => e.type === 'tool.call');
    assert.equal(toolCalls.length, 3);
    const secondCallId = toolCalls[1]?.body.callId;
    assert.deepEqual(end.body.cancel, {
      turn: 1,
      phase: 'tool',
      toolIndex: 1,
      callId: secondCallId,
      started: true,
    });
    const toolResults = toolResultSummary(outcome.dir, events);
    assert.deepEqual(
      toolResults.map((r) => [r[0], r[1]]),
      [
        ['write_code', 'ok'],
        ['check_code', 'cancelled'],
        ['submit', 'stopped'],
      ],
    );

    const replayed = await replayWithCli(outcome.dir, 'tool-cancel-replay');
    assert.equal(replayed.outcome.stopReason, 'cancelled');
    assert.equal(replayed.outcome.delivery, null);
    assert.equal(replayed.events.filter((e) => e.type === 'llm.request').length, 1);
    assert.deepEqual(attemptSummary(replayed.events), attemptSummary(events));
    assert.deepEqual(requestShas(replayed.events), requestShas(events));
    assert.deepEqual(toolResultSummary(replayed.outcome.dir, replayed.events), toolResults);
  });

  it('交付阶段外部取消：记录 run.end.cancel=deliver，回放取消且不写 delivery 事件', async () => {
    const controller = new AbortController();
    const script = scriptOf('replay-deliver-cancel', [
      {
        reply: {
          kind: 'message',
          content: null,
          toolCalls: [
            { name: 'write_code', arguments: { code: SEED_CODE } },
            { name: 'check_code', arguments: {} },
            { name: 'submit', arguments: { note: '完成' } },
          ],
        },
      },
      { reply: { kind: 'message', content: null, toolCalls: [{ name: 'submit', arguments: { note: '不应到达' } }] } },
    ]);
    const vt = createVirtualTime();
    const client = createClient({
      config: { baseUrl: 'https://mock.invalid', apiKey: 'mock', timeoutMs: 600_000 },
      fetch: createScriptedFetch(script, 7),
      sleep: vt.sleep,
      clock: vt.clock,
    });
    const store = createRunDir(ROOT, 'deliver-cancel-original');
    const baseDeps = depsFor(client, store, vt.clock, { sleep: vt.sleep, signal: controller.signal });
    const outcome = await runRun(inputFor(), {
      ...baseDeps,
      render: (_archive, _request, options) =>
        new Promise<RenderResult>((_resolve, reject) => {
          options?.signal?.addEventListener(
            'abort',
            () => {
              const error = new Error('渲染被中止');
              error.name = 'AbortError';
              reject(error);
            },
            { once: true },
          );
          queueMicrotask(() => {
            controller.abort();
          });
        }),
    });
    assert.equal(outcome.stopReason, 'cancelled');
    assert.equal(outcome.delivery, null);
    const events = openRunDir(outcome.dir).events();
    const end = events.find((e) => e.type === 'run.end');
    assert.ok(end?.type === 'run.end');
    assert.deepEqual(end.body.cancel, { turn: 1, phase: 'deliver' });
    assert.equal(
      events.some((e) => e.type === 'delivery'),
      false,
    );

    const replayed = await replayWithCli(outcome.dir, 'deliver-cancel-replay');
    assert.equal(replayed.outcome.stopReason, 'cancelled');
    assert.equal(replayed.outcome.delivery, null);
    assert.equal(
      replayed.events.some((e) => e.type === 'delivery'),
      false,
    );
    assert.equal(replayed.events.filter((e) => e.type === 'llm.request').length, 1);
    assert.deepEqual(attemptSummary(replayed.events), attemptSummary(events));
    assert.deepEqual(requestShas(replayed.events), requestShas(events));
    assert.deepEqual(toolResultSummary(replayed.outcome.dir, replayed.events), toolResultSummary(outcome.dir, events));
  });

  it('旧 run.start 缺 replayInputs 仍可解析与回放：从 seed/versions/code.version(seed) 恢复，初始输入兼容', async () => {
    const script = scriptOf('replay-old', [
      {
        reply: {
          kind: 'message',
          content: null,
          toolCalls: [
            { name: 'check_code', arguments: {} },
            { name: 'submit', arguments: { note: '完成' } },
          ],
        },
      },
    ]);
    const original = await recordRun(
      'old-original',
      inputFor({
        seed: 5,
        variant: 'craft',
        initialDraft: { code: SEED_CODE },
        script: { name: script.name, sha256: 'd'.repeat(64) },
      }),
      createScriptedFetch(script, 5),
    );
    assert.equal(original.outcome.stopReason, null);
    assert.ok(original.outcome.delivery !== null);

    // 复制一份旧格式目录：去掉 run.start.replayInputs，保留 events/blobs。
    const oldDir = join(ROOT, 'old-stripped');
    mkdirSync(oldDir);
    cpSync(join(original.outcome.dir, 'blobs'), join(oldDir, 'blobs'), { recursive: true });
    const lines = readFileSync(join(original.outcome.dir, 'events.jsonl'), 'utf8').trimEnd().split('\n');
    const first = JSON.parse(lines[0] ?? '{}') as { body?: Record<string, unknown> };
    if (first.body !== undefined) delete first.body['replayInputs'];
    lines[0] = JSON.stringify(first);
    writeFileSync(join(oldDir, 'events.jsonl'), `${lines.join('\n')}\n`);
    // 旧记录可被当前事件 schema 解析。
    assert.ok(openRunDir(oldDir).events().length > 0);

    const replayed = await replayWithCli(oldDir, 'old-replay');
    assert.equal(replayed.input.seed, 5);
    assert.equal(replayed.input.variant, 'craft');
    assert.deepEqual(replayed.input.initialDraft, { code: SEED_CODE });
    assert.equal(replayed.outcome.stopReason, null);
    assert.ok(replayed.outcome.delivery !== null);
    const originalDelivery = original.outcome.delivery;
    assert.equal(replayed.outcome.delivery.hash, originalDelivery.hash);
    assert.deepEqual(requestShas(replayed.events), requestShas(original.events));
  });
});

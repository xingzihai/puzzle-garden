/* runner 剧本按 §10 逐场景回归；窗口先于首稿的用例与现有共享辅助同文件。 */
/**
 * runner 的剧本测试（AGENT-SPEC §10，除需要真沙箱 / 真 Chrome 的 success 与 replay）。
 *
 * 剧本 fetch（`@pg/llm/mock`）生成真实 SSE 字节流，真 client 在其上运行；check 用假 prechecker / runCode
 * （执行成功时返回真存档，测量照常跑），view 与交付用假 render；run 目录写进临时目录。
 * 每个剧本断言停止原因与关键事件，并核对 MODEL-SPEC §10 第 4 条（事件过 schema、请求可还原、trace 一致）。
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { loadRegistry } from '@pg/blocks/load';
import { writeArchive } from '@pg/core/archive';
import { hashGrid } from '@pg/core/hash';
import { API_VERSION, createWorld, rect } from '@pg/geometry';
import { createClient } from '@pg/llm/client';
import type { ChatClient } from '@pg/llm/client';
import { costOf } from '@pg/llm/cost';
import { createScriptedFetch, createVirtualTime, ScriptSchema } from '@pg/llm/mock';
import type { Script } from '@pg/llm/mock';
import { PRICING } from '@pg/llm/pricing';
import type { ChatRequest } from '@pg/llm/schema';
import type { RenderRequest, RenderResult } from '@pg/render/render';
import type { PrecheckResult } from '@pg/sandbox/precheck';
import type { RunResult } from '@pg/sandbox/run';
import { deriveTrace } from '@pg/store/derive';
import type { Event, EventBody, EventType, RunLimits } from '@pg/store/events';
import { createRunDir, openRunDir } from '@pg/store/run-dir';
import type { RunWriter } from '@pg/store/run-dir';

import { windowToolsFor } from './facts.ts';
import { observationNote, observerMessages } from './prompt/observer.ts';
import { screenMessages } from './prompt/screen.ts';
import type { PromptVariant } from './prompt/system.ts';
import { newContent } from './request-content.ts';
import { runRun } from './runner.ts';
import type { ExternalVersions, RunnerDeps, RunnerInput, RunOutcome } from './runner.ts';
import type { RunnerTarget, TargetSession } from './target.ts';

const registry = loadRegistry();
const FALLBACK_ASSETS = {
  source: 'fallback',
  mcVersion: null,
  models: 0,
  coveredBlocks: 0,
  states: 0,
  textures: 0,
} as const;
const WORLD_DTS = readFileSync(fileURLToPath(import.meta.resolve('@pg/geometry/world.d.ts')), 'utf8');
const SCRIPTS = fileURLToPath(new URL('../fixtures/scripts/', import.meta.url));
const ROOT = mkdtempSync(join(tmpdir(), 'pg-runner-'));
after(() => {
  rmSync(ROOT, { recursive: true, force: true });
});

const DEFAULT_LIMITS: RunLimits = { maxCostCny: 3.5, maxTurns: null, wallMs: 2_400_000, submitWindow: 3 };
const SHORT_DTS = 'declare interface World { set(x: number, y: number, z: number, block: string): void }\n';
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 7, 7]);

/** 真实建造一个小样本，作为假 runCode 的成功存档。 */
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

function fakePrecheck(code: string): PrecheckResult {
  if (!code.includes('stone_brikcs')) return { kind: 'ok' };
  return {
    kind: 'failed',
    total: 1,
    diagnostics: [
      {
        line: 3,
        column: 31,
        code: 'TS2820',
        message: `Type '"stone_brikcs"' is not assignable to type 'Material'. Did you mean '"stone_bricks"'?`,
        source: "  w.plinth({ material: 'stone_brikcs' });",
      },
    ],
  };
}
function fakeRun(code: string): RunResult {
  const report = { hash: '', calls: 0, overlaps: [], console: [], consoleTruncated: 0 };
  if (code.includes('mullion: 0')) {
    return {
      kind: 'build-error',
      report: {
        ...report,
        status: 'build-error',
        error: { name: 'Error', message: 'opening.mullion 应 ≥ 1，实际是 0', line: 3, column: 3 },
      },
      wallMs: 5,
    };
  }
  return {
    kind: 'ok',
    grid: BUILT.grid,
    archive: BUILT.archive,
    hash: BUILT.hash,
    report: { ...report, status: 'ok', hash: BUILT.hash, calls: BUILT.grid.calls().length },
    wallMs: 9,
  };
}
function fakeRender(requests: RenderRequest[], png: Uint8Array = PNG): RunnerDeps['render'] {
  return (_archive, request) => {
    requests.push(request);
    const result: RenderResult = {
      kind: 'ok',
      images: request.views.map((view) => ({
        view,
        png,
        sha256: createHash('sha256').update(png).digest('hex'),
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
      wallMs: 3,
    };
    return Promise.resolve(result);
  };
}
/** 按视角返回不同 PNG 的假渲染（不记录 renders；用于图片淘汰/预算测试）。 */
function renderViews(pngFor: (view: RenderRequest['views'][number]) => Uint8Array): RunnerDeps['render'] {
  return (_archive, request) => {
    const result: RenderResult = {
      kind: 'ok',
      images: request.views.map((view) => {
        const png = pngFor(view);
        return {
          view,
          png,
          sha256: createHash('sha256').update(png).digest('hex'),
          // prettier-ignore
          camera: { position: [0, 0, 0], target: [0, 0, 0], up: [0, 1, 0], left: -1, right: 1, top: 1, bottom: -1, near: 0.1, far: 9 },
          pixelsPerCell: 11,
          bbox: [0, 0, 10, 10],
          frameFill: 0.5,
        };
      }),
      // prettier-ignore
      scene: { cells: 1, faces: 6, belowGround: 0, skipped: 0, fallbackColor: [], simplified: {}, blockedRequests: 0, officialCells: 0, assets: FALLBACK_ASSETS },
      // prettier-ignore
      version: { protocol: 1, chrome: 'c', puppeteer: 'p', three: 't', flags: [], webglRenderer: 'w', cpuModel: 'cpu', assets: FALLBACK_ASSETS },
      wallMs: 3,
    };
    return Promise.resolve(result);
  };
}

function loadScript(name: string): Script {
  return ScriptSchema.parse(JSON.parse(readFileSync(join(SCRIPTS, `${name}.json`), 'utf8')) as unknown);
}

interface Ran {
  readonly outcome: RunOutcome;
  readonly events: readonly Event[];
  readonly renders: readonly RenderRequest[];
  readonly reader: ReturnType<typeof openRunDir>;
  /** 第 n 次 llm.request 的请求体（1 起）。 */
  request(n: number): ChatRequest;
  blobText(sha256: string): string;
  of<T extends Event['type']>(type: T): Extract<Event, { type: T }>[];
}

interface RunOptions {
  readonly model?: 'gpt-6.1-sol';
  readonly worldDts?: string;
  /** 内联剧本（不读 fixtures），用于边角路径。 */
  readonly script?: Script;
  /** 把虚拟时间的 sleep 交给 runner：墙钟到点取消请求。 */
  readonly wallTimer?: boolean;
  /** 自定义 fetch（覆盖默认剧本 fetch，用于 HTTP 200 流内错误等剧本不表达的路径）。 */
  readonly fetch?: typeof fetch;
  readonly signal?: AbortSignal;
  readonly runCode?: RunnerDeps['check']['runCode'];
  readonly gates?: RunnerDeps['check']['gates'];
  /** 假渲染用的 PNG 字节；缺省 PNG 常量。 */
  readonly png?: Uint8Array;
  /** 自定义假渲染（覆盖默认 fakeRender，用于按视角给不同图片）。 */
  readonly render?: RunnerDeps['render'];
  /** system 提示变体（决策 #84），缺省 base。 */
  readonly variant?: PromptVariant;
  readonly route?: Pick<RunnerInput, 'requireRoute' | 'routeView' | 'visualProtocol'>;
  /** 种子稿：当前稿从这段代码开始（分段实验第 2 段）。 */
  readonly initialDraft?: { readonly code: string };
  /** 两层实验第 2 层：上一阶段的设计文档与渲染图（作为第三条 user 消息）。 */
  readonly initialDesign?: string;
  readonly designAuthority?: 'fixed' | 'free';
  readonly initialImages?: readonly { readonly name: string; readonly png: Uint8Array }[];
}

async function runScript(name: string, limits: RunLimits = DEFAULT_LIMITS, options: RunOptions = {}): Promise<Ran> {
  const script = options.script ?? loadScript(name);
  const vt = createVirtualTime();
  const client = createClient({
    config: { baseUrl: 'https://mock.invalid', apiKey: 'test-key', timeoutMs: 600_000 },
    fetch: options.fetch ?? createScriptedFetch(script, 11),
    sleep: vt.sleep,
    clock: vt.clock,
  });
  const renders: RenderRequest[] = [];
  const store = createRunDir(ROOT, `run-${name}`);
  const outcome = await runRun(
    {
      task: { raw: script.task, fed: script.task, source: null },
      ...(options.model === undefined ? {} : { model: options.model }),
      seed: 1,
      limits,
      mode: 'script',
      variant: options.variant ?? 'base',
      ...options.route,
      ...(options.initialDraft === undefined ? {} : { initialDraft: options.initialDraft }),
      ...(options.designAuthority === undefined ? {} : { designAuthority: options.designAuthority }),
      ...(options.initialDesign === undefined ? {} : { initialDesign: options.initialDesign }),
      ...(options.initialImages === undefined ? {} : { initialImages: options.initialImages }),
      script: { name: script.name, sha256: 'a'.repeat(64) },
      config: null,
    },
    {
      client,
      check: {
        prechecker: { check: (code) => Promise.resolve(fakePrecheck(code)) },
        runCode: options.runCode ?? ((input) => Promise.resolve(fakeRun(input.code))),
        ...(options.gates === undefined ? {} : { gates: options.gates }),
        registry,
      },
      render: options.render ?? fakeRender(renders, options.png),
      store,
      clock: vt.clock,
      ...(options.wallTimer === true ? { sleep: vt.sleep } : {}),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      versions: {
        git: { commit: 'test', dirty: false, diff: null },
        node: process.version,
        worldApi: API_VERSION,
        worldDts: 'b'.repeat(64),
        precheck: 'p',
        sandbox: 's',
        archiveFormat: 1,
        analysis: 'a',
      },
      worldDts: options.worldDts ?? WORLD_DTS,
      countTokens: (text) => Math.ceil(text.length / 2),
    },
  );
  const reader = openRunDir(outcome.dir);
  const events = reader.events();
  const requests = events.filter((e) => e.type === 'llm.request');
  return {
    outcome,
    events,
    renders,
    reader,
    request: (n) => {
      const event = requests[n - 1];
      assert.ok(event !== undefined, `没有第 ${String(n)} 次请求`);
      return JSON.parse(new TextDecoder().decode(reader.request(event.seq))) as ChatRequest;
    },
    blobText: (sha) => new TextDecoder().decode(reader.blob(sha)),
    of: <T extends Event['type']>(type: T) => events.filter((e): e is Extract<Event, { type: T }> => e.type === type),
  };
}

/** MODEL-SPEC §10 第 4 条。 */
function assertStorage(ran: Ran): void {
  const { events, reader } = ran;
  assert.equal(events[0]?.type, 'run.start');
  assert.equal(events.at(-1)?.type, 'run.end');
  for (const e of events.filter((x) => x.type === 'llm.request')) {
    const sha = createHash('sha256').update(reader.request(e.seq)).digest('hex');
    assert.equal(sha, e.body.requestSha, `seq ${String(e.seq)} 的请求还原后 sha256 不一致`);
  }
  const trace = JSON.parse(readFileSync(join(reader.dir, 'trace.json'), 'utf8')) as unknown;
  assert.deepEqual(trace, JSON.parse(JSON.stringify(deriveTrace(events))) as unknown);
  // turn.start 都带 elapsedMs，且每轮恰好一个
  const turns = ran.of('turn.start');
  assert.deepEqual(
    turns.map((t) => t.turn),
    turns.map((_t, i) => i + 1),
  );
}

/** 单上下文作者每轮消息序（AGENT-SPEC §3.2）。 */
function assertRecord(ran: Ran): void {
  assertStorage(ran);
  // 每个请求里：tool 之间不插 user；每个 assistant 之后、下一个 assistant 之前恰好一条 user（事实行）
  const last = ran.request(ran.of('llm.request').length);
  const roles = last.messages.map((m) => m.role).join(',');
  assert.ok(!roles.includes('tool,user,tool'), roles);
  assert.match(roles, /^system,user(,user)?(,assistant(,tool)*,user)*$/);
}
function stopOf(ran: Ran): string | null {
  const end = ran.of('run.end')[0];
  assert.ok(end !== undefined);
  return end.body.stopReason;
}

function toolResults(ran: Ran): { name: string; status: string; text: string }[] {
  return ran
    .of('tool.result')
    .map((e) => ({ name: e.body.name, status: e.body.status, text: ran.blobText(e.body.text.sha256) }));
}

function assertDelivered(ran: Ran, codeVersion: number): void {
  assert.equal(stopOf(ran), null);
  assert.deepEqual(ran.outcome.delivery, { codeVersion, hash: BUILT.hash });
  const delivery = ran.of('delivery')[0];
  assert.ok(delivery !== undefined);
  assert.equal(delivery.body.codeVersion, codeVersion);
  assert.equal(delivery.body.hash, BUILT.hash);
  assert.equal(delivery.body.renders.length, 6);
  const dir = join(ran.reader.dir, 'delivery');
  assert.ok(existsSync(join(dir, 'building.ts')));
  assert.deepEqual(new Uint8Array(readFileSync(join(dir, 'building.pgar'))), BUILT.archive);
  assert.equal(readdirSync(join(dir, 'render')).length, 6);
  assert.deepEqual(ran.renders.at(-1)?.views, ['iso-se', 'south', 'east', 'north', 'west', 'top']);
  const code = ran.of('code.version').find((e) => e.body.version === codeVersion);
  assert.ok(code !== undefined);
  assert.equal(readFileSync(join(dir, 'building.ts'), 'utf8'), ran.blobText(code.body.code.sha256));
}

describe('runner 剧本（AGENT-SPEC §10）', () => {
  it('selection-v3 单席和 v6 双席双退重提只评两轮，隔离票决约束作者，正确决选后才开放施工工具', async () => {
    // 纯协议占位符。不运行任何建筑代码。
    const proposal = '【甲形】形态甲\n【甲用】用途甲\n【乙形】形态乙\n【乙用】用途乙';
    const revised = proposal.replaceAll('形态', '新形态').replaceAll('用途', '新用途');
    const choose = (winner: '甲' | '乙') =>
      '【淘汰】' +
      (winner === '甲' ? '乙' : '甲') +
      '理由一\n【保留】' +
      winner +
      '理由二\n【远认】依据一\n【近读】依据二\n【误认】依据三';
    const author = (content: string) => ({
      reply: {
        kind: 'message' as const,
        content: '作者私有上下文',
        toolCalls: [{ name: 'write_design', arguments: { content } }],
      },
    });
    const ballot = (choice: string) => ({
      reply: {
        kind: 'message' as const,
        content: JSON.stringify({
          甲: { 外形: '甲形依据', 活动: '甲用依据' },
          乙: { 外形: '乙形依据', 活动: '乙用依据' },
          取舍: '观察依据',
          choice,
        }),
      },
    });
    const pairedScript = inline('selection-counterbalanced', [
      author(proposal),
      ballot('甲'),
      ballot('甲'),
      author(choose('甲')),
      author(revised),
      ballot('乙'),
      ballot('甲'),
      author(choose('甲')),
      author(choose('乙')),
      ...loadScript('no-tool').steps,
    ]);
    const paired = await runScript(pairedScript.name, DEFAULT_LIMITS, {
      script: pairedScript,
      variant: 'studio',
      route: { requireRoute: 'built', visualProtocol: 'selection-v6' },
    });
    assertStorage(paired);
    assert.equal(stopOf(paired), 'no-tool');
    assert.deepEqual(
      toolResults(paired).map((t) => t.status),
      ['ok', 'rejected', 'ok', 'rejected', 'ok'],
    );
    for (const [turn, content, last, lens] of [
      [2, proposal, false, 'form'],
      [3, proposal, false, 'use'],
      [6, revised, true, 'form'],
      [7, revised, true, 'use'],
    ] as const) {
      const judge = paired.request(turn);
      assert.deepEqual(judge.tools, []);
      assert.deepEqual(judge.messages, screenMessages(pairedScript.task, content, last, lens));
    }
    assert.match(toolResults(paired)[1]?.text ?? '', /退回两案/u);
    assert.match(toolResults(paired)[3]?.text ?? '', /选定乙案/u);
    assert.ok(paired.request(10).tools.some((t) => t.function.name === 'write_code'));
    const script = inline('selection-screen', [
      author(proposal),
      ballot('重提'),
      author(proposal),
      author(revised),
      ballot('乙'),
      author(choose('甲')),
      author(choose('乙')),
      ...loadScript('no-tool').steps,
    ]);
    const ran = await runScript(script.name, DEFAULT_LIMITS, {
      script,
      variant: 'studio',
      route: { requireRoute: 'built', visualProtocol: 'selection-v3' },
    });
    assertStorage(ran);
    assert.equal(stopOf(ran), 'no-tool');
    assert.equal(ran.of('run.start')[0]?.body.replayInputs?.visualProtocol, 'selection-v3');
    assert.deepEqual(
      ran.of('llm.request').map((e) => e.turn),
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
    );
    for (const [turn, input, last] of [
      [2, proposal, false],
      [5, revised, true],
    ] as const) {
      const judge = ran.request(turn);
      assert.deepEqual(judge.messages, screenMessages(script.task, input, last));
      assert.deepEqual(judge.tools, []);
      assert.deepEqual(judge.response_format, { type: 'json_object' });
      assert.equal(judge.thinking?.type, 'disabled');
      assert.equal(judge.max_tokens, 2000);
      assert.doesNotMatch(JSON.stringify(judge.messages), /作者私有上下文/u);
    }
    for (const turn of [1, 3, 4, 6, 7]) {
      const req = ran.request(turn);
      assert.deepEqual(
        req.tools.map((tool) => tool.function.name),
        ['write_design'],
      );
      assert.equal(req.response_format, undefined);
    }
    assert.deepEqual(
      toolResults(ran).map((t) => t.status),
      ['ok', 'rejected', 'ok', 'rejected', 'ok'],
    );
    assert.match(toolResults(ran)[1]?.text ?? '', /退回两案/u);
    assert.match(toolResults(ran)[3]?.text ?? '', /选定乙案/u);
    const next = ran.request(8);
    assert.ok(next.tools.some((t) => t.function.name === 'write_code'));
    assert.deepEqual(next.messages.slice(0, 2), ran.request(1).messages);
    assert.deepEqual(
      next.messages.filter((m) => m.role === 'assistant').map((m) => m.content),
      Array<string>(5).fill('作者私有上下文'),
    );
    // 上次主线只发过设计工具，首次恢复完整工具集须把定义字节一起预留。
    const previous = ran.of('llm.response')[6]?.body;
    assert.ok(previous?.outcome === 'ok');
    const added = next.messages.slice(ran.request(7).messages.length);
    assert.equal(
      ran.of('llm.request')[7]?.body.reserve.inputUpper,
      previous.usage.prompt_tokens +
        newContent(added).bytes +
        32 * added.length +
        Buffer.byteLength(JSON.stringify(next.tools)),
    );
    assert.equal(ran.of('code.version').length, 0);
  });

  it('Studio 将推理留给已展示的画面，空回复后回到快速调用，保持请求可复核', async () => {
    const script = inline('studio-review', [
      {
        reply: {
          kind: 'message',
          content: null,
          toolCalls: [{ name: 'write_design', arguments: { content: '自主设计' } }],
        },
      },
      {
        reply: {
          kind: 'message',
          content: null,
          toolCalls: [
            { name: 'write_code', arguments: { code: 'const x = 0;' } },
            { name: 'check_code', arguments: {} },
          ],
        },
      },
      { reply: { kind: 'message', content: null, toolCalls: [{ name: 'view_building', arguments: {} }] } },
      { reply: { kind: 'message', content: '查看画面' } },
      { reply: { kind: 'message', content: null, toolCalls: [{ name: 'submit', arguments: { note: '已复核' } }] } },
    ]);
    const ran = await runScript('studio-review', DEFAULT_LIMITS, { script, variant: 'studio' });
    assertRecord(ran);
    assertDelivered(ran, 1);
    assert.deepEqual(
      [1, 2, 3, 4, 5].map((n) => ran.request(n).thinking?.type),
      ['disabled', 'disabled', 'disabled', 'enabled', 'disabled'],
    );
    const facts = ran.of('facts').map((e) => ran.blobText(e.body.text.sha256));
    assert.match(facts[0] ?? '', /write_code/);
    assert.match(facts[1] ?? '', /两个对角全景/u);
    assert.match(facts[2] ?? '', /已返回双视角全景/u);
  });

  it('Studio 实体动线将机位版本写入 run.start，回放旧记录不升级版本', async () => {
    for (const [id, route, expected] of [
      ['plain', {}, undefined],
      ['current', { requireRoute: 'built' }, 'room-v2'],
      ['old', { requireRoute: 'built', routeView: 'room-v1' }, 'room-v1'],
      ['entry', { requireRoute: 'built', routeView: 'entry' }, undefined],
    ] as const) {
      const name = 'camera-' + id;
      const script = { ...loadScript('no-tool'), name };
      const ran = await runScript(name, DEFAULT_LIMITS, { script, variant: 'studio', route });
      const start = ran.of('run.start')[0];
      assert.ok(start?.body.replayInputs);
      assert.equal(start.body.replayInputs.routeView, expected);
    }
  });

  it('variant：缺省 base，craft 记进 run.start.versions 且 system 含范例（决策 #84）', async () => {
    const inline = (name: string): Script => ({ ...loadScript('no-tool'), name });
    const base = await runScript('variant-base', undefined, { script: inline('variant-base') });
    const baseStart = base.of('run.start')[0];
    assert.ok(baseStart !== undefined);
    assert.equal(baseStart.body.versions.promptVariant, 'base');
    const baseSys = base.of('prompt.system')[0];
    assert.ok(baseSys !== undefined);
    assert.ok(!base.blobText(baseSys.body.system.sha256).includes('## 范例代码'));

    const craft = await runScript('variant-craft', undefined, {
      script: inline('variant-craft'),
      variant: 'craft',
    });
    const craftStart = craft.of('run.start')[0];
    assert.ok(craftStart !== undefined);
    assert.equal(craftStart.body.versions.promptVariant, 'craft');
    const craftSys = craft.of('prompt.system')[0];
    assert.ok(craftSys !== undefined);
    assert.ok(craft.blobText(craftSys.body.system.sha256).includes('## 范例代码'));
  });

  it('固定方案在施工期可直接读，拒绝改写且提交保留原文', async () => {
    const initialDesign = '# 原建筑方案';
    const script = inline('immutable-design', [
      {
        reply: {
          kind: 'message',
          content: null,
          toolCalls: [
            { name: 'read_design', arguments: {} },
            { name: 'write_design', arguments: { content: '# 篡改' } },
            { name: 'read_design', arguments: {} },
          ],
        },
      },
      {
        reply: {
          kind: 'message',
          content: null,
          toolCalls: [
            { name: 'write_code', arguments: { code: 'export default function build(w: World): void {}\n' } },
            { name: 'check_code', arguments: {} },
          ],
        },
      },
      { reply: { kind: 'message', content: null, toolCalls: [{ name: 'submit', arguments: { note: '完成' } }] } },
    ]);
    const ran = await runScript('immutable-design', DEFAULT_LIMITS, {
      script,
      initialDesign,
      designAuthority: 'fixed',
    });
    assert.equal(
      ran.request(1).tools.some((tool) => tool.function.name === 'write_design'),
      false,
    );
    const results = ran.of('tool.result').map((e) => e.body);
    assert.deepEqual(
      results.filter((r) => r.name === 'read_design').map((r) => ran.blobText(r.text.sha256)),
      [initialDesign, initialDesign],
    );
    assert.equal(results.find((r) => r.name === 'write_design')?.status, 'rejected');
    assert.equal(readFileSync(join(ran.reader.dir, 'delivery', 'design.md'), 'utf8'), initialDesign);
  });

  it('两层第 2 层：initialDesign + 两张 initialImages 进第 3 条消息；图片计入 imageBytes / images', async () => {
    const script = inline('two-layer', [
      {
        reply: {
          kind: 'message',
          content: null,
          toolCalls: [
            { name: 'write_code', arguments: { code: 'export default function build(w: World): void {}\n' } },
            { name: 'check_code', arguments: {} },
          ],
        },
      },
      { reply: { kind: 'message', content: null, toolCalls: [{ name: 'submit', arguments: { note: '好' } }] } },
    ]);
    const png1 = Uint8Array.from([0x89, 0x50, 0x4e, 0x47]);
    const png2 = Uint8Array.from([1, 2, 3]);
    const ran = await runScript('two-layer', DEFAULT_LIMITS, {
      script,
      initialDesign: '# 骨架设计文档\n- 任务目标：教堂',
      initialImages: [
        { name: 'iso-se.png', png: png1 },
        { name: 'top.png', png: png2 },
      ],
    });
    const messages = ran.request(1).messages;
    assert.equal(messages.length, 3);
    const third = messages[2];
    if (third?.role !== 'user' || typeof third.content === 'string') {
      throw new Error('第三条消息应为含文本与图片块的 user 消息');
    }
    const parts = third.content;
    const first = parts[0];
    assert.ok(first?.type === 'text');
    assert.ok(first.text.includes('# 骨架设计文档'));
    assert.ok(first.text.includes('【参考材料】当前稿为空'));
    assert.ok(!first.text.includes('已替换'));
    assert.deepEqual(parts[1], { type: 'text', text: '"iso-se.png"' });
    assert.deepEqual(parts[3], { type: 'text', text: '"top.png"' });
    assert.equal(parts.filter((p) => p.type === 'image_url').length, 2);
    const expectedBytes = Buffer.from(png1).toString('base64').length + Buffer.from(png2).toString('base64').length;
    assert.equal(ran.of('llm.request')[0]?.body.imageBytes, expectedBytes);
    assert.equal(ran.of('llm.request')[0]?.body.images, 2);
    assertDelivered(ran, 1);
  });

  it('种子稿：当前稿从 seed 起（第 1 版、via seed），不写代码即可 check + submit 交付；eventsSchema=3', async () => {
    const seed = 'export default function build(w: World): void {}\n';
    const script = inline('seed-draft', [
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
    const ran = await runScript('seed-draft', DEFAULT_LIMITS, {
      script,
      initialDraft: { code: seed },
      initialDesign: '设计',
      initialImages: [{ name: 'south', png: PNG }],
    });
    const third = ran.request(1).messages[2];
    assert.ok(third?.role === 'user' && Array.isArray(third.content));
    const notice = third.content[0];
    assert.ok(notice?.type === 'text');
    assert.match(notice.text, /当前稿已替换为上一阶段交付的骨架代码/);
    assert.match(notice.text, /上一阶段交付的骨架设计文档/);
    assertRecord(ran);
    const version = ran.of('code.version')[0];
    assert.ok(version !== undefined);
    assert.equal(version.body.version, 1);
    assert.equal(version.body.via, 'seed');
    assert.equal(version.body.lines, 1);
    assert.equal(ran.blobText(version.body.code.sha256), seed);
    assert.equal(ran.of('run.start')[0]?.body.versions.eventsSchema, 3);
    assertDelivered(ran, 1);
  });

  it('空白种子稿加四图：首请求如实称空稿，短名和图片成对', async () => {
    const names = ['roof-good south', 'roof-gap south', 'joinery-good south', 'joinery-gap south'];
    const script = inline(
      'empty-seed-images',
      Array.from({ length: 3 }, () => ({
        reply: { kind: 'message' as const, content: '离线模拟' },
      })),
    );
    const ran = await runScript('empty-seed-images', DEFAULT_LIMITS, {
      script,
      initialDraft: { code: ' \n' },
      initialImages: names.map((name) => ({ name, png: PNG })),
    });
    const third = ran.request(1).messages[2];
    assert.ok(third?.role === 'user' && Array.isArray(third.content));
    assert.equal(third.content.length, 9);
    assert.doesNotMatch(JSON.stringify(third.content), /骨架|已替换/);
    assert.match(JSON.stringify(third.content[0]), /当前稿为空/);
    for (const [i, name] of names.entries()) {
      assert.deepEqual(third.content[i * 2 + 1], { type: 'text', text: JSON.stringify(name) });
      assert.equal(third.content[i * 2 + 2]?.type, 'image_url');
    }
    assert.equal(stopOf(ran), 'no-tool');
  });

  it('初始参考图短名 "south" 不参与立面淘汰：多次看南立面后仍保留且计入图片预算', async () => {
    const initialPng = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9, 9]);
    const initialB64 = Buffer.from(initialPng).toString('base64');
    const script = inline('retain-initial-ref', [
      { reply: { kind: 'message', content: null, toolCalls: [{ name: 'check_code', arguments: {} }] } },
      {
        reply: {
          kind: 'message',
          content: null,
          toolCalls: [{ name: 'view_building', arguments: { views: ['south'] } }],
        },
      },
      {
        reply: {
          kind: 'message',
          content: null,
          toolCalls: [{ name: 'view_building', arguments: { views: ['south'] } }],
        },
      },
      {
        reply: {
          kind: 'message',
          content: null,
          toolCalls: [{ name: 'view_building', arguments: { views: ['south'] } }],
        },
      },
      { reply: { kind: 'message', content: null, toolCalls: [{ name: 'submit', arguments: { note: '完成' } }] } },
    ]);
    const ran = await runScript('retain-initial-ref', DEFAULT_LIMITS, {
      script,
      initialDraft: { code: 'export default function build(w: World): void {}\n' },
      initialImages: [{ name: 'south', png: initialPng }],
      render: renderViews((view) => Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 1, view.length])),
    });
    assertRecord(ran);
    const request5 = ran.request(5);
    const urls: string[] = [];
    for (const message of request5.messages) {
      if (message.role !== 'user' || typeof message.content === 'string') continue;
      for (const part of message.content) {
        if (part.type === 'image_url') urls.push(part.image_url.url);
      }
    }
    assert.equal(urls.length, 3, '初始参考图 + 最近 2 张南立面迭代图');
    assert.ok(urls.includes(`data:image/png;base64,${initialB64}`), '初始参考图不应被立面淘汰裁掉');
    assert.equal(ran.of('llm.request')[4]?.body.images, 3);
    assert.equal(stopOf(ran), null);
    assert.equal(ran.of('delivery').length, 1);
  });

  it('precheck-fix：第 2 次请求的 tool 消息含 TS2820 与 stone_bricks；交付', async () => {
    const ran = await runScript('precheck-fix');
    assertRecord(ran);
    const tools = ran.request(2).messages.filter((m) => m.role === 'tool');
    assert.ok(tools.some((m) => m.content.includes('TS2820') && m.content.includes('stone_bricks')));
    const checks = ran.of('check.result');
    assert.equal(checks[0]?.body.precheck.kind, 'failed');
    assert.equal(checks[0].body.run, null);
    assert.equal(checks[1]?.body.run?.kind, 'ok');
    assertDelivered(ran, 2);
  });

  it('build-error-fix：工具结果含"执行出错"与行号、无测量段；交付', async () => {
    const ran = await runScript('build-error-fix');
    assertRecord(ran);
    const failed = toolResults(ran).find((r) => r.status === 'build-error');
    assert.ok(failed !== undefined);
    assert.match(failed.text, /执行出错 building\.ts:3:3 Error：/);
    assert.ok(!failed.text.includes('测量（事实'));
    assert.equal(ran.of('check.result')[0]?.body.run?.kind, 'build-error');
    assertDelivered(ran, 2);
  });

  it('edit-miss：出现 0 次、最接近行、归一也不匹配；版本号未变；status = edit-not-found', async () => {
    const ran = await runScript('edit-miss');
    assertRecord(ran);
    const miss = toolResults(ran).find((r) => r.name === 'edit_code' && r.status !== 'ok');
    assert.ok(miss !== undefined);
    assert.equal(miss.status, 'edit-not-found');
    assert.match(miss.text, /出现 0 次（按空白归一后也没有唯一匹配）/);
    assert.match(miss.text, /最接近的一行（第 3 行）/);
    // 失败的编辑不产生新版本：v1（write）→ v2（第 4 步的编辑）
    assert.deepEqual(
      ran.of('code.version').map((e) => [e.body.version, e.body.via, e.turn]),
      [
        [1, 'write_code', 1],
        [2, 'edit_code', 4],
      ],
    );
    assertDelivered(ran, 2);
  });

  it('submit-unchecked：第一次 submit 被拒；第二次通过，同轮 read_code 回"已提交，未执行"；交付第 1 版', async () => {
    const ran = await runScript('submit-unchecked');
    assertRecord(ran);
    const submits = ran.of('submit');
    assert.deepEqual(
      submits.map((s) => [s.turn, s.body.accepted]),
      [
        [1, false],
        [3, true],
      ],
    );
    assert.match(submits[0]?.body.reason ?? '', /还没检查/);
    const read = toolResults(ran).at(-1);
    assert.deepEqual(read, { name: 'read_code', status: 'skipped-submitted', text: '已提交，未执行' });
    assertDelivered(ran, 1);
  });

  it('over-budget：某次请求前 cost-budget；累计花费 ≤ ¥0.10；无 delivery/', async () => {
    // 真 world.d.ts 约 35 KB：¥0.10 时首次请求的预留就压到 max_tokens < 2000，一次都发不出去。
    // 这里注入一段短声明，让上限在若干次请求之后才触顶（测的是"某次请求前停下"）。
    const ran = await runScript('over-budget', { ...DEFAULT_LIMITS, maxCostCny: 0.1 }, { worldDts: SHORT_DTS });
    assertRecord(ran);
    assert.equal(stopOf(ran), 'cost-budget');
    assert.ok(ran.of('llm.request').length >= 1, '至少发出一次请求');
    assert.ok(
      ran.outcome.costCny !== null && ran.outcome.costCny <= 0.1 + 1e-12,
      `花费 ${String(ran.outcome.costCny)}`,
    );
    const turns = ran.of('turn.start');
    assert.equal(ran.of('llm.request').length, turns.length - 1, '停在最后一轮的请求之前');
    assert.equal(ran.of('guard').at(-1)?.body.name, 'cost');
    assert.ok(!existsSync(join(ran.reader.dir, 'delivery')));
    assert.equal(ran.of('delivery').length, 0);
  });

  it('成功执行但骨架门槛未过时，下一次请求保留阻断原因，提交仍拒绝', async () => {
    const script = inline('gate-feedback', [
      { reply: { kind: 'message', content: null, toolCalls: [{ name: 'check_code', arguments: {} }] } },
      {
        expect: { lastUserIncludes: ['骨架门槛未过 1 项', '结构跨度：x 9 不在 15–20'] },
        reply: { kind: 'message', content: null, toolCalls: [{ name: 'submit', arguments: { note: '完成' } }] },
      },
      { reply: { kind: 'message', content: null, toolCalls: [{ name: 'read_code', arguments: {} }] } },
      { reply: { kind: 'message', content: null, toolCalls: [{ name: 'check_code', arguments: {} }] } },
    ]);
    const ran = await runScript(
      'gate-feedback',
      { ...DEFAULT_LIMITS, maxTurns: 4, submitWindow: 1 },
      {
        script,
        initialDraft: { code: 'export default function build(w: World): void {}\n' },
        gates: { structureSpans: { x: [15, 20], z: [8, 10] } },
      },
    );
    assertRecord(ran);
    assert.equal(stopOf(ran), 'max-turns');
    assert.equal(ran.of('submit')[0]?.body.accepted, false);
    assert.equal(ran.of('delivery').length, 0);
    for (const e of ran.of('facts')) {
      const text = ran.blobText(e.body.text.sha256);
      assert.match(text, /骨架门槛未过 1 项/);
      assert.doesNotMatch(text, /看图提醒|考虑提交/);
    }
  });

  it('事实行看图软提醒：检查成功但当前版本未看图时提示；看完同版后消失', async () => {
    const script = inline('view-freshness', [
      {
        reply: {
          kind: 'message',
          content: null,
          toolCalls: [
            { name: 'write_code', arguments: { code: 'export default function build(w: World): void {}\n' } },
            { name: 'check_code', arguments: {} },
          ],
        },
      },
      {
        reply: {
          kind: 'message',
          content: null,
          toolCalls: [{ name: 'view_building', arguments: { views: ['iso-se'] } }],
        },
      },
      { reply: { kind: 'message', content: null, toolCalls: [{ name: 'submit', arguments: { note: '完成' } }] } },
    ]);
    const ran = await runScript('view-freshness', DEFAULT_LIMITS, { script });
    assertRecord(ran);
    const facts = ran.of('facts').map((event) => ran.blobText(event.body.text.sha256));
    assert.equal(facts.length, 2);
    assert.match(
      facts[0] ?? '',
      /看图提醒：当前稿第 v1 版尚未看过图（还没有看图）；提交前建议先 view_building 核对当前版本。/,
    );
    assert.ok(!facts[1]?.includes('看图提醒'));
    assert.ok(ran.of('delivery').length === 1);
  });

  it('进度软提示：连续多轮无新版本可测改善后进入事实行，不阻止后续工具或提交', async () => {
    const steps: Script['steps'] = [
      {
        reply: {
          kind: 'message',
          content: null,
          toolCalls: [
            { name: 'write_code', arguments: { code: 'const x = 0;\n' } },
            { name: 'check_code', arguments: {} },
          ],
        },
      },
      {
        reply: {
          kind: 'message',
          content: null,
          toolCalls: [{ name: 'edit_code', arguments: { edits: [{ find: '0', replace: '1' }] } }],
        },
      },
      {
        reply: {
          kind: 'message',
          content: null,
          toolCalls: [{ name: 'edit_code', arguments: { edits: [{ find: '1', replace: '2' }] } }],
        },
      },
    ];
    for (let i = 0; i < 8; i += 1) {
      // 交替参数避免连续同名同参数同结果触发 stuck 护栏（这里验证的是进度软提示）。
      steps.push({
        reply: {
          kind: 'message',
          content: null,
          toolCalls: [{ name: 'read_code', arguments: i % 2 === 0 ? { from: 1, to: 1 } : { from: 1, to: 2 } }],
        },
      });
    }
    steps.push({
      reply: { kind: 'message', content: null, toolCalls: [{ name: 'submit', arguments: { note: '完成' } }] },
    });
    const script = inline('progress-soft', steps);
    const ran = await runScript('progress-soft', DEFAULT_LIMITS, { script });
    assertRecord(ran);
    assert.equal(stopOf(ran), null);
    const facts = ran.of('facts').map((event) => ran.blobText(event.body.text.sha256));
    assert.ok(!facts[2]?.includes('进度提示'), '第 3 轮尚未达到停滞阈值');
    assert.match(facts.at(-1) ?? '', /进度提示：已 10 轮无可测改善（上次第 1 轮 v1，2 次新版本检查未改善）/);
    assert.match(facts.at(-1) ?? '', /当前 v3 悬空 0、夹层 \d+、体素 \d+；运行期最好悬空 0/);
    assert.match(facts.at(-1) ?? '', /建议聚焦最高杠杆修复，或核对当前版本后考虑提交/);
    assert.ok(ran.of('delivery').length === 1);
  });

  it('window：提交窗口仍可 edit_code / view_building / check_code；只停用 massing；第 6 轮后 max-turns', async () => {
    const ran = await runScript('window', { ...DEFAULT_LIMITS, maxTurns: 6, submitWindow: 2 });
    assertRecord(ran);
    assert.equal(stopOf(ran), 'max-turns');
    const lastUser = ran.request(5).messages.at(-1);
    assert.ok(lastUser?.role === 'user' && typeof lastUser.content === 'string');
    assert.ok(
      lastUser.content.includes(`进入提交窗口：剩余 2 轮，只能使用 ${windowToolsFor(false).join('、')}。`),
      lastUser.content.slice(-200),
    );
    assert.ok(!JSON.stringify(ran.request(4).messages.at(-1)).includes('提交窗口'));
    const turn5 = ran.of('tool.result').filter((e) => e.turn === 5);
    assert.deepEqual(
      turn5.map((e) => [e.body.name, e.body.status]),
      [
        ['edit_code', 'ok'],
        ['view_building', 'ok'],
        ['check_code', 'ok'],
      ],
    );
    assert.equal(
      ran.of('check.result').filter((e) => e.turn === 5).length,
      2,
      'edit_code 自动检查后同轮 check_code 复用结果但照常写 check.result 事件',
    );
    assert.equal(ran.of('turn.start').length, 7);
    assert.equal(ran.of('llm.request').length, 6);
    assert.deepEqual(
      ran.of('guard').map((g) => [g.body.name, g.body.action]),
      [
        ['turns', 'window'],
        ['turns', 'stop'],
      ],
    );
    assert.equal(ran.of('delivery').length, 0);
    assert.ok(ran.of('run.end')[0]?.body.lastArchive !== undefined, 'lastArchive 指向最后一次成功检查');
  });

  it('首稿冒烟：墙钟窗口从第 1 轮起生效，v0 的 write_code 可用，编辑到 v2 后交付', async () => {
    const code = 'export default function build(w: World): void {\n  const N = 0;\n  w.walls({ height: 6 });\n}\n';
    const script = inline('window-v0-wall', [
      {
        reply: {
          kind: 'message',
          content: null,
          toolCalls: [
            { name: 'read_design', arguments: {} },
            { name: 'plan', arguments: { action: 'read' } },
          ],
        },
      },
      {
        reply: {
          kind: 'message',
          content: null,
          toolCalls: [{ name: 'write_design', arguments: { content: '# 设计\n\n- 一个小亭\n' } }],
        },
      },
      {
        reply: {
          kind: 'message',
          content: null,
          toolCalls: [
            { name: 'write_code', arguments: { code } },
            { name: 'check_code', arguments: {} },
          ],
        },
      },
      {
        reply: {
          kind: 'message',
          content: null,
          toolCalls: [
            {
              name: 'edit_code',
              arguments: { edits: [{ find: 'const N = 0;', replace: 'const N = 1;' }] },
            },
            { name: 'check_code', arguments: {} },
          ],
        },
      },
      {
        reply: {
          kind: 'message',
          content: null,
          toolCalls: [{ name: 'submit', arguments: { note: '完成' } }],
        },
      },
    ]);
    // WALL_WINDOW_MS 为 180_000：墙钟上限 100_000 时第 1 轮请求前就已经在窗口内。
    const ran = await runScript('window-v0-wall', { ...DEFAULT_LIMITS, wallMs: 100_000 }, { script });
    assertRecord(ran);
    const entered = ran.of('guard').filter((g) => g.body.name === 'wall-window' && g.body.action === 'window');
    assert.equal(entered.length, 1);
    assert.equal(entered[0]?.turn, 1);
    assert.deepEqual(
      ran
        .of('tool.result')
        .filter((e) => e.turn === 3)
        .map((e) => [e.body.name, e.body.status]),
      [
        ['write_code', 'ok'],
        ['check_code', 'ok'],
      ],
    );
    assert.deepEqual(
      ran.of('code.version').map((e) => [e.body.version, e.body.via, e.turn]),
      [
        [1, 'write_code', 3],
        [2, 'edit_code', 4],
      ],
    );
    assert.ok(!toolResults(ran).some((r) => r.status === 'window-blocked'), '窗口内 v0 不应出现 window-blocked');
    assertDelivered(ran, 2);
  });

  it('种子稿为空串/纯空白时不写 seed code.version，与目标 v0 保持一致', async () => {
    for (const code of ['', ' \n\t']) {
      const script = inline(`empty-seed-${String(code.length)}`, [
        { reply: { kind: 'message', content: '好' } },
        { reply: { kind: 'message', content: '好' } },
        { reply: { kind: 'message', content: '好' } },
      ]);
      const ran = await runScript(`empty-seed-${String(code.length)}`, DEFAULT_LIMITS, {
        script,
        initialDraft: { code },
      });
      assert.equal(ran.of('code.version').length, 0);
      const facts = ran.of('facts')[0];
      assert.ok(facts !== undefined);
      assert.match(ran.blobText(facts.body.text.sha256), /当前稿：还没有代码/);
    }
  });

  it('fc7468 回归：费用窗口在首稿前进入，请求 3 明示 v0 例外，write_code 不被拒，交付 v2', async () => {
    // 第 2 轮的断流按预留全额记，重试成功后触发费用窗口（fc7468 的失败路径）。
    const ran = await runScript('window-v0', { ...DEFAULT_LIMITS, maxCostCny: 1.0 });
    assertRecord(ran);
    const entered = ran.of('guard').find((g) => g.body.name === 'cost-window' && g.body.action === 'window');
    assert.ok(entered !== undefined, '应出现 cost-window 的 window 事件');
    assert.equal(entered.turn, 2);
    assert.deepEqual(
      ran
        .of('llm.attempt')
        .filter((a) => a.turn === 2)
        .map((a) => [a.body.outcome, a.body.charge]),
      [
        ['retry', 'reserve'],
        ['ok', 'usage'],
      ],
    );
    const lastUser = ran.request(3).messages.at(-1);
    assert.ok(lastUser?.role === 'user' && typeof lastUser.content === 'string');
    assert.match(lastUser.content, /进入提交窗口/);
    assert.match(lastUser.content, /先 write_code 建立初稿/);
    assert.deepEqual(
      ran
        .of('tool.result')
        .filter((e) => e.turn === 3)
        .map((e) => [e.body.name, e.body.status]),
      [
        ['write_code', 'ok'],
        ['check_code', 'ok'],
      ],
    );
    assert.deepEqual(
      ran.of('code.version').map((e) => [e.body.version, e.body.via, e.turn]),
      [
        [1, 'write_code', 3],
        [2, 'edit_code', 4],
      ],
    );
    assert.ok(!toolResults(ran).some((r) => r.status === 'window-blocked'), '窗口内 v0 不应出现 window-blocked');
    assertDelivered(ran, 2);
  });

  it('no-tool：连续 3 次只回文字 → no-tool', async () => {
    const ran = await runScript('no-tool');
    assertRecord(ran);
    assert.equal(stopOf(ran), 'no-tool');
    assert.equal(ran.of('llm.request').length, 3);
    assert.equal(ran.of('tool.call').length, 0);
  });

  it('llm-failure：503 × 4，client 重试 4 次、各次记 ¥0；llm-error，failure.code = http_5xx', async () => {
    const ran = await runScript('llm-failure');
    assertRecord(ran);
    assert.equal(stopOf(ran), 'llm-error');
    const attempts = ran.of('llm.attempt');
    assert.deepEqual(
      attempts.map((a) => [a.body.attempt, a.body.outcome, a.body.charge, a.body.settledCny]),
      [
        [1, 'retry', 'none', 0],
        [2, 'retry', 'none', 0],
        [3, 'retry', 'none', 0],
        [4, 'final-failure', 'none', 0],
      ],
    );
    const end = ran.of('run.end')[0];
    // 规格写作 http_503；@pg/llm 的错误归一按 MODEL-SPEC §5.2 表把 5xx 归为 http_5xx，status 留 503
    assert.equal(end?.body.failure?.code, 'http_5xx');
    assert.equal(end.body.failure.status, 503);
    assert.equal(ran.outcome.costCny, 0);
  });

  it('stream-drop：断流的尝试按预留全额记；重试成功后交付', async () => {
    const ran = await runScript('stream-drop');
    assertRecord(ran);
    const request1 = ran.of('llm.request')[0];
    const attempts = ran.of('llm.attempt').filter((a) => a.turn === 1);
    assert.equal(attempts[0]?.body.outcome, 'retry');
    assert.equal(attempts[0].body.charge, 'reserve');
    assert.equal(attempts[0].body.failure?.code, 'network');
    assert.equal(attempts[0].body.settledCny, request1?.body.reserve.cny);
    assert.equal(attempts[1]?.body.outcome, 'ok');
    // 断流的重试消耗剧本第 2 步，所以只有 3 次请求；看图后的第 3 次请求末尾 user 有 2 个图片块（剧本 expect 也核对）
    assert.equal(ran.of('llm.request').length, 3);
    const lastUser = ran.request(3).messages.at(-1);
    assert.ok(lastUser?.role === 'user' && Array.isArray(lastUser.content));
    assert.equal(lastUser.content.filter((p) => p.type === 'image_url').length, 2);
    assert.equal(ran.of('versions.render').length, 1);
    assertDelivered(ran, 1);
  });

  it('图片预算按实际保留量：多次缓存命中看图不累计触发 image-budget，请求体始终 2 张', async () => {
    const bigPng = new Uint8Array(1_500_000);
    const base64Len = Buffer.from(bigPng).toString('base64').length;
    const script = inline('image-budget-cache-hit', [
      { reply: { kind: 'message', content: null, toolCalls: [{ name: 'check_code', arguments: {} }] } },
      ...Array.from({ length: 10 }, (_, i) => ({
        reply: {
          kind: 'message' as const,
          content: null,
          toolCalls: [{ name: 'view_building', arguments: i % 2 === 0 ? {} : { views: ['iso-nw', 'iso-se'] } }],
        },
      })),
      { reply: { kind: 'message', content: null, toolCalls: [{ name: 'submit', arguments: { note: '完成' } }] } },
    ]);
    const ran = await runScript('image-budget-cache-hit', DEFAULT_LIMITS, {
      script,
      initialDraft: { code: 'export default function build(w: World): void {}\n' },
      png: bigPng,
    });
    assertRecord(ran);
    assertDelivered(ran, 1);
    assert.equal(ran.renders.length, 3, '10 次看图只按两个视角顺序各渲染 1 次（另 1 次是交付图）');
    const requests = ran.of('llm.request');
    assert.equal(requests.length, 12);
    for (const request of requests.slice(2)) {
      assert.equal(request.body.images, 2);
      assert.equal(request.body.imageBytes, base64Len * 2);
    }
    assert.deepEqual(
      toolResults(ran)
        .filter((r) => r.name === 'view_building')
        .map((r) => r.status),
      Array.from({ length: 10 }, () => 'ok'),
    );
    const end = ran.of('run.end')[0];
    assert.equal(end?.body.totals.images, 2);
    assert.equal(end.body.totals.imageBytes, base64Len * 2);
  });

  it('图片预算随旧图淘汰扣减：iso-se + iso-nw 覆盖后只计当前保留的 A+B', async () => {
    const pngA = new Uint8Array(100).fill(1);
    const pngB = new Uint8Array(200).fill(2);
    const aLen = Buffer.from(pngA).toString('base64').length;
    const bLen = Buffer.from(pngB).toString('base64').length;
    const script = inline('image-evict', [
      { reply: { kind: 'message', content: null, toolCalls: [{ name: 'check_code', arguments: {} }] } },
      {
        reply: {
          kind: 'message',
          content: null,
          toolCalls: [{ name: 'view_building', arguments: { views: ['iso-se'] } }],
        },
      },
      {
        reply: {
          kind: 'message',
          content: null,
          toolCalls: [{ name: 'view_building', arguments: { views: ['iso-nw'] } }],
        },
      },
      {
        reply: {
          kind: 'message',
          content: null,
          toolCalls: [{ name: 'view_building', arguments: { views: ['iso-se', 'iso-nw'] } }],
        },
      },
      { reply: { kind: 'message', content: null, toolCalls: [{ name: 'submit', arguments: { note: '完成' } }] } },
    ]);
    const ran = await runScript('image-evict', DEFAULT_LIMITS, {
      script,
      initialDraft: { code: 'export default function build(w: World): void {}\n' },
      render: renderViews((view) => (view === 'iso-se' ? pngA : pngB)),
    });
    assertRecord(ran);
    assert.equal(stopOf(ran), null);
    assert.equal(ran.of('llm.request').length, 5);
    assert.deepEqual(
      ran.of('llm.request').map((e) => [e.body.images, e.body.imageBytes]),
      [
        [0, 0],
        [0, 0],
        [1, aLen],
        [2, aLen + bLen],
        [2, aLen + bLen],
      ],
    );
    const end = ran.of('run.end')[0];
    assert.equal(end?.body.totals.images, 2);
    assert.equal(end.body.totals.imageBytes, aLen + bLen);
    assert.equal(ran.of('delivery').length, 1);
  });

  it('degenerate：请求被取消；追加截断 assistant（无 tool_calls）与带提醒的事实行；连续第 2 次 degenerate-loop', async () => {
    const ran = await runScript('degenerate');
    assertRecord(ran);
    assert.equal(stopOf(ran), 'degenerate-loop');
    const responses = ran.of('llm.response');
    assert.deepEqual(
      responses.map((r) => r.body.outcome),
      ['aborted-by-caller', 'aborted-by-caller'],
    );
    const attempts = ran.of('llm.attempt');
    assert.deepEqual(
      attempts.map((a) => [a.body.outcome, a.body.charge]),
      [
        ['aborted-by-caller', 'reserve'],
        ['aborted-by-caller', 'reserve'],
      ],
    );
    const messages = ran.request(2).messages;
    const assistant = messages.at(-2);
    assert.ok(assistant?.role === 'assistant');
    assert.equal(assistant.tool_calls, undefined);
    assert.ok(assistant.content !== null);
    assert.ok(assistant.content.endsWith('…（输出重复，已中止）'));
    assert.ok(assistant.content.startsWith('开始。'));
    const facts = messages.at(-1);
    assert.ok(facts?.role === 'user' && typeof facts.content === 'string');
    assert.ok(facts.content.startsWith('上一轮输出出现大段重复，已被中止。请直接调用工具，不要重复输出。'));
  });

  it('truncated-args：追加的 assistant 里参数为 "{}"，原文在 blob；tool 消息写"没有执行"', async () => {
    const ran = await runScript('truncated-args');
    assertRecord(ran);
    const response = ran.of('llm.response')[0];
    assert.ok(response?.body.outcome === 'ok');
    assert.equal(response.body.finishReason, 'length');
    assert.ok(response.body.rawArguments !== undefined);
    assert.match(ran.blobText(response.body.rawArguments.sha256), /export default function build\(w/);
    const assistant = ran.request(2).messages.find((m) => m.role === 'assistant');
    assert.ok(assistant?.role === 'assistant');
    assert.equal(assistant.tool_calls?.[0]?.function.arguments, '{}');
    assert.equal(ran.of('tool.call')[0]?.body.parse, 'invalid-json');
    assert.deepEqual(toolResults(ran)[0], {
      name: 'write_code',
      status: 'invalid-json',
      text: '参数不是合法 JSON（可能被输出上限截断），没有执行。',
    });
    assert.equal(ran.of('code.version')[0]?.turn, 2, '截断的调用没有产生版本');
    assertDelivered(ran, 1);
  });
});

/** 内联剧本：边角路径不值得单独入库成 fixtures。 */
function inline(name: string, steps: Script['steps']): Script {
  return ScriptSchema.parse({ name, task: '# 边角\n', steps });
}

const WRITE = { name: 'write_code', arguments: { code: 'export default function build(w: World): void {}\n' } };

describe('runner 边角路径', () => {
  it('墙钟：进行中的请求挂起时经 signal 取消，stop wall；断流按预留记', async () => {
    const script = inline('wall-stall', [{ reply: { kind: 'stall', afterBytes: 40 } }]);
    const ran = await runScript('wall-stall', { ...DEFAULT_LIMITS, wallMs: 60_000 }, { script, wallTimer: true });
    assertRecord(ran);
    assert.equal(stopOf(ran), 'wall');
    const attempt = ran.of('llm.attempt')[0];
    assert.equal(attempt?.body.charge, 'reserve');
    assert.equal(attempt.body.failure?.code, 'cancelled');
  });

  it('墙钟：429 退避（5 s / 15 s / 45 s）期间到点 → 取消等待，stop wall', async () => {
    const script = inline('wall-backoff', [{ reply: { kind: 'http-error', status: 429, times: 4 } }]);
    const ran = await runScript('wall-backoff', { ...DEFAULT_LIMITS, wallMs: 60_000 }, { script, wallTimer: true });
    assertRecord(ran);
    assert.equal(stopOf(ran), 'wall');
    assert.deepEqual(
      ran.of('llm.attempt').map((a) => a.body.outcome),
      ['retry', 'retry', 'retry'],
    );
    assert.equal(ran.of('run.end')[0]?.body.failure, undefined);
  });

  it('花费：断流按预留全额记后，重试前预留超限 → stopped-by-guard，stop cost-budget', async () => {
    const script = inline('retry-budget', [
      { reply: { kind: 'drop', afterBytes: 30 } },
      { reply: { kind: 'message', content: '好' } },
    ]);
    const ran = await runScript(
      'retry-budget',
      { ...DEFAULT_LIMITS, maxCostCny: 0.1 },
      { script, worldDts: SHORT_DTS },
    );
    assertRecord(ran);
    assert.equal(stopOf(ran), 'cost-budget');
    assert.deepEqual(
      ran.of('llm.attempt').map((a) => [a.body.outcome, a.body.charge]),
      [['stopped-by-guard', 'reserve']],
    );
    assert.ok(ran.outcome.costCny !== null && ran.outcome.costCny <= 0.1 + 1e-12);
  });

  it('花费：连续断流重试，每次全额记预留，总花费始终不超过上限', async () => {
    // 首跑前检查提出的反例：断流后按原预留重发同一请求体，第二次断流不能把总花费推过上限。
    for (const limit of [0.1, 0.15, 0.2, 0.3]) {
      const script = inline(`retry-chain-${String(limit)}`, [
        { reply: { kind: 'drop', afterBytes: 30 } },
        { reply: { kind: 'drop', afterBytes: 30 } },
        { reply: { kind: 'drop', afterBytes: 30 } },
        { reply: { kind: 'message', content: '好' } },
      ]);
      const ran = await runScript(
        `retry-chain-${String(limit)}`,
        { ...DEFAULT_LIMITS, maxCostCny: limit },
        { script, worldDts: SHORT_DTS },
      );
      assertRecord(ran);
      const settled = ran.of('llm.attempt').reduce((sum, a) => {
        assert.ok(a.body.settledCny !== null);
        return sum + a.body.settledCny;
      }, 0);
      assert.ok(settled <= limit + 1e-12, `上限 ${String(limit)}：结算合计 ${String(settled)}`);
      assert.ok(ran.outcome.costCny !== null && ran.outcome.costCny <= limit + 1e-12);
    }
  });

  for (const status of [429, 503] as const) {
    it(`花费：HTTP 200 流内 ${String(status)} 重试按实际 reserve 计入护栏，紧预算不超限`, async () => {
      const script = inline(`stream-http-${String(status)}`, [{ reply: { kind: 'message', content: '好' } }]);
      const scriptedFetch = createScriptedFetch(script, 11);
      let calls = 0;
      const rawErrorFetch: typeof fetch = (input, init) => {
        calls += 1;
        if (calls > 1) return scriptedFetch(input, init);
        const bytes = new TextEncoder().encode(
          `data: ${JSON.stringify({ error: { message: '上游流内限流或故障', status } })}\n\n`,
        );
        return Promise.resolve(
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(bytes);
                controller.close();
              },
            }),
            { status: 200 },
          ),
        );
      };
      const ran = await runScript(
        `stream-http-${String(status)}`,
        { ...DEFAULT_LIMITS, maxCostCny: 0.1 },
        { script, worldDts: SHORT_DTS, fetch: rawErrorFetch },
      );
      assertRecord(ran);
      assert.equal(stopOf(ran), 'cost-budget');
      assert.equal(ran.of('llm.request').length, 1);
      assert.deepEqual(
        ran.of('llm.attempt').map((a) => [a.body.outcome, a.body.charge, a.body.failure?.code]),
        [['stopped-by-guard', 'reserve', status === 429 ? 'http_429' : 'http_5xx']],
      );
      const request1 = ran.of('llm.request')[0];
      assert.ok(request1 !== undefined);
      assert.equal(ran.of('llm.attempt')[0]?.body.settledCny, request1.body.reserve.cny);
      assert.ok(ran.outcome.costCny !== null && ran.outcome.costCny <= 0.1 + 1e-12);
      const costGuard = ran.of('guard').find((g) => g.body.name === 'cost' && g.body.action === 'stop');
      assert.ok(costGuard !== undefined);
      assert.equal(costGuard.turn, 1);
      assert.equal(costGuard.body.value, 0);
      assert.equal(costGuard.body.limit, 2_000);
    });
  }

  it('外部取消（Ctrl-C）→ stop cancelled', async () => {
    const controller = new AbortController();
    controller.abort();
    const script = inline('cancel', [{ reply: { kind: 'message', content: '好' } }]);
    const ran = await runScript('cancel', DEFAULT_LIMITS, { script, signal: controller.signal });
    assertRecord(ran);
    assert.equal(stopOf(ran), 'cancelled');
  });

  it('卡死：同名同参数同结果第 3 次提醒（事实行）、第 5 次 stop stuck', async () => {
    const read = {
      reply: { kind: 'message' as const, content: null, toolCalls: [{ name: 'read_code', arguments: {} }] },
    };
    const script = inline('stuck', [
      { reply: { kind: 'message', content: null, toolCalls: [WRITE] } },
      read,
      read,
      read,
      { ...read, expect: { lastUserIncludes: ['同一工具已连续 3 次'] } },
      read,
    ]);
    const ran = await runScript('stuck', DEFAULT_LIMITS, { script });
    assertRecord(ran);
    assert.equal(stopOf(ran), 'stuck');
    assert.deepEqual(
      ran.of('guard').map((g) => [g.body.name, g.body.action, g.body.value]),
      [
        ['stuck', 'warn', 3],
        ['stuck', 'warn', 4],
        ['stuck', 'stop', 5],
      ],
    );
  });

  it('同错重复反馈（R3）：不同参数同类错误连续 2 次提醒、6 次 stop stuck', async () => {
    const miss = (find: string) => ({
      reply: {
        kind: 'message' as const,
        content: null,
        toolCalls: [
          {
            name: 'edit_code',
            arguments: { edits: [{ find, replace: 'export default function build(w: World): void {}' }] },
          },
        ],
      },
    });
    const script = inline('same-error', [
      miss('missing-a'),
      miss('missing-b'),
      { ...miss('missing-c'), expect: { lastUserIncludes: ['连续 2 次同类错误'] } },
      miss('missing-d'),
      miss('missing-e'),
      miss('missing-f'),
    ]);
    const ran = await runScript('same-error', DEFAULT_LIMITS, { script });
    assertRecord(ran);
    assert.equal(stopOf(ran), 'stuck');
    assert.deepEqual(
      ran.of('guard').map((g) => [g.body.name, g.body.action, g.body.value, g.body.limit]),
      [
        ['stuck', 'warn', 2, 6],
        ['stuck', 'warn', 3, 6],
        ['stuck', 'warn', 4, 6],
        ['stuck', 'warn', 5, 6],
        ['stuck', 'stop', 6, 6],
      ],
    );
    const facts = ran.of('facts');
    const warningFacts = facts.filter((event) => ran.blobText(event.body.text.sha256).includes('连续 2 次同类错误'));
    assert.equal(warningFacts.length, 1);
    assert.match(ran.blobText(warningFacts[0]?.body.text.sha256 ?? ''), /先读错误与相关代码\/调整策略/);
    // run.start 现在也持久化 replayInputs（variant / model）。
    const start = ran.of('run.start')[0];
    assert.ok(start !== undefined);
    assert.ok(start.body.replayInputs !== undefined);
    assert.equal(start.body.replayInputs.variant, 'base');
    assert.equal(start.body.replayInputs.model, 'deepseek-flash');
  });

  it('宿主缺陷（没有 bwrap）→ stop sandbox-unsupported', async () => {
    const script = inline('unsupported', [
      { reply: { kind: 'message', content: null, toolCalls: [WRITE, { name: 'check_code', arguments: {} }] } },
    ]);
    const ran = await runScript('unsupported', DEFAULT_LIMITS, {
      script,
      runCode: () => Promise.resolve({ kind: 'unsupported', reason: '没有 bwrap' }),
    });
    assertRecord(ran);
    assert.equal(stopOf(ran), 'sandbox-unsupported');
  });

  it('不可预期的异常：写 run.end internal-error 与 trace、补齐工具配对，再抛出', async () => {
    const script = inline('throws', [
      {
        reply: {
          kind: 'message',
          content: null,
          toolCalls: [WRITE, { name: 'check_code', arguments: {} }, { name: 'read_code', arguments: {} }],
        },
      },
    ]);
    await assert.rejects(
      runScript('throws', DEFAULT_LIMITS, { script, runCode: () => Promise.reject(new Error('意外')) }),
      /意外/,
    );
    const reader = openRunDir(join(ROOT, 'run-throws'));
    const events = reader.events();
    const end = events.at(-1);
    assert.ok(end?.type === 'run.end');
    assert.equal(end.body.stopReason, 'internal-error');
    assert.ok(existsSync(join(ROOT, 'run-throws', 'trace.json')));
    const calls = events.filter((event) => event.type === 'tool.call');
    const results = events.filter((event) => event.type === 'tool.result');
    assert.deepEqual(
      results.map((event) => [event.body.callId, event.body.status]),
      calls.map((event, index) => [event.body.callId, index === 0 ? 'ok' : index === 1 ? 'internal-error' : 'stopped']),
    );
    const failing = results[1];
    assert.ok(failing !== undefined);
    const text = new TextDecoder().decode(reader.blob(failing.body.text.sha256));
    assert.match(text, /工具执行异常（internal-error）：意外/);
    const skipped = results[2];
    assert.ok(skipped !== undefined);
    assert.match(
      new TextDecoder().decode(reader.blob(skipped.body.text.sha256)),
      /本轮已停止（internal-error），未执行/,
    );
  });

  it('limit = 0 关闭花费护栏：照常请求与结算', async () => {
    const script = inline('free', [
      { reply: { kind: 'message', content: '想' } },
      { reply: { kind: 'message', content: '想' } },
      { reply: { kind: 'message', content: '想' } },
    ]);
    const ran = await runScript('free', { ...DEFAULT_LIMITS, maxCostCny: 0 }, { script });
    assertRecord(ran);
    assert.equal(stopOf(ran), 'no-tool');
    assert.ok(ran.outcome.costCny !== null && ran.outcome.costCny > 0);
    assert.equal(ran.of('llm.request')[0]?.body.reserve.maxTokens, 40_000);
  });

  it('GPT 特许请求与记录：low、无输出上限、不套DeepSeek费用、事实行明示未计费', async () => {
    const script = inline('sol-unmetered', [
      { reply: { kind: 'message', content: '开始' } },
      { reply: { kind: 'message', content: '继续' } },
      { reply: { kind: 'message', content: '结束' } },
    ]);
    const ran = await runScript(
      'sol-unmetered',
      { ...DEFAULT_LIMITS, maxCostCny: 0 },
      { script, model: 'gpt-6.1-sol' },
    );
    assert.equal(ran.outcome.costCny, null);
    assert.equal(ran.request(1).model, 'gpt-6.1-sol');
    assert.equal(ran.request(1).reasoning_effort, 'low');
    assert.equal(ran.request(1).max_tokens, undefined);
    assert.equal(ran.of('run.start')[0]?.body.accounting, 'unmetered');
    assert.ok(ran.of('llm.attempt').every((a) => a.body.charge === 'unmetered' && a.body.settledCny === null));
    assert.ok(ran.of('llm.response').every((r) => r.body.outcome !== 'ok' || r.body.cny === null));
    assert.match(ran.blobText(ran.of('facts')[0]!.body.text.sha256), /未计费，无金额限制/);
    assert.equal(deriveTrace(ran.events).totals.costCny, null);
    assert.equal(deriveTrace(ran.events.filter((e) => e.type !== 'run.end')).totals.costCny, null);
    await assert.rejects(runScript('sol-invalid', DEFAULT_LIMITS, { script, model: 'gpt-6.1-sol' }), /关闭金额限制/);
  });
});

describe('runner 重试快照与生命周期兜底', () => {
  it('重试时按发送前快照计算预留与护栏指标：新增工具结果与图片不丢失', async () => {
    const script = inline('retry-snapshot', [
      {
        reply: {
          kind: 'message',
          content: null,
          toolCalls: [
            { name: 'write_code', arguments: { code: 'export default function build(w: World): void {}\n' } },
            { name: 'check_code', arguments: {} },
            { name: 'view_building', arguments: {} },
          ],
        },
      },
      { reply: { kind: 'drop', afterBytes: 30 } },
      { reply: { kind: 'message', content: null, toolCalls: [{ name: 'submit', arguments: { note: '完成' } }] } },
    ]);
    const calibration = await runScript('retry-snapshot-cal', DEFAULT_LIMITS, { script });
    const firstAttempt = calibration.of('llm.attempt').find((a) => a.turn === 1 && a.body.outcome === 'ok');
    assert.ok(firstAttempt !== undefined);
    const settledCny = firstAttempt.body.settledCny;
    assert.ok(settledCny !== null);
    const secondRequest = calibration.of('llm.request').at(1);
    assert.ok(secondRequest !== undefined);
    const inputUpper = secondRequest.body.reserve.inputUpper;
    assert.ok(inputUpper !== null);
    assert.equal(secondRequest.body.images, 2);

    const OCTA = 1e8;
    const missWeight = PRICING.peak.cacheMiss * 100;
    const outputWeight = PRICING.peak.output * 100;
    const limitOcta =
      Math.round(settledCny * OCTA) + 2 * inputUpper * missWeight + 40_000 * outputWeight + 1_500 * outputWeight;
    const limitCny = (limitOcta + 0.25) / OCTA;
    const ran = await runScript('retry-snapshot-limit', { ...DEFAULT_LIMITS, maxCostCny: limitCny }, { script });
    assertRecord(ran);
    assert.equal(stopOf(ran), 'cost-budget');
    const requests = ran.of('llm.request');
    assert.equal(requests.length, 2);
    const limitedRequest = requests.at(1);
    assert.ok(limitedRequest !== undefined);
    assert.equal(limitedRequest.body.reserve.inputUpper, inputUpper);
    assert.equal(limitedRequest.body.reserve.maxTokens, 40_000);
    assert.equal(limitedRequest.body.images, 2);
    const costGuard = ran.of('guard').find((g) => g.body.name === 'cost' && g.body.action === 'stop');
    assert.ok(costGuard !== undefined);
    assert.equal(costGuard.turn, 2);
    // 预留本身因 maxTokens < 2000 返回 stop，cost 护栏按既有语义记 plannedMaxTokens=0。
    assert.equal(costGuard.body.value, 0);
    assert.equal(costGuard.body.limit, 2_000);
    const turn2Attempts = ran
      .of('llm.attempt')
      .filter((a) => a.turn === 2)
      .map((a) => [a.body.outcome, a.body.charge]);
    assert.deepEqual(turn2Attempts, [['stopped-by-guard', 'reserve']]);
    assert.equal(ran.of('llm.attempt').find((a) => a.turn === 2)?.body.settledCny, limitedRequest.body.reserve.cny);
  });

  const LIFECYCLE_VERSIONS: ExternalVersions = {
    git: { commit: 'test', dirty: false, diff: null },
    node: '24',
    precheck: 'p',
    sandbox: 's',
    target: 'modeling',
    modelingApi: 2,
    modelingDts: 'd',
    modelFormat: 2,
  };
  const unusedClient: ChatClient = {
    complete: () => Promise.reject(new Error('client 不应被调用')),
  };
  const lifecycleSession = (): TargetSession => ({
    runTools: () =>
      Promise.resolve({
        toolMessages: [],
        images: [],
        summaries: [],
        measures: null,
        stop: null,
        submitted: false,
      }),
    formatFacts: () => '事实',
    deliver: () => Promise.reject(new Error('不应交付')),
    finish: () => ({}),
  });
  const lifecycleTarget = (over: Partial<RunnerTarget> = {}): RunnerTarget => ({
    kind: 'modeling',
    factsFormat: 1,
    tools: [],
    system: () => 'system',
    create: () => lifecycleSession(),
    ...over,
  });
  const lifecycleInput = {
    task: { raw: '任务', fed: '任务', source: null },
    seed: 1,
    limits: { maxTurns: 4, maxCostCny: 3.5, wallMs: 60_000, submitWindow: 1 },
    mode: 'script' as const,
    variant: 'base' as const,
    config: null,
  };

  it('selection-v3 隔离看图单独预留、共同结算，失效回执和越权工具均不污染主线', async () => {
    const encoded = Buffer.from(PNG).toString('base64');
    const images = ['iso-se', 'north', 'interior'].map((view) => ({ view, url: 'data:image/png;base64,' + encoded }));
    const isolated = observerMessages(images);
    const tool = {
      type: 'function' as const,
      function: { name: 'model_step', description: '主线私有工具', parameters: {} },
    };
    let checks = 0;
    const target = lifecycleTarget({
      tools: [tool],
      create: () => ({
        ...lifecycleSession(),
        observer: () => (++checks === 2 ? { messages: isolated, note: observationNote } : undefined),
        runTools: (calls, invalid, context) => {
          assert.equal(calls.length, 0, '隔离请求的工具调用不得送入目标');
          return lifecycleSession().runTools(calls, invalid, context);
        },
      }),
    });
    const script = inline('isolated-vision', [
      { reply: { kind: 'message', content: '作者私有历史' } },
      {
        reply: {
          kind: 'message',
          content: '观察原文不可透传',
          toolCalls: [{ name: 'model_step', arguments: { secret: 777 } }],
        },
      },
      { reply: { kind: 'message', content: '继续' } },
      { reply: { kind: 'message', content: '结束' } },
    ]);
    const time = createVirtualTime();
    const client = createClient({
      config: { baseUrl: 'https://mock.invalid', apiKey: 'test-key', timeoutMs: 600_000 },
      fetch: createScriptedFetch(script, 11),
      sleep: time.sleep,
      clock: time.clock,
    });
    const outcome = await runRun(
      { ...lifecycleInput, variant: 'studio', visualProtocol: 'selection-v3', limits: DEFAULT_LIMITS },
      {
        target,
        client,
        store: createRunDir(ROOT, script.name),
        clock: time.clock,
        countTokens: (text) => text.length,
        versions: LIFECYCLE_VERSIONS,
      },
    );
    const reader = openRunDir(outcome.dir);
    const events = reader.events();
    const requests = events.filter((e) => e.type === 'llm.request');
    const bodies = requests.map((e) => JSON.parse(new TextDecoder().decode(reader.request(e.seq))) as ChatRequest);
    assert.equal(outcome.stopReason, 'no-tool');
    // 只有三轮作者回复触发 no-tool，观察轮既不累加也不重置连续次数。
    assert.equal(outcome.turns, 4);
    assert.deepEqual(
      requests.map((e) => e.body.images),
      [0, 3, 0, 0],
    );
    const observer = requests[1]?.body;
    assert.ok(observer);
    assert.equal(observer.imageBytes, encoded.length * 3);
    const observerRequest = bodies[1];
    assert.ok(observerRequest);
    assert.deepEqual(observerRequest.messages, isolated);
    assert.deepEqual(observerRequest.tools, []);
    assert.deepEqual(observerRequest.response_format, { type: 'json_object' });
    const author = bodies[2];
    assert.ok(author);
    assert.deepEqual(author.tools, [tool]);
    assert.equal(author.response_format, undefined);
    assert.deepEqual(author.messages.slice(0, 2), bodies[0]?.messages);
    assert.match(JSON.stringify(author.messages), /作者私有历史/u);
    assert.match(JSON.stringify(author.messages), /隔离观察结果格式无效/u);
    assert.doesNotMatch(JSON.stringify(author.messages), /观察原文不可透传|secret|data:image|iso-se/u);

    const responses = events.filter((e) => e.type === 'llm.response');
    const first = responses[0]?.body;
    assert.ok(first?.outcome === 'ok');
    const added = author.messages.slice(2);
    const fresh = newContent(added);
    assert.equal(requests[2]?.body.reserve.inputUpper, first.usage.prompt_tokens + fresh.bytes + 32 * added.length);
    assert.equal(observerRequest.max_tokens, 2000);
    assert.equal(observer.reserve.maxTokens, 2000);
    const isolatedInput = newContent(isolated);
    assert.equal(
      observer.reserve.inputUpper,
      isolatedInput.bytes + 32 * isolated.length + 1024 * isolatedInput.images + 2048,
    );
    assert.equal(
      observer.reserve.cny,
      costOf({
        prompt_cache_hit_tokens: 0,
        prompt_cache_miss_tokens: observer.reserve.inputUpper,
        completion_tokens: 2000,
      }),
    );
    const costs = responses.map((e) => {
      assert.ok(e.body.outcome === 'ok');
      return Math.round(costOf(e.body.usage) * 1e8);
    });
    assert.ok((costs[1] ?? 0) > 0);
    assert.equal(outcome.costCny, costs.reduce((sum, c) => sum + c, 0) / 1e8);
    assert.equal(deriveTrace(events).totals.costCny, outcome.costCny);
  });

  function trackedStore(inner: RunWriter, failOn?: EventType): RunWriter & { readonly closedCount: number } {
    let closed = 0;
    const wrapped: RunWriter & { readonly closedCount: number } = {
      dir: inner.dir,
      runId: inner.runId,
      get closedCount() {
        return closed;
      },
      append<T extends EventType>(type: T, turn: number | null, body: EventBody<T>): number {
        if (type === failOn) throw new Error(`append ${type} 失败`);
        return inner.append(type, turn, body);
      },
      putBlob(bytes: Uint8Array) {
        return inner.putBlob(bytes);
      },
      writeDelivery(files: Parameters<RunWriter['writeDelivery']>[0]) {
        inner.writeDelivery(files);
      },
      close() {
        closed += 1;
        inner.close();
      },
    };
    return wrapped;
  }

  async function exerciseLifecycle(
    label: string,
    options: {
      readonly target: RunnerTarget;
      readonly versions?: ExternalVersions;
      readonly failOn?: EventType;
      readonly overrides?: Partial<RunnerInput>;
      /** run.start 是否已成功写入（决定是否允许/需要 run.end 与 trace）。 */
      readonly started: boolean;
      readonly error: RegExp;
    },
  ): Promise<void> {
    const store = trackedStore(createRunDir(ROOT, `life-${label}`), options.failOn);
    await assert.rejects(
      runRun(
        { ...lifecycleInput, ...options.overrides },
        {
          target: options.target,
          client: unusedClient,
          store,
          clock: () => 0,
          countTokens: (text) => text.length,
          versions: options.versions ?? LIFECYCLE_VERSIONS,
        },
      ),
      options.error,
    );
    assert.equal(store.closedCount, 1, '失败也必须关闭 store');
    let events: readonly Event[];
    try {
      events = openRunDir(store.dir).events();
    } catch {
      events = [];
    }
    if (!options.started) {
      assert.equal(
        events.some((event) => event.type === 'run.start'),
        false,
      );
      assert.equal(
        events.some((event) => event.type === 'run.end'),
        false,
        '早失败不得留下孤立 run.end',
      );
      assert.equal(existsSync(join(store.dir, 'trace.json')), false, '早失败不得写无 run.start 的 trace');
    } else {
      const end = events.at(-1);
      assert.ok(end?.type === 'run.end');
      assert.equal(end.body.stopReason, 'internal-error');
      const trace = JSON.parse(readFileSync(join(store.dir, 'trace.json'), 'utf8')) as {
        readonly stopReason: string;
      };
      assert.equal(trace.stopReason, 'internal-error');
    }
  }

  it('墙钟在 check 长调用中途到点：signal 透传到 runCode，后续工具补 stopped 配对', async () => {
    let observedSignal: AbortSignal | undefined;
    const script = inline('wall-check', [
      {
        reply: {
          kind: 'message',
          content: null,
          toolCalls: [
            { name: 'write_code', arguments: { code: 'export default function build(w: World): void {}\n' } },
            { name: 'check_code', arguments: {} },
            { name: 'read_code', arguments: {} },
          ],
        },
      },
    ]);
    const ran = await runScript(
      'wall-check',
      { ...DEFAULT_LIMITS, wallMs: 60_000 },
      {
        script,
        wallTimer: true,
        runCode: (_input, options) => {
          observedSignal = options?.signal;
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
      },
    );
    assert.equal(stopOf(ran), 'wall');
    assert.equal(observedSignal?.aborted, true);
    assert.equal(ran.of('check.result').length, 0);
    assert.deepEqual(
      ran.of('tool.result').map((event) => [event.body.name, event.body.status]),
      [
        ['write_code', 'ok'],
        ['check_code', 'cancelled'],
        ['read_code', 'stopped'],
      ],
    );
    assert.deepEqual(
      ran.of('tool.call').map((event) => event.body.callId),
      ran.of('tool.result').map((event) => event.body.callId),
    );
  });

  it('交付渲染途中墙钟到点：signal 透传、放弃交付且不写 delivery 事件', async () => {
    const script = inline('wall-deliver', [
      {
        reply: {
          kind: 'message',
          content: null,
          toolCalls: [
            { name: 'write_code', arguments: { code: 'export default function build(w: World): void {}\n' } },
            { name: 'check_code', arguments: {} },
            { name: 'submit', arguments: { note: '完成' } },
          ],
        },
      },
    ]);
    let renderSignal: AbortSignal | undefined;
    const ran = await runScript(
      'wall-deliver',
      { ...DEFAULT_LIMITS, wallMs: 60_000 },
      {
        script,
        wallTimer: true,
        render: (_archive, _request, options) => {
          renderSignal = options?.signal;
          return new Promise<RenderResult>((_resolve, reject) => {
            options?.signal?.addEventListener(
              'abort',
              () => {
                reject(new DOMException('aborted', 'AbortError'));
              },
              { once: true },
            );
          });
        },
      },
    );
    assert.equal(stopOf(ran), 'wall');
    assert.equal(renderSignal?.aborted, true);
    assert.equal(ran.outcome.delivery, null);
    assert.equal(ran.of('delivery').length, 0);
    assert.equal(existsSync(join(ROOT, 'run-wall-deliver', 'delivery')), false);
    const trace = JSON.parse(readFileSync(join(ROOT, 'run-wall-deliver', 'trace.json'), 'utf8')) as {
      readonly delivered: boolean;
      readonly stopReason: string | null;
    };
    assert.equal(trace.delivered, false);
    assert.equal(trace.stopReason, 'wall');
  });

  it('run.start 之前的早失败不写 run.end/trace；之后失败写 internal-error、关闭 store 并保留原异常', async () => {
    await exerciseLifecycle('target-mismatch', {
      target: lifecycleTarget(),
      versions: { ...LIFECYCLE_VERSIONS, target: 'voxel' } as unknown as ExternalVersions,
      started: false,
      error: /target 与 versions\.target 不一致/,
    });
    await exerciseLifecycle('system-throws', {
      target: lifecycleTarget({
        system: () => {
          throw new Error('system boom');
        },
      }),
      started: false,
      error: /system boom/,
    });
    await exerciseLifecycle('gpt-unmetered', {
      target: lifecycleTarget(),
      overrides: { model: 'gpt-6.1-sol' },
      started: false,
      error: /关闭金额限制/,
    });
    await exerciseLifecycle('limits-invalid', {
      target: lifecycleTarget(),
      overrides: { limits: { ...lifecycleInput.limits, maxTurns: 3 } },
      error: /Too small|Invalid|maxTurns|expected/i,
      started: false,
    });
    await exerciseLifecycle('append-start', {
      target: lifecycleTarget(),
      failOn: 'run.start',
      started: false,
      error: /append run\.start 失败/,
    });
    await exerciseLifecycle('create-throws', {
      target: lifecycleTarget({
        create: () => {
          throw new Error('create boom');
        },
      }),
      started: true,
      error: /create boom/,
    });
    await exerciseLifecycle('append-prompt', {
      target: lifecycleTarget(),
      failOn: 'prompt.system',
      started: true,
      error: /append prompt\.system 失败/,
    });
    await exerciseLifecycle('append-seed', {
      target: lifecycleTarget(),
      overrides: { initialDraft: { code: 'export default function build(w: World): void {}\n' } },
      failOn: 'code.version',
      started: true,
      error: /append code\.version 失败/,
    });
  });
});

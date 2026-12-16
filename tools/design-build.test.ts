/**
 * design:build 的单元测试：dry-run 读取 artifacts、fixed 权威、gates / 题面截取；
 * 缺文件 / 非法 gates / 非法 session；--live 未确认时不创建 client。
 * 全部离线：不读真实配置、不创建 Chrome、不跑 bwrap。
 */

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';

import { loadRegistry } from '@pg/blocks/load';
import type { Config } from '@pg/config';
import { writeArchive } from '@pg/core/archive';
import { API_VERSION, createWorld } from '@pg/geometry';
import { exampleRequirements, exampleScheme } from '@pg/interaction/example';
import { DesignScheme } from '@pg/interaction/schema';
import { DEFAULT_SESSION_ROOT } from '@pg/interaction/store';
import type { ChatClient } from '@pg/llm/client';

import { runDesignAgent } from './design-agent.ts';
import { buildSeedCode } from './build-seed.ts';
import type { DesignBuildStartInfo } from './design-build-runner.ts';
import { startDesignBuild } from './design-build-runner.ts';
import {
  DESIGN_BUILD_USAGE,
  DesignBuildError,
  designRunLimits,
  designRunnerInput,
  parseDesignBuildArgs,
  readDesignSession,
  runDesignBuild,
} from './design-build.ts';
import type { DesignBuildDeps, DesignBuildIo } from './design-build.ts';

interface Capture {
  readonly io: DesignBuildIo;
  readonly out: string[];
  readonly err: string[];
}

function capture(): Capture {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: {
      stdout: (line) => {
        out.push(line);
      },
      stderr: (line) => {
        err.push(line);
      },
    },
    out,
    err,
  };
}

const silent: DesignBuildIo = { stdout: () => undefined, stderr: () => undefined };

async function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'pg-design-build-'));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** 用离线示例写出真实 artifacts，确保测试读的是设计层的实际格式。 */
async function exampleSession(root: string, id = 'ses-design-build'): Promise<string> {
  const code = await runDesignAgent(['--example', '--out', root, '--session', id], { io: silent });
  assert.equal(code, 0);
  return join(root, id);
}

function liveConfig(overrides: Partial<Config> = {}): Config {
  return {
    llm: { baseUrl: 'http://127.0.0.1:1', apiKey: '', model: 'deepseek-flash', timeoutMs: 1000 },
    maxRunCostCny: 0,
    liveConfirm: false,
    ...overrides,
  };
}

test('--dry-run 读取 design / task / gates，装配 fixed authority，且不读配置、不创建 client', async () => {
  await withTempDir(async (root) => {
    const dir = await exampleSession(root);
    const captured = capture();
    let configCalls = 0;
    let clientCalls = 0;
    const deps: DesignBuildDeps = {
      io: captured.io,
      loadConfig: () => {
        configCalls += 1;
        throw new Error('dry-run 不应读取配置');
      },
      createLiveClient: () => {
        clientCalls += 1;
        throw new Error('dry-run 不应创建 client');
      },
    };

    const code = await runDesignBuild(['--dry-run', '--session-dir', dir], deps);
    assert.equal(code, 0);
    assert.equal(configCalls, 0);
    assert.equal(clientCalls, 0);
    assert.equal(captured.err.length, 0);

    const text = captured.out.join('\n');
    assert.match(text, /designAuthority: fixed/);
    assert.match(text, /variant: craft-small/);
    assert.match(text, /gates: .*"reachAll":true/);
    assert.match(text, /gates: .*"structureSpans"/);
    assert.match(text, /runId: \d{8}-\d{6}-build-task-[0-9a-f]{6}/);
    assert.match(text, /limits: .*"maxCostCny":3.5/);
    assert.match(text, /design\.md: .*（\d+ 字符）/);
    assert.match(text, /build-task\.md: .*原文 \d+ 字符；fed \d+ 字符/);
    assert.match(text, /buildSheet objects: \d+ \[/);
    assert.match(text, /buildSheet musts: \d+ \[/);
    assert.match(text, /buildSheet datum: 楼板顶 y-?\d+；站立面 y-?\d+；室外地面 y-?\d+；入口 /);
    assert.match(text, /buildSheet conflicts: \d+ \[/);
    assert.match(text, /build-sheet\.json: .*build-sheet\.json/);
    assert.match(text, /build-sheet\.md: .*build-sheet\.md/);
    assert.match(text, /seed code: [1-9]\d* 字符/);

    const session = readDesignSession(dir);
    const raw = await readFile(join(dir, 'build-task.md'), 'utf8');
    const gates = JSON.parse(await readFile(join(dir, 'gates.json'), 'utf8')) as unknown;
    assert.equal(session.taskRaw, raw);
    assert.ok(session.taskFed.startsWith('# 稻田茶亭'));
    assert.match(session.taskFed, /## 四、验收与自由发挥/);
    assert.deepEqual(session.gates, gates);
    assert.ok(session.spec.schemeId.length > 0);
    assert.equal(session.buildSheet.expectedObjects.length, session.buildSheet.objects.length);
    assert.ok(
      text.includes(
        `buildSheet objects: ${String(session.buildSheet.objects.length)} [${session.buildSheet.objects.map((object) => object.id).join(', ')}]`,
      ),
    );
    assert.ok(text.includes(`buildSheet musts: ${String(session.buildSheet.musts.length)} [`));
    assert.ok(text.includes(`buildSheet datum: ${session.buildSheet.datum.summary}`));
    assert.ok(
      text.includes(
        `buildSheet conflicts: ${String(session.buildSheet.conflicts.length)} [${session.buildSheet.conflicts.map((conflict) => conflict.id).join(', ')}]`,
      ),
    );

    const artifactJson = JSON.parse(await readFile(join(dir, 'build-sheet.json'), 'utf8')) as {
      readonly schemaVersion?: unknown;
      readonly tool?: unknown;
      readonly markdown?: unknown;
    };
    assert.equal(artifactJson.schemaVersion, 2);
    assert.equal(artifactJson.tool, 'build-sheet');
    assert.equal(artifactJson.markdown, undefined);
    assert.ok((await readFile(join(dir, 'build-sheet.md'), 'utf8')).includes('# BuildSheet'));

    const verifiedSchemes = Object.keys(session.verifiedMapping.schemes);
    const verifiedMusts = verifiedSchemes.reduce(
      (total, schemeId) => total + Object.keys(session.verifiedMapping.schemes[schemeId] ?? {}).length,
      0,
    );
    assert.ok(
      text.includes(`verified mapping: ${String(verifiedSchemes.length)} scheme(s), ${String(verifiedMusts)} must(s)`),
    );
    assert.ok(text.includes(`verified-must-map.json: ${join(dir, 'verified-must-map.json')}`));
    const verifiedArtifact = JSON.parse(await readFile(join(dir, 'verified-must-map.json'), 'utf8')) as {
      readonly tool?: unknown;
    };
    assert.equal(verifiedArtifact.tool, 'verified-must-map');
    assert.deepEqual(verifiedArtifact, session.verifiedMapping);

    // 旧文件不能被当作当前映射：readDesignSession 只从 spec 重新派生。
    await writeFile(
      join(dir, 'verified-must-map.json'),
      `${JSON.stringify({
        schemaVersion: 1,
        tool: 'verified-must-map',
        mapping: 'verified',
        schemes: { stale: { 'must-stale': ['wall:f1'] } },
      })}\n`,
      'utf8',
    );
    const reread = readDesignSession(dir);
    assert.deepEqual(reread.verifiedMapping, session.verifiedMapping);
    assert.equal('stale' in reread.verifiedMapping.schemes, false);

    const options = parseDesignBuildArgs(['--dry-run', '--session-dir', dir]);
    const input = designRunnerInput(session, {
      seed: options.seed,
      limits: designRunLimits(options),
      config: null,
    });
    assert.equal(input.task.raw, session.taskRaw);
    assert.equal(input.task.fed, session.taskFed);
    assert.equal(input.task.source, session.taskPath);
    assert.equal(input.initialDesign, session.design);
    assert.equal(input.initialBuildSheet, session.buildSheet.markdown);
    assert.equal(input.designAuthority, 'fixed');
    assert.equal(input.variant, 'craft-small');
    assert.equal(input.mode, 'live');
    assert.equal(input.seed, 0);
    assert.deepEqual(input.limits, { maxCostCny: 3.5, maxTurns: null, wallMs: 2_400_000, submitWindow: 3 });

    // BuildSheet → 施工骨架作为 initialDraft 注入；同一合同确定性生成。
    const seedCode = buildSeedCode(session.buildSheet, session.spec);
    assert.ok(seedCode !== null);
    assert.deepEqual(input.initialDraft, { code: seedCode });
    assert.match(input.initialDraft.code, /export default function build\(w: World\): void/);
    assert.match(input.initialDraft.code, /w\.floorPlate\(/);
    assert.match(input.initialDraft.code, /w\.walls\(/);
    assert.match(input.initialDraft.code, /w\.opening\(/);
    // 示例方案是 gable 屋面：BuildSheet 无 ridge 字段，种子按内部矩形 12×10 推导 ridge x。
    assert.match(input.initialDraft.code, /w\.roof\(/);
    assert.match(input.initialDraft.code, /kind: 'gable',\n {4}ridge: 'x',/);
    assert.match(input.initialDraft.code, /由内部矩形 12×10 按 design-expand width>=depth 规则推导/);
    assert.doesNotMatch(input.initialDraft.code, /屋面方向不确定/);

    // 没有可用结构对象时不塞空骨架，设计→构建仍可走原路径。
    const emptyInput = designRunnerInput(
      { ...session, buildSheet: { ...session.buildSheet, objects: [] } },
      { seed: options.seed, limits: designRunLimits(options), config: null },
    );
    assert.equal(emptyInput.initialDraft, undefined);
  });
});

test('readDesignSession 从 session.json 解析匹配 spec 的 confirmed scheme，seed 恢复墙厚并传入 runner input', async () => {
  await withTempDir(async (root) => {
    const dir = await exampleSession(root, 'ses-confirmed-scheme');
    const base = exampleScheme();
    const scheme = DesignScheme.parse({
      ...base,
      meta: { ...base.meta, status: 'confirmed' },
      // 只改变墙厚，墙顶保持在檐口 y=5，不能扩到屋脊 y=8。
      elements: base.elements.map((element) => (element.kind === 'wall' ? { ...element, thickness: 2 } : element)),
    });
    await writeFile(
      join(dir, 'session.json'),
      `${JSON.stringify({ confirmedDesignRevision: 1, designs: [scheme] })}\n`,
      'utf8',
    );
    const session = readDesignSession(dir);
    assert.ok(session.confirmedScheme !== undefined && session.confirmedScheme !== null);
    assert.equal(session.confirmedScheme.meta.id, session.spec.schemeId);
    assert.equal(session.confirmedScheme.meta.revision, session.spec.schemeRevision);

    const code = buildSeedCode(session.buildSheet, session.spec, session.confirmedScheme);
    assert.ok(code !== null);
    assert.match(code, /thickness 2（来自 scheme）/);
    assert.match(code, /thickness: 2,/);
    assert.match(code, /height: 4,\n {4}thickness: 2,/);
    const options = parseDesignBuildArgs(['--dry-run', '--session-dir', dir]);
    const assembly = { seed: options.seed, limits: designRunLimits(options), config: null };
    const input = designRunnerInput(session, assembly);
    assert.deepEqual(input.initialDraft, { code });

    // 手工构造的旧 DesignSession 可以没有 confirmedScheme 字段：按无 scheme 回退 thickness 1。
    const legacySession = { ...session, confirmedScheme: undefined };
    const legacyInput = designRunnerInput(legacySession, assembly);
    assert.ok(legacyInput.initialDraft !== undefined);
    assert.match(legacyInput.initialDraft.code, /thickness 1（BuildSheet 未给墙厚）/);

    // confirmed revision 不匹配 / 非 confirmed / 坏 session.json：返回 null，不抛错。
    await writeFile(
      join(dir, 'session.json'),
      `${JSON.stringify({
        confirmedDesignRevision: 2,
        designs: [scheme, { ...scheme, meta: { ...scheme.meta, revision: 2 } }],
      })}\n`,
      'utf8',
    );
    assert.equal(readDesignSession(dir).confirmedScheme, null);
    await writeFile(
      join(dir, 'session.json'),
      `${JSON.stringify({
        confirmedDesignRevision: 1,
        designs: [{ ...scheme, meta: { ...scheme.meta, status: 'review' } }],
      })}\n`,
      'utf8',
    );
    assert.equal(readDesignSession(dir).confirmedScheme, null);
    await writeFile(join(dir, 'session.json'), '{not json\n', 'utf8');
    assert.equal(readDesignSession(dir).confirmedScheme, null);
  });
});

test('confirmedDesignRevision 严格校验：坏类型 / 不存在 revision 不回退 designs.at(-1)，也不污染 verified mapping；缺失字段兼容回退 spec revision', async () => {
  await withTempDir(async (root) => {
    const dir = await exampleSession(root, 'ses-confirmed-revision');
    const base = exampleScheme();
    const scheme = DesignScheme.parse({
      ...base,
      meta: { ...base.meta, status: 'confirmed' },
    });
    const writeSession = async (payload: Record<string, unknown>): Promise<void> => {
      await writeFile(join(dir, 'session.json'), `${JSON.stringify(payload)}\n`, 'utf8');
    };

    // 缺 confirmedDesignRevision 字段：按既有 contract 回退 spec.schemeRevision，并要求 status=confirmed。
    await writeSession({ designs: [scheme] });
    const fallback = readDesignSession(dir);
    assert.ok(fallback.confirmedScheme !== undefined && fallback.confirmedScheme !== null);
    assert.equal(fallback.confirmedScheme.meta.revision, fallback.spec.schemeRevision);

    // 显式 null 视为未确认：不得回退 spec revision，也不得污染 verified mapping。
    await writeSession({ confirmedDesignRevision: null, designs: [scheme] });
    assert.equal(readDesignSession(dir).confirmedScheme, null);
    await writeSession({
      confirmedDesignRevision: null,
      requirements: exampleRequirements(),
      designs: [scheme],
    });
    const unconfirmed = readDesignSession(dir);
    assert.equal(unconfirmed.confirmedScheme, null);
    assert.deepEqual(unconfirmed.verifiedMapping.schemes, {});
    const options = parseDesignBuildArgs(['--dry-run', '--session-dir', dir]);
    const unconfirmedInput = designRunnerInput(unconfirmed, {
      seed: options.seed,
      limits: designRunLimits(options),
      config: null,
    });
    assert.ok(unconfirmedInput.initialDraft !== undefined);
    assert.match(unconfirmedInput.initialDraft.code, /thickness 1（BuildSheet 未给墙厚）/);

    // 坏类型 / 非正整数：不得忽略后回退 spec revision。
    for (const bad of ['1', 1.5, 0, -1, true, { revision: 1 }] as const) {
      await writeSession({ confirmedDesignRevision: bad, designs: [scheme] });
      assert.equal(readDesignSession(dir).confirmedScheme, null, JSON.stringify(bad));
    }

    // 指向不存在的 revision：designs.at(-1) 恰好是 spec 版本的 confirmed scheme，也必须 fail closed。
    await writeSession({ confirmedDesignRevision: 2, designs: [scheme] });
    const missingRevision = readDesignSession(dir);
    assert.equal(missingRevision.confirmedScheme, null);

    // 同一坏场景下带 requirements 时 trustedVerifiedObjects 也不能采用末尾 design。
    await writeSession({
      confirmedDesignRevision: 2,
      requirements: exampleRequirements(),
      designs: [scheme],
    });
    const polluted = readDesignSession(dir);
    assert.equal(polluted.confirmedScheme, null);
    assert.deepEqual(polluted.verifiedMapping.schemes, {});

    // 有效 revision 时 planner 仍正常产出 verified mapping（证明上一条不是因缺少 requirements 恒空）。
    await writeSession({
      confirmedDesignRevision: 1,
      requirements: exampleRequirements(),
      designs: [scheme],
    });
    const trusted = readDesignSession(dir);
    assert.ok(trusted.confirmedScheme !== undefined && trusted.confirmedScheme !== null);
    assert.deepEqual(trusted.verifiedMapping.schemes['scheme-tea']?.['detail-d-eave'], ['roof']);

    // 命中 revision 但 schemeId 与 spec 不一致：不得采用。
    await writeSession({
      confirmedDesignRevision: 1,
      designs: [{ ...scheme, meta: { ...scheme.meta, status: 'confirmed', id: 'scheme-other' } }],
    });
    assert.equal(readDesignSession(dir).confirmedScheme, null);

    // 同 revision 出现多条设计：歧义 fail closed，不猜第一条/最后一条。
    await writeSession({ confirmedDesignRevision: 1, designs: [scheme, scheme] });
    assert.equal(readDesignSession(dir).confirmedScheme, null);
  });
});

test('缺文件 / 非法 gates / 非法 session / 缺节题面都返回 2', async () => {
  await withTempDir(async (root) => {
    const dir = await exampleSession(root, 'ses-broken');
    const missing = capture();
    await rm(join(dir, 'gates.json'));
    assert.equal(await runDesignBuild(['--dry-run', '--session-dir', dir], { io: missing.io }), 2);
    assert.ok(missing.err.some((line) => line.includes('gates.json 不存在')));

    const invalid = capture();
    await writeFile(join(dir, 'gates.json'), '{"reachAll":"yes"}\n', 'utf8');
    assert.equal(await runDesignBuild(['--dry-run', '--session-dir', dir], { io: invalid.io }), 2);
    assert.ok(invalid.err.some((line) => line.includes('gatesSchema')));

    const invalidSpec = capture();
    await writeFile(join(dir, 'build-spec.json'), '{"schemeId":"broken"}\n', 'utf8');
    assert.equal(await runDesignBuild(['--dry-run', '--session-dir', dir], { io: invalidSpec.io }), 2);
    assert.ok(invalidSpec.err.some((line) => line.includes('build-spec.json 不合 BuildSpec')));

    const badId = capture();
    assert.equal(await runDesignBuild(['--dry-run', '--session', '../escape', '--out', root], { io: badId.io }), 2);
    assert.ok(badId.err.some((line) => line.includes('非法 session id')));

    const noSession = capture();
    assert.equal(
      await runDesignBuild(['--dry-run', '--session', 'ses-not-there', '--out', root], { io: noSession.io }),
      2,
    );
    assert.ok(noSession.err.some((line) => line.includes('design.md 不存在')));

    const noSections = await exampleSession(root, 'ses-no-sections');
    const brokenTask = capture();
    await writeFile(join(noSections, 'build-task.md'), '# 缺节\n\n## 一、只有一节\n', 'utf8');
    assert.equal(await runDesignBuild(['--dry-run', '--session-dir', noSections], { io: brokenTask.io }), 2);
    assert.ok(brokenTask.err.some((line) => line.includes('无法截取一至四节')));
  });
});

async function confirmedSession(root: string, id: string): Promise<string> {
  const code = await runDesignAgent(
    ['--mock', 'tools/fixtures/design-agent-mock.json', '--out', root, '--session', id, '--answers', '["yes"]'],
    { io: silent },
  );
  assert.equal(code, 0);
  return join(root, id);
}

test('真实构建不会把待确认的草案或与已确认版本混装的简报交给模型', async () => {
  await withTempDir(async (root) => {
    const draft = await exampleSession(root, 'ses-draft');
    const dir = await confirmedSession(root, 'ses-confirmed');
    const captured = capture();
    let calls = 0;
    const deps: DesignBuildDeps = {
      io: captured.io,
      loadConfig: () => liveConfig({ liveConfirm: true }),
      createLiveClient: () => {
        calls += 1;
        throw new Error('不应创建 client');
      },
    };
    const run = (path: string) => runDesignBuild(['--live', '--session-dir', path], deps);
    assert.equal(await run(draft), 2);
    assert.match(captured.err.at(-1) ?? '', /尚未确认/);
    await writeFile(join(dir, 'gates.json'), '{}');
    assert.equal(await run(dir), 2);
    assert.match(captured.err.at(-1) ?? '', /简报不一致/);
    assert.equal(calls, 0);
  });
});

test('--live 未确认 PG_LIVE_CONFIRM=1 返回 2，且不创建 client；模型不在价格表同样拒绝', async () => {
  await withTempDir(async (root) => {
    const dir = await exampleSession(root, 'ses-live-unconfirmed');
    let clientCreated = false;
    const unconfirmed = capture();
    const deps: DesignBuildDeps = {
      io: unconfirmed.io,
      loadConfig: () => liveConfig(),
      createLiveClient: () => {
        clientCreated = true;
        throw new Error('未确认时不应创建 client');
      },
    };
    assert.equal(await runDesignBuild(['--live', '--session-dir', dir], deps), 2);
    assert.equal(clientCreated, false);
    assert.ok(unconfirmed.err.some((line) => line.includes('PG_LIVE_CONFIRM=1')));

    const badModel = capture();
    let badModelClient = false;
    assert.equal(
      await runDesignBuild(['--live', '--session-dir', dir], {
        io: badModel.io,
        loadConfig: () =>
          liveConfig({
            liveConfirm: true,
            llm: { baseUrl: 'http://127.0.0.1:1', apiKey: '', model: 'not-in-pricing', timeoutMs: 1000 },
          }),
        createLiveClient: () => {
          badModelClient = true;
          throw new Error('模型校验失败时不应创建 client');
        },
      }),
      2,
    );
    assert.equal(badModelClient, false);
    assert.ok(badModel.err.some((line) => line.includes('不在价格表')));
  });
});

test('参数：模式二选一、session 来源互斥、上限校验与 help', async () => {
  assert.throws(() => parseDesignBuildArgs([]), /--dry-run 或 --live/);
  assert.throws(() => parseDesignBuildArgs(['--dry-run', '--live', '--session-dir', 'x']), /只能选一个/);
  assert.throws(() => parseDesignBuildArgs(['--dry-run']), /--session/);
  assert.throws(() => parseDesignBuildArgs(['--dry-run', '--session', 'ses-a', '--session-dir', 'x']), /互斥/);
  assert.throws(() => parseDesignBuildArgs(['--dry-run', '--out', 'o', '--session-dir', 'x']), /--out/);
  assert.throws(() => parseDesignBuildArgs(['--dry-run', '--session', '../escape']), /非法 session id/);
  assert.throws(() => parseDesignBuildArgs(['--dry-run', '--session', 'ses-a', '--max-cny', '4']), /0 到 3.5/);
  assert.throws(() => parseDesignBuildArgs(['--dry-run', '--session', 'ses-a', '--max-turns', '3']), /4–200/);
  assert.throws(() => parseDesignBuildArgs(['--dry-run', '--session', 'ses-a', '--wall-ms', '1000']), /60000/);
  assert.throws(() => parseDesignBuildArgs(['--dry-run', '--session', 'ses-a', '--seed', '-1']), /4294967295/);

  const parsed = parseDesignBuildArgs(['--dry-run', '--session', 'ses-a', '--out', '/tmp/design-out']);
  assert.equal(parsed.sessionDir, join('/tmp/design-out', 'ses-a'));
  assert.equal(
    parseDesignBuildArgs(['--dry-run', '--session', 'ses-a']).sessionDir,
    join(DEFAULT_SESSION_ROOT, 'ses-a'),
  );
  assert.equal(parseDesignBuildArgs(['--dry-run', '--session-dir', '/tmp/session']).sessionDir, '/tmp/session');

  const captured = capture();
  assert.equal(await runDesignBuild(['--help'], { io: captured.io }), 0);
  assert.deepEqual(captured.out, [DESIGN_BUILD_USAGE]);
});

test('startDesignBuild 包装 RunWriter 转发事件，并返回 runDir / delivery / 渲染图', async () => {
  await withTempDir(async (root) => {
    const dir = await confirmedSession(root, 'ses-runner');
    const out = join(root, 'runs');
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const seen: string[] = [];
    const started: { value: DesignBuildStartInfo | null } = { value: null };
    let seenBuildSheet: string | undefined;
    let seenInitialDraft: { readonly code: string } | undefined;
    let seenExpectedObjects = 0;
    const fakeRun: NonNullable<DesignBuildDeps['runRun']> = (input, deps) => {
      seenBuildSheet = input.initialBuildSheet;
      seenInitialDraft = input.initialDraft;
      seenExpectedObjects = deps.check.expectedObjects?.length ?? 0;
      const archive = writeArchive(createWorld(loadRegistry().table).compose().grid, API_VERSION);
      deps.check.onCheckArchive?.(archive);
      deps.store.append('turn.start', 1, { elapsedMs: 0, spentCny: 0 });
      deps.store.writeDelivery([
        { path: 'render/axon.png', bytes: png },
        { path: 'building.pgar', bytes: archive },
      ]);
      deps.store.append('run.end', 1, {
        stopReason: null,
        totals: {
          turns: 1,
          requests: 1,
          attempts: 1,
          promptTokens: 1,
          hitTokens: null,
          missTokens: null,
          completionTokens: 1,
          reasoningTokens: 0,
          costCny: 0.1,
          wallMs: 10,
          images: 1,
          imageBytes: png.length,
        },
      });
      return Promise.resolve({
        runId: deps.store.runId,
        dir: deps.store.dir,
        stopReason: null,
        delivery: { codeVersion: 1, hash: 'fake-hash' },
        costCny: 0.1,
        turns: 1,
      });
    };

    const result = await startDesignBuild(
      {
        sessionDir: dir,
        outDir: out,
        seed: 7,
        maxCny: 1.5,
        onStart: (info) => {
          started.value = info;
        },
        onEvent: (event) => {
          seen.push(event.type);
        },
      },
      {
        loadConfig: () => liveConfig({ liveConfirm: true }),
        client: {} as ChatClient,
        runRun: fakeRun,
        now: () => new Date('2026-10-19T00:00:00Z'),
      },
    );

    assert.equal(result.outcome.turns, 1);
    assert.equal(result.delivery?.hash, 'fake-hash');
    assert.deepEqual(
      result.renders.map((path) => basename(path)),
      ['axon.png'],
    );
    assert.ok(result.runDir.startsWith(out));
    assert.ok(started.value !== null);
    assert.equal(started.value.runDir, result.runDir);
    assert.deepEqual(seen, ['turn.start', 'run.end']);
    assert.equal(result.shadow?.error, null);
    const shadow = result.shadow;
    assert.match(shadow.summary, /构建自证（影子，仅报告）：blocking=/);
    assert.ok(existsSync(join(result.runDir, 'conformance-diff.json')));
    assert.ok(existsSync(join(result.runDir, 'conformance-evidence.json')));
    const session = readDesignSession(dir);
    assert.equal(seenBuildSheet, session.buildSheet.markdown);
    const seedCode = buildSeedCode(session.buildSheet, session.spec, session.confirmedScheme);
    assert.ok(seedCode !== null);
    assert.deepEqual(seenInitialDraft, { code: seedCode });
    assert.match(seenInitialDraft.code, /w\.walls\(/);
    assert.match(seenInitialDraft.code, /w\.opening\(/);
    assert.match(seenInitialDraft.code, /w\.roof\(/);
    assert.match(seenInitialDraft.code, /kind: 'gable',\n {4}ridge: 'x',/);
    assert.equal(seenExpectedObjects, session.buildSheet.expectedObjects.length);
    const artifact = JSON.parse(await readFile(join(dir, 'build-sheet.json'), 'utf8')) as {
      readonly tool?: unknown;
    };
    assert.equal(artifact.tool, 'build-sheet');
    assert.ok((await readFile(join(dir, 'build-sheet.md'), 'utf8')).includes('# BuildSheet'));
    const first = result.renders[0];
    assert.ok(first !== undefined);
    assert.deepEqual(await readFile(first), png);
  });
});

test('DesignBuildError 有稳定 name，便于入口映射退出码 2', () => {
  assert.equal(new DesignBuildError('x').name, 'DesignBuildError');
});

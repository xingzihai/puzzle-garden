/**
 * 本地施工核对。默认只执行 BuildSheet 生成的初稿，也可核对已有存档。
 * 不读取 live 配置、不调用模型、不修改会话阶段，输出和正式评审分开。
 */
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';

import { evaluateGates } from '@pg/agent/gates';
import { checkCode, measureAll } from '@pg/agent/tools/check';
import { measureQualityFacts, qualityFactLines } from '@pg/analysis/quality-facts';
import { loadRegistry } from '@pg/blocks/load';
import { readArchive } from '@pg/core/archive';
import { sessionDir } from '@pg/interaction/store';
import { createRenderer, DEFAULT_REQUESTS } from '@pg/render/render';
import { createPrechecker } from '@pg/sandbox/precheck';
import { MAX_CODE_BYTES, runCode } from '@pg/sandbox/run';

import { loadWorldDts } from './agent-massing-deps.ts';
import { buildSeedCode } from './build-seed.ts';
import { loadSpec } from './conformance-diff.ts';
import { computeArchiveCheck } from './conformance-shadow.ts';
import { readDesignSession, shadowDatumOf } from './design-build.ts';
import type { DesignSession } from './design-build.ts';
import { inspectPaving } from './paving-check.ts';
import { routeWarning } from './route-check.ts';
import { inspectionHtml } from './inspection-html.ts';
import type { Inspection, InspectionView } from './inspection-html.ts';

const USAGE = `npm run design:inspect -- (--session <id> [--out <会话根目录>] | --session-dir <目录>)
  [--archive <building.pgar> | --code <building.ts>]  核对已有存档或在 bwrap 内重建指定施工稿。省略时执行初稿
  [--no-render]               只做测量和核对，不启动 Chrome
  [--chrome <路径>]           指定 Chrome
  [--strict]                  骨架未过、结构阻断，或指定硬铺装有一半及以上缺失或变成草皮，保留报告并返回 1
核对首层地板及明确指定的室外铺装，其他材质混搭仅提示。坐标和行号来自存档中生效的施工调用。
输出位于会话的 inspection/ 中。不会调用模型或覆盖交付物。`;

interface InspectionOptions {
  readonly dir: string;
  readonly archive: string | undefined;
  readonly code: string | undefined;
  readonly chrome: string | undefined;
  readonly render: boolean;
  readonly strict: boolean;
}

export function parseInspection(argv: readonly string[]): InspectionOptions {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      session: { type: 'string' },
      'session-dir': { type: 'string' },
      out: { type: 'string' },
      archive: { type: 'string' },
      code: { type: 'string' },
      chrome: { type: 'string' },
      'no-render': { type: 'boolean' },
      strict: { type: 'boolean' },
    },
  });
  if (Object.values(values).some((v) => typeof v === 'string' && v.trim() === '')) throw new Error('参数值不能为空');
  if ((values.session === undefined) === (values['session-dir'] === undefined))
    throw new Error('必须且只能指定 --session 或 --session-dir。');
  if (values.code && values.archive) throw new Error('--code 和 --archive 只能选一个。');
  if (values.out !== undefined && !values.session) throw new Error('--out 只与 --session 一起用。');
  if (values.chrome !== undefined && values['no-render']) throw new Error('--no-render 与 --chrome 不能同时使用。');
  const dir =
    values['session-dir'] ?? sessionDir(values.session ?? '', values.out === undefined ? {} : { root: values.out });
  return {
    dir,
    archive: values.archive,
    code: values.code,
    chrome: values.chrome,
    render: !values['no-render'],
    strict: values.strict === true,
  };
}

type Registry = ReturnType<typeof loadRegistry>;

async function prepareDraft(session: DesignSession, registry: Registry, path?: string) {
  const code =
    path === undefined
      ? buildSeedCode(session.buildSheet, session.spec, session.confirmedScheme ?? null)
      : await readFile(path, 'utf8');
  if (path !== undefined && (!code?.trim() || Buffer.byteLength(code, 'utf8') > MAX_CODE_BYTES))
    throw new Error(`施工代码不能为空或超过 ${String(MAX_CODE_BYTES)} 字节。`);
  if (!code) throw new Error('无法从施工图生成可靠初稿。请检查 build-sheet.md 的冲突，或传入 --archive 核对已有存档。');
  const prechecker = createPrechecker(loadWorldDts());
  try {
    const result = await checkCode(
      { code, version: 1, seed: 0 },
      { registry, prechecker, runCode, gates: session.gates, clock: () => performance.now() },
    );
    if (result.status !== 'ok' || !result.archive || !result.measures || !result.gates) {
      throw new Error(`施工代码检查失败（${result.status}）\n${result.text}`);
    }
    return {
      code,
      archive: result.archive,
      grid: readArchive(registry.table, result.archive).grid,
      measures: result.measures,
      gates: result.gates,
    };
  } finally {
    await prechecker.close();
  }
}

async function loadExisting(session: DesignSession, registry: Registry, path: string) {
  const archive = await readFile(path);
  const { grid } = readArchive(registry.table, archive);
  if (!grid.size) throw new Error('存档没有实体方块，无法核对。');
  const measures = measureAll(grid, registry);
  const gates = evaluateGates(session.gates, { grid, registry, ...measures });
  const facts = measureQualityFacts(grid, registry);
  return {
    code: null,
    archive,
    grid,
    gates,
    measures: { ...measures, quality: facts === undefined ? undefined : { facts } },
  };
}

async function renderViews(
  archive: Uint8Array,
  registry: Registry,
  chrome: string | undefined,
): Promise<InspectionView[]> {
  const renderer = createRenderer(registry, chrome === undefined ? {} : { chromePath: chrome });
  try {
    // 核对页额外提供反向轴测、剖切与室内视角，不改变六张正式交付图的约定。
    const request = {
      views: [...DEFAULT_REQUESTS.deliver.views, 'iso-nw', 'cutaway', 'interior'],
      width: 1280,
      height: 960,
    } as const;
    const result = await renderer.render(archive, request);
    if (result.kind !== 'ok')
      throw new Error(`渲染失败 ${JSON.stringify(result)}。请检查 Chrome，或指定 --no-render。`);
    return result.images.map((image) => ({ view: image.view, png: image.png, assets: result.scene.assets.source }));
  } finally {
    await renderer.close();
  }
}

/** 每次核对独立目录。先写到临时目录，全部成功才发布，旧快照保持可读。 */
async function inspectWithPaving(options: InspectionOptions) {
  const session = readDesignSession(options.dir);
  const initial = loadSpec(session.specPath);
  if (!isDeepStrictEqual(initial.spec, session.spec)) throw new Error('读取期间方案已变化，请重试。');
  const registry = loadRegistry();
  const { code, archive, grid, measures, gates } =
    options.archive === undefined
      ? await prepareDraft(session, registry, options.code)
      : await loadExisting(session, registry, options.archive);
  const root = join(options.dir, 'inspection');
  await mkdir(root, { recursive: true });
  const tmp = await mkdtemp(join(root, '.pending-'));
  try {
    const {
      shadow: { report, evidence, error },
      feedback: { furnitureItems, materialWarnings = [] },
      routes,
      plan,
    } = computeArchiveCheck(
      {
        archive,
        specPath: session.specPath,
        outDir: tmp,
        datum: shadowDatumOf(session),
        verifiedMapping: session.verifiedMapping,
      },
      true,
    );
    if (!report || !evidence || !furnitureItems) throw new Error(error ?? '无法生成一致性证据。');
    if (report.spec.sha256 !== initial.sha256) throw new Error('核对期间方案已变化，请重试。');
    const quality = measures.quality;
    const paving = inspectPaving(session, grid, registry);
    const targetCount = measures.reach.targets.length + measures.reachTargets.missing.length;
    const detail: Inspection = {
      routes,
      plan,
      title: session.spec.title,
      source: code === null ? 'archive' : options.code === undefined ? 'seed' : 'code',
      materialWarnings: [...paving.warnings, ...materialWarnings],
      confirmed: session.confirmedScheme !== null && session.confirmedScheme !== undefined,
      report,
      evidence,
      furnitureItems,
      gates,
      budget: session.spec.budget.maxBlocks,
      conflicts: session.buildSheet.conflicts.map((c) => c.id),
      floating: measures.floating.cells,
      floatingGroups: measures.floating.groups.slice(0, 5).map((g) => ({ cells: g.cells, bounds: g.bounds })),
      reached: measures.reach.targets.filter((t) => t.reached).length,
      targetCount,
      quality:
        quality && 'facts' in quality ? qualityFactLines(quality.facts) : [quality?.unavailable ?? '质量测量不可用'],
    };
    const views = options.render ? await renderViews(archive, registry, options.chrome) : [];
    await writeFile(join(tmp, 'index.html'), inspectionHtml(detail, views));
    const { report: diff, evidence: proof, ...metrics } = detail;
    await writeFile(
      join(tmp, 'inspection.json'),
      JSON.stringify(
        {
          ...metrics,
          schemaVersion: 1,
          spec: diff.spec,
          archive: diff.archive,
          summary: diff.summary,
          musts: proof.summary,
          assets: views[0]?.assets ?? null,
          views: views.map((v) => v.view),
        },
        null,
        2,
      ) + '\n',
    );
    if (code !== null) {
      await writeFile(join(tmp, 'draft.ts'), code);
      await writeFile(join(tmp, 'draft.pgar'), archive);
    }
    const dir = join(root, `${detail.source}-${report.archive.sha256.slice(0, 10)}-${basename(tmp).slice(-6)}`);
    await rename(tmp, dir);
    return { dir, detail, pavingBlocked: paving.blocked };
  } catch (error) {
    await rm(tmp, { recursive: true, force: true });
    throw error;
  }
}

export async function inspectDesign(options: InspectionOptions): Promise<{ dir: string; detail: Inspection }> {
  const { dir, detail } = await inspectWithPaving(options);
  return { dir, detail };
}

export async function runInspection(
  argv: readonly string[],
  out: (s: string) => void = console.log,
  err: (s: string) => void = console.error,
): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) {
    out(USAGE);
    return 0;
  }
  let options;
  try {
    options = parseInspection(argv);
  } catch (error) {
    err(`${String(error)}\n${USAGE}`);
    return 2;
  }
  try {
    const { dir, detail, pavingBlocked } = await inspectWithPaving(options);
    const { report, gates, evidence } = detail;
    out(
      `${detail.title} · ${detail.source === 'seed' ? '施工初稿' : detail.source === 'code' ? '指定施工稿' : '已有存档'} · ${String(report.actual.summary.totalCells)} 格 · 悬空 ${String(detail.floating)} 格`,
    );
    out(
      `骨架门槛${gates.passed ? '通过' : '未通过'}，结构阻断 ${String(report.summary.blockingCount)} 项，必须项已证实 ${String(evidence.summary.met)}/${String(evidence.musts.length)}。`,
    );
    for (const failure of gates.failed) out(failure);
    for (const warning of detail.materialWarnings) out(warning);
    if (!evidence.summary.acceptEligible) out('尚未满足自动验收条件，请查看必须项与专项证据。');
    for (const route of detail.routes) {
      const warning = routeWarning(route);
      if (warning) out(warning);
    }
    out(`离线核对报告  ${join(dir, 'index.html')}`);
    return options.strict && (!gates.passed || report.summary.blocking || pavingBlocked) ? 1 : 0;
  } catch (error) {
    err(`施工核对失败：${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = await runInspection(process.argv.slice(2));

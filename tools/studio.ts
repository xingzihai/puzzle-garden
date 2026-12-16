/** 玩家工作台。付费入口只调用一次原版 agent CLI，复核和画廊只读本地记录。 */
import { spawn } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { assertTaskPath } from '@pg/agent/task-body';

import { reserveStudioSlot, STUDIO_BUSY, STUDIO_SLOTS, type StudioSlot } from './studio-load-limit.ts';

const usage = (
  cap: number,
) => `生成一次  npm run studio -- <需求.txt 或 题面.md> --max-cny <金额> [--out 新目录] [--gates 文件]
离线复核  npm run studio -- --review <运行目录或父目录>... [--out 新目录]
生成需 PG_LIVE_CONFIRM=1 和现有模型配置。预算须大于 0 且不超过 ¥${String(cap)}。
Linux 下同一工作台最多并行 ${String(STUDIO_SLOTS)} 项。繁忙时退出 ${String(STUDIO_BUSY)}，不发起生成或自动重试。
默认 --require-built-route 要求实体支承。可改用 --require-route 允许普通场地，或 --no-route 不要求步行。
默认工程在 .work/studio/。打开 gallery/index.html 看原图、下载和可用的动线导览，查看 acceptance.md 复核验收。`;

type Policy = 'built' | 'ground' | 'none';
type Plan =
  | { mode: 'review'; dirs: string[]; out: string | undefined }
  | { mode: 'live'; task: string; budget: number; policy: Policy; gates: string | undefined; out: string | undefined };

class InputError extends Error {}

function existing(path: string, directory = false): string {
  const full = resolve(path);
  const stat = lstatSync(full, { throwIfNoEntry: false });
  if (!path.trim() || !(directory ? stat?.isDirectory() : stat?.isFile()) || realpathSync(full) !== full)
    throw new InputError(
      directory ? '请提供真实的运行目录或父目录。' : '请提供真实的需求文件和门槛文件，不能使用符号链接。',
    );
  return full;
}

function parse(args: readonly string[], cap: number): Plan {
  const {
    values: v,
    positionals,
    tokens,
  } = parseArgs({
    args: [...args],
    options: {
      review: { type: 'string', multiple: true },
      out: { type: 'string' },
      gates: { type: 'string' },
      'max-cny': { type: 'string' },
      'require-built-route': { type: 'boolean' },
      'require-route': { type: 'boolean' },
      'no-route': { type: 'boolean' },
    },
    tokens: true,
    allowPositionals: true,
  });
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== 'option') continue;
    if (seen.has(token.name) && token.name !== 'review') throw new InputError('选项不能重复。');
    seen.add(token.name);
  }
  if (v.out !== undefined && !v.out.trim()) throw new InputError('--out 需要全新目录。');
  if (v.review) {
    if ([...seen].some((key) => key !== 'review' && key !== 'out'))
      throw new InputError('--review 离线复核只接受目录和 --out。');
    return { mode: 'review', dirs: [...v.review, ...positionals].map((dir) => existing(dir, true)), out: v.out };
  }
  if (positionals.length !== 1 || !/\.(txt|md)$/iu.test(positionals[0] ?? ''))
    throw new InputError('生成需要一份 .txt 需求或 .md 题面。');
  const raw = v['max-cny'] ?? '';
  const budget = Number(raw);
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/u.test(raw) || !(budget > 0 && budget <= cap))
    throw new InputError('请显式设置 --max-cny，金额须大于 0 且不超过 ¥' + String(cap) + '。');
  if ([v['require-built-route'], v['require-route'], v['no-route']].filter(Boolean).length > 1)
    throw new InputError('步行要求只能选择一种。');
  const task = existing(positionals[0] ?? '');
  assertTaskPath(task);
  return {
    mode: 'live',
    task,
    budget,
    policy: v['no-route'] ? 'none' : v['require-route'] ? 'ground' : 'built',
    gates: v.gates === undefined ? undefined : existing(v.gates),
    out: v.out,
  };
}

/** 最后一级用排他创建。拒绝间接指向已有工程的符号链接和运行记录内部的路径。 */
export function createStudioProject(out: string | undefined): string {
  const base = out === undefined ? resolve('.work/studio') : dirname(resolve(out));
  for (let p = base; ; p = dirname(p)) {
    const entry = lstatSync(p, { throwIfNoEntry: false });
    if (entry && (!entry.isDirectory() || lstatSync(join(p, 'events.jsonl'), { throwIfNoEntry: false })))
      throw new InputError('输出路径不能穿过符号链接、文件或已有运行目录。');
    if (p === dirname(p)) break;
  }
  mkdirSync(base, { recursive: true, mode: 0o700 });
  if (out === undefined) return mkdtempSync(join(base, 'project-'));
  const target = resolve(out);
  mkdirSync(target, { mode: 0o700 });
  return target;
}

type Generate = (args: readonly string[], slotFd?: number) => Promise<number>;

/** 入口不加载配置、不修改确认变量。原 CLI 负责授权、模型和实际预算上限。 */
export const runAgent: Generate = (args, slotFd) =>
  new Promise((done, reject) => {
    const cli = fileURLToPath(new URL('../packages/agent/src/cli.ts', import.meta.url));
    const env = fileURLToPath(new URL('../.env', import.meta.url));
    const child = spawn(process.execPath, ['--env-file-if-exists=' + env, cli, ...args], {
      stdio: slotFd === undefined ? 'inherit' : ['inherit', 'inherit', 'inherit', slotFd],
      shell: false,
    });
    child.once('error', reject);
    child.once('close', (code) => {
      done(code ?? 1);
    });
  });

function command(plan: Extract<Plan, { mode: 'live' }>, runs: string): string[] {
  const args = [plan.task, '--live', '--prompt-variant', 'studio', '--max-cny', String(plan.budget), '--out', runs];
  if (plan.gates) args.push('--gates', plan.gates);
  if (plan.policy !== 'none') args.push(plan.policy === 'built' ? '--require-built-route' : '--require-route');
  return args;
}

export async function studioCli(
  args: readonly string[],
  print: (text: string) => void = console.log,
  generate: Generate = runAgent,
  work?: string,
): Promise<number> {
  // 先限流，再加载模型和画廊依赖。拒绝时不创建工程，也不读取 .env 或启动付费子进程。
  if (args.includes('--help') || args.includes('-h')) {
    print(usage((await import('./agent-massing-args.ts')).MAX_RUN_CNY));
    return 0;
  }
  let slot: StudioSlot | null = null;
  if (process.platform === 'linux') {
    try {
      slot = reserveStudioSlot(work);
    } catch {
      print('无法确认并发名额。请检查 .work/.studio-slots 的权限、符号链接和 /usr/bin/flock。生成未启动。');
      return 2;
    }
    if (!slot) {
      print('Studio 并发名额已满，请稍后重试。此次没有启动生成或创建工程。');
      return STUDIO_BUSY;
    }
  }
  try {
    return await runProject(args, print, generate, slot?.fd);
  } finally {
    slot?.release();
  }
}

async function runProject(
  args: readonly string[],
  print: (text: string) => void,
  generate: Generate,
  slotFd?: number,
): Promise<number> {
  const { MAX_RUN_CNY } = await import('./agent-massing-args.ts');
  let plan: Plan;
  let root: string;
  try {
    plan = parse(args, MAX_RUN_CNY);
    root = createStudioProject(plan.out);
  } catch (error) {
    print(error instanceof InputError ? error.message : '请检查参数、输入路径和写入权限。--out 必须是全新目录。');
    print(usage(MAX_RUN_CNY));
    return 2;
  }
  print('本地工程 ' + root);
  const runs = join(root, 'runs');
  let exit = 0;
  if (plan.mode === 'live') {
    print('将通过原版 agent 生成一次，预算上限 ¥' + String(plan.budget) + '。');
    try {
      mkdirSync(runs);
      exit = await generate(command(plan, runs), slotFd);
    } catch {
      exit = 1;
    }
    if (exit === 2) {
      print('生成未启动。请检查题面、门槛、模型配置和 PG_LIVE_CONFIRM=1。');
      return 2;
    }
    if (exit !== 0) print('生成未成功。继续复核已有记录，草稿不计为交付。');
  }
  const dirs = plan.mode === 'review' ? plan.dirs : [runs];
  try {
    const { buildStudioExhibition } = await import('./studio-gallery.ts');
    const { formatStudioAcceptance, summarizeStudioAcceptance } = await import('./studio-acceptance.ts');
    const { evidence, gallery, linkLighting } = buildStudioExhibition(dirs, join(root, 'gallery'));
    if (!evidence.runs.some((run) => run.runId)) {
      print('未找到可识别的运行记录。请核对目录中的 events.jsonl。');
      return 1;
    }
    const report = summarizeStudioAcceptance(evidence);
    const md = join(root, 'acceptance.md');
    writeFileSync(md, formatStudioAcceptance(report), { flag: 'wx' });
    writeFileSync(join(root, 'acceptance.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
    if (
      plan.mode === 'live' &&
      gallery.runs === 1 &&
      gallery.verified === 1 &&
      (evidence.runs[0]?.visual.protocol === 'selection-v14' ||
        evidence.runs[0]?.visual.protocol === 'selection-v15' ||
        evidence.runs[0]?.visual.protocol === 'selection-v16' ||
        evidence.runs[0]?.visual.protocol === 'selection-v17' ||
        evidence.runs[0]?.visual.protocol === 'selection-v18' ||
        evidence.runs[0]?.visual.protocol === 'selection-v19' ||
        evidence.runs[0]?.visual.protocol === 'selection-v20')
    ) {
      const dir = join(root, 'lighting');
      try {
        const { buildLightingReport } = await import('./studio-light.ts');
        await buildLightingReport(join(root, 'gallery', 'A001'), dir);
        print('光环境报告 ' + pathToFileURL(join(dir, 'index.html')).href);
        linkLighting();
      } catch {
        print('光环境报告或画廊链接未完成。原始交付已保留，可用 npm run studio:light 单独重试。');
      }
    }
    print('实体支承复核报告 ' + md);
    print('打开本地画廊 ' + pathToFileURL(gallery.file).href);
    print(
      '已核验交付 ' +
        String(gallery.verified) +
        ' / ' +
        String(gallery.runs) +
        '。可在画廊下载交付并查看可用的动线导览。',
    );
    const { blocked, review, readyForReview } = report.summary;
    print(
      '实体支承标准下，证据不足 ' +
        String(blocked) +
        '，需复核 ' +
        String(review) +
        '，可送人工验看 ' +
        String(readyForReview) +
        '。',
    );
    for (const row of report.rows) {
      if (row.stopReason) print(row.runId + ' 停止原因 ' + row.stopReason);
    }
    if (exit !== 0 || gallery.runs !== report.summary.runs || gallery.verified !== gallery.runs) {
      print('仍有运行未正常完成或交付原件未通过核验，请在画廊查看原因。');
      return 1;
    }
    if (plan.mode === 'review') {
      if (blocked > 0) print('离线复核发现证据不足，请查看验收报告。');
      return blocked > 0 ? 1 : 0;
    }
    const run = evidence.runs[0];
    const route = plan.policy;
    if (
      evidence.runs.length !== 1 ||
      !run?.autonomous ||
      !run.views.panoramaRequired ||
      !run.views.finalPanorama ||
      (route === 'built' && (!run.route.builtOnly || !run.route.finalBuiltPassed || blocked > 0)) ||
      (route === 'ground' && (!run.route.required || !run.route.finalPassed))
    ) {
      print('本次运行未通过自主来源、同版双全景或所选动线要求，请检查复核报告。');
      return 1;
    }
    print('生成与所选核验已完成，主题、外观和实际用途仍需人工验看。');
    return 0;
  } catch {
    print('本地复核或画廊生成失败。请检查记录完整性、输出目录和磁盘空间，可用 --review 离线重试。');
    return 1;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = await studioCli(process.argv.slice(2));

/** 离线压测真实命令。输入只接受已交付 Studio 运行目录，绝不启动模型。 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { z } from 'zod';

import { STUDIO_BUSY, STUDIO_SLOTS } from './studio-load-limit.ts';
import { createStudioProject } from './studio.ts';

const usage = 'npm run studio:load -- <1 至 3 个 Studio 运行目录> --out <新目录> [--repeat 1至5] [--pipeline]';
const views = ['iso-se', 'south', 'east', 'north', 'west', 'top'];
const startEvent = z.object({
  type: z.literal('run.start'),
  runId: z.string(),
  body: z.object({
    mode: z.string(),
    seed: z.number().int().min(0).max(0xffffffff),
    replayInputs: z.object({ variant: z.literal('studio'), model: z.string() }),
  }),
});

function digest(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function source(path: string, pipeline: boolean) {
  const run = resolve(path);
  const file = (name: string) => {
    const full = join(run, name);
    if (!lstatSync(full).isFile() || realpathSync(full) !== full) throw new Error('输入路径含有链接或缺少原稿。');
    return full;
  };
  const fd = openSync(file('events.jsonl'), 'r');
  const data = Buffer.alloc(65536);
  let length: number;
  try {
    length = readSync(fd, data);
  } finally {
    closeSync(fd);
  }
  const event = startEvent.parse(JSON.parse(data.toString('utf8', 0, length).split('\n')[0] ?? ''));
  const archive = digest(file('delivery/building.pgar'));
  if (pipeline) file('delivery/building.ts');
  const renders = pipeline ? views.map((view) => digest(file('delivery/render/' + view + '.png'))) : [];
  const {
    mode,
    replayInputs: { model },
    seed,
  } = event.body;
  return { run, runId: event.runId, mode, model, seed, archive, renders };
}

type Source = ReturnType<typeof source>;
type Stage = 'review' | 'rebuild' | 'render';
export interface LoadSample {
  readonly runId: string;
  readonly ms: number;
  readonly outcome: 'busy' | 'pass' | 'error';
  readonly detail: string;
}

interface Distribution {
  count: number;
  p50Ms: number | null;
  p95Ms: number | null;
  maxMs: number | null;
}

export function loadSummary(
  rows: readonly LoadSample[],
  elapsedMs: number,
): {
  pass: Distribution;
  busy: Distribution;
  errors: number;
  completedPerMinute: number;
} {
  const duration = (kind: LoadSample['outcome']) => {
    const ms = rows
      .filter((row) => row.outcome === kind)
      .map((row) => row.ms)
      .sort((a, b) => a - b);
    const percentile = (p: number) => ms[Math.ceil(ms.length * p) - 1] ?? null;
    return { count: ms.length, p50Ms: percentile(0.5), p95Ms: percentile(0.95), maxMs: percentile(1) };
  };
  const pass = duration('pass');
  const busy = duration('busy');
  const errors = rows.length - pass.count - busy.count;
  return { pass, busy, errors, completedPerMinute: Math.round((pass.count * 600000) / Math.max(1, elapsedMs)) / 10 };
}

function cli(stage: Stage, item: Source): string[] {
  const script = (file: string) => fileURLToPath(new URL(file, import.meta.url));
  if (stage === 'review') return [script('./studio.ts'), '--review', item.run];
  const base = join(item.run, 'delivery');
  if (stage === 'rebuild') return [script('./run-build.ts'), join(base, 'building.ts'), '--seed', String(item.seed)];
  return [script('./render-archive.ts'), join(base, 'building.pgar')];
}

function matches(stage: Stage, item: Source, out: string): boolean {
  if (stage === 'review')
    return (
      existsSync(join(out, 'acceptance.json')) &&
      existsSync(join(out, 'gallery/index.html')) &&
      digest(join(out, 'gallery/A001/building.pgar')) === item.archive
    );
  if (stage === 'rebuild') return digest(join(out, 'building.pgar')) === item.archive;
  return views.every((view, index) => digest(join(out, 'building', view + '.png')) === item.renders[index]);
}

function job(stage: Stage, item: Source, tmp: string, index: number, pids: Set<number>): Promise<LoadSample> {
  const out = join(tmp, String(index));
  const start = performance.now();
  return new Promise((done) => {
    const child = spawn(process.execPath, [...cli(stage, item), '--out', out], {
      shell: false,
      stdio: 'ignore',
      timeout: 120000,
      killSignal: 'SIGKILL',
      env: { PATH: dirname(process.execPath) + ':/usr/bin:/bin', HOME: tmp, LANG: 'C.UTF-8', TMPDIR: tmp },
    });
    if (child.pid !== undefined) pids.add(child.pid);
    let failure: string | undefined;
    child.once('error', (error) => {
      failure = 'code' in error ? String(error.code) : '未启动';
    });
    child.once('close', (code, signal) => {
      if (child.pid !== undefined) pids.delete(child.pid);
      const ms = Math.ceil(performance.now() - start);
      const base = { runId: item.runId, ms };
      if (code === STUDIO_BUSY && stage === 'review' && !existsSync(out)) {
        done({ ...base, outcome: 'busy', detail: '75' });
        return;
      }
      if (code === 0) {
        try {
          if (matches(stage, item, out)) {
            done({ ...base, outcome: 'pass', detail: 'sha256' });
            return;
          }
        } catch {
          // 将残缺产物和校验和不一致都记为错误，继续采集后续恢复请求。
        }
      }
      done({ ...base, outcome: 'error', detail: code === 0 ? '产物不一致' : (failure ?? signal ?? String(code)) });
    });
  });
}

/** 只统计自己启动的 CLI 进程，不把浏览器子进程或其他用户的工作负载计入本项。 */
function rssKiB(pids: ReadonlySet<number>): number {
  let sum = 0;
  for (const pid of pids) {
    try {
      const status = readFileSync('/proc/' + String(pid) + '/status', 'utf8');
      sum += Number(/^VmRSS:\s+(\d+)/mu.exec(status)?.[1] ?? 0);
    } catch {
      /* 采样与进程退出可能同时发生。 */
    }
  }
  return sum;
}

async function burst(stage: Stage, inputs: readonly Source[], width: number, offset: number, recovery: boolean) {
  const tmp = mkdtempSync(join(tmpdir(), 'pg-studio-load-'));
  const pids = new Set<number>();
  let peakCliKiB = 0;
  const timer = setInterval(() => {
    peakCliKiB = Math.max(peakCliKiB, rssKiB(pids));
  }, 50);
  try {
    const start = performance.now();
    const rows = await Promise.all(
      Array.from({ length: width }, (_, index) => {
        const input = inputs[(index + offset) % inputs.length];
        if (!input) throw new Error('缺少测试运行目录。');
        return job(stage, input, tmp, index, pids).catch((): LoadSample => ({
          runId: input.runId,
          ms: Math.ceil(performance.now() - start),
          outcome: 'error',
          detail: '未启动',
        }));
      }),
    );
    const elapsedMs = Math.ceil(performance.now() - start);
    const profiles = readdirSync(tmp).filter((name) => name.startsWith('pg-render-')).length;
    return { stage, width, recovery, elapsedMs, peakCliKiB, profiles, ...loadSummary(rows, elapsedMs), rows };
  } finally {
    clearInterval(timer);
    rmSync(tmp, { recursive: true, force: true });
  }
}

type Wave = Awaited<ReturnType<typeof burst>>;

/** 压测在空闲工作台进行。过载波次也必须完整走完可用的三个名额。 */
export function stagePassed(wave: Pick<Wave, 'profiles' | 'errors' | 'pass' | 'width' | 'busy'>): boolean {
  const expected = Math.min(STUDIO_SLOTS, wave.width);
  return (
    wave.profiles === 0 &&
    wave.errors === 0 &&
    wave.pass.count === expected &&
    wave.busy.count === wave.width - expected
  );
}

export async function studioLoadCli(
  args: readonly string[],
  print: (message: string) => void = console.log,
): Promise<number> {
  if (args.includes('--help')) {
    print(usage);
    return 0;
  }
  let root: string;
  let inputs: Source[];
  let repeat: number;
  let pipeline: boolean;
  try {
    const { positionals, values, tokens } = parseArgs({
      args: [...args],
      allowPositionals: true,
      tokens: true,
      options: {
        out: { type: 'string' },
        repeat: { type: 'string' },
        pipeline: { type: 'boolean' },
      },
    });
    const options = tokens.filter((token) => token.kind === 'option').map((token) => token.name);
    if (
      options.length !== new Set(options).size ||
      process.platform !== 'linux' ||
      !values.out?.trim() ||
      !positionals.length ||
      positionals.length > 3 ||
      !/^[1-5]$/u.test(values.repeat ?? '1')
    )
      throw new Error(usage);
    pipeline = values.pipeline === true;
    repeat = Number(values.repeat ?? 1);
    inputs = positionals.map((path) => source(path, pipeline));
    root = createStudioProject(values.out);
  } catch {
    print('请核对 Linux 环境、原件路径和参数。输出须为全新目录。');
    print(usage);
    return 2;
  }
  const waves: Wave[] = [];
  const report = join(root, 'load.json');
  const stages: Stage[] = pipeline ? ['review', 'rebuild', 'render'] : ['review'];
  const metadata = {
    node: process.version,
    logicalCPUs: availableParallelism(),
    studioSlots: STUDIO_SLOTS,
    repeat,
    pipeline,
    inputs: inputs.map(({ runId, mode, model, seed, archive }) => ({ runId, mode, model, seed, archive })),
  };
  for (const stage of stages) {
    if (stage === 'rebuild' && !waves.every(stagePassed)) {
      print('工作台验收未通过，未启动原稿重放。');
      break;
    }
    const levels = stage === 'review' ? [1, 2, 3, 4, 8] : [1, 2, 3];
    for (let round = 0; round < repeat; round++) {
      for (const [index, width] of [...levels, 1].entries()) {
        const row = await burst(stage, inputs, width, round, index === levels.length);
        waves.push(row);
        print(
          [
            stage,
            row.recovery ? '恢复' : '并发',
            width,
            '成功',
            row.pass.count,
            '繁忙',
            row.busy.count,
            '错误',
            row.errors,
            '成功 p95 毫秒',
            row.pass.p95Ms ?? '—',
            '每分钟完成',
            row.completedPerMinute,
          ].join(' '),
        );
        writeFileSync(report, JSON.stringify({ ...metadata, complete: false, waves }, null, 2) + '\n');
      }
    }
  }
  const passed = waves.every(stagePassed);
  writeFileSync(report, JSON.stringify({ ...metadata, complete: true, passed, waves }, null, 2) + '\n');
  print('离线压测报告 ' + report);
  return passed ? 0 : 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = await studioLoadCli(process.argv.slice(2));

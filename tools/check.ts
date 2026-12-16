/**
 * 统一门禁：`npm run check`。并行跑各项、按固定顺序汇总输出与耗时，任一失败则退出码 1。
 * 只跑离线检查；任何会联网、花钱、启动浏览器或依赖 bwrap 的东西都不允许进这里。
 * 退出码是唯一的通过依据（不要用 grep 输出文字判断结果）。
 */

import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface CheckStep {
  readonly name: string;
  readonly script: string;
}

export interface StepResult {
  readonly step: CheckStep;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly spawnError: string | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
}

export interface CheckIo {
  readonly writeStdout: (text: string) => void;
  readonly writeStderr: (text: string) => void;
}

export interface Summary {
  readonly ok: boolean;
  readonly text: string;
}

export type StepRunner = (step: CheckStep, signal?: AbortSignal) => Promise<StepResult>;

export interface RunStepsOptions {
  readonly steps: readonly CheckStep[];
  readonly concurrency: number;
  readonly runStep: StepRunner;
  readonly signal?: AbortSignal;
}

export interface RunChecksOptions {
  readonly root?: string;
  readonly steps?: readonly CheckStep[];
  readonly concurrency?: number;
  readonly timeoutMs?: number;
  readonly runStep?: StepRunner;
  readonly io?: CheckIo;
}

export interface CheckRunResult {
  readonly ok: boolean;
  readonly results: readonly StepResult[];
  readonly totalMs: number;
  readonly interrupted: NodeJS.Signals | null;
}

export const CHECK_STEPS: readonly CheckStep[] = [
  { name: '格式检查', script: 'format:check' },
  { name: '类型检查', script: 'typecheck' },
  { name: '规范检查', script: 'lint' },
  { name: '依赖声明', script: 'check:deps' },
  { name: '资产校验', script: 'check:assets' },
  { name: '测试配对', script: 'check:tests' },
  { name: '单元测试与覆盖率', script: 'test:coverage' },
  { name: '工具测试', script: 'test:tools' },
];

const TIMEOUT_MS = 10 * 60 * 1000;
const FORCE_KILL_MS = 5 * 1000;
/** 收到 SIGINT / SIGTERM 后等待子进程组自行退出的宽限期；超时升级 SIGKILL，避免 Ctrl-C 后继续挂很久。 */
const INTERRUPT_FORCE_KILL_MS = 1000;
const DEFAULT_CONCURRENCY = 4;
const DEFAULT_ROOT = fileURLToPath(new URL('..', import.meta.url));
const DEFAULT_IO: CheckIo = {
  writeStdout: (text) => {
    process.stdout.write(text);
  },
  writeStderr: (text) => {
    process.stderr.write(text);
  },
};

function signalProcessGroup(pid: number, signal: NodeJS.Signals): void {
  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // 进程组已退出或不存在时继续尝试直接发给子进程。
    }
  }
  try {
    process.kill(pid, signal);
  } catch {
    // 子进程已经退出。
  }
}

function signalChildTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid !== undefined) signalProcessGroup(child.pid, signal);
}

function processGroupAlive(pid: number): boolean {
  try {
    process.kill(process.platform === 'win32' ? pid : -pid, 0);
    return true;
  } catch {
    return false;
  }
}

function runNpmScript(
  root: string,
  step: CheckStep,
  timeoutMs: number,
  abortSignal?: AbortSignal,
): Promise<StepResult> {
  return new Promise<StepResult>((resolvePromise) => {
    const started = performance.now();
    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    let timedOut = false;
    let spawnError: string | null = null;
    let settled = false;
    let forceKillTimer: NodeJS.Timeout | undefined;
    let sentTerm = false;

    // 独立进程组：超时或收到中断时能连同 npm 派生的测试子进程一起清理，避免孤儿进程占住管道。
    const child = spawn('npm', ['run', '--silent', step.script], {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });

    const terminate = (graceMs: number): void => {
      if (settled) return;
      if (!sentTerm) {
        sentTerm = true;
        signalChildTree(child, 'SIGTERM');
      }
      if (forceKillTimer === undefined) {
        forceKillTimer = setTimeout(() => {
          forceKillTimer = undefined;
          // 即使主子进程已 close，也清理同进程组里仍存活的后台成员。
          signalChildTree(child, 'SIGKILL');
        }, graceMs);
        forceKillTimer.unref();
      }
    };
    const onAbort = (): void => {
      terminate(INTERRUPT_FORCE_KILL_MS);
    };
    if (abortSignal?.aborted === true) onAbort();
    else abortSignal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      terminate(FORCE_KILL_MS);
    }, timeoutMs);

    const finish = (exitCode: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (forceKillTimer !== undefined) {
        if (child.pid !== undefined && processGroupAlive(child.pid)) forceKillTimer.ref();
        else {
          clearTimeout(forceKillTimer);
          forceKillTimer = undefined;
        }
      }
      abortSignal?.removeEventListener('abort', onAbort);
      resolvePromise({
        step,
        exitCode,
        signal,
        timedOut,
        spawnError,
        stdout: stdoutChunks.join(''),
        stderr: stderrChunks.join(''),
        durationMs: performance.now() - started,
      });
    };

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdoutChunks.push(chunk);
    });
    child.stderr.on('data', (chunk: string) => {
      stderrChunks.push(chunk);
    });
    child.on('error', (error) => {
      spawnError = error.message;
      finish(null, null);
    });
    child.on('close', (code, signal) => {
      finish(code, signal);
    });
  });
}

export function isStepOk(result: StepResult): boolean {
  return result.spawnError === null && result.signal === null && !result.timedOut && result.exitCode === 0;
}

export function formatFailureReason(result: StepResult): string {
  const exit = `exit=${result.exitCode === null ? 'null' : String(result.exitCode)}`;
  if (result.spawnError !== null) return `${exit}，启动失败：${result.spawnError}`;
  if (result.timedOut) return `${exit}，超时`;
  if (result.signal !== null) return `${exit}，信号 ${result.signal}`;
  return exit;
}

export function formatStepLine(result: StepResult): string {
  const seconds = (result.durationMs / 1000).toFixed(1);
  if (isStepOk(result)) return `PASS ${result.step.name} (${seconds}s)`;
  return `FAIL ${result.step.name} (${seconds}s) ${formatFailureReason(result)}`;
}

export function formatSummary(
  results: readonly StepResult[],
  totalMs: number,
  interrupted: NodeJS.Signals | null = null,
): Summary {
  const total = (totalMs / 1000).toFixed(1);
  const failed = results.filter((result) => !isStepOk(result));
  if (failed.length === 0 && interrupted === null) {
    return { ok: true, text: `全部通过 · ${String(results.length)} 项 · ${total}s` };
  }
  const detail = failed.map((result) => `${result.step.name}（${formatFailureReason(result)}）`).join('、');
  if (interrupted !== null) {
    const text = failed.length === 0 ? `已中断（${interrupted}）` : `未通过：${detail} · 已中断（${interrupted}）`;
    return { ok: false, text: `${text} · 共 ${String(results.length)} 项 · ${total}s` };
  }
  return { ok: false, text: `未通过：${detail} · 共 ${String(results.length)} 项 · ${total}s` };
}

function withTrailingNewline(text: string): string {
  if (text === '' || text.endsWith('\n')) return text;
  return `${text}\n`;
}

export function reportResults(
  results: readonly StepResult[],
  totalMs: number,
  io: CheckIo,
  interrupted: NodeJS.Signals | null = null,
): boolean {
  let stdout = '';
  let stderr = '';
  for (const result of results) {
    stdout += `\n=== ${result.step.name} ===\n`;
    stdout += withTrailingNewline(result.stdout);
    stdout += `${formatStepLine(result)}\n`;
    if (result.stderr !== '' || !isStepOk(result)) {
      stderr += `\n=== ${result.step.name} ===\n`;
      stderr += withTrailingNewline(result.stderr);
    }
  }
  const summary = formatSummary(results, totalMs, interrupted);
  if (summary.ok) stdout += `\n${summary.text}\n`;
  else stderr += `\n${summary.text}\n`;
  if (stdout !== '') io.writeStdout(stdout);
  if (stderr !== '') io.writeStderr(stderr);
  return summary.ok;
}

export async function runSteps(options: RunStepsOptions): Promise<StepResult[]> {
  const { steps, runStep, signal } = options;
  const concurrency = Math.max(1, Math.min(options.concurrency, Math.max(1, steps.length)));
  const results: (StepResult | undefined)[] = Array.from({ length: steps.length }, () => undefined);
  let next = 0;

  async function worker(): Promise<void> {
    while (next < steps.length && signal?.aborted !== true) {
      const index = next;
      next += 1;
      const step = steps[index];
      if (step === undefined) continue;
      results[index] = await runStep(step, signal);
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  if (signal?.aborted === true) {
    return results.filter((result): result is StepResult => result !== undefined);
  }
  return results.map((result, index) => {
    if (result === undefined) {
      throw new Error(`门禁步骤缺少结果：${steps[index]?.name ?? String(index)}`);
    }
    return result;
  });
}

export async function runChecks(options: RunChecksOptions = {}): Promise<CheckRunResult> {
  const root = options.root ?? DEFAULT_ROOT;
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
  const steps = options.steps ?? CHECK_STEPS;
  const handleSignals = options.runStep === undefined;
  const abortController = new AbortController();
  let interrupted: NodeJS.Signals | null = null;
  // 幂等：重复 Ctrl-C 不重置退出码、不重复派发中止；第一次收到的信号决定退出码。
  const interrupt = (signal: 'SIGINT' | 'SIGTERM'): void => {
    if (interrupted !== null) return;
    interrupted = signal;
    process.exitCode = signal === 'SIGINT' ? 130 : 143;
    abortController.abort();
  };
  const onSigint = (): void => {
    interrupt('SIGINT');
  };
  const onSigterm = (): void => {
    interrupt('SIGTERM');
  };
  if (handleSignals) {
    process.on('SIGINT', onSigint);
    process.on('SIGTERM', onSigterm);
  }
  const runStep =
    options.runStep ?? ((step: CheckStep, signal?: AbortSignal) => runNpmScript(root, step, timeoutMs, signal));
  try {
    const started = performance.now();
    const results = await runSteps({
      steps,
      concurrency: options.concurrency ?? DEFAULT_CONCURRENCY,
      runStep,
      signal: abortController.signal,
    });
    const totalMs = performance.now() - started;
    const ok = reportResults(results, totalMs, options.io ?? DEFAULT_IO, interrupted);
    return { ok, results, totalMs, interrupted };
  } finally {
    if (handleSignals) {
      process.off('SIGINT', onSigint);
      process.off('SIGTERM', onSigterm);
    }
  }
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  return entry !== undefined && fileURLToPath(import.meta.url) === resolve(entry);
}

if (isDirectExecution()) {
  const result = await runChecks();
  if (!result.ok && process.exitCode === undefined) process.exitCode = 1;
}

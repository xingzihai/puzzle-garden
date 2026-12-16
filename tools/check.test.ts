import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { formatFailureReason, formatStepLine, formatSummary, reportResults, runChecks, runSteps } from './check.ts';
import type { CheckIo, CheckStep, StepResult } from './check.ts';

const formatStep: CheckStep = { name: '格式检查', script: 'format:check' };
const lintStep: CheckStep = { name: '规范检查', script: 'lint' };
const toolsStep: CheckStep = { name: '工具测试', script: 'test:tools' };

function makeResult(step: CheckStep, overrides: Partial<StepResult> = {}): StepResult {
  const base: StepResult = {
    step,
    exitCode: 0,
    signal: null,
    timedOut: false,
    spawnError: null,
    stdout: '',
    stderr: '',
    durationMs: 1000,
  };
  return { ...base, ...overrides };
}

const CHECK_MODULE_URL = pathToFileURL(fileURLToPath(new URL('./check.ts', import.meta.url))).href;

function waitFor(predicate: () => boolean, timeoutMs: number, message: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const poll = (): void => {
      if (predicate()) {
        resolve();
        return;
      }
      if (Date.now() >= deadline) {
        reject(new Error(message));
        return;
      }
      setTimeout(poll, 20);
    };
    poll();
  });
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

interface Harness {
  readonly child: ReturnType<typeof spawn>;
  readonly output: () => { readonly stdout: string; readonly stderr: string };
  readonly exited: Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>;
}

function spawnCheckHarness(root: string, steps: readonly CheckStep[]): Harness {
  const script = `
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(join(root, 'harness.pid'))}, String(process.pid));
const { runChecks } = await import(${JSON.stringify(CHECK_MODULE_URL)});
const result = await runChecks({
  root: ${JSON.stringify(root)},
  steps: ${JSON.stringify(steps)},
  concurrency: 1,
  io: {
    writeStdout: (text) => process.stdout.write(text),
    writeStderr: (text) => process.stderr.write(text),
  },
});
if (!result.ok && process.exitCode === undefined) process.exitCode = 1;
`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    cwd: process.cwd(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk;
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => {
      resolve({ code, signal });
    });
  });
  return { child, output: () => ({ stdout, stderr }), exited };
}

function createProject(scripts: Record<string, string>, files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'pg-check-test-'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'pg-check-test', private: true, scripts }));
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
  return dir;
}

function cleanupProject(dir: string, pidFiles: readonly string[] = []): void {
  for (const file of pidFiles) {
    if (!existsSync(file)) continue;
    const pid = Number(readFileSync(file, 'utf8'));
    if (Number.isInteger(pid) && pid > 0) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // 已经退出。
      }
    }
  }
  rmSync(dir, { recursive: true, force: true });
}

describe('runSteps', () => {
  it('按并发上限执行，保持输入顺序，并在失败后继续跑完其余步骤', async () => {
    const steps: readonly CheckStep[] = [
      { name: 'a', script: 'a' },
      { name: 'b', script: 'b' },
      { name: 'c', script: 'c' },
      { name: 'd', script: 'd' },
    ];
    const gates = new Map<string, () => void>();
    const started: string[] = [];
    let active = 0;
    let maxActive = 0;

    const pending = runSteps({
      steps,
      concurrency: 2,
      runStep: (step) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        started.push(step.name);
        return new Promise<StepResult>((resolve) => {
          gates.set(step.name, () => {
            active -= 1;
            resolve(makeResult(step, { exitCode: step.name === 'b' ? 1 : 0 }));
          });
        });
      },
    });

    const release = (name: string): void => {
      const gate = gates.get(name);
      assert.ok(gate !== undefined, `步骤 ${name} 应已启动`);
      gate();
    };

    assert.deepEqual(started, ['a', 'b']);
    release('b');
    release('a');
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(started.slice(2), ['c', 'd']);
    release('c');
    release('d');
    const results = await pending;

    assert.equal(maxActive, 2);
    assert.deepEqual(
      results.map((result) => result.step.name),
      ['a', 'b', 'c', 'd'],
    );
    assert.deepEqual(
      results.map((result) => result.exitCode),
      [0, 1, 0, 0],
    );
  });

  it('中止后停止派发未开始步骤，并等待已开始步骤结束', async () => {
    const controller = new AbortController();
    const steps: readonly CheckStep[] = [
      { name: 'a', script: 'a' },
      { name: 'b', script: 'b' },
      { name: 'c', script: 'c' },
    ];
    const started: string[] = [];
    const pending = runSteps({
      steps,
      concurrency: 2,
      signal: controller.signal,
      runStep: (step, signal) => {
        started.push(step.name);
        return new Promise<StepResult>((resolve) => {
          const finish = (): void => {
            resolve(makeResult(step, { exitCode: null, signal: 'SIGTERM' }));
          };
          if (signal?.aborted === true) finish();
          else signal?.addEventListener('abort', finish, { once: true });
        });
      },
    });

    assert.deepEqual(started, ['a', 'b']);
    controller.abort();
    const results = await pending;
    assert.deepEqual(
      results.map((result) => result.step.name),
      ['a', 'b'],
    );
    assert.deepEqual(started, ['a', 'b']);
  });
});

describe('formatStepLine', () => {
  it('PASS 不附带退出码，FAIL 附带退出码', () => {
    assert.equal(formatStepLine(makeResult(formatStep, { durationMs: 1234 })), 'PASS 格式检查 (1.2s)');
    assert.equal(
      formatStepLine(makeResult(lintStep, { exitCode: 2, durationMs: 1234 })),
      'FAIL 规范检查 (1.2s) exit=2',
    );
  });

  it('超时与启动失败也明确标出', () => {
    assert.equal(
      formatFailureReason(makeResult(lintStep, { exitCode: null, timedOut: true, durationMs: 0 })),
      'exit=null，超时',
    );
    assert.equal(
      formatFailureReason(makeResult(lintStep, { exitCode: null, spawnError: 'spawn npm ENOENT' })),
      'exit=null，启动失败：spawn npm ENOENT',
    );
  });
});

describe('formatSummary', () => {
  it('全部通过', () => {
    assert.deepEqual(
      formatSummary([makeResult(formatStep, { durationMs: 100 }), makeResult(lintStep, { durationMs: 200 })], 3400),
      { ok: true, text: '全部通过 · 2 项 · 3.4s' },
    );
  });

  it('失败时列出每个失败步骤与退出码', () => {
    const summary = formatSummary(
      [
        makeResult(formatStep, { durationMs: 100 }),
        makeResult(lintStep, { exitCode: 1, durationMs: 200 }),
        makeResult(toolsStep, { exitCode: 1, durationMs: 200 }),
      ],
      12000,
    );
    assert.deepEqual(summary, {
      ok: false,
      text: '未通过：规范检查（exit=1）、工具测试（exit=1） · 共 3 项 · 12.0s',
    });
  });

  it('被信号中断时明确失败，即使已开始步骤返回 0', () => {
    assert.deepEqual(formatSummary([makeResult(formatStep)], 1000, 'SIGINT'), {
      ok: false,
      text: '已中断（SIGINT） · 共 1 项 · 1.0s',
    });
    assert.deepEqual(
      formatSummary([makeResult(lintStep, { exitCode: null, signal: 'SIGTERM', durationMs: 200 })], 1000, 'SIGINT'),
      {
        ok: false,
        text: '未通过：规范检查（exit=null，信号 SIGTERM） · 已中断（SIGINT） · 共 1 项 · 1.0s',
      },
    );
  });
});

describe('reportResults', () => {
  it('按步骤固定顺序输出，失败摘要写到 stderr', () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const io: CheckIo = {
      writeStdout: (text) => stdout.push(text),
      writeStderr: (text) => stderr.push(text),
    };
    const results = [
      makeResult(formatStep, { stdout: 'ok-out', durationMs: 100 }),
      makeResult(lintStep, { stdout: 'bad-out', stderr: 'bad-err', exitCode: 2, durationMs: 200 }),
    ];

    const ok = reportResults(results, 500, io);

    assert.equal(ok, false);
    const out = stdout.join('');
    assert.ok(out.indexOf('=== 格式检查 ===') < out.indexOf('=== 规范检查 ==='));
    assert.ok(out.includes('ok-out'));
    assert.ok(out.includes('PASS 格式检查 (0.1s)'));
    assert.ok(out.includes('FAIL 规范检查 (0.2s) exit=2'));
    assert.equal(stderr.join(''), '\n=== 规范检查 ===\nbad-err\n\n未通过：规范检查（exit=2） · 共 2 项 · 0.5s\n');
  });

  it('stderr 按步骤标题分组：成功但非空仍保留，失败但为空也有标题，顺序确定', () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const io: CheckIo = {
      writeStdout: (text) => stdout.push(text),
      writeStderr: (text) => stderr.push(text),
    };
    const results = [
      makeResult(formatStep, { stderr: 'warning\n', durationMs: 100 }),
      makeResult(lintStep, { stderr: '', exitCode: 1, durationMs: 100 }),
      makeResult(toolsStep, { stderr: 'tool-warn', durationMs: 100 }),
    ];

    const ok = reportResults(results, 1000, io);

    assert.equal(ok, false);
    assert.equal(
      stderr.join(''),
      '\n=== 格式检查 ===\nwarning\n\n=== 规范检查 ===\n\n=== 工具测试 ===\ntool-warn\n\n' +
        '未通过：规范检查（exit=1） · 共 3 项 · 1.0s\n',
    );
  });

  it('中断时摘要写 stderr，返回 false', () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const ok = reportResults(
      [makeResult(formatStep, { stdout: 'partial-out', durationMs: 100 })],
      100,
      {
        writeStdout: (text) => stdout.push(text),
        writeStderr: (text) => stderr.push(text),
      },
      'SIGINT',
    );

    assert.equal(ok, false);
    assert.ok(stdout.join('').includes('partial-out'));
    assert.ok(stderr.join('').includes('已中断（SIGINT）'));
  });
});

describe('runChecks', () => {
  it('可注入 runStep 与 io，汇总失败步骤并返回 ok=false', async () => {
    const steps: readonly CheckStep[] = [formatStep, lintStep];
    const stdout: string[] = [];
    const stderr: string[] = [];
    const outcome = await runChecks({
      steps,
      concurrency: 2,
      runStep: (step) => Promise.resolve(makeResult(step, { exitCode: step.name === '规范检查' ? 1 : 0 })),
      io: {
        writeStdout: (text) => stdout.push(text),
        writeStderr: (text) => stderr.push(text),
      },
    });

    assert.equal(outcome.ok, false);
    assert.equal(outcome.results.length, 2);
    assert.equal(outcome.interrupted, null);
    assert.ok(stdout.join('').includes('PASS 格式检查'));
    assert.match(stderr.join(''), /未通过：规范检查（exit=1） · 共 2 项/);
  });

  it(
    '真实子进程收到 SIGINT：停止后续派发、清理进程组、保留已捕获输出并以 130 退出（重复信号幂等）',
    { timeout: 15000 },
    async () => {
      const dir = createProject(
        { slow: 'node slow.mjs', later: 'node later.mjs' },
        {
          'slow.mjs': `
import { existsSync, readFileSync, writeFileSync, writeSync } from 'node:fs';
process.on('SIGTERM', () => {
  const harnessPid = Number(readFileSync(new URL('./harness.pid', import.meta.url), 'utf8'));
  process.kill(harnessPid, 'SIGINT');
  writeFileSync(new URL('./slow.terminating', import.meta.url), '1');
  setInterval(() => {
    if (existsSync(new URL('./slow.release', import.meta.url))) process.exit(0);
  }, 10);
});
writeSync(1, '慢步骤部分 stdout\\n');
writeSync(2, '慢步骤部分 stderr\\n');
writeFileSync(new URL('./slow.pid', import.meta.url), String(process.pid));
setInterval(() => {}, 1000);
`,
          'later.mjs': `import { writeFileSync } from 'node:fs';
writeFileSync(new URL('./later.ran', import.meta.url), '1');
`,
        },
      );
      const harness = spawnCheckHarness(dir, [
        { name: '慢步骤', script: 'slow' },
        { name: '后续步骤', script: 'later' },
      ]);
      try {
        await waitFor(() => existsSync(join(dir, 'slow.pid')), 8000, '慢步骤没有启动');
        const pid = Number(readFileSync(join(dir, 'slow.pid'), 'utf8'));
        assert.ok(Number.isInteger(pid) && processExists(pid), '慢步骤子进程应存活');

        harness.child.kill('SIGINT');
        // 慢步骤收到第一轮 SIGTERM 后会再给 harness 发一个 SIGINT：此时 runChecks 仍在等子进程退出，
        // 重复信号必须幂等（不能重置退出码，也不能让 Promise 卡住）。
        await waitFor(() => existsSync(join(dir, 'slow.terminating')), 3000, '慢步骤没有收到 SIGTERM');
        writeFileSync(join(dir, 'slow.release'), '1');
        const { code, signal } = await harness.exited;

        assert.equal(signal, null);
        assert.equal(code, 130);
        assert.equal(existsSync(join(dir, 'later.ran')), false, '中止后不应派发后续步骤');
        await waitFor(() => !processExists(pid), 3000, '慢步骤进程未清理');
        const { stdout, stderr } = harness.output();
        assert.ok(stdout.includes('=== 慢步骤 ==='));
        assert.ok(stdout.includes('慢步骤部分 stdout'));
        assert.ok(stderr.includes('=== 慢步骤 ==='));
        assert.ok(stderr.includes('慢步骤部分 stderr'));
        assert.ok(stderr.includes('已中断（SIGINT）'));
        assert.ok(!stdout.includes('=== 后续步骤 ==='));
      } finally {
        if (harness.child.exitCode === null && harness.child.signalCode === null) harness.child.kill('SIGKILL');
        cleanupProject(dir, [join(dir, 'slow.pid')]);
      }
    },
  );

  it('真实子进程收到 SIGTERM：忽略 SIGTERM 的进程组在宽限期后被 SIGKILL，退出码 143', { timeout: 15000 }, async () => {
    const dir = createProject(
      { stubborn: 'node stubborn.mjs' },
      {
        'stubborn.mjs': `
import { writeFileSync, writeSync } from 'node:fs';
process.on('SIGTERM', () => {});
writeSync(1, '顽固步骤已启动\\n');
writeFileSync(new URL('./stubborn.pid', import.meta.url), String(process.pid));
setInterval(() => {}, 1000);
`,
      },
    );
    const harness = spawnCheckHarness(dir, [{ name: '顽固步骤', script: 'stubborn' }]);
    try {
      await waitFor(() => existsSync(join(dir, 'stubborn.pid')), 8000, '顽固步骤没有启动');
      const pid = Number(readFileSync(join(dir, 'stubborn.pid'), 'utf8'));
      assert.ok(Number.isInteger(pid) && processExists(pid), '顽固步骤子进程应存活');

      harness.child.kill('SIGTERM');
      const { code, signal } = await harness.exited;

      assert.equal(signal, null);
      assert.equal(code, 143);
      await waitFor(() => !processExists(pid), 3000, '忽略 SIGTERM 的进程组未被 SIGKILL 清理');
      const { stdout, stderr } = harness.output();
      assert.ok(stdout.includes('顽固步骤已启动'));
      assert.ok(stderr.includes('已中断（SIGTERM）'));
    } finally {
      if (harness.child.exitCode === null && harness.child.signalCode === null) harness.child.kill('SIGKILL');
      cleanupProject(dir, [join(dir, 'stubborn.pid')]);
    }
  });
});

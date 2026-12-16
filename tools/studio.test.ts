import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test, type TestContext } from 'node:test';

import { fixture, type Options } from './fixtures/agent-evidence.ts';
import { reserveStudioSlot, STUDIO_BUSY, STUDIO_SLOTS } from './studio-load-limit.ts';
import { studioCli } from './studio.ts';

const valid: Options = { studio: true, requireRoute: 'built', route: 'passed', secondView: 'iso-nw' };

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'pg-studio-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const task = join(dir, '需求 $ (test).txt');
  const gates = join(dir, 'gates.json');
  writeFileSync(task, '测试输入');
  writeFileSync(gates, '{}');
  const lines: string[] = [];
  const calls: string[][] = [];
  function run(args: string[], options?: Options, exit = 0) {
    return studioCli(
      args,
      (s) => lines.push(s),
      (command) => {
        calls.push([...command]);
        if (options) {
          const sample = fixture(t, options);
          const runs = command[command.indexOf('--out') + 1];
          assert.ok(runs);
          cpSync(sample.dir, join(runs, basename(sample.dir)), { recursive: true });
        }
        return Promise.resolve(exit);
      },
      dir,
    );
  }
  return { dir, task, gates, lines, calls, run };
}

test('只传固定 live 参数和显式预算，默认实体路线；同一工程包含验收、原图、导览与下载', async (t) => {
  const { dir, task, gates, lines, calls, run } = setup(t);
  const out = join(dir, '新目录', 'project');
  assert.equal(await run([task, '--max-cny', '1.25', '--out', out, '--gates', gates], valid), 0);
  assert.deepEqual(calls, [
    [
      task,
      '--live',
      '--prompt-variant',
      'studio',
      '--max-cny',
      '1.25',
      '--out',
      join(out, 'runs'),
      '--gates',
      gates,
      '--require-built-route',
    ],
  ]);
  assert.match(lines.join('\n'), /file:.*gallery\/index\.html/u);
  assert.match(readFileSync(join(out, 'acceptance.md'), 'utf8'), /实体支承/u);
  assert.match(readFileSync(join(out, 'acceptance.json'), 'utf8'), /"autonomous": true/u);
  const gallery = join(out, 'gallery');
  const html = readFileSync(join(gallery, 'index.html'), 'utf8');
  assert.match(html, /building\.pgar/u);
  assert.match(html, /route\.html/u);
  assert.ok(existsSync(join(gallery, 'SHA256SUMS')));
});

test(
  'Studio 满载时付费和复核都不建工程，释放后可以重新提交，相同输出目录不重试',
  { skip: process.platform !== 'linux' },
  async (t) => {
    const { dir, task, calls, lines, run } = setup(t);
    const slots = Array.from({ length: STUDIO_SLOTS }, () => reserveStudioSlot(dir));
    const out = join(dir, 'retry');
    const args = [task, '--max-cny', '1', '--out', out];
    try {
      assert.equal(await run(args), STUDIO_BUSY);
      assert.equal(await run(['--review', dir, '--out', out]), STUDIO_BUSY);
      assert.match(lines.join('\n'), /并发名额已满/u);
      assert.equal(existsSync(out), false);
      assert.equal(calls.length, 0);
      slots[0]?.release();
      assert.equal(await run(args, valid), 0);
      assert.equal(await run(args, valid), 2);
      assert.equal(calls.length, 1);
    } finally {
      for (const slot of slots) slot?.release();
    }
  },
);

test('并发目录存在链接时在生成前报错，拒绝写入目标', { skip: process.platform !== 'linux' }, async (t) => {
  const { dir, task, calls, lines, run } = setup(t);
  const out = join(dir, 'denied');
  const target = join(dir, 'other');
  mkdirSync(target);
  symlinkSync(target, join(dir, '.studio-slots'));
  assert.equal(await run([task, '--max-cny', '1', '--out', out]), 2);
  assert.match(lines.join('\n'), /无法确认并发名额/u);
  assert.equal(calls.length, 0);
  assert.equal(existsSync(out), false);
  assert.deepEqual(readdirSync(target), []);
});

test('普通路线和无步行选项只改动路线限制，独立报告始终说明实体支承要求', async (t) => {
  const { dir, task, calls, run } = setup(t);
  const ordinary = join(dir, 'ground');
  const scenic = join(dir, 'scenic');
  assert.equal(
    await run([task, '--max-cny', '.5', '--out', ordinary, '--require-route'], { ...valid, requireRoute: true }),
    0,
  );
  assert.equal(calls[0]?.at(-1), '--require-route');
  const noRoute: Options = { studio: true, secondView: 'iso-nw' };
  assert.equal(await run([task, '--max-cny', '3.5', '--out', scenic, '--no-route'], noRoute), 0);
  assert.equal(
    calls[1]?.some((arg) => arg.includes('route')),
    false,
  );
  assert.match(readFileSync(join(scenic, 'acceptance.json'), 'utf8'), /"blocked": 1/u);
  assert.equal(await run([task, '--max-cny', '1', '--out', join(dir, 'mismatch')], noRoute), 1);
});

test('离线接受多个运行或父目录，不启动子进程，保留失败项和原因且不泄漏原始事件', async (t) => {
  const { dir, calls, lines, run } = setup(t);
  const ok = fixture(t, valid);
  const failed = fixture(t, { failed: true, secondView: 'iso-ne' });
  const parent = join(dir, 'historical');
  cpSync(ok.dir, join(parent, basename(ok.dir)), { recursive: true });
  const out = join(dir, 'review');
  assert.equal(await run(['--review', parent, failed.dir, '--out', out]), 1);
  assert.match(lines.join('\n'), /cost-budget/u);
  assert.match(readFileSync(join(out, 'acceptance.json'), 'utf8'), /"runs": 2/u);
  const html = readFileSync(join(out, 'gallery', 'index.html'), 'utf8');
  assert.doesNotMatch(html, /events\.jsonl|replayInputs/u);
  assert.equal(await run(['--review', ok.dir, '--out', join(dir, 'ok')]), 0);
  assert.deepEqual(calls, []);
});

test('拒绝非显式预算、脚本、透传、歧义参数、输出覆盖及符号链接，付费依赖无调用', async (t) => {
  const { dir, task, gates, calls, run } = setup(t);
  const out = join(dir, 'denied');
  const link = join(dir, 'link');
  symlinkSync(dir, link);
  const existing = join(dir, 'empty');
  mkdirSync(existing);
  for (const params of [
    [],
    ['--max-cny', '0'],
    ['--max-cny', 'Infinity'],
    ['--max-cny', '3.51'],
    ['--max-cny', '0x1'],
    ['--max-cny', '1', '--max-cny', '2'],
    ['--max-cny', '1', '--no-route', '--require-route'],
    ['--max-cny', '1', '--require-built-route', '--no-route'],
    ['--max-cny', '1', '--seed-code', gates],
    ['--max-cny', '1', '--mock', gates],
    ['--max-cny', '1', '--replay', dir],
    ['--max-cny', '1', '--script', gates],
    ['--max-cny', '1', '--live'],
    ['--max-cny', '1', '--prompt-variant', 'base'],
    ['--max-cny', '1', '--out', dir],
  ])
    assert.equal(await run([task, '--out', out, ...params]), 2);
  assert.equal(await run(['--help']), 0);
  assert.equal(await run(['--review', dir, '--max-cny', '1', '--out', out]), 2);
  assert.equal(await run([task, '--max-cny', '1', '--out', existing]), 2);
  assert.equal(await run([task, '--max-cny', '1', '--out', join(link, 'denied')]), 2);
  assert.equal(await run([gates, '--max-cny', '1', '--out', out]), 2);
  assert.equal(await run([join(link, basename(task)), '--max-cny', '1', '--out', out]), 2);
  assert.equal(existsSync(out), false);
  assert.deepEqual(readdirSync(existing), []);
  assert.deepEqual(calls, []);
});

test('授权配置失败或中止不重试，代写和失败运行不会被误报为自主成功', async (t) => {
  const { dir, task, calls, lines, run } = setup(t);
  const args = (name: string) => [task, '--max-cny', '1', '--out', join(dir, name)];
  assert.equal(await run(args('config'), undefined, 2), 2);
  assert.match(lines.join('\n'), /PG_LIVE_CONFIRM/u);
  assert.equal(await run(args('empty'), undefined, 1), 1);
  assert.equal(await run(args('interrupted'), valid, 1), 1);
  assert.equal(await run(args('preset'), { ...valid, preset: 'code' }), 1);
  assert.equal(await run(args('failed'), { ...valid, failed: true }, 1), 1);
  assert.ok(existsSync(join(dir, 'failed', 'gallery', 'index.html')));
  assert.equal(calls.length, 5);
});

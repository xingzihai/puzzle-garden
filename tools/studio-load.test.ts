import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { loadSummary, type LoadSample, stagePassed, studioLoadCli } from './studio-load.ts';

const pass = (ms: number): LoadSample => ({ runId: 'test', ms, outcome: 'pass', detail: 'sha256' });
const other = (outcome: 'error' | 'busy'): LoadSample => ({ runId: 'test', ms: 1, outcome, detail: 'fixture' });

test('成功分位、限流耗时和吞吐量单独计算，错误或繁忙不能美化成功延迟', () => {
  const result = loadSummary([pass(900), other('busy'), pass(100), other('error'), pass(350)], 2000);
  assert.deepEqual(result.pass, { count: 3, p50Ms: 350, p95Ms: 900, maxMs: 900 });
  assert.deepEqual(result.busy, { count: 1, p50Ms: 1, p95Ms: 1, maxMs: 1 });
  assert.equal(result.errors, 1);
  assert.equal(result.completedPerMinute, 90);
  const fail = loadSummary([other('busy')], 1);
  assert.equal(fail.pass.p95Ms, null);
  assert.equal(fail.completedPerMinute, 0);
});

test('突发波次要求恰好用足可用名额且无残留，误拒绝和恢复失败均不能通过', () => {
  const wave = (rows: LoadSample[], profiles = 0) => ({ width: rows.length, profiles, ...loadSummary(rows, 1000) });
  const accepted = [pass(50), pass(60), pass(100)];
  const busy = other('busy');
  assert.ok(stagePassed(wave([...accepted, busy])));
  assert.ok(stagePassed(wave(accepted)));
  assert.ok(stagePassed(wave([pass(30)])));
  assert.ok(!stagePassed(wave([busy])));
  assert.ok(!stagePassed(wave([pass(20), busy])));
  assert.ok(!stagePassed(wave([...accepted, pass(110)])));
  assert.ok(!stagePassed(wave([...accepted, other('error')])));
  assert.ok(!stagePassed(wave(accepted, 1)));
});

test('拒绝模型参数、重复参数、无效输入和原始记录内部的输出路径，无任何工程副作用', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pg-load-args-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const out = join(dir, 'result');
  const run = (args: string[]) => studioLoadCli(args, () => undefined);
  assert.equal(await run(['--help']), 0);
  writeFileSync(
    join(dir, 'events.jsonl'),
    JSON.stringify({
      type: 'run.start',
      runId: 'test',
      body: { mode: 'mock', seed: 0, replayInputs: { variant: 'studio', model: 'mock' } },
    }) + '\n',
  );
  mkdirSync(join(dir, 'delivery'));
  writeFileSync(join(dir, 'delivery/building.pgar'), 'fixture');
  for (const args of [
    ['--live'],
    ['--env-file=.env'],
    ['--repeat', '6'],
    ['--repeat', '0'],
    ['--out', out],
    ['--pipeline', '--pipeline'],
  ]) {
    assert.equal(await run([dir, '--out', out, ...args]), 2);
  }
  assert.equal(await run([dir, '--out', out]), 2);
  assert.equal(existsSync(out), false);
});

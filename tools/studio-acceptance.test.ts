/** 最小坐标集合与合成协议事件，覆盖动线范围、证据来源及批量失败隔离。 */
import assert from 'node:assert/strict';
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { measureRoute } from '@pg/analysis/reach';
import { loadRegistry } from '@pg/blocks/load';
import { parseState } from '@pg/core/block-state';
import { createGrid } from '@pg/core/grid';

import { analyzeAgentRuns } from './agent-evidence.ts';
import { fixture } from './fixtures/agent-evidence.ts';
import {
  analyzeStudioAcceptance,
  formatStudioAcceptance,
  measureStudioRoute,
  measureStudioStructure,
  studioAcceptanceCli,
  summarizeStudioAcceptance,
  type StudioAcceptance,
} from './studio-acceptance.ts';

const registry = loadRegistry();
const stone = parseState(registry.table, 'stone');

test('路径绕行的跨度按走到的格子统计，逐段平均步数没有把路点数量当分母', () => {
  const grid = createGrid(registry.table);
  for (const [x, z] of [
    [0, 0],
    [0, 1],
    [1, 1],
    [2, 1],
    [2, 0],
    [3, 0],
    [4, 0],
  ] as const)
    grid.set(x, 0, z, stone, 0, 0);
  const route = measureStudioRoute(grid, registry, [
    [0, 1, 0],
    [2, 1, 0],
    [4, 1, 0],
  ]);
  assert.ok(route.passed);
  assert.ok(route.returnPassed);
  assert.deepEqual(route.returnLegs, route.legs.toReversed());
  assert.equal(route.returnDiagnosis, null);
  assert.equal(route.steps, 6);
  assert.equal(route.meanSteps, 3);
  assert.equal(route.spanBasis, 'path');
  assert.deepEqual(route.span, [4, 0, 1]);
  assert.equal(route.horizontalRatio, 1);
  assert.equal(route.visitedColumns, 7);
  assert.equal(route.risks.length, 0);
});

test('断开的标记点不能跨隐式地面抄近路，失败段没有伪造平均步数或覆盖', () => {
  const grid = createGrid(registry.table);
  for (const x of [0, 1, 3]) grid.set(x, 0, 0, stone, 0, 0);
  const points = [
    [0, 1, 0],
    [1, 1, 0],
    [3, 1, 0],
  ] as const;
  assert.ok(
    measureRoute(
      grid,
      registry,
      points.map(([x, y, z]) => ({ x, y, z })),
    ).every((l) => l.kind === 'walk'),
  );
  const route = measureStudioRoute(grid, registry, points);
  assert.equal(route.passed, false);
  assert.equal(route.legs[0]?.kind, 'walk');
  assert.equal(route.legs[1]?.kind, 'unreachable');
  assert.equal(route.meanSteps, null);
  assert.equal(route.steps, null);
  assert.equal(route.span, null);
  assert.equal(route.horizontalRatio, null);
});

test('倒序逐段复走，正程能下的高差返程无法跳上，单列风险不改变正程统计', () => {
  const grid = createGrid(registry.table);
  grid.set(0, 2, 0, stone, 0, 0);
  for (const x of [1, 2, 3]) grid.set(x, 0, 0, stone, 0, 0);
  const points = [
    [0, 3, 0],
    [1, 1, 0],
    [3, 1, 0],
  ] as const;
  const route = measureStudioRoute(grid, registry, points);
  assert.equal(route.passed, true);
  assert.equal(route.steps, 3);
  assert.equal(route.drops, 1);
  assert.equal(route.returnPassed, false);
  assert.equal(route.returnLegs[0]?.kind, 'walk');
  assert.equal(route.returnLegs[1]?.kind, 'unreachable');
  assert.equal(route.risks.length, 1);
  assert.match(route.risks.join(''), /返程第 2 段 \(1, 1, 0\) 至 \(0, 3, 0\)，不可达/u);
  assert.deepEqual(route.points, points);
  const backward = measureStudioRoute(grid, registry, points.toReversed());
  assert.equal(backward.passed, false);
  assert.equal(backward.returnPassed, true);
  assert.equal(backward.steps, null);
  assert.deepEqual(backward.returnLegs, route.legs);
});

test('花盆、蜡烛和灯笼既不能穿过也不能垫脚。有绕路时，正返程均按净空路线实测', () => {
  const points = [
    [0, 1, 0],
    [2, 1, 0],
  ] as const;
  for (const name of ['flower_pot', 'potted_fern', 'red_candle', 'lantern']) {
    const grid = createGrid(registry.table);
    for (const x of [0, 1, 2]) grid.set(x, 0, 0, stone, 0, 0);
    grid.set(1, 1, 0, parseState(registry.table, name), 0, 0);
    const old = measureRoute(
      grid,
      registry,
      points.map(([x, y, z]) => ({ x, y, z })),
      { builtOnly: true },
    );
    assert.equal(old[0]?.kind, 'walk', name);
    const blocked = measureStudioRoute(grid, registry, points);
    assert.equal(blocked.passed, false, name);
    assert.equal(blocked.returnPassed, false, name);
    assert.equal(blocked.legs[0]?.kind, 'unreachable');
    assert.equal(blocked.returnLegs[0]?.kind, 'unreachable');
    for (const x of [0, 1, 2]) grid.set(x, 0, 1, stone, 0, 0);
    const detour = measureStudioRoute(grid, registry, points);
    assert.ok(detour.passed && detour.returnPassed);
    assert.equal(detour.steps, 4);
    assert.deepEqual(detour.returnLegs, [{ kind: 'walk', steps: 4, drops: 0 }]);
  }
});

test('局部、重复往返与相邻点被提示，覆盖长跨度的两端点路线可以送审', () => {
  const grid = createGrid(registry.table);
  for (let x = -20; x <= 20; x++) grid.set(x, 0, 0, stone, 0, 0);
  const route = (xs: number[]) =>
    measureStudioRoute(
      grid,
      registry,
      xs.map((x) => [x, 1, 0]),
    );
  assert.match(route([0, 1]).risks.join(''), /相邻/u);
  assert.match(route([0, 3, 6]).risks.join(''), /局部/u);
  assert.match(route([-20, 20, -20, 20]).risks.join(''), /重复/u);
  assert.equal(route([-20, 20]).steps, 40);
  assert.deepEqual(route([-20, 20]).risks, []);
});

test('主连通组分母排除地面格，离地碎片、灯盆疑点和同材平面分别计数', () => {
  const grid = createGrid(registry.table);
  grid.set(0, 0, 0, stone, 0, 0);
  for (const y of [1, 2]) for (const x of [0, 1]) grid.set(x, y, 0, stone, 0, 0);
  grid.set(5, 4, 0, parseState(registry.table, 'lantern[hanging=true]'), 0, 0);
  grid.set(7, 4, 0, parseState(registry.table, 'flower_pot'), 0, 0);
  const result = measureStudioStructure(grid, registry);
  assert.equal(result.cells, 7);
  assert.equal(result.body?.ratio, 4 / 6);
  assert.equal(result.body.components, 3);
  assert.equal(result.body.smallDetached, 2);
  assert.equal(result.pots.count, 1);
  assert.equal(result.lanterns.count, 1);
  assert.equal(result.largestWall?.material, 'stone');
});

test('两个相邻路点虽同版且实测可走，仍需复核。批次同时保留失败、脚本、种子与损坏记录', (t) => {
  const good = { studio: true, requireRoute: 'built', route: 'passed', secondView: 'iso-nw' } as const;
  const sample = fixture(t, { ...good, note: 'confidential-marker-1' });
  const broken = fixture(t);
  appendFileSync(join(broken.dir, 'events.jsonl'), '{"private":"confidential-marker-2"}');
  const dirs = [
    sample.dir,
    broken.dir,
    fixture(t, { ...good, preset: 'sheet' }).dir,
    fixture(t, { ...good, mode: 'script' }).dir,
    fixture(t, { failed: true }).dir,
    fixture(t).dir,
  ];
  const result = analyzeStudioAcceptance(dirs);
  assert.deepEqual(result.summary, { runs: 6, blocked: 5, review: 1, readyForReview: 0 });
  const row = result.rows.find((item) => item.status === 'review');
  assert.ok(row?.route?.passed && row.diagonalPair && row.builtOnlyAtGeneration);
  assert.equal(row.route.meanSteps, 1);
  assert.equal(result.rows.find((item) => item.runStatus === 'failed')?.route, null);
  const report = formatStudioAcceptance(result);
  assert.match(report, /人工/u);
  assert.match(report, /相邻/u);
  assert.doesNotMatch(report + JSON.stringify(result), /confidential-marker|blobs\/|events\.jsonl|building\.ts/u);
  assert.equal(report.includes(sample.dir), false);
});

test('复用验真结果时重新核对磁盘上的 PGAR，拒绝验真后改动', (t) => {
  const { dir } = fixture(t, { route: 'passed', secondView: 'iso-nw' });
  const evidence = analyzeAgentRuns([dir]);
  appendFileSync(join(dir, 'delivery', 'building.pgar'), '!');
  const row = summarizeStudioAcceptance(evidence).rows[0];
  assert.equal(row?.status, 'blocked');
  assert.equal(row.structure, null);
  assert.equal(row.route, null);
});

test('已核验的历史交付仍可能缺少严格正程证据，Markdown 分别定位正返程失败路段', (t) => {
  const { dir } = fixture(t, { route: 'invalid', secondView: 'iso-nw' });
  const evidence = analyzeAgentRuns([dir]);
  const report = summarizeStudioAcceptance(evidence);
  const row = report.rows[0];
  assert.ok(row?.verified && row.autonomous && row.route);
  assert.equal(row.status, 'blocked');
  assert.equal(row.route.passed, false);
  assert.equal(row.route.returnPassed, false);
  assert.equal(evidence.runs[0]?.verified, true);
  const text = formatStudioAcceptance(report);
  assert.match(text, /证据不足/u);
  assert.match(text, /正程第 1 段 \(0, 1, 0\) 至 \(1, 3, 0\)/u);
  assert.match(text, /返程第 1 段 \(1, 3, 0\) 至 \(0, 1, 0\)/u);
});

test('命令行严格模式返回失败仍输出完整 Markdown 与独立 JSON，参数错误不写文件', (t) => {
  const { dir } = fixture(t, { route: 'passed', secondView: 'iso-nw' });
  const path = join(dir, 'reports', '验收.md');
  let text = '';
  const code = studioAcceptanceCli(['--strict', '--json', '--markdown', path, dir], (s) => {
    text += s;
  });
  assert.equal(code, 1);
  const report = JSON.parse(text) as StudioAcceptance;
  assert.equal(report.summary.review, 1);
  assert.equal(readFileSync(path, 'utf8'), formatStudioAcceptance(report));
  assert.equal(
    studioAcceptanceCli(['--markdown'], () => undefined),
    2,
  );
});

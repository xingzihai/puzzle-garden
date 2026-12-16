import assert from 'node:assert/strict';
import { it } from 'node:test';

import { measureQualityFacts } from '@pg/analysis/quality-facts';
import { loadRegistry } from '@pg/blocks/load';
import { parseState } from '@pg/core/block-state';
import { createGrid } from '@pg/core/grid';

import { studioCritique, studioRepairs, STUDIO_WORKFLOW } from './studio.ts';

it('开放任务从自主设计开始，复审提示定位最终方块，测量缺失仍可看图', () => {
  assert.match(STUDIO_WORKFLOW, /write_design/);
  assert.match(STUDIO_WORKFLOW, /probe.route/);
  assert.match(studioCritique(), /看图复审/);
  const registry = loadRegistry();
  const grid = createGrid(registry.table);
  const id = grid.defineCall('set', 1, {});
  grid.set(1, 4, 1, parseState(registry.table, 'lantern'), 0, id);
  assert.match(studioCritique(measureQualityFacts(grid, registry)), /灯笼缺少承托.*1,4,1/);
});

it('同类故障跨稿重复才升级，跳过缓存，成功后清除历史', () => {
  const first = studioRepairs(undefined, 1, 'build-error', 'stair 会凿穿 roof#13');
  assert.equal(first.advice, '');
  assert.equal(studioRepairs(first, 1, 'build-error', 'stair 会凿穿 roof#13'), first);
  const second = studioRepairs(first, 2, 'build-error', 'stair 放不下');
  const third = studioRepairs(second, 3, 'build-error', 'roof 盖到了此前 stair#23');
  assert.match(third.advice, /2 次遇到楼梯与屋面.*调换调用顺序无法解决/u);
  const fixed = studioRepairs(third, 4, 'ok', 'roof stair');
  assert.deepEqual(fixed.recent, []);
  assert.equal(studioRepairs(fixed, 5, 'build-error', 'stair 放不下').advice, '');
});

it('立面复核区分本轮实图与建议机位，提示重复位置和范围', () => {
  const east = { view: 'east', visible: 5058, plane: 36, planeCells: 2818 } as const;
  const review = studioCritique(
    undefined,
    undefined,
    { ...east, repetition: { period: 12, bottom: 10, top: 69, matched: 2100, compared: 2152 } },
    ['iso-se', 'east'],
  );
  assert.match(review, /对照本轮 east.*x=36/u);
  assert.match(review, /y=10…69.*12 格.*98%/u);
  const advice = studioCritique(undefined, undefined, east);
  assert.match(advice, /重点复核 east/u);
  assert.match(advice, /进深/u);
});

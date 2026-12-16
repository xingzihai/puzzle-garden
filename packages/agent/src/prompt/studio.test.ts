import assert from 'node:assert/strict';
import { it } from 'node:test';

import { measureQualityFacts } from '@pg/analysis/quality-facts';
import { loadRegistry } from '@pg/blocks/load';
import { parseState } from '@pg/core/block-state';
import { createGrid } from '@pg/core/grid';

import {
  placementReview,
  studioCritique,
  studioRepairs,
  visualPredictions,
  STUDIO_REFINEMENT,
  STUDIO_WORKFLOW,
} from './studio.ts';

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

it('自主设计与精修都复核视角证据，避免给小建筑预设商铺用途', () => {
  for (const workflow of [STUDIO_WORKFLOW, STUDIO_REFINEMENT]) {
    assert.doesNotMatch(workflow, /两条街|商品|陈列为街面主角/u);
    assert.match(workflow, /若收到独立第一印象.*支持和反驳/u);
    assert.match(workflow, /最弱立面.*负空间.*真实动线看 interior.*同一角度/u);
  }
});

it('复审区分外观推测与沿线视角，避免用入口画面断言室内空缺', () => {
  const outside = studioCritique(undefined, undefined, undefined, ['iso-nw']);
  assert.match(outside, /主入口.*确认完整路线再看 interior/u);
  assert.doesNotMatch(outside, /实际站位/u);
  const inside = studioCritique(undefined, undefined, undefined, ['iso-se', 'interior']);
  assert.match(inside, /实际站位.*实物.*只看到入口/u);
  assert.doesNotMatch(inside, /确认完整路线再看 interior/u);
});

it('建造前的视觉预测只摘指定三行，限制长度并保留自由设计兼容', () => {
  assert.equal(visualPredictions('自由写作'), '');
  const design = '## 【远认】甲\n【远认】后写\n**【近读】**乙\r\n【误认】' + '丙'.repeat(1024) + '\n其他';
  assert.deepEqual(JSON.parse(visualPredictions(design)), ['【远认】甲', '【近读】乙', '【误认】' + '丙'.repeat(90)]);
});

it('动线完成也保留试放风险，窗口不足时不再建议失去终稿回执的改动', () => {
  assert.equal(placementReview(undefined, null), '');
  assert.match(placementReview('缺少配对', 3), /edit_code.*重测.*\n缺少配对/u);
  const late = placementReview('缺少配对', 2);
  assert.match(late, /提交时写明.*\n缺少配对/u);
  assert.doesNotMatch(late, /edit_code/u);
});

import assert from 'node:assert/strict';
import { it } from 'node:test';
import { loadRegistry } from '@pg/blocks/load';
import { buildLightField } from '@pg/blocks/optics';
import { parseState } from '@pg/core/block-state';
import { createGrid } from '@pg/core/grid';
import { lightingFeedback, measureLighting, mentionsNight } from './lighting.ts';

const registry = loadRegistry();
function cell(name: string) {
  const grid = createGrid(registry.table);
  const call = grid.defineCall('test', 1, {});
  grid.set(-2, 0, -3, parseState(registry.table, name), 0, call);
  return grid;
}
it('孤立灯源的外扩边界与四向对称，灯光贡献随天色变暗上升', () => {
  const grid = cell('glowstone');
  const f = buildLightField(grid, registry);
  const s = measureLighting(grid, f, [[-1, 0, -3]]);
  assert.ok(s.status === 'ok');
  assert.equal(s.spillReach, 14);
  assert.equal(s.perimeter.count, 420);
  assert.equal(s.perimeter.illuminated, 420);
  assert.equal(s.exterior.west.meanBlock, 14);
  assert.deepEqual(s.exterior.east, s.exterior.west);
  assert.deepEqual(s.exterior.north, s.exterior.south);
  assert.equal(s.entry?.block, 14);
  const { day, dusk, night } = s.route.exposure;
  assert.ok(day.fraction < dusk.fraction && dusk.fraction < night.fraction && night.fraction < 1);
  assert.ok(Math.abs(day.on - day.off - (night.on - night.off)) < 0.0002);
  assert.match(lightingFeedback(grid, registry, [[-1, 0, -3]]), /入口.*14\/15/u);
});
it('无灯、无路线、空档和超限不会误报亮度', () => {
  const grid = cell('stone');
  const f = buildLightField(grid, registry);
  const study = measureLighting(grid, f, []);
  assert.ok(study.status === 'ok');
  assert.equal(study.perimeter.illuminated, 0);
  assert.equal(study.spillReach, 0);
  assert.equal(study.route.count, 0);
  const a = measureLighting(grid, f, [
    [0, 0, -1],
    [0, 0, -2],
  ]);
  assert.ok(a.status === 'ok');
  assert.equal(a.longestDim?.length, 2);
  assert.equal(a.route.exposure.night.fraction, 0);
  assert.equal(a.route.exposure.day.on, a.route.exposure.day.off);
  assert.throws(() => measureLighting(grid, f, [], 0.3), RangeError);
  assert.deepEqual(measureLighting(grid, { ...f, status: 'too-large' }, []), { status: 'too-large' });
  assert.match(lightingFeedback(createGrid(registry.table), registry, []), /未测得/u);
});
it('夜间自查限定近读行，未见路线与实测无光分别表述', () => {
  assert.equal(mentionsNight('【远读】夜景\n【近读】桌面'), false);
  assert.equal(mentionsNight('【近读】右手的窗下仍然昏暗'), true);
  const g = cell('stone');
  const old = lightingFeedback(g, registry, [[1, 0, 0]], [1, 0, 0]);
  assert.match(old, /全稿无有效发光格/u);
  assert.doesNotMatch(old, /沿途复查/u);
  assert.match(lightingFeedback(cell('glowstone'), registry, [[23, 1, 1]], [23, 1, 1]), /灯光没有有效抵达路线/u);
});
it('长暗段中先定位高差再选转弯，不把路线外的点记成下一步', () => {
  const path = [
    [0, 1, 0],
    [0, 1, 1],
    [1, 1, 1],
    [2, 1, 1],
    [3, 2, 1],
  ] as const;
  const score = (n: number) => lightingFeedback(cell('stone'), registry, path.slice(0, n), path[0], [path[0]]);
  assert.match(score(4), /转弯\[0,1,1\]/u);
  assert.match(score(5), /高差\[2,1,1\]/u);
  assert.match(score(1), /中段\[0,1,0\]/u);
  const lit = lightingFeedback(cell('glowstone'), registry, path, undefined, [path[0]]);
  assert.doesNotMatch(lit, /低光段/u);
});

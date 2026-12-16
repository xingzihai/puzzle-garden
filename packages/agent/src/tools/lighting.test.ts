import assert from 'node:assert/strict';
import { it } from 'node:test';
import { loadRegistry } from '@pg/blocks/load';
import { buildLightField } from '@pg/blocks/optics';
import { parseState } from '@pg/core/block-state';
import { XZ_MAX, Y_MAX } from '@pg/core/coord';
import { createGrid } from '@pg/core/grid';
import { decodeFramePng } from '@pg/render/png';
import { lightingFeedback, measureLighting, mentionsNight, nightFrameFeedback } from './lighting.ts';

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

it('焦点提示按受光面去重，定位天光与灯光换位，保留旧版逐字回执', () => {
  const grid = createGrid(registry.table);
  const stone = parseState(registry.table, 'stone');
  grid.set(-10, 0, 0, parseState(registry.table, 'glowstone'), 0, 0);
  grid.set(0, 2, 0, stone, 0, 0);
  grid.set(1, 0, 0, stone, 0, 0);
  grid.set(20, 0, 0, parseState(registry.table, 'barrel'), 0, 0);
  const points = [
    [0, 0, 0],
    [19, 0, 0],
    [0, 0, 0],
  ] as const;
  const before = lightingFeedback(grid, registry, points, undefined, points);
  const after = lightingFeedback(grid, registry, points, undefined, points, true);
  assert.equal(
    after
      .split('\n')
      .filter((line) => !line.startsWith('起点层框外'))
      .join('\n'),
    before,
  );
  assert.match(after, /共测 2 面，方块光≤3级 1 面/u);
  assert.match(after, /夜间中性曝光最高 stone\[1,0,0\]西面，最低 barrel\[20,0,0\]西面，日间最高 barrel/u);
  assert.match(after, /框外有强光/u);
  const report = /灯光贡献（昼\/暮\/夜）([\d.]+)%\/([\d.]+)%\/([\d.]+)%/u.exec(after);
  assert.ok(report && Number(report[1]) < Number(report[2]) && Number(report[2]) < Number(report[3]));
});

it('光源挡住后方格时不穿透，空样本、实测暗面、世界边缘分别处理', () => {
  const grid = cell('glowstone');
  grid.set(-3, 0, -3, parseState(registry.table, 'stone'), 0, 0);
  const points = [[-1, 0, -3]] as const;
  assert.match(lightingFeedback(grid, registry, points, undefined, points, true), /未采到受光面/u);
  const edge = createGrid(registry.table);
  edge.set(XZ_MAX, Y_MAX, XZ_MAX - 4, parseState(registry.table, 'stone'), 0, 0);
  const end = [[XZ_MAX, Y_MAX, XZ_MAX]] as const;
  const dark = lightingFeedback(edge, registry, end, undefined, end, true);
  assert.match(dark, /共测 1 面，方块光≤3级 1 面。灯光贡献（昼\/暮\/夜）0%\/0%\/0%/u);
  assert.match(dark, /仅测到 stone.*南面/u);
  assert.doesNotMatch(dark, /框外有强光|未采到受光面/u);
});

it('四方首面均被强光覆盖才提示收光，不以脚下亮度推断焦点', () => {
  const g = createGrid(registry.table);
  for (const [x, z] of [
    [0, 1],
    [1, 0],
    [0, -1],
    [-1, 0],
  ] as const)
    g.set(x, 0, z, parseState(registry.table, 'stone'), 0, 0);
  g.set(0, 2, 0, parseState(registry.table, 'glowstone'), 0, 0);
  const points = [[0, 0, 0]] as const;
  assert.match(lightingFeedback(g, registry, points, undefined, points, true), /共测 4 面.*局部收光/u);
  assert.doesNotMatch(lightingFeedback(g, registry, points, undefined, undefined, true), /局部收光/u);
});

it('夜景只取中间九分之一，亮白外框不干扰分位数；无效帧不返回诊断', () => {
  // 三张合成 9×9 灰阶夹具，正中 3×3 的每列分别取指定亮度。
  const frame = (b64: string) => nightFrameFeedback(Buffer.from(b64, 'base64'), decodeFramePng) ?? '';
  assert.match(
    frame(
      'iVBORw0KGgoAAAANSUhEUgAAAAkAAAAJCAYAAADgkQYQAAAAIklEQVR4nGP4TwRgoI0iHh6e/5KSkv+jo6PpoYgoN1GkCABNASxnkd1y9gAAAABJRU5ErkJggg==',
    ),
    /12\/25\/91.*偏暗/u,
  );
  assert.match(
    frame(
      'iVBORw0KGgoAAAANSUhEUgAAAAkAAAAJCAYAAADgkQYQAAAAIklEQVR4nGP4TwRgoI0icXHx//Ly8v81NDTooYgoN1GkCACODCs1ZdS26gAAAABJRU5ErkJggg==',
    ),
    /23\/31\/40.*明暗接近/u,
  );
  assert.match(
    frame(
      'iVBORw0KGgoAAAANSUhEUgAAAAkAAAAJCAYAAADgkQYQAAAAIklEQVR4nGP4TwRgoI0iZWXl/6ampv/LysrooYgoN1GkCAAWgS8leEJvOQAAAABJRU5ErkJggg==',
    ),
    /35\/53\/118.*操作物/u,
  );
  assert.equal(nightFrameFeedback(Uint8Array.of(0, 1, 2), decodeFramePng), undefined);
});

import assert from 'node:assert/strict';
import { it } from 'node:test';
import { gridOf } from './fixtures.test.ts';
import { elevationToReview, measureElevations } from './elevations.ts';

it('从两侧分别取最近的格，忽略液体，按实际状态和深度定位重复带', () => {
  const cells: [number, number, number, string][] = [];
  for (let y = 5; y < 20; y++)
    for (let x = 0; x < 10; x++) {
      cells.push(
        [x, y, -6, 'water'],
        [x, y, -5, y % 3 === 0 ? 'spruce_slab[type=top]' : 'stone'],
        [x, y, 3 + (y % 6), 'stone'],
      );
    }
  const sides = measureElevations(gridOf(cells));
  const north = sides.find((p) => p.view === 'north');
  assert.ok(north);
  assert.equal(north.plane, -5);
  assert.equal(north.planeCells, 150);
  assert.deepEqual(north.repetition, { period: 3, bottom: 5, top: 19, compared: 120, matched: 120 });
  assert.equal(sides.find((p) => p.view === 'south')?.repetition, undefined);
  assert.equal(elevationToReview(sides), north);
  assert.deepEqual(measureElevations(gridOf(cells.toReversed())), sides);
});
it('不以空白或孤立竖线作为整面复制的证据', () => {
  assert.deepEqual(measureElevations(gridOf([])), []);
  assert.equal(elevationToReview([]), undefined);
  const sparse = gridOf(Array.from({ length: 25 }, (_, i) => [0, i, 0, 'stone']));
  for (const p of measureElevations(sparse)) assert.equal(p.repetition, undefined);
});

it('沿长轴的重复开间能报出真实坐标方向与跨度，不会把短墙作为长廊', () => {
  const cells: [number, number, number, string][] = [];
  for (let z = -20; z < 20; z++) for (let y = 1; y <= 8; y++) cells.push([0, y, z, z % 4 === 0 ? 'glass' : 'stone']);
  const item = elevationToReview(measureElevations(gridOf(cells)));
  assert.ok(item?.repetition);
  assert.equal(item.view, 'east');
  assert.equal(item.repetition.horizontal, true);
  assert.equal(item.repetition.period, 4);
  assert.equal(item.repetition.bottom, -20);
  assert.equal(item.repetition.top, 19);
});

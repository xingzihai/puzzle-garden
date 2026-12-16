import assert from 'node:assert/strict';
import { test } from 'node:test';

import { XZ_MAX, XZ_MIN, Y_MAX } from '@pg/core/coord';
import type { Grid } from '@pg/core/grid';

import { assemblyGapHint, measureAssemblyGaps } from './assembly-gaps.ts';
import { box, gridOf } from './fixtures.test.ts';

test('两个高度截面间整层为空，报告两侧实际格与可复制的半开取景框', () => {
  const grid = gridOf([...box(-5, 8, -7, 2, 8, -4, 'stone'), ...box(-4, 12, -7, 4, 12, -4, 'glass')]);
  const gaps = measureAssemblyGaps(grid);
  assert.equal(gaps.length, 1);
  const gap = gaps[0];
  assert.ok(gap);
  assert.equal(gap.emptyLayers, 3);
  assert.equal(gap.cellsBelow, 32);
  assert.equal(gap.cellsAbove, 36);
  assert.equal(grid.get(...gap.lower)?.state.name, 'stone');
  assert.equal(grid.get(...gap.upper)?.state.name, 'glass');
  for (const p of [gap.lower, gap.upper])
    for (const i of [0, 1, 2] as const) assert.ok(gap.focus.min[i] <= p[i] && p[i] < gap.focus.max[i]);
  const hint = assemblyGapHint(grid) ?? '';
  assert.match(hint, /y=9–11 整层无方块，上方共 36 格/);
  assert.deepEqual(JSON.parse(hint.split('view_building ')[1] ?? ''), { views: ['south', 'east'], focus: gap.focus });
});

test('错一列只共棱、错两轴只共角都要提示，但任意一列有上下共面就不报全层断开', () => {
  const base = box(-8, 15, 0, -1, 15, 3, 'stone');
  for (const z of [0, 4]) {
    const high = box(0, 16, z, 7, 16, z + 3, 'stone');
    const grid = gridOf([...base, ...high]);
    const [gap] = measureAssemblyGaps(grid);
    assert.equal(gap?.emptyLayers, 0);
    assert.equal(gap.lower[0], -1);
    assert.equal(gap.upper[0], 0);
    assert.match(assemblyGapHint(grid) ?? '', /没有上下共面/);
    assert.deepEqual(measureAssemblyGaps(gridOf([...base, ...high, [-8, 16, 0, 'stone']])), []);
  }
});

test('多处断层限两条，空层优先，跨区块打乱写入顺序不影响取证', () => {
  const cells = [
    ...box(-8, 10, -8, 7, 10, -5, 'stone'),
    ...box(-8, 11, -4, 7, 11, -1, 'stone'),
    ...box(-8, 13, -4, 7, 13, -1, 'stone'),
    ...box(-8, 17, -4, 7, 17, -1, 'stone'),
  ];
  const result = measureAssemblyGaps(gridOf(cells));
  assert.deepEqual(
    result.map((gap) => gap.emptyLayers),
    [1, 3],
  );
  assert.deepEqual(result, measureAssemblyGaps(gridOf([...cells].reverse())));
});

test('无近邻、装饰小组、地下与单独空中平台不误报，超限时不遍历', () => {
  const plane = box(5, 99, 0, 12, 99, 3, 'stone');
  assert.equal(assemblyGapHint(gridOf([])), undefined);
  assert.equal(assemblyGapHint(gridOf(plane)), undefined);
  assert.equal(assemblyGapHint(gridOf([...plane, [8, 108, 2, 'stone']])), undefined);
  assert.equal(assemblyGapHint(gridOf([...plane, ...box(5, -8, 0, 12, -8, 3, 'stone')])), undefined);
  assert.equal(assemblyGapHint(gridOf([...plane, ...box(500000, 105, 0, 500007, 105, 3, 'stone')])), undefined);
  assert.equal(
    assemblyGapHint({ size: 500_001, cells: () => assert.fail('不允许部分扫描') } as unknown as Grid),
    undefined,
  );
});

test('世界坐标边界只访问合法列，半开上界允许比最后一格大一', () => {
  const plane = (y: number) => box(XZ_MAX - 7, y, XZ_MIN, XZ_MAX, y, XZ_MIN + 3, 'stone');
  const [gap] = measureAssemblyGaps(gridOf([...plane(Y_MAX - 2), ...plane(Y_MAX)]));
  assert.ok(gap);
  assert.equal(gap.focus.max[0], XZ_MAX + 1);
  assert.equal(gap.focus.max[1], Y_MAX + 1);
  assert.equal(gap.focus.min[2], XZ_MIN);
});

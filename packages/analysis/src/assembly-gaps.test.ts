import assert from 'node:assert/strict';
import { test } from 'node:test';

import { XZ_MAX, XZ_MIN, Y_MAX } from '@pg/core/coord';
import type { Grid } from '@pg/core/grid';

import { assemblyGapHint, diagonalSeamHint, measureAssemblyGaps, slabSeamHint } from './assembly-gaps.ts';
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

test('重复共棱、共角和水平斜缝都保留实格坐标，写入顺序无关', () => {
  for (const [dx, dy, dz] of [
    [1, 1, 0],
    [-1, 1, 1],
    [1, 0, 1],
  ] as const) {
    const cells = Array.from({ length: 7 }, (_, i) => [dx * i, 8 + dy * i, dz * i, 'stone'] as const);
    const grid = gridOf(cells);
    const before = [...grid.cells()];
    const hint = diagonalSeamHint(grid);
    assert.ok(hint?.includes('[0,8,0]'));
    assert.ok(hint?.includes('[' + [6 * dx, 8 + dy * 6, 6 * dz].join(',') + ']'));
    assert.ok(hint?.includes('步向 [' + [dx, dy, dz].join(',') + '] 连续 7'));
    assert.ok(hint?.includes(dx * dy * dz !== 0 ? '仅共角' : '仅共棱'));
    assert.deepEqual([...grid.cells()], before);
    assert.equal(diagonalSeamHint(gridOf(cells.reverse())), hint);
  }
});
test('面连旁路、短接缝、分散悬浮、液体及落地散件不提示', () => {
  const chain = Array.from({ length: 6 }, (_, i) => [i, i + 3, 0, 'stone'] as const);
  assert.equal(diagonalSeamHint(gridOf(chain.slice(0, 4))), undefined);
  assert.equal(diagonalSeamHint(gridOf([...chain, [3, 5, 0, 'stone']])), undefined);
  assert.equal(diagonalSeamHint(gridOf(chain.map(([x, y, z]) => [x, y, z, 'water']))), undefined);
  assert.equal(diagonalSeamHint(gridOf(chain.map(([x, y, z]) => [x * 2, y, z, 'stone']))), undefined);
  assert.equal(diagonalSeamHint(gridOf(chain.map(([x]) => [x, 1, x, 'stone']))), undefined);
});
test('微小多格组在边界可检测，超限不扫描', () => {
  const cells = Array.from({ length: 6 }, (_, i) => [XZ_MAX - i, Y_MAX - i, XZ_MIN, 'stone'] as const);
  const grid = gridOf([...cells, ...cells.map(([x, y, z]) => [x, y, z + 1, 'stone'] as const)]);
  assert.match(diagonalSeamHint(grid) ?? '', /连续 6 个/);
  assert.equal(diagonalSeamHint({ size: 500_001 } as unknown as Grid), undefined);
  assert.equal(diagonalSeamHint(gridOf([...cells, [XZ_MIN, 1, XZ_MAX, 'stone']])), undefined);
});

test('半砖缝只报同高连续三列以上，默认底半与显式底半等价，最长者优先', () => {
  const xRun = [...box(3, 2, 5, 5, 2, 5, 'oak_slab'), ...box(3, 3, 5, 5, 3, 5, 'stone_slab[type=top]')];
  const zRun = [
    ...box(-1, 9, -3, -1, 9, 0, 'stone_slab[type=bottom]'),
    ...box(-1, 10, -3, -1, 10, 0, 'stone_slab[type=top]'),
  ];
  assert.match(slabSeamHint(gridOf(xRun)) ?? '', /\[3,2,5\] 至 \[5,2,5\] 沿 x 连续 3 列/);
  const cells = [...xRun, ...zRun],
    grid = gridOf(cells);
  const before = [...grid.cells()];
  const hint = slabSeamHint(grid);
  assert.match(hint ?? '', /\[-1,9,-3\] 至 \[-1,9,0\] 沿 z 连续 4 列.*y=10/);
  assert.equal(slabSeamHint(gridOf(cells.reverse())), hint);
  assert.deepEqual([...grid.cells()], before);
});
test('双半砖、相对贴合、单层错向、断续及非半砖不提示', () => {
  const low = 'stone_slab[type=bottom]',
    high = 'stone_slab[type=top]',
    full = 'stone_slab[type=double]';
  for (const [a, b] of [
    [high, low],
    [high, high],
    [low, low],
    [low, full],
    [full, high],
    ['stone', high],
    [low, 'stone'],
  ] as const) {
    const grid = gridOf([...box(0, 1, 0, 4, 1, 0, a), ...box(0, 2, 0, 4, 2, 0, b)]);
    assert.equal(slabSeamHint(grid), undefined);
  }
  const broken = gridOf([...box(0, 1, 0, 4, 1, 0, low), ...box(0, 2, 0, 4, 2, 0, high), [2, 2, 0, 'air']]);
  assert.equal(slabSeamHint(broken), undefined);
});
test('半砖世界边缘和最高层不越界，超限不遍历', () => {
  const pair = gridOf([
    ...box(XZ_MIN, Y_MAX - 1, XZ_MAX - 2, XZ_MIN, Y_MAX - 1, XZ_MAX, 'oak_slab'),
    ...box(XZ_MIN, Y_MAX, XZ_MAX - 2, XZ_MIN, Y_MAX, XZ_MAX, 'oak_slab[type=top]'),
  ]);
  assert.match(slabSeamHint(pair) ?? '', /沿 z 连续 3 列/);
  assert.equal(slabSeamHint({ size: 500001 } as unknown as Grid), undefined);
});

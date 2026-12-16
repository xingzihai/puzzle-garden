import assert from 'node:assert/strict';
import { test } from 'node:test';

import { XZ_MAX, XZ_MIN, Y_MAX } from '@pg/core/coord';
import type { Grid } from '@pg/core/grid';

import { gridOf } from './fixtures.test.ts';
import { loadRegistry } from '@pg/blocks/load';
import { interactionHints, joineryHints } from './joinery.ts';

test('测量相邻模型间的竖向留空，提供各自状态、方位和坐标', () => {
  const [hint] = joineryHints(
    gridOf([
      [7, 2, 0, 'white_carpet'],
      [7, 3, 0, 'oak_fence'],
    ]),
  );
  assert.match(hint ?? '', /\[7,3,0\] oak_fence 下邻 \[7,2,0\] white_carpet，.+15\/16 格/);
  for (const [lower, upper, side, gap] of [
    ['oak_slab', 'oak_fence', '下', 8],
    ['chain', 'oak_slab[type=top]', '上', 8],
    ['oak_trapdoor', 'oak_log[axis=z]', '下', 13],
    ['quartz_pillar', 'oak_trapdoor[half=top]', '上', 13],
  ] as const) {
    const [result] = joineryHints(
      gridOf([
        [0, 2, 0, lower],
        [0, 3, 0, upper],
      ]),
    );
    assert.ok(result);
    assert.ok(result.includes(side + '邻'));
    assert.ok(result.includes(String(gap) + '/16 格'));
  }
});

test('接触、打开、局部形状、整格留空及地下不报', () => {
  for (const [lower, upper] of [
    ['oak_slab[type=top]', 'oak_fence'],
    ['oak_slab[type=double]', 'oak_log'],
    ['oak_trapdoor[open=true]', 'oak_fence'],
    ['oak_trapdoor[half=top]', 'chain'],
    ['oak_slab', 'chain[axis=x]'],
    ['oak_fence', 'oak_slab'],
    ['oak_fence', 'red_carpet'],
    ['oak_log', 'oak_stairs[half=top]'],
  ] as const) {
    assert.deepEqual(
      joineryHints(
        gridOf([
          [0, 1, 0, lower],
          [0, 2, 0, upper],
        ]),
      ),
      [],
    );
  }
  assert.deepEqual(
    joineryHints(
      gridOf([
        [0, -1, 0, 'oak_slab'],
        [0, 0, 0, 'oak_fence'],
        [0, 2, 0, 'oak_slab[type=top]'],
      ]),
    ),
    [],
  );
});

test('木栅栏之间、实心柱旁及栅栏门旁不能从方向默认值断言断开', () => {
  for (const middle of ['oak_fence', 'spruce_log', 'oak_fence_gate', 'stone']) {
    assert.deepEqual(
      joineryHints(
        gridOf([
          [-1, 5, 0, 'spruce_fence'],
          [0, 5, 0, middle],
          [1, 5, 0, 'spruce_fence'],
        ]),
      ),
      [],
    );
  }
  assert.deepEqual(
    joineryHints(
      gridOf([
        [0, 1, 0, 'spruce_fence'],
        [0, 1, 1, 'iron_bars'],
      ]),
    ),
    [],
  );
});

test('不兼容的横排接口只报一次，沿东西和南北给出不同看图方向', () => {
  for (const other of ['iron_bars', 'glass_pane', 'chain', 'end_rod', 'stone_brick_wall', 'nether_brick_fence']) {
    const [hint] = joineryHints(
      gridOf([
        [-1, 2, 0, 'oak_fence'],
        [0, 2, 0, 'spruce_fence'],
        [1, 2, 0, other],
      ]),
    );
    assert.match(hint ?? '', /同类 1 处.+东邻.+不会.+横臂.+south/);
  }
  const [hint] = joineryHints(
    gridOf([
      [0, 3, 2, 'oak_fence'],
      [0, 3, 1, 'iron_bars'],
      [0, 3, 0, 'iron_bars'],
    ]),
  );
  assert.match(hint ?? '', /北邻.+east/);
});

test('同类聚合，限制两条，交换写入顺序仍确定，世界边界只查询合法坐标', () => {
  const cells = [
    [XZ_MIN, Y_MAX, XZ_MAX, 'oak_fence'],
    [XZ_MIN, Y_MAX - 1, XZ_MAX, 'oak_slab'],
    [XZ_MAX, 1, XZ_MIN, 'oak_fence'],
    [XZ_MAX, 0, XZ_MIN, 'oak_slab'],
    [0, 9, 0, 'red_carpet'],
    [0, 10, 0, 'oak_log'],
    [0, 5, 0, 'oak_trapdoor'],
    [0, 6, 0, 'oak_fence'],
  ] as const;
  const hints = joineryHints(gridOf(cells));
  assert.deepEqual(hints, joineryHints(gridOf([...cells].reverse())));
  assert.equal(hints.length, 2);
  assert.match(hints[0] ?? '', /同类 2 处.+8\/16 格/);
  assert.match(hints[1] ?? '', /15\/16 格/);
  assert.deepEqual(joineryHints(gridOf([])), []);
  assert.deepEqual(joineryHints({ size: 500_001, cells: () => assert.fail('超限不遍历') } as unknown as Grid), []);
});

test('操作面提示只取六面都是整格模型的设施，排除开口、半格与普通墙心', () => {
  const registry = loadRegistry();
  for (const [center, cap, expected] of [
    ['barrel', 'stone', 1],
    ['barrel', 'oak_slab', 0],
    ['crafting_table', 'stone', 1],
    ['stone', 'stone', 0],
  ] as const) {
    const grid = gridOf([
      [0, 2, 0, center],
      [0, 3, 0, cap],
      [0, 1, 0, 'stone'],
      [1, 2, 0, 'stone'],
      [-1, 2, 0, 'stone'],
      [0, 2, -1, 'stone'],
      [0, 2, 1, 'stone'],
    ]);
    const hints = interactionHints(grid, registry);
    assert.equal(hints.length, expected);
    if (expected) assert.match(hints[0] ?? '', /\[0,2,0\].*六面.*站位/u);
  }
  assert.deepEqual(
    interactionHints(
      gridOf([
        [XZ_MAX, 2, 0, 'barrel'],
        [XZ_MAX, 3, 0, 'stone'],
        [XZ_MAX, 1, 0, 'stone'],
        [XZ_MAX - 1, 2, 0, 'stone'],
        [XZ_MAX, 2, -1, 'stone'],
        [XZ_MAX, 2, 1, 'stone'],
        [0, 3, 2, 'stone'],
      ]),
      registry,
    ),
    [],
  );
});

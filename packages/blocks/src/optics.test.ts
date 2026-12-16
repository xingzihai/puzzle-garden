import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { it } from 'node:test';

import { parseState } from '@pg/core/block-state';
import { Grid } from '@pg/core/grid';
import { XZ_MAX, XZ_MIN } from '@pg/core/coord';

import { loadRegistry } from './load.ts';
import { buildLightField, opticalState } from './optics.ts';

// 仅校准光学参数。所有几何均为最小测量夹具，不作为建筑生成记录。
const registry = loadRegistry();
type Point = readonly [number, number, number, string];
function fixture(...points: Point[]) {
  const grid = new Grid(registry.table);
  for (const [x, y, z, s] of points) grid.set(x, y, z, parseState(registry.table, s), 0, 0);
  return grid;
}
function sample(...points: Point[]) {
  return buildLightField(fixture(...points), registry);
}

it('Java 1.20.1 全部 24135 状态的发光量和入格遮光量与原版只读测量摘要一致', () => {
  // GameTestServer 内枚举 BLOCK_STATE_REGISTRY，查询 getLightEmission、getLightBlock。
  // 每行是无命名空间的完整状态（含默认值、属性名升序）、发光、遮光，以单空格分隔，LF 结尾。
  const lines: string[] = [];
  for (const [name, def] of registry.table.blocks) {
    let variants = [''];
    for (const key of [...def.props.keys()].sort()) {
      const values = def.props.get(key)?.values ?? [];
      variants = variants.flatMap((v) => values.map((value) => (v ? v + ',' : '') + key + '=' + value));
    }
    for (const suffix of variants) {
      const id = name + (suffix ? '[' + suffix + ']' : '');
      const { emission, loss } = opticalState(parseState(registry.table, id), registry);
      lines.push([id, emission, loss].join(' ') + '\n');
    }
  }
  assert.equal(lines.length, 24135);
  assert.equal(
    createHash('sha256').update(lines.sort().join('')).digest('hex'),
    'd6e0843f062745c2b825f62fcdac167dec62132f935b8054e1c3d8996c25129a',
  );
});

it('默认状态和实际发光按熄灭、数量、含水、充能和果实分别处理', () => {
  const samples: readonly (readonly [string, number])[] = [
    ['campfire', 15],
    ['campfire[lit=false]', 0],
    ['redstone_lamp', 0],
    ['redstone_lamp[lit=true]', 15],
    ['redstone_wall_torch[lit=false]', 0],
    ['yellow_candle[lit=true,candles=3]', 9],
    ['candle_cake[lit=true]', 3],
    ['respawn_anchor[charges=2]', 7],
    ['sea_pickle', 6],
    ['sea_pickle[pickles=4,waterlogged=false]', 0],
    ['light[level=5]', 5],
    ['cave_vines[berries=true]', 14],
    ['furnace[lit=true]', 13],
    ['glow_lichen', 0],
    ['glow_lichen[west=true]', 7],
    ['sea_lantern', 15],
    ['soul_lantern', 10],
  ];
  const field = sample(...samples.map(([id], i): Point => [i, 0, 0, id]));
  assert.equal(field.sources, samples.filter(([, level]) => level > 0).length);
  for (const [i, [s, e]] of samples.entries()) assert.equal(field.emission(i, 0, 0), e, s);
});

it('六向传播遵循曼哈顿距离。外缘 14 格可查询，负坐标和整格平移等价', () => {
  const field = sample([-8, 2, -2, 'glowstone']);
  assert.equal(field.status, 'ok');
  assert.equal(field.sources, 1);
  for (let dy = -15; dy <= 15; dy++)
    for (let dz = -15; dz <= 15; dz++)
      for (let dx = -15; dx <= 15; dx++) {
        assert.equal(
          field.block(-8 + dx, 2 + dy, -2 + dz),
          Math.max(0, 15 - Math.abs(dx) - Math.abs(dy) - Math.abs(dz)),
        );
      }
  assert.equal(field.emission(-7, 2, -2), 0);
  assert.equal(field.sky(-8, 2, -2), 0);
});

it('光源不叠加。允许更强光越过微光，结果独立于写入先后，采样不会回读之后的改稿', () => {
  const a: Point = [1, 1, 0, 'light[level=2]'],
    b: Point = [-1, 1, 0, 'light[level=15]'],
    c: Point = [5, 1, 0, 'light[level=13]'];
  const grid = fixture(a, b, c);
  const field = buildLightField(grid, registry);
  grid.set(-1, 1, 0, parseState(registry.table, 'air'), 0, 0);
  const reversed = sample(c, b, a);
  assert.equal(field.emission(1, 1, 0), 2);
  for (let x = -15; x <= 20; x++) {
    const v = Math.max(0, 15 - Math.abs(x + 1), 13 - Math.abs(x - 5));
    assert.equal(field.block(x, 1, 0), v);
    assert.equal(reversed.block(x, 1, 0), v);
  }
});

it('不透明材料迫使灯光绕行，玻璃通光，染色玻璃和遮光玻璃分别处理', () => {
  const through = (material: string) => sample([0, 1, 0, 'lantern'], [1, 1, 0, material]).block(2, 1, 0);
  assert.equal(through('stone'), 11);
  assert.equal(through('tinted_glass'), 11);
  assert.equal(through('glass'), 13);
  assert.equal(through('red_stained_glass'), 13);
  assert.equal(through('iron_bars'), 13);
  assert.equal(through('oak_slab[type=double]'), 11);
  const sealed = sample(
    [0, 0, 0, 'torch'],
    [1, 0, 0, 'stone'],
    [-1, 0, 0, 'stone'],
    [0, 1, 0, 'stone'],
    [0, -1, 0, 'stone'],
    [0, 0, 1, 'stone'],
    [0, 0, -1, 'stone'],
  );
  assert.equal(sealed.block(2, 0, 0), 0);
  assert.equal(sealed.sky(0, 0, 0), 0);
});

it('天光直射不衰减，水和叶片损失一级，实体下方只剩侧向天光', () => {
  for (const [cell, v] of [
    ['glass', 15],
    ['oak_leaves', 14],
    ['water', 14],
    ['conduit', 14],
    ['conduit[waterlogged=false]', 15],
    ['stone', 0],
  ] as const) {
    const field = sample([0, 1, 0, cell]);
    assert.equal(field.sky(0, 1, 0), v, cell);
    assert.equal(field.sky(0, 0, 0), v === 15 ? 15 : 14, cell);
  }
  const plate: Point[] = [];
  for (let z = -2; z <= 2; z++) for (let x = -2; x <= 2; x++) plate.push([x, 4, z, 'stone']);
  const field = sample(...plate);
  assert.equal(field.sky(0, 5, 0), 15);
  assert.equal(field.sky(0, -5, 0), 12);
  assert.equal(field.sky(2, 3, 0), 14);
});

it('半砖的整面、互补接面和楼梯朝向控制透光，薄门板不等于整墙', () => {
  const hi = 'stone_slab[type=top]',
    lo = 'stone_slab';
  assert.equal(sample([0, 2, 0, hi]).sky(0, 2, 0), 14);
  assert.equal(sample([0, 2, 0, lo]).sky(0, 2, 0), 15);
  assert.equal(sample([0, 2, 0, lo]).sky(0, 1, 0), 14);
  assert.equal(sample([0, 2, 0, 'oak_trapdoor']).sky(0, 1, 0), 15);
  const pair = (a: string, b: string) => sample([-1, 0, 0, 'glowstone'], [0, 0, 0, a], [1, 0, 0, b]).block(2, 0, 0);
  assert.equal(pair(hi, lo), 10);
  assert.equal(pair(lo, hi), 10);
  assert.equal(pair(hi, hi), 12);
  assert.equal(pair(lo, lo), 12);
  assert.equal(pair('oak_stairs[facing=east]', lo), 10);
  assert.equal(pair('oak_stairs[facing=north]', lo), 12);
  assert.equal(pair('oak_stairs[facing=north,shape=inner_right]', lo), 10);
  assert.equal(pair('oak_stairs[facing=east,shape=outer_left]', lo), 12);
});

it('空稿、稀疏超限和非法采样不越界也不伪造光源', () => {
  const empty = sample();
  assert.equal(empty.status, 'empty');
  assert.equal(empty.bounds, undefined);
  const wide = sample([XZ_MIN, 0, 0, 'lantern'], [XZ_MAX, 1, 1, 'stone']);
  assert.equal(wide.status, 'too-large');
  assert.equal(wide.sky(0, 0, 0), 15);
  assert.equal(wide.block(0, 0, 0), 0);
  const edge = sample([XZ_MAX, 0, XZ_MIN, 'sea_lantern']);
  assert.equal(edge.block(XZ_MAX + 14, 0, XZ_MIN), 1);
  for (const x of [NaN, Infinity, XZ_MAX + 0.5]) {
    assert.equal(edge.block(x, 0, XZ_MIN), 0);
    assert.equal(edge.sky(x, 0, XZ_MIN), 15);
  }
});

it('活塞头侧面只有四分之一格，与相对的薄片是否封严取决于两侧厚度之和', () => {
  const through = (a: string, b: string) => sample([-1, 0, 0, 'glowstone'], [0, 0, 0, a], [1, 0, 0, b]).block(2, 0, 0);
  const cap = 'piston_head[facing=up]',
    body = 'piston[extended=true,facing=down]';
  assert.equal(through(cap, 'stone_slab'), 12);
  assert.equal(through(cap, 'snow[layers=5]'), 12);
  assert.equal(through(cap, 'snow[layers=6]'), 10);
  assert.equal(through('farmland', cap), 10);
  assert.equal(through(body, 'snow[layers=1]'), 12);
  assert.equal(through(body, 'snow[layers=2]'), 10);
  assert.equal(through('piston_head[facing=down]', body), 10);
  assert.equal(through('piston_head[facing=east]', 'glass'), 10);
});

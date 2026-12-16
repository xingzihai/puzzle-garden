import assert from 'node:assert/strict';
import { it } from 'node:test';
import { parseState } from '@pg/core/block-state';
import { XZ_MIN, XZ_MAX, Y_MIN, Y_MAX } from '@pg/core/coord';
import { gridOf } from './fixtures.test.ts';
import { chestClear, measurePlacementRisks } from './placement.ts';
import { measureRetention, retentionHint } from './retention.ts';

it('反床两格做一次纠向，四向都以 foot 指向 head，正常床不报', () => {
  for (const [dx, dz, facing, opposite] of [
    [0, -1, 'north', 'south'],
    [0, 1, 'south', 'north'],
    [-1, 0, 'west', 'east'],
    [1, 0, 'east', 'west'],
  ] as const) {
    const foot = 'red_bed[facing=' + facing + ']';
    const head = 'red_bed[facing=' + facing + ',part=head]';
    const reversed = gridOf([
      [0, 1, 0, foot],
      [-dx, 1, -dz, head],
    ]);
    const r = measureRetention(reversed);
    assert.equal(r.count, 2);
    assert.equal(r.examples.length, 1);
    assert.ok(r.examples[0]?.endsWith('facing=' + opposite));
    const ok = measureRetention(
      gridOf([
        [dx, 1, dz, head],
        [0, 1, 0, foot],
      ]),
    );
    assert.equal(retentionHint(ok), '');
  }
});

it('同色同向要求独立核对，默认床朝北。反向邻格属于有效床时禁止借用', () => {
  const wrong = measureRetention(
    gridOf([
      [0, 2, 0, 'blue_bed'],
      [0, 2, -1, 'red_bed[part=head]'],
    ]),
  );
  assert.equal(wrong.count, 2);
  assert.match(retentionHint(wrong), /同色同向.*实为/u);
  const twist = measureRetention(
    gridOf([
      [0, 2, 0, 'red_bed'],
      [0, 2, -1, 'red_bed[part=head,facing=east]'],
    ]),
  );
  assert.equal(twist.count, 2);
  assert.match(retentionHint(twist), /实为 red_bed\[facing=east,part=head\]/u);
  const row = measureRetention(
    gridOf([
      [4, 1, 0, 'red_bed'],
      [4, 1, 1, 'red_bed[part=head]'],
      [4, 1, 2, 'red_bed'],
    ]),
  );
  assert.equal(row.count, 1);
  assert.match(retentionHint(row), /需同种 head.*\[4,1,-1\] 为空气/u);
  assert.doesNotMatch(retentionHint(row), /相反/u);
});

it('根据最终格和挖空来源定位错失的上半扇，不回显任意调用参数，不修改原稿', () => {
  const g = gridOf([[0, 0, 0, 'stone']]);
  const lower = g.defineCall('set', 85, {});
  const upper = g.defineCall('set', 86, {});
  const opening = g.defineCall('set', 9, { ignored: 'untrusted' });
  g.set(0, 1, 0, parseState(g.table, 'spruce_door'), 0, lower);
  g.set(0, 2, 0, parseState(g.table, 'spruce_door[half=upper]'), 0, upper);
  assert.equal(measureRetention(g).count, 0);
  g.set(0, 2, 0, parseState(g.table, 'air'), 0, opening);
  const message = retentionHint(measureRetention(g));
  assert.match(message, /第85行.*upper.*\[0,2,0\].*写为空气.*第9行.*写入层/u);
  assert.doesNotMatch(message, /untrusted/u);
  assert.equal(g.size, 2);
  assert.equal(g.carvedBy(0, 2, 0)?.id, opening);
  g.set(0, 2, 0, parseState(g.table, 'stone'), 0, upper);
  assert.match(retentionHint(measureRetention(g)), /实为 stone.*第86行/u);
});

it('门支承按原版顶面表检查，缺伴和缺支点在同一格不重复计数', () => {
  const g = gridOf([
    [0, 0, 0, 'oak_slab'],
    [0, 1, 0, 'oak_door'],
  ]);
  const bad = measureRetention(g);
  assert.equal(bad.count, 1);
  assert.match(retentionHint(bad), /upper.*稳固顶面.*oak_slab/u);
  g.set(0, 2, 0, parseState(g.table, 'oak_door[half=upper]'), 0, 0);
  assert.equal(measureRetention(g).count, 1);
  g.set(0, 0, 0, parseState(g.table, 'oak_slab[type=top]'), 0, 0);
  assert.deepEqual(measureRetention(g), { count: 0, examples: [] });
  assert.equal(chestClear(g, undefined), true);
  assert.equal(chestClear(g, parseState(g.table, 'stone')), false);
  assert.equal(chestClear(g, parseState(g.table, 'glass')), true);
});

it('新协议检查落地钟的直接支承，定位末态下半砖或挖空的写入行，旧协议不受影响', () => {
  const grid = gridOf([]);
  const slab = grid.defineCall('set', 12, {});
  const bell = grid.defineCall('set', 13, {});
  grid.set(2, 3, 4, parseState(grid.table, 'dark_oak_slab'), 0, slab);
  grid.set(2, 4, 4, parseState(grid.table, 'bell'), 0, bell);
  assert.deepEqual(measureRetention(grid), { count: 0, examples: [] });
  assert.deepEqual(measureRetention(grid, false), measureRetention(grid));
  const report = measureRetention(grid, true);
  assert.equal(report.count, 1);
  assert.match(retentionHint(report), /\[2,4,4\] bell.*第13行.*落地钟.*\[2,3,4\].*dark_oak_slab.*第12行/u);
  assert.doesNotMatch(retentionHint(report), /多格构件|门下半/u);
  const carve = grid.defineCall('set', 14, {});
  grid.set(2, 3, 4, parseState(grid.table, 'air'), 0, carve);
  assert.match(retentionHint(measureRetention(grid, true)), /落地钟.*写为空气.*第14行/u);
  assert.equal(grid.size, 1);
  assert.equal(grid.carvedBy(2, 3, 4)?.id, carve);
});

it('不误报吊钟、墙钟、存档外未知地面或上半砖，按实际附件与承托属性判定', () => {
  const grid = gridOf([
    [0, 1, 0, 'bell[attachment=ceiling]'],
    [1, 1, 0, 'bell[attachment=single_wall]'],
    [2, 1, 0, 'bell[attachment=double_wall]'],
    [3, Y_MIN, 0, 'bell'],
    [4, 1, 0, 'bell'],
    [4, 0, 0, 'stone_slab[type=top]'],
    [5, 1, 0, 'bell'],
    [5, 0, 0, 'oak_slab[type=double]'],
    [6, 1, 0, 'bell'],
    [6, 0, 0, 'stone'],
  ]);
  assert.deepEqual(measureRetention(grid, true), { count: 0, examples: [] });
  grid.set(4, 0, 0, parseState(grid.table, 'stone_slab[type=bottom,waterlogged=true]'), 0, 0);
  grid.set(4, 1, 0, parseState(grid.table, 'bell[attachment=floor,facing=east]'), 0, 0);
  const report = measureRetention(grid, true);
  assert.equal(report.count, 1);
  assert.match(retentionHint(report), /落地钟.*stone_slab/u);
});

it('门与双格植物不能异种配对或同半自配，普通半砖、楼梯、活板门不在范围内', () => {
  const g = gridOf([
    [0, 0, 0, 'stone'],
    [0, 1, 0, 'oak_door'],
    [0, 2, 0, 'spruce_door[half=upper]'],
    [1, 0, 0, 'grass_block'],
    [1, 1, 0, 'rose_bush'],
    [1, 2, 0, 'rose_bush'],
    [2, 1, 0, 'small_dripleaf'],
    [3, 1, 0, 'oak_slab'],
    [4, 1, 0, 'oak_stairs'],
    [5, 1, 0, 'oak_trapdoor'],
    [6, 1, 0, 'lilac'],
    [6, 2, 0, 'lilac[half=upper]'],
  ]);
  assert.equal(measureRetention(g).count, 5);
  assert.equal(measurePlacementRisks(g).find((r) => r.kind === 'pair')?.count, 4);
});

it('边界外的相邻坐标不能越界读取，错误样例有界且与写入顺序无关', () => {
  const cells = [
    [XZ_MIN, 2, 0, 'blue_bed[facing=west]'],
    [XZ_MAX, 2, 0, 'blue_bed[facing=east]'],
    [0, Y_MIN, 1, 'iron_door[half=upper]'],
    [0, Y_MAX, 2, 'oak_door'],
    [1, 1, XZ_MIN, 'red_bed'],
    [1, 2, XZ_MAX, 'red_bed[part=head]'],
  ] as const;
  const bad = measureRetention(gridOf(cells));
  assert.equal(bad.count, 6);
  assert.equal(bad.examples.length, 4);
  assert.match(retentionHint(bad), /超出坐标范围/u);
  assert.deepEqual(bad, measureRetention(gridOf([...cells].reverse())));
  assert.equal(measurePlacementRisks(gridOf(cells)).find((r) => r.kind === 'pair')?.count, 6);
});
it('单墙钟只在启用轴向核对且同轴两侧均为空时拦截，不假定存档外的支点', () => {
  const bell = 'bell[attachment=single_wall,facing=west]';
  const grid = gridOf([
    [0, 1, 0, bell],
    [0, 1, 1, 'stone'],
    [0, 2, 0, 'bell[attachment=single_wall,facing=north]'],
    [0, 2, -1, 'stone'],
    [XZ_MIN, 1, 0, bell],
  ]);
  assert.equal(measureRetention(grid, true).count, 0);
  const report = measureRetention(grid, true, true);
  assert.equal(report.count, 1);
  assert.match(retentionHint(report), /单墙钟.*\[-1,1,0\].*\[1,1,0\]/u);
});

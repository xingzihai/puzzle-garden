/** 覆盖反馈只报真实合成状态；样例、行号和调用编号不可交叉配对，存档与 hash 不变。 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadRegistry } from '@pg/blocks/load';
import { readArchive, writeArchive } from '@pg/core/archive';
import { hashGrid } from '@pg/core/hash';
import { createWorld, API_VERSION } from './index.ts';
import { Writer } from './writer.ts';
import type { Write } from './writer.ts';

const table = loadRegistry().table;

function cell(w: Writer, x: number, state: string, writeLayer: Write['writeLayer'], y = 1, z = 0): Write {
  return { x, y, z, state: w.material(state), writeLayer };
}

test('无覆盖与纯同层替换：零损失、不凭空生成状态变化样例', () => {
  const w = new Writer(table);
  assert.deepEqual(w.compose().overlapSummary, {
    sameLayer: 0,
    crossLayer: 0,
    lostDecor: 0,
    groups: [],
    groupsOmitted: 0,
  });
  w.commit('set', {}, [cell(w, 0, 'stone', 'structure')]);
  w.commit('set', {}, [cell(w, 0, 'glass', 'structure')]);
  const result = w.compose();
  assert.deepEqual(result.overlapSummary, {
    sameLayer: 1,
    crossLayer: 0,
    lostDecor: 0,
    groups: [],
    groupsOmitted: 0,
  });
  assert.equal(result.overlaps[0]?.sampleDetail, undefined);
});

test('先前开洞遮掉手写设施，按末态坐标去重并保留匹配的双方行号，不改装饰统计与原件', () => {
  let line = 90;
  const w = new Writer(table, () => line);
  w.commit(
    'box',
    {},
    [-1, 0, 1, 2].map((x) => cell(w, x, 'air', 'opening')),
  );
  line = 80;
  w.commit('set', {}, [cell(w, -1, 'air', 'opening')]);
  line = 10;
  w.commit('box', {}, [cell(w, 0, 'red_bed', 'structure'), cell(w, 1, 'barrel', 'structure')]);
  line = 11;
  w.commit('set', {}, [cell(w, -1, 'red_bed[part=head]', 'structure')]);
  line = 12;
  w.commit('set', {}, [cell(w, 1, 'flower_pot', 'decoration'), cell(w, 2, 'lantern', 'decoration')]);
  const { grid, overlapSummary } = w.compose();
  assert.equal(grid.size, 0);
  assert.equal(overlapSummary.lostDecor, 2);
  assert.equal(overlapSummary.groups.length, 1);
  assert.deepEqual(overlapSummary.maskedFixtures, {
    cells: 4,
    samples: [
      { block: 'red_bed', point: [-1, 1, 0], line: 11, carveLine: 80 },
      { block: 'barrel', point: [1, 1, 0], line: 10, carveLine: 90 },
      { block: 'lantern', point: [2, 1, 0], line: 12, carveLine: 90 },
    ],
  });
  assert.deepEqual(w.compose().overlapSummary, overlapSummary);
  assert.deepEqual(writeArchive(grid, API_VERSION), writeArchive(w.compose().grid, API_VERSION));
});

test('后开洞、实心洞口、生成器构件、普通材料、同层改写与非 opening 空气不产生失踪设施', () => {
  const w = new Writer(table);
  w.commit('set', {}, [cell(w, 0, 'chest', 'structure')]);
  w.commit('opening', {}, [
    cell(w, 0, 'air', 'opening'),
    cell(w, 1, 'glass', 'opening'),
    cell(w, 2, 'air', 'opening'),
    cell(w, 3, 'air', 'opening'),
    cell(w, 4, 'air', 'opening'),
    cell(w, 5, 'air', 'structure'),
  ]);
  w.commit('rail', {}, [cell(w, 2, 'lantern', 'decoration')]);
  w.commit('set', {}, [
    cell(w, 1, 'crafting_table', 'structure'),
    cell(w, 3, 'oak_trapdoor', 'structure'),
    cell(w, 4, 'barrel', 'structure'),
    cell(w, 5, 'bell', 'decoration'),
  ]);
  w.commit('set', {}, [cell(w, 4, 'glass', 'structure')]);
  assert.equal('maskedFixtures' in w.compose().overlapSummary, false);
});

test('opening 同层空气只记录第一次清除时双方的真实来源，恢复后删除，再清除时换成新来源', () => {
  let line = 87;
  function sequence(first: string, second: string) {
    const w = new Writer(table, () => line);
    line = 87;
    w.commit('box', {}, [cell(w, 2, first, 'opening'), cell(w, 3, second, 'opening')]);
    line = 20;
    w.commit('set', {}, [cell(w, 2, 'air', 'opening')]);
    line = 21;
    w.commit('box', {}, [cell(w, 2, 'air', 'opening'), cell(w, 3, 'air', 'opening')]);
    line = 22;
    w.commit('box', {}, [cell(w, 2, 'air', 'opening'), cell(w, 3, 'air', 'opening')]);
    return w;
  }
  const w = sequence('bell', 'barrel');
  const { grid, overlapSummary } = w.compose();
  assert.deepEqual(overlapSummary, {
    sameLayer: 4,
    crossLayer: 0,
    lostDecor: 0,
    groups: [],
    groupsOmitted: 0,
    clearedFixtures: {
      cells: 2,
      samples: [
        { block: 'barrel', point: [3, 1, 0], line: 87, carveLine: 21 },
        { block: 'bell', point: [2, 1, 0], line: 87, carveLine: 20 },
      ],
    },
  });
  assert.deepEqual(w.compose().overlapSummary, overlapSummary);
  assert.equal(grid.size, 0);
  assert.equal(w.get(2, 1, 0), 'air');
  // PGAR 保留最终挖空调用及其位置，使用写入顺序相同的普通材料作对照。
  const control = sequence('stone', 'stone').compose();
  assert.equal('clearedFixtures' in control.overlapSummary, false);
  assert.deepEqual(control.overlaps, w.compose().overlaps);
  const empty = control.grid;
  assert.equal(hashGrid(grid), hashGrid(empty));
  assert.deepEqual(writeArchive(grid, API_VERSION), writeArchive(empty, API_VERSION));
  line = 56;
  w.commit('set', {}, [cell(w, 2, 'stone', 'opening'), cell(w, 3, 'lantern', 'opening')]);
  assert.equal('clearedFixtures' in w.compose().overlapSummary, false);
  line = 91;
  w.commit('box', {}, [cell(w, 2, 'air', 'opening'), cell(w, 3, 'air', 'opening')]);
  line = 92;
  w.commit('set', {}, [cell(w, 3, 'loom', 'decoration')]);
  const summary = w.compose().overlapSummary;
  assert.deepEqual(summary.clearedFixtures, {
    cells: 1,
    samples: [{ block: 'lantern', point: [3, 1, 0], line: 56, carveLine: 91 }],
  });
  assert.deepEqual(summary.maskedFixtures, {
    cells: 1,
    samples: [{ block: 'loom', point: [3, 1, 0], line: 92, carveLine: 91 }],
  });
  assert.equal(summary.lostDecor, 1);
});

test('同层清空诊断排除其他层、构件生成物、同次写入和已被实体替换的手写设施', () => {
  const w = new Writer(table);
  w.commit('set', {}, [
    cell(w, 0, 'barrel', 'structure'),
    cell(w, 1, 'lantern', 'decoration'),
    cell(w, 2, 'furnace', 'opening'),
  ]);
  w.commit('rail', {}, [cell(w, 3, 'bell', 'opening')]);
  w.commit('box', {}, [cell(w, 2, 'stone', 'opening')]);
  w.commit('box', {}, [
    cell(w, 0, 'air', 'structure'),
    cell(w, 1, 'air', 'decoration'),
    cell(w, 2, 'air', 'opening'),
    cell(w, 3, 'air', 'opening'),
    cell(w, 4, 'loom', 'opening'),
    cell(w, 4, 'air', 'opening'),
  ]);
  assert.equal('clearedFixtures' in w.compose().overlapSummary, false);
});

test('设施样例按用途、原始 ID 选取，最多八种，插入顺序和方块属性不影响优先级', () => {
  const blocks = [
    'candle',
    'soul_lantern',
    'campfire',
    'cake',
    'bell',
    'jukebox',
    'potted_poppy',
    'crafting_table',
    'furnace',
    'oak_door',
    'white_bed',
    'white_bed[part=head]',
  ];
  function result(reverse: boolean) {
    const w = new Writer(table);
    w.commit(
      'set',
      {},
      blocks.map((_, i) => cell(w, i, 'air', 'opening')),
    );
    const writes = blocks.map((name, i) => cell(w, i, name, 'structure'));
    w.commit('box', {}, reverse ? writes.reverse() : writes);
    return w.compose().overlapSummary.maskedFixtures;
  }
  const report = result(false);
  assert.ok(report);
  assert.deepEqual(result(true), report);
  assert.equal(report.cells, blocks.length);
  const cleared = new Writer(table);
  cleared.commit('box', {}, blocks.map((name, i) => cell(cleared, i, name, 'opening')).reverse());
  cleared.commit(
    'set',
    {},
    blocks.map((_, i) => cell(cleared, i, 'air', 'opening')),
  );
  assert.deepEqual(cleared.compose().overlapSummary.clearedFixtures, report);
  assert.deepEqual(
    report.samples.map((s) => s.block),
    ['oak_door', 'white_bed', 'crafting_table', 'furnace', 'bell', 'cake', 'campfire', 'jukebox'],
  );
  assert.ok(report.samples.every((s) => s.line === 0 && s.carveLine === 0));
});

test('全盖败方不在存档调用表仍有真实来源；部分盖只统计损失，hash/字节不受报告影响', () => {
  let line = 10;
  const w = new Writer(table, () => line);
  w.commit('set', { material: '故意不可信的参数摘要' }, [cell(w, 0, 'smooth_sandstone_slab[type=top]', 'decoration')]);
  line = 20;
  w.commit('box', {}, [cell(w, 1, 'glass', 'decoration'), cell(w, 2, 'glass', 'decoration')]);
  line = 30;
  w.commit('set', {}, [cell(w, 0, 'nether_brick_slab', 'structure'), cell(w, 1, 'stone', 'structure')]);
  const result = w.compose();
  const summary = result.overlapSummary;
  assert.equal(summary.lostDecor, 2);
  assert.equal(summary.crossLayer, 2);
  assert.equal(result.grid.get(2, 1, 0)?.state.canonical, 'glass');
  const first = summary.groups[0];
  assert.deepEqual(first, {
    winner: 3,
    loser: 1,
    cells: 1,
    sample: [0, 1, 0],
    sampleDetail: {
      expectedState: 'smooth_sandstone_slab[type=top]',
      actualState: 'nether_brick_slab',
      winnerSource: { api: 'set', line: 30, writeLayer: 'structure' },
      loserSource: { api: 'set', line: 10, writeLayer: 'decoration' },
    },
  });
  const bytes = writeArchive(result.grid, API_VERSION);
  const restored = readArchive(table, bytes).grid;
  assert.equal(
    restored.calls().some((c) => c.id === 1),
    false,
  );
  assert.equal(
    restored.calls().some((c) => c.id === 2),
    true,
  );
  assert.equal(hashGrid(result.grid), hashGrid(restored));
  assert.deepEqual(writeArchive(w.compose().grid, API_VERSION), bytes);
  assert.deepEqual(w.compose().overlapSummary, summary);
});

test('同状态覆盖仍计 lostDecor；air 与 opening 玻璃分别保留实际状态，不按 api 猜挖掉', () => {
  for (const actual of ['stone', 'air', 'glass']) {
    const w = new Writer(table);
    w.commit('set', {}, [cell(w, 0, 'stone', 'decoration')]);
    w.commit('opening', {}, [cell(w, 0, actual, 'opening')]);
    const result = w.compose();
    const sample = result.overlapSummary.groups[0];
    assert.equal(result.overlapSummary.lostDecor, 1);
    assert.equal(sample?.sampleDetail.expectedState, 'stone');
    assert.equal(sample.sampleDetail.actualState, actual);
    assert.equal(sample.sampleDetail.winnerSource.writeLayer, 'opening');
    assert.equal(result.grid.get(0, 1, 0)?.state.canonical ?? 'air', actual);
  }
});

test('同调用多状态样例按 y,z,x 选整项；重复合成确定，非手写装饰与装饰空气不附 detail', () => {
  const w = new Writer(table, () => 42);
  w.commit('set', {}, [
    cell(w, -9, 'stone', 'decoration', 3),
    cell(w, -9, 'glass', 'decoration', 2, 3),
    cell(w, 1, 'smooth_sandstone', 'decoration', 2, 1),
    cell(w, 0, 'smooth_sandstone_slab', 'decoration', 2, 1),
  ]);
  w.commit('set', {}, [
    cell(w, -9, 'stone', 'structure', 3),
    cell(w, -9, 'stone', 'structure', 2, 3),
    cell(w, 1, 'stone', 'structure', 2, 1),
    cell(w, 0, 'nether_bricks', 'structure', 2, 1),
  ]);
  const result = w.compose();
  assert.deepEqual(result.overlaps[0]?.sample, [0, 2, 1]);
  assert.equal(result.overlaps[0].sampleDetail?.expectedState, 'smooth_sandstone_slab');
  assert.equal(result.overlaps[0].sampleDetail.actualState, 'nether_bricks');
  assert.deepEqual(result.overlaps[0].sampleDetail, result.overlapSummary.groups[0]?.sampleDetail);
  const other = new Writer(table);
  other.commit('rail', {}, [cell(other, 0, 'glass', 'decoration')]);
  other.commit('set', {}, [cell(other, 1, 'air', 'decoration')]);
  other.commit('set', {}, [cell(other, 0, 'stone', 'structure'), cell(other, 1, 'stone', 'structure')]);
  assert.equal(other.compose().overlapSummary.lostDecor, 0);
  assert.ok(other.compose().overlaps.every((o) => o.sampleDetail === undefined));
});

test('按双方源码 api/line/层聚合，最小坐标代表调用及其行号一起选择', () => {
  let line = 10;
  const w = new Writer(table, () => line);
  for (const x of [5, -2, 3]) w.commit('set', {}, [cell(w, x, x === -2 ? 'glass' : 'stone', 'decoration')]);
  line = 20;
  for (const x of [5, -2, 3]) w.commit('set', {}, [cell(w, x, 'nether_bricks', 'structure')]);
  const summary = w.compose().overlapSummary;
  assert.equal(summary.groups.length, 1);
  assert.deepEqual(summary.groups[0], {
    winner: 5,
    loser: 2,
    cells: 3,
    sample: [-2, 1, 0],
    sampleDetail: {
      expectedState: 'glass',
      actualState: 'nether_bricks',
      winnerSource: { api: 'set', line: 20, writeLayer: 'structure' },
      loserSource: { api: 'set', line: 10, writeLayer: 'decoration' },
    },
  });
  // 不同 loser 行必须分组，不能给最小样例配最大败方的行号。
  line = 11;
  w.commit('set', {}, [cell(w, -3, 'glass', 'decoration')]);
  line = 20;
  w.commit('set', {}, [cell(w, -3, 'stone', 'structure')]);
  assert.equal(w.compose().overlapSummary.groups.length, 2);
  assert.equal(w.compose().overlapSummary.groups[1]?.sampleDetail.loserSource.line, 11);
});

test('任一方未知行退回调用编号；源码 api 与写入层也各自区分，组排序与省略数准确', () => {
  for (const unknown of ['winner', 'loser', 'both']) {
    let line = unknown === 'winner' ? 10 : 0;
    const w = new Writer(table, () => line);
    for (let x = 0; x < 5; x++) w.commit('set', {}, [cell(w, x, 'glass', 'decoration')]);
    line = unknown === 'loser' ? 20 : 0;
    for (let x = 0; x < 5; x++) w.commit('set', {}, [cell(w, x, 'stone', 'structure')]);
    const summary = w.compose().overlapSummary;
    assert.equal(summary.groups.length, 3);
    assert.equal(summary.groupsOmitted, 2);
    assert.equal(summary.lostDecor, 5);
    assert.deepEqual(
      summary.groups.map((g) => g.winner),
      [6, 7, 8],
    );
  }
  const w = new Writer(table, () => 1);
  for (let x = 0; x < 5; x++) {
    const writes = Array.from({ length: x + 1 }, (_, z) => cell(w, x, 'glass', 'decoration', 1, z));
    w.commit(x === 0 ? 'box' : 'set', {}, writes);
    w.commit(
      x === 1 ? 'roof' : 'set',
      {},
      writes.map((c) => ({
        ...c,
        state: w.material('stone'),
        writeLayer: x === 2 ? 'opening' : 'structure',
      })),
    );
  }
  const summary = w.compose().overlapSummary;
  assert.equal(summary.lostDecor, 15);
  assert.equal(summary.groupsOmitted, 1);
  assert.deepEqual(
    summary.groups.map((g) => g.cells),
    [9, 3, 2],
  );
});

test('镜像样例保留翻转后的真实方块状态，不拿原参数恢复状态', () => {
  let line = 7;
  const host = createWorld(table, { callSite: () => line });
  host.world.mirror({ axis: 'x', at: 0 }, () => {
    host.world.set(2, 1, 0, 'oak_stairs[facing=east]', 'decoration');
    line = 8;
    host.world.set(2, 1, 0, 'stone', 'structure');
  });
  const result = host.compose();
  const group = result.overlapSummary.groups[0];
  assert.deepEqual(group?.sample, [-2, 1, 0]);
  assert.equal(group.sampleDetail.expectedState, 'oak_stairs[facing=west]');
  assert.equal(group.sampleDetail.actualState, 'stone');
  assert.equal(group.sampleDetail.loserSource.line, 7);
  assert.equal(group.sampleDetail.winnerSource.line, 8);
});

test('同一胜败调用对写入不同层：原条目保持聚合，summary 仍按真实层分开并各取对应状态', () => {
  const w = new Writer(table, () => 8);
  w.commit('box', {}, [cell(w, 0, 'stone', 'decoration'), cell(w, 1, 'stone', 'decoration')]);
  w.commit('opening', {}, [cell(w, 0, 'glass', 'opening'), cell(w, 1, 'air', 'structure')]);
  const result = w.compose();
  assert.equal(result.overlaps.length, 1);
  assert.equal(result.overlaps[0]?.lostDecor, 2);
  assert.equal(result.overlapSummary.lostDecor, 2);
  assert.equal(result.overlapSummary.groups.length, 2);
  assert.deepEqual(
    result.overlapSummary.groups.map((g) => [
      g.cells,
      g.sample,
      g.sampleDetail.actualState,
      g.sampleDetail.winnerSource.writeLayer,
    ]),
    [
      [1, [0, 1, 0], 'glass', 'opening'],
      [1, [1, 1, 0], 'air', 'structure'],
    ],
  );
});

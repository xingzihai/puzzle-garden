/** Artificial channel receipts only, not a server observation or generated building. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareLightSamples } from './light-compare.ts';

test('误差统计按通道、站点种类保留重复采样和亮暗方向', () => {
  const observation = {
    kind: 'feet1' as const,
    index: 5,
    tick: 340,
    at: [-1, 4, 2] as [number, number, number],
    block: 0,
    sky: 12,
    emission: 0,
    state: 'minecraft:air',
  };
  const field = { block: (x: number) => (x < 0 ? 1 : 0), sky: () => 12, emission: () => 0 };
  const report = compareLightSamples(field, [
    observation,
    { ...observation, index: 6, tick: 345 },
    { ...observation, index: 7, tick: 350, at: [0, 4, 2], block: 9, sky: 15, emission: 3, kind: 'eyes1' },
    { ...observation, index: 8, tick: 355, block: 1, kind: 'eyes1' },
  ]);
  assert.deepEqual(report.summary.block, {
    exact: 1,
    withinOne: 3,
    abs: 11,
    max: 9,
    darker: 1,
    brighter: 2,
    accuracy: 0.25,
    mae: 2.75,
  });
  assert.equal(report.summary.n, 4);
  assert.equal(report.summary.falseLit, 2);
  assert.equal(report.summary.lit, 2);
  assert.equal(report.summary.litMatched, 1);
  assert.equal(report.summary.missedLit, 1);
  assert.equal(report.byKind['feet1']?.sky.exact, 2);
  assert.equal(report.byKind['eyes1']?.emission.max, 3);
  assert.equal(report.differences.length, 3);
  assert.deepEqual(report.differences[2]?.predicted, { block: 0, sky: 12, emission: 0 });
  assert.deepEqual(
    report.differences.map((d) => d.tick),
    [340, 345, 350],
  );
});

test('没有脚眼观测时正确率和平均误差留空', () => {
  const { summary } = compareLightSamples({ block: () => 0, sky: () => 0, emission: () => 0 }, []);
  assert.equal(summary.block.accuracy, null);
  assert.equal(summary.sky.mae, null);
});

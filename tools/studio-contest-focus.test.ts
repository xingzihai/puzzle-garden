import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadRegistry } from '@pg/blocks/load';
import { writeArchive } from '@pg/core/archive';
import { parseState } from '@pg/core/block-state';
import { XZ_MIN, Y_MAX } from '@pg/core/coord';
import { createGrid, type Grid } from '@pg/core/grid';
import { focusPair, planFocus } from './studio-contest-focus.ts';

// 稀疏格夹具只测试坐标选择，不产生建筑或付费请求。
const { table } = loadRegistry();
type Sample = [number, number, number, string?];
function grid(...samples: Sample[]): Grid {
  const g = createGrid(table);
  for (const [x, y, z, state] of samples) g.set(x, y, z, parseState(table, state ?? 'stone'), 0, 0);
  return g;
}

test('跨零界的集中增删和状态变化优先于远端零星变化，不改动原档', () => {
  const a = grid([-1, 1, -1], [0, 1, -1, 'oak_stairs[facing=east]'], [70, 2, 10]);
  const b = grid([0, 1, -1, 'oak_stairs[facing=west]'], [1, 2, -1]);
  const before = writeArchive(a, 1),
    after = writeArchive(b, 1);
  const plan = planFocus(a, b);
  assert.equal(plan?.changedCells, 4);
  assert.deepEqual(plan.cluster, { count: 3, min: [-1, 1, -1], max: [1, 2, -1] });
  assert.equal(plan.shots[0]?.visible, 3);
  assert.deepEqual(writeArchive(a, 1), before);
  assert.deepEqual(writeArchive(b, 1), after);
});

test('优先无遮挡方向。四周与顶部都被遮住时剖开近侧，半开盒保留目标格', () => {
  const cover: Sample[] = [
    [0, 1, 1],
    [0, 1, -1],
    [1, 1, 0],
    [-1, 1, 0],
  ];
  const shot = () => planFocus(grid(...cover, [0, 1, 0]), grid(...cover, [0, 1, 0, 'glass']))?.shots[0];
  assert.equal(shot()?.view, 'top');
  cover.push([0, 2, 0]);
  const cut = shot();
  assert.ok(cut);
  assert.equal(cut.front, 0);
  assert.equal(cut.visible, 1);
  for (const [axis, n] of ([0, 1, 0] as const).entries()) {
    assert.ok((cut.focus.min[axis] ?? Infinity) <= n && n < (cut.focus.max[axis] ?? -Infinity));
  }
});

test('裁剪不越过世界边界，不为地下变化、相同稿、坏档或占用目录启动渲染', async (t) => {
  const a = grid([XZ_MIN, Y_MAX, 0]);
  const b = grid([XZ_MIN, Y_MAX, 0, 'glass']);
  const shot = planFocus(a, b)?.shots[0];
  assert.equal(shot?.focus.min[0], XZ_MIN);
  assert.equal(shot.focus.max[1], Y_MAX + 1);
  assert.equal(planFocus(grid([1, -1, 0]), grid([2, -1, 0])), null);
  const dir = mkdtempSync(join(tmpdir(), 'pg-focus-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const bytes = writeArchive(a, 1);
  assert.equal(await focusPair(bytes, bytes, dir), null);
  assert.equal(await focusPair(bytes, new Uint8Array(), dir), null);
  assert.deepEqual(readdirSync(dir), []);
  writeFileSync(join(dir, 'existing'), 'original');
  assert.equal(await focusPair(bytes, writeArchive(b, 1), dir), null);
  assert.deepEqual(readdirSync(dir), ['existing']);
});

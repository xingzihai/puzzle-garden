import assert from 'node:assert/strict';
import { test } from 'node:test';

import { loadRegistry } from '@pg/blocks/load';
import { parseState } from '@pg/core/block-state';
import { createGrid } from '@pg/core/grid';

import { viewFrame } from './camera.ts';
import type { InteriorPose } from './camera.ts';
import { inferInterior } from './interior.ts';
import { countFaces } from './mesh.ts';
import { buildScene } from './scene-buffer.ts';

const registry = loadRegistry();
type Point = readonly [number, number, number];
// 只放探针会碰到的格，分别验证地面、头顶、围护和视线。最低格远低于站位。
const floor: Point[] = [0, 1, 2].flatMap((x) => [-1, 0, 1].map((z): Point => [x, 0, z]));
const cover: Point[] = [
  [0, 4, 0],
  [2, 4, 0],
  [1, 4, -1],
  [1, 4, 1],
];
const posts: Point[] = [
  [3, 1, 0],
  [3, 2, 0],
  [0, 1, -2],
  [0, 2, -2],
  [0, 1, 2],
  [0, 2, 2],
];
const spans: Point[] = [
  [1, 2, -2],
  [1, 2, 2],
];
const samples = [...floor, ...cover, ...posts, ...spans];

function check(points: Point[], height = 47): InteriorPose | undefined {
  const grid = createGrid(registry.table);
  const stone = parseState(registry.table, 'stone');
  grid.set(-25, 1, 1, stone, 0, 0);
  for (const [x, y, z] of points) grid.set(x - 11, y + height, z + 8, stone, 0, 0);
  const built = buildScene(grid, registry, 64);
  assert.equal(built.kind, 'ok');
  assert.equal(built.room, undefined);
  let pose: InteriorPose | undefined;
  const faces = countFaces(built.buffer, undefined, (scene, at) => {
    pose = inferInterior(scene, at);
  });
  assert.equal(faces, countFaces(built.buffer));
  return pose;
}

test('无 walls 时按实测楼板站立，负坐标、高空和反向写入保持机位', () => {
  const pose = check(samples);
  assert.deepEqual(pose, { floor: [-11, 47, 8], facing: [1, 0] });
  assert.deepEqual(check(samples.toReversed()), pose);
  const site = { min: [-25, 1, 1], max: [-8, 51, 10] } as const;
  const frame = viewFrame('interior', site, 1024, 768, undefined, undefined, pose);
  assert.deepEqual(frame.camera.position, [-10.5, 49.6, 8.5]);
  assert.deepEqual(frame.camera.target, [-8.5, 49.6, 8.5]);
  assert.equal(frame.camera.fov, 72);
  for (const view of ['iso-se', 'cutaway'] as const) {
    assert.deepEqual(viewFrame(view, site, 1024, 768, undefined, undefined, pose), viewFrame(view, site, 1024, 768));
  }
  const room = { min: [-12, 1, 4], max: [-6, 5, 10] } as const;
  const original = viewFrame('interior', site, 1024, 768, room);
  assert.deepEqual(viewFrame('interior', site, 1024, 768, room, undefined, pose), original);
});

test('缺顶、独立柱、空地或脚下断裂都不能作为室内证据，y=0 剔面约定不提供虚拟地板', () => {
  assert.deepEqual(check(samples, 0)?.floor, [-11, 0, 8]);
  for (const missing of [floor, cover, posts, spans]) {
    assert.equal(
      check(
        samples.filter((p) => !missing.includes(p)),
        0,
      ),
      undefined,
    );
  }
  assert.equal(
    check(
      samples.filter(([x, y, z]) => x !== 1 || y !== 0 || z !== 0),
      0,
    ),
    undefined,
  );
});

test('净空不足或视线被挡时放弃，不能越过实物看向远墙', () => {
  for (const point of [
    [0, 1, 0],
    [0, 2, 0],
    [1, 2, 0],
    [2, 1, 0],
  ] as const) {
    assert.equal(check([...samples, point]), undefined);
  }
});

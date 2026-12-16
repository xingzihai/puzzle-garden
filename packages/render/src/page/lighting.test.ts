import assert from 'node:assert/strict';
import { test } from 'node:test';

import { loadRegistry } from '@pg/blocks/load';
import { parseState } from '@pg/core/block-state';
import { createGrid } from '@pg/core/grid';
import * as THREE from 'three';

import { GROUND_PAD, LIGHT_STRIDE, parseScene } from '../mesh.ts';
import { buildScene, packSceneLights } from '../scene-buffer.ts';
import { sceneLighting } from './lighting.ts';
import { buildSceneFromBuffer } from './scene.ts';

test('地面包含负坐标外扩区域，关灯前后保持环境、相机和网格，显式曝光不再重复叠加点光源', () => {
  const reg = loadRegistry();
  const grid = createGrid(reg.table);
  grid.set(-4, 2, -3, parseState(reg.table, 'lantern'), 0, 0);
  const raw = buildScene(grid, reg, 100);
  assert.equal(raw.kind, 'ok');
  const lights = packSceneLights(raw.buffer, {
    sky: () => 15,
    block: (x, y, z) => (x === -5 && z === -3 && y === 1 ? 13 : 0),
    emission: () => 15,
  });
  assert.ok(lights);
  assert.equal(lights[LIGHT_STRIDE + GROUND_PAD * (2 * GROUND_PAD + 1) + GROUND_PAD - 1], 0xfd);
  const parsed = parseScene(raw.buffer);
  const scene = new THREE.Scene();
  const sun = new THREE.DirectionalLight();
  assert.throws(() => sceneLighting(scene, sun, parsed, lights.slice(1)), /地面光场/u);
  const built = buildSceneFromBuffer(raw.buffer, undefined, lights);
  assert.ok(built.illuminate);
  assert.equal(
    built.scene.children.some((c) => c instanceof THREE.PointLight),
    false,
  );
  built.illuminate('night');
  const bg = built.scene.background;
  const moon = built.scene.children.find((c) => c instanceof THREE.DirectionalLight);
  assert.ok(moon);
  const location = moon.position.clone();
  built.illuminate('dusk');
  assert.ok(!moon.position.equals(location));
  built.illuminate('blackout');
  assert.deepEqual(bg, built.scene.background);
  assert.ok(moon.position.equals(location));
});

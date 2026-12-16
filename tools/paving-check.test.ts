import assert from 'node:assert/strict';
import { test } from 'node:test';

import { loadRegistry } from '@pg/blocks/load';
import { parseState } from '@pg/core/block-state';
import { createGrid } from '@pg/core/grid';
import { compileBuildSpec } from '@pg/interaction/brief';
import { exampleScheme } from '@pg/interaction/example';

import { inspectPaving } from './paving-check.ts';

const registry = loadRegistry();
const confirmedScheme = exampleScheme();
const spec = compileBuildSpec(confirmedScheme);

function paved() {
  const grid = createGrid(registry.table);
  const stone = parseState(grid.table, 'stone_bricks');
  for (let x = 4; x < 16; x++) {
    for (let z = 4; z < 18; z++) grid.set(x, 0, z, stone, 0, 0);
  }
  return grid;
}

test('室内楼板完整，仅平台铺装被两次草皮填充覆盖时，定位最终生效的施工行', () => {
  const grid = paved();
  const grass = parseState(grid.table, 'grass_block');
  const first = grid.defineCall('box', 162, []);
  const second = grid.defineCall('box', 165, []);
  for (let x = 4; x < 16; x++) {
    for (let z = 14; z < 17; z++) grid.set(x, 0, z, grass, 0, first);
  }
  grid.set(4, 0, 14, grass, 0, second);
  grid.set(4, 0, 15, parseState(grid.table, 'polished_andesite'), 0, 0);
  grid.set(4, 0, 16, parseState(grid.table, 'cobblestone'), 0, 0);
  for (const scheme of [confirmedScheme, null]) {
    const { warnings, blocked } = inspectPaving({ spec, confirmedScheme: scheme }, grid, registry);
    assert.equal(blocked, true);
    assert.equal(warnings.length, 1);
    const message = warnings.join('');
    assert.match(message, /铺装阻断.*平台.*stone_bricks 实测 12\/48 格，grass_block 34 格/);
    assert.match(message, /\[4,0,14\].*第 165 行/);
    assert.match(message, /\[5,0,14\].*第 162 行/);
  }
});

test('室内混搭、少量缺损只提示，半数缺铺即阻断，边界外花园没有铺装要求', () => {
  const grid = paved();
  const check = () => inspectPaving({ spec, confirmedScheme }, grid, registry);
  assert.deepEqual(check(), { warnings: [], blocked: false });
  for (let x = 4; x < 16; x++) {
    for (let z = 4; z < 14; z++) grid.set(x, 0, z, parseState(grid.table, 'polished_andesite'), 0, 0);
  }
  assert.equal(check().blocked, false);
  assert.match(check().warnings.join(''), /铺装复核.*首层地面.*polished_andesite 120 格/);
  const air = parseState(grid.table, 'air');
  for (let i = 0; i < 59; i++) grid.set(4 + Math.floor(i / 10), 0, 4 + (i % 10), air, 0, 0);
  assert.equal(check().blocked, false);
  grid.set(9, 0, 13, air, 0, 0);
  assert.equal(check().blocked, true);
  assert.match(check().warnings.join(''), /铺装阻断.*空缺 60 格/);
});

test('已确认平台可以仅由场地区域给出，空间范围或材料表不一致时不推断铺装', () => {
  const grid = paved();
  for (let x = 4; x < 16; x++) {
    for (let z = 14; z < 18; z++) grid.set(x, 0, z, parseState(grid.table, 'grass_block'), 0, 0);
  }
  const bare = { ...spec, elements: spec.elements.filter((e) => e.kind !== 'landscape') };
  assert.equal(inspectPaving({ spec: bare, confirmedScheme }, grid, registry).blocked, true);
  assert.equal(inspectPaving({ spec: bare }, grid, registry).blocked, false);
  assert.equal(inspectPaving({ spec: { ...bare, spaces: [] }, confirmedScheme }, grid, registry).blocked, false);
  const materials = confirmedScheme.materials.map((m) => ({ ...m, block: 'oak_planks' }));
  assert.equal(
    inspectPaving({ spec: bare, confirmedScheme: { ...confirmedScheme, materials } }, grid, registry).blocked,
    false,
  );
});

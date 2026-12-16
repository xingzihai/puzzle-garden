import assert from 'node:assert/strict';
import { test } from 'node:test';

import { exampleRequirements, exampleScheme } from './example.ts';
import { boundsOverlap, boundsWithin } from './primitives.ts';
import type { Bounds } from './primitives.ts';
import { RequirementGraph } from './requirements.ts';
import { DesignScheme } from './scheme.ts';

test('样例需求图与方案通过 schema，revision 可调', () => {
  const requirements = exampleRequirements(2);
  const scheme = exampleScheme(3);
  assert.equal(requirements.revision, 2);
  assert.equal(scheme.meta.revision, 3);
  assert.equal(scheme.meta.sourceRequirements.graphId, requirements.id);
  assert.equal(RequirementGraph.safeParse(requirements).success, true);
  assert.equal(DesignScheme.safeParse(scheme).success, true);
  assert.equal(Object.isFrozen(scheme.elements), true);
});

test('样例覆盖 must 需求、柜台与南向看景', () => {
  const requirements = exampleRequirements();
  const scheme = exampleScheme();
  assert.equal(requirements.requirements.filter((requirement) => requirement.priority === 'must').length, 2);
  assert.ok(scheme.spaces.some((space) => space.id === 'sp-counter'));
  assert.ok(scheme.openings.some((opening) => opening.side === 'south'));
  assert.ok(scheme.circulation.some((route) => route.kind === 'entry'));
});

test('茶亭的楼板、门槛、实体家具、灯与构件表使用同一标高和占地', () => {
  const scheme = exampleScheme();
  const level = scheme.levels[0]!;
  const floor = scheme.elements.find((item) => item.kind === 'slab')!;
  const door = scheme.openings.find((item) => item.kind === 'door')!;
  const walls = scheme.elements.filter((item) => item.kind === 'wall');
  const items = scheme.interiors.flatMap((item) => item.furnitureSpecs);
  assert.equal(floor.bounds.max[1], level.elevation);
  assert.equal(door.bounds.min[1], level.elevation);
  assert.equal(scheme.site.outdoorZones.find((item) => item.kind === 'terrace')?.bounds.max[1], level.elevation);
  for (const interior of scheme.interiors) {
    const room = scheme.spaces.find((item) => item.id === interior.spaceId)!;
    for (const item of interior.furnitureSpecs) {
      assert.ok(boundsWithin(item.bounds, room.bounds), item.id);
      assert.ok(!walls.some((wall) => boundsOverlap(item.bounds, wall.bounds)), item.id);
      assert.ok(!items.some((other) => other !== item && boundsOverlap(item.bounds, other.bounds)), item.id);
      const block = scheme.materials.find((material) => material.id === item.materialId)?.block;
      if (item.kind === 'light') {
        assert.equal(block, 'lantern[hanging=true]');
        assert.equal(item.bounds.max[1], scheme.roof.eaveHeight - 1);
        assert.ok([9, 13].includes(item.bounds.min[0]));
        assert.ok(item.bounds.min[2] >= 5 && item.bounds.max[2] <= 13);
        assert.match(item.notes ?? '', /y4/);
        assert.ok(item.bounds.min[1] - level.elevation >= 2);
      } else {
        assert.equal(item.bounds.min[1], floor.bounds.max[1], item.id);
        if (item.kind === 'shelf') assert.equal(block, 'bookshelf');
        if (item.kind === 'table' || item.kind === 'counter') assert.equal(block, 'dark_oak_planks');
      }
    }
  }
  for (const element of scheme.elements.filter((item) => item.kind === 'furniture')) {
    const counterpart = items.find((item) => boundsWithin(item.bounds, element.bounds));
    assert.deepEqual(element.bounds, counterpart?.bounds, element.id);
    assert.equal(element.material, counterpart?.materialId);
  }
});

test('茶亭两排长凳各五席，留出腿部空间、门内和柜后通道以及南窗视线', () => {
  const scheme = exampleScheme();
  const items = scheme.interiors.flatMap((item) => item.furnitureSpecs);
  const table = items.find((item) => item.kind === 'table')!;
  const benches = items.filter((item) => item.kind === 'bench').sort((a, b) => a.bounds.min[2] - b.bounds.min[2]);
  assert.equal(benches.length, 2);
  assert.deepEqual(
    benches.map((item) => item.orientation),
    ['south', 'north'],
  );
  for (const bench of benches) {
    assert.equal(Math.floor(((bench.bounds.max[0] - bench.bounds.min[0]) * 10) / 8), 5);
    assert.equal(bench.bounds.min[0], table.bounds.min[0]);
    assert.equal(bench.bounds.max[0], table.bounds.max[0]);
    assert.notEqual(bench.materialId, table.materialId);
  }
  assert.equal(table.bounds.min[2] - benches[0]!.bounds.max[2], 1);
  assert.equal(benches[1]!.bounds.min[2] - table.bounds.max[2], 1);
  const entry = scheme.spaces.find((space) => space.kind === 'circulation')!;
  const door = scheme.openings.find((opening) => opening.kind === 'door')!;
  assert.equal(entry.bounds.min[2], door.bounds.max[2]);
  const clear: Bounds[] = [
    { min: [9, 1, 5], max: [11, 3, 7] }, // 北门内
    { min: [10, 1, 6], max: [13, 3, 13] }, // 长桌东端到看景窗
    { min: [14, 1, 6], max: [15, 3, 9] }, // 柜后及南端入口
    { min: [6, 2, 7], max: [10, 3, 13] }, // 北排五席朝南的眼高
  ];
  for (const zone of clear) assert.ok(items.every((item) => !boundsOverlap(zone, item.bounds)));
});

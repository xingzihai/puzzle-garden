import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { measureRoute } from '@pg/analysis/reach';
import { loadRegistry } from '@pg/blocks/load';
import { writeArchive } from '@pg/core/archive';
import { parseState } from '@pg/core/block-state';
import { XZ_MIN, XZ_MAX, Y_MAX } from '@pg/core/coord';
import { createGrid } from '@pg/core/grid';
import { probeBuilding, type ProbeInput } from './probe.ts';
import { accessReview } from './access-review.ts';
import type { Station } from './route-access.ts';

const registry = loadRegistry();
function fixture(...cells: [string, number, number, number][]) {
  const grid = createGrid(registry.table);
  const call = grid.defineCall('test', 1, {});
  for (const [name, x, y, z] of cells) grid.set(x, y, z, parseState(registry.table, name), 0, call);
  return grid;
}

function floor(first: number, last: number, z = 0): [string, number, number, number][] {
  return Array.from({ length: last - first + 1 }, (_, i) => ['stone', first + i, 0, z]);
}
const origin = [0, 1, 0] as const;

describe('accessReview', () => {
  it('瞄准点高于低矮目标，较低射线又先碰到饰纹陶罐时，不能把穿过目标格当成可操作', () => {
    const grid = fixture(...floor(0, 4), ['decorated_pot', 3, 1, 0], ['brewing_stand', 4, 1, 0]);
    assert.equal(accessReview(grid, registry, [origin]), undefined);
    assert.match(accessReview(grid, registry, [origin], true) ?? '', /设施复查 brewing_stand/u);
    const clear = fixture(...floor(0, 4), ['brewing_stand', 4, 1, 0]);
    assert.equal(accessReview(clear, registry, [origin], true), undefined);
    assert.equal(accessReview(grid, registry, [[4, 1, 1]], true), undefined);
  });

  it('仅检查实走路径上的原版菜单类型。没有设施或没有路线时不推测', () => {
    assert.equal(accessReview(fixture(['barrel', 17, 1, 0]), registry, []), undefined);
    assert.equal(accessReview(fixture(['anvil', 12, 1, 0]), registry, [origin]), undefined);
    assert.equal(
      accessReview(fixture(['barrel', 17, 1, 0], ['barrel', 2, 1, 0]), registry, [origin, origin]),
      undefined,
    );
  });
  it('缺少候选时返回实际能往返的近旁脚点，重新纳入路线后解除提示', () => {
    const grid = fixture(...floor(0, 11), ['crafting_table', 11, 1, 0]);
    const text = accessReview(grid, registry, [origin]) ?? '';
    assert.match(text, /^设施复查 crafting_table\[11,1,0\].*超出6格预筛.*必经脚点\[10,1,0\].*未验证菜单/u);
    const points = [
      { x: 0, y: 1, z: 0 },
      { x: 10, y: 1, z: 0 },
      { x: 0, y: 1, z: 0 },
    ];
    const steps: Station[] = [];
    const legs = measureRoute(grid, registry, points, {
      builtOnly: true,
      clearPassage: 'v6',
      onPath: (path) => {
        for (const { x, y, z } of path) steps.push([x, y, z]);
      },
    });
    assert.ok(legs.every((l) => l.kind === 'walk'));
    assert.equal(accessReview(grid, registry, steps), undefined);
  });
  it('只满足六格预筛但超过实际触及距离，和准星被墙挡住分别提示', () => {
    const far = accessReview(fixture(['loom', 5, 1, 0]), registry, [origin]);
    assert.match(far ?? '', /loom.*超过4\.5格/u);
    const hidden = accessReview(fixture(['barrel', 3, 1, 0], ['glass', 1, 1, 0], ['glass', 1, 2, 0]), registry, [
      origin,
    ]);
    assert.match(hidden ?? '', /barrel.*准星可能先碰到glass\(1,2,0\)/u);
    assert.doesNotMatch(hidden ?? '', /试加必经脚点/u);
  });
  it('实际隔绝或只能单向下落时，不把有地板的孤岛当作往返候选', () => {
    const island = fixture(...floor(0, 1), ...floor(9, 12), ['furnace', 11, 1, 0]);
    const oneWay = fixture(['stone', 0, 3, 0], ...floor(1, 11), ['furnace', 11, 1, 0]);
    for (const [grid, start] of [
      [island, origin],
      [oneWay, [0, 4, 0]],
    ] as const) {
      const text = accessReview(grid, registry, [start]) ?? '';
      assert.match(text, /furnace.*改到游线旁/u);
      assert.doesNotMatch(text, /试加必经脚点/u);
    }
  });
  it('借用原版箱盖测量。玻璃和半砖可开，实心顶盖阻挡，双箱另一半也需要净空', () => {
    for (const cover of ['glass', 'oak_slab']) {
      const clear = fixture(['chest', 2, 1, 0], [cover, 2, 2, 0]);
      assert.equal(accessReview(clear, registry, [origin]), undefined);
    }
    const blocked = fixture(['trapped_chest', 2, 1, 0], ['stone', 2, 2, 0]);
    const single = accessReview(blocked, registry, [origin]) ?? '';
    assert.match(single, /trapped_chest箱盖受阻\[2,2,0\]/u);
    assert.doesNotMatch(single, /试加必经脚点/u);
    const double = fixture(['chest[type=left]', 1, 1, 1], ['chest[type=right]', 2, 1, 1], ['stone', 2, 2, 1]);
    assert.match(accessReview(double, registry, [origin]) ?? '', /chest箱盖受阻\[2,2,1\].*双箱/u);
  });
  it('多类设施分别检查。同类只需一个有效候选，不能按首个箱盖状态断言全类受阻', () => {
    const grid = fixture(['chest', 2, 1, 0], ['stone', 2, 2, 0], ['chest', -2, 1, 0], ['brewing_stand', -9, 1, 0]);
    const text = accessReview(grid, registry, [origin]) ?? '';
    assert.match(text, /brewing_stand\[-9,1,0\]/u);
    assert.doesNotMatch(text, /chest/u);
  });
  it('周边越界仍能安全输出检查结果，且同一存档重复读数一致', () => {
    const grid = fixture(['chest', XZ_MIN, Y_MAX, 0], ['stonecutter', XZ_MAX, 1, XZ_MIN]);
    const text = accessReview(grid, registry, [origin]) ?? '';
    assert.match(text, /stonecutter/u);
    assert.match(text, /chest/u);
    assert.equal(accessReview(grid, registry, [origin]), text);
  });
});

it('v16 用新的设施复查替换旧提醒，不改路线判定和机位，原协议仍可重放', () => {
  const grid = fixture(...floor(0, 12), ['crafting_table', 11, 1, 0]);
  const input: ProbeInput = {
    archive: writeArchive(grid, 1),
    archiveVersion: 1,
    draftVersion: 1,
    builtOnly: true,
    clearPassage: 'v6',
    routeView: 'room-v4',
    reviewAccess: true,
    diagonal: true,
    route: [origin, [2, 1, 0]],
  };
  const old = probeBuilding(input, { registry });
  const revised = probeBuilding({ ...input, identityReview: true }, { registry });
  assert.equal(old.routePassed, true);
  assert.match(old.text, /导览采样提醒。crafting_table/u);
  assert.doesNotMatch(old.text, /设施复查/u);
  assert.match(revised.text, /设施复查 crafting_table.*必经脚点/u);
  assert.doesNotMatch(revised.text, /导览采样提醒/u);
  const withoutHint = (s: string) => s.replace(/(?:导览采样提醒|设施复查)[^\n]*\n/u, '');
  assert.deepEqual({ ...revised, text: withoutHint(revised.text) }, { ...old, text: withoutHint(old.text) });
  assert.deepEqual(probeBuilding(input, { registry }), old);
});

it('v16 不在去程或返程无效时推荐操作位', () => {
  const grid = fixture(['stone', 0, 3, 0], ...floor(1, 12), ['loom', 12, 1, 0]);
  const start = [0, 4, 0] as const;
  const site = [1, 1, 0] as const;
  for (const route of [
    [start, site],
    [site, start],
  ]) {
    const result = probeBuilding(
      {
        archive: writeArchive(grid, 1),
        archiveVersion: 1,
        draftVersion: 1,
        builtOnly: true,
        clearPassage: 'v6',
        routeView: 'room-v4',
        identityReview: true,
        reviewAccess: true,
        route,
      },
      { registry },
    );
    assert.doesNotMatch(result.text, /设施复查/u);
    if (result.routePassed) assert.match(result.text, /返程复核未通过/u);
  }
});

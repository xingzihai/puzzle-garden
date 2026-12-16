import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { loadRegistry } from '@pg/blocks/load';
import { writeArchive } from '@pg/core/archive';
import { parseState } from '@pg/core/block-state';
import { createGrid } from '@pg/core/grid';
import type { Grid } from '@pg/core/grid';

import { probeBuilding } from './probe.ts';
import type { ProbeInput } from './probe.ts';
import { routeAccessReview } from './route-access.ts';

const registry = loadRegistry();

function cells(...points: [string, number, number, number][]): Grid {
  const grid = createGrid(registry.table);
  const call = grid.defineCall('test', 1, {});
  for (const [name, x, y, z] of points) grid.set(x, y, z, parseState(registry.table, name), 0, call);
  return grid;
}

describe('routeAccessReview', () => {
  it('按 Menus.sample 眼高和距离预筛，兼容负坐标与跨桶站位', () => {
    const grid = cells(['barrel', -8, 9, -9]);
    assert.equal(routeAccessReview(grid, []), undefined);
    assert.equal(routeAccessReview(grid, [[-8, 2, -9]]), undefined); // dy = 5.88
    assert.equal(routeAccessReview(grid, [[-8, 13, -9]]), undefined); // dy = -5.12
    assert.match(routeAccessReview(grid, [[-8, 14, -9]]) ?? '', /barrel\[-8,9,-9\]/); // dy = -6.12
    assert.equal(routeAccessReview(grid, [[-5, 8, -5]]), undefined);
    assert.match(routeAccessReview(grid, [[-2, 8, -9]]) ?? '', /未验证菜单/); // dx = 6, dy = -0.12
  });

  it('逐类聚合，无视非菜单方块，只提示整类均无候选的设施', () => {
    const grid = cells(
      ['furnace', -19, 1, 0],
      ['crafting_table', -13, 1, 0],
      ['furnace', 12, 1, 0],
      ['anvil', 21, 1, 0],
      ['crafting_table', 24, 1, 0],
    );
    const text = routeAccessReview(grid, [[23, 1, 1]]) ?? '';
    assert.doesNotMatch(text, /crafting_table|anvil/);
    assert.equal(text.match(/furnace/g)?.length, 1);
    assert.equal(
      routeAccessReview(grid, [
        [23, 1, 1],
        [-17, 1, 0],
      ]),
      undefined,
    );
  });

  it('新协议仅在实测双向成功时追加文字，保持回放、取景与原有通过状态', () => {
    const grid = cells(['loom', 15, 1, 0], ['stone', 0, 0, 0], ['stone', 1, 0, 0], ['stone', 2, 0, 0]);
    const input: ProbeInput = {
      archive: writeArchive(grid, 1),
      archiveVersion: 1,
      draftVersion: 1,
      route: [
        [0, 1, 0],
        [2, 1, 0],
      ],
      clearPassage: true,
      builtOnly: true,
    };
    const original = probeBuilding(input, { registry });
    const review = probeBuilding({ ...input, reviewAccess: true }, { registry });
    assert.equal(review.routePassed, true);
    assert.match(review.text, /loom\[15,1,0\]/);
    assert.doesNotMatch(original.text, /导览采样提醒/);
    assert.deepEqual({ ...review, text: review.text.replace(/导览采样提醒[^\n]*\n/, '') }, original);
    const broken = probeBuilding(
      {
        ...input,
        reviewAccess: true,
        route: [
          [0, 1, 0],
          [3, 1, 0],
        ],
      },
      { registry },
    );
    assert.equal(broken.routePassed, false);
    assert.doesNotMatch(broken.text, /导览采样提醒/);
  });

  it('使用沿途站位，不能只比较路点', () => {
    const grid = cells(['trapped_chest', 8, 1, 3]);
    const call = grid.defineCall('steps', 1, {});
    for (let x = 0; x <= 16; x++) grid.set(x, 0, 0, parseState(registry.table, 'stone'), 0, call);
    const result = probeBuilding(
      {
        archive: writeArchive(grid, 1),
        archiveVersion: 1,
        draftVersion: 1,
        route: [
          [0, 1, 0],
          [16, 1, 0],
        ],
        clearPassage: true,
        builtOnly: true,
        reviewAccess: true,
      },
      { registry },
    );
    assert.equal(result.routePassed, true);
    assert.doesNotMatch(result.text, /导览采样提醒/);
  });

  it('返程独立寻路，保留仅在返程经过的候选站位', () => {
    const grid = cells(['smoker', -1, 1, 10]);
    const call = grid.defineCall('samples', 1, {});
    const support = parseState(registry.table, 'stone');
    for (let i = 0; i <= 10; i++) {
      grid.set(i, 0, 0, support, 0, call);
      grid.set(i, 0, 10, support, 0, call);
      if (i > 0 && i < 10) {
        grid.set(0, 0, i, support, 0, call);
        grid.set(10, 0, i, support, 0, call);
      }
    }
    // 等长分支均优先沿 X 轴，去程经过 (10,1,0)，返程经过 (0,1,10)。
    const result = probeBuilding(
      {
        archive: writeArchive(grid, 1),
        archiveVersion: 1,
        draftVersion: 1,
        route: [
          [0, 1, 0],
          [10, 1, 10],
        ],
        clearPassage: true,
        builtOnly: true,
        reviewAccess: true,
      },
      { registry },
    );
    assert.equal(result.routePassed, true);
    assert.match(result.text, /返程按反向路点逐段复核通过/);
    assert.doesNotMatch(result.text, /导览采样提醒/);
  });

  it('单程虽然可达，返程失败时不推断双向采样', () => {
    const grid = cells(['furnace', 20, 1, 0], ['stone', 0, 2, 0], ['stone', 1, 0, 0]);
    const result = probeBuilding(
      {
        archive: writeArchive(grid, 1),
        archiveVersion: 1,
        draftVersion: 1,
        route: [
          [0, 3, 0],
          [1, 1, 0],
        ],
        clearPassage: true,
        builtOnly: true,
        reviewAccess: true,
      },
      { registry },
    );
    assert.equal(result.routePassed, true);
    assert.match(result.text, /返程复核未通过/);
    assert.doesNotMatch(result.text, /导览采样提醒/);
  });
});

describe('导览交互准星预筛', () => {
  const sight = { sight: true, registry } as const;
  const station = [[0, 1, 0]] as const;
  it('距离预筛不能替代命中距离。玻璃透明却会截住准星，回执给出可定位的脚点和首个障碍', () => {
    const blocked = cells(['barrel', 3, 2, 0], ['glass', 1, 2, 0], ['stone', 2, 2, 0]);
    assert.equal(routeAccessReview(blocked, station), undefined);
    const note = routeAccessReview(blocked, station, sight);
    assert.match(note ?? '', /barrel\[3,2,0\].*脚点\(0,1,0\).*glass\(1,2,0\)/u);
    assert.match(note ?? '', /未验证菜单/u);
    const far = cells(['barrel', -5, 2, 0]);
    assert.equal(routeAccessReview(far, station), undefined);
    assert.match(routeAccessReview(far, station, sight) ?? '', /超过4\.5格/u);
    assert.match(routeAccessReview(far, [[2, 1, 0]], sight) ?? '', /6格距离预筛/u);
  });

  it('同类任一实例、任一采样高度或返程脚点能看清即可，重复脚点不会挤占候选', () => {
    const grid = cells(['crafting_table', 3, 2, 0], ['stone', 1, 2, 0]);
    assert.equal(
      routeAccessReview(grid, [...Array.from({ length: 70 }, () => station[0]), [3, 1, 4]], sight),
      undefined,
    );
    const free = cells(['barrel', 3, 2, 0], ['stone', 1, 2, 0], ['barrel', 0, 1, -1]);
    assert.equal(routeAccessReview(free, station, sight), undefined);
    assert.equal(
      routeAccessReview(cells(['barrel', 2, 1, 0], ['stone_slab[type=top]', 1, 2, 0]), station, sight),
      undefined,
    );
    assert.match(
      routeAccessReview(cells(['barrel', 2, 1, 0], ['stone_slab', 1, 2, 0]), station, sight) ?? '',
      /stone_slab/u,
    );
  });

  it('脚下下半砖会降低玩家眼高。半格墙上方的缝隙可以透过，门扇复杂形状暂不推断', () => {
    assert.equal(routeAccessReview(cells(['barrel', 3, 2, 0], ['stone_slab', 1, 2, 0]), station, sight), undefined);
    assert.match(
      routeAccessReview(cells(['barrel', 3, 2, 0], ['stone_slab', 1, 2, 0], ['stone_slab', 0, 0, 0]), station, sight) ??
        '',
      /stone_slab/u,
    );
    assert.equal(routeAccessReview(cells(['barrel', 3, 2, 0], ['oak_door', 1, 2, 0]), station, sight), undefined);
  });

  it('箱子与锅沿会拦截视线，普通箱子上方仍有空隙，不把整格当作遮挡', () => {
    for (const obstacle of ['chest', 'cauldron']) {
      const grid = cells(['furnace', 3, 2, 0], [obstacle, 1, 2, 0]);
      assert.match(routeAccessReview(grid, station, sight) ?? '', /furnace\[3,2,0\].*(chest|cauldron)/u);
    }
    const above = cells(['barrel', 2, 3, 0], ['chest', 1, 2, 0]);
    assert.equal(routeAccessReview(above, station, sight), undefined);
  });
});

describe('交互准星对角穿棱', () => {
  const old = { sight: true, registry } as const;
  const current = { ...old, diagonal: true } as const;
  const station = [[0, 1, 0]] as const;
  it('双侧都占用整格才封死对角线。四个方位和负坐标均生效，旧协议保留原样', () => {
    for (const x of [-1, 1])
      for (const z of [-1, 1]) {
        const grid = cells(['smoker', x, 2, z], ['glass', x, 2, 0], ['stone', 0, 2, z]);
        assert.equal(routeAccessReview(grid, station, old), undefined);
        assert.equal(routeAccessReview(grid, station), undefined);
        assert.match(routeAccessReview(grid, station, current) ?? '', /smoker.*stone.*glass.*共棱/u);
        for (const p of [
          [x, 0],
          [0, z],
        ] as const) {
          const single = cells(['smoker', x, 2, z], ['stone', p[0], 2, p[1]]);
          assert.equal(routeAccessReview(single, station, current), undefined);
        }
      }
  });
  it('判断视线经过的局部高度。空出的半格与箱体退界不当成封闭的棱', () => {
    // 四条高视线都碰到上层实体，最低视线经过 y=1.935，仅在下层共棱仍被封住时才提示。
    const corner = (block: string) =>
      cells(['smoker', 1, 1, 1], ['stone', 1, 2, 1], ['glass', 1, 1, 0], [block, 0, 1, 1]);
    for (const solid of ['cauldron', 'water_cauldron', 'stone_slab[type=top]', 'oak_stairs[half=top]']) {
      assert.equal(routeAccessReview(corner(solid), station, old), undefined);
      assert.match(routeAccessReview(corner(solid), station, current) ?? '', /smoker/u);
    }
    for (const open of ['stone_slab', 'oak_stairs', 'chest', 'oak_fence']) {
      assert.equal(routeAccessReview(corner(open), station, current), undefined);
    }
  });
  it('检查沿途共棱，另外能直视目标的脚点仍可通过', () => {
    const grid = cells(['loom', 3, 2, 3], ['oak_planks', 1, 2, 0], ['stone', 0, 2, 1]);
    assert.match(routeAccessReview(grid, station, current) ?? '', /loom.*共棱/u);
    assert.equal(
      routeAccessReview(
        grid,
        [
          [0, 1, 0],
          [3, 1, 1],
        ],
        current,
      ),
      undefined,
    );
  });
});

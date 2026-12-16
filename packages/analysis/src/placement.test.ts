import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { it } from 'node:test';
import { XZ_MAX, XZ_MIN, Y_MAX, Y_MIN } from '@pg/core/coord';
import { box, gridOf, registry } from './fixtures.test.ts';
import { measureQualityFacts } from './quality-facts.ts';
import { measurePlacementRisks, placementHint, supportsLight } from './placement.ts';
import support from './support-1.20.1.json' with { type: 'json' };

it('脚手架失去底托会连片脱落，伪造 distance 或贴墙、顶挂都不能传力', () => {
  const grid = gridOf([
    ...box(0, 1, 0, 1, 3, 0, 'scaffolding[distance=0]'),
    [0, 4, 0, 'stone'],
    [2, 3, 0, 'stone'],
    [XZ_MIN, Y_MIN, XZ_MAX, 'scaffolding'],
  ]);
  const issues = measurePlacementRisks(grid);
  assert.deepEqual(
    issues.map((s) => [s.kind, s.count]),
    [['scaffold', 7]],
  );
  assert.match(placementHint(issues), /脚手架.*6 格.*\[0,1,0\] scaffolding/u);
});

it('脚手架沿四向累计六格，转角和向上继承距离，合法跨度从另一端支承也可成立', () => {
  const frame = [
    ...box(0, 1, 0, 3, 1, 0, 'scaffolding'),
    ...box(3, 2, 0, 3, 8, 0, 'scaffolding'),
    ...box(3, 8, 1, 3, 8, 4, 'scaffolding'),
  ];
  const issues = measurePlacementRisks(gridOf([...frame, [0, 0, 0, 'stone']]));
  assert.deepEqual(issues, [{ kind: 'scaffold', count: 1, examples: ['[3,8,4] scaffolding'] }]);
  const twoSupports = gridOf([...frame.reverse(), [3, 7, 4, 'glass'], [0, 0, 0, 'stone']]);
  assert.deepEqual(measurePlacementRisks(twoSupports), []);
});

it('脚手架检查顶面，斜接和向下悬挂不算支承，稳定脚手架的默认 distance 不误报', () => {
  const problems = measurePlacementRisks(
    gridOf([
      [0, 0, 0, 'oak_slab[type=top]'],
      [0, 1, 0, 'scaffolding'],
      [1, 0, 1, 'oak_slab'],
      [1, 1, 1, 'scaffolding'],
      [0, 2, 0, 'scaffolding'],
      [-1, 2, 0, 'scaffolding'],
      [-1, 1, 0, 'scaffolding'],
      [-1, 0, 0, 'scaffolding'],
      [XZ_MAX, Y_MAX - 1, XZ_MIN, 'stone'],
      [XZ_MAX, Y_MAX, XZ_MIN, 'scaffolding'],
    ]),
  );
  assert.deepEqual(problems, [
    {
      kind: 'scaffold',
      count: 2,
      examples: ['[-1,0,0] scaffolding', '[1,1,1] scaffolding'],
    },
  ]);
});

it('从原版状态表逐格回放箱盖查询，完整重建 1.20.1 实测结果摘要', () => {
  const rows: string[] = [];
  for (const [name, block] of registry.table.blocks) {
    let properties = [''];
    for (const key of [...block.props.keys()].sort()) {
      const spec = block.props.get(key);
      assert.ok(spec);
      properties = properties.flatMap((prefix) =>
        spec.values.map((value) => (prefix ? prefix + ',' : '') + key + '=' + value),
      );
    }
    for (const props of properties) {
      const state = props ? name + '[' + props + ']' : name;
      const grid = gridOf([
        [0, 1, 0, 'chest'],
        [0, 2, 0, state],
      ]);
      const blocked = measurePlacementRisks(grid).some((r) => r.kind === 'lid');
      rows.push(state + (blocked ? '\t0' : '\t1'));
    }
  }
  assert.equal(rows.length, 24135);
  const table = 'state\tchestClear\n' + rows.sort().join('\n') + '\n';
  assert.equal(createHash('sha256').update(table).digest('hex'), support.lidSha256);
});

it('原版交互回归，箱盖贴书架或双半砖会被挡住，独立于土径覆盖条件', () => {
  const issues = measurePlacementRisks(
    gridOf([
      [7, 2, 1, 'chest[facing=west]'],
      [7, 3, 1, 'chiseled_bookshelf'],
      [7, 2, 2, 'chest[facing=west]'],
      [7, 3, 2, 'chiseled_bookshelf[facing=east]'],
      [-1, 3, 2, 'trapped_chest'],
      [-1, 4, 2, 'oak_slab[type=double]'],
    ]),
  );
  assert.deepEqual(
    issues.map((r) => [r.kind, r.count]),
    [['lid', 3]],
  );
  assert.match(placementHint(issues), /开箱.+\[7,2,1\] chest\[facing=west\] 上方为 chiseled_bookshelf/);
  for (const block of ['oak_planks', 'bookshelf', 'stone', 'red_wool', 'stripped_spruce_log']) {
    assert.equal(
      measurePlacementRisks(
        gridOf([
          [0, 1, 0, 'ender_chest'],
          [0, 2, 0, block],
        ]),
      )[0]?.kind,
      'lid',
    );
  }
});

it('透明材质、半格、邻柜、间隔一格与木桶不误报，双箱仅计被遮挡的一格', () => {
  for (const block of [
    'oak_slab',
    'oak_slab[type=top]',
    'oak_stairs',
    'glass',
    'sea_lantern',
    'spruce_leaves',
    'oak_trapdoor',
    'chest',
  ]) {
    assert.deepEqual(
      measurePlacementRisks(
        gridOf([
          [0, 1, 0, 'chest'],
          [0, 2, 0, block],
        ]),
      ),
      [],
      block,
    );
  }
  const issues = measurePlacementRisks(
    gridOf([
      [0, 1, 0, 'chest[type=left]'],
      [1, 1, 0, 'chest[type=right]'],
      [1, 2, 0, 'stone'],
      [0, 3, 0, 'chiseled_bookshelf'],
      [0, 2, 1, 'stone'],
      [2, 1, 0, 'barrel'],
      [2, 2, 0, 'oak_log'],
      [0, Y_MAX, 0, 'chest'],
    ]),
  );
  assert.deepEqual(
    issues.map((r) => [r.kind, r.count]),
    [['lid', 1]],
  );
  assert.match(placementHint(issues), /\[1,1,0\]/);
});

it('原版试放回归，干燥的活珊瑚变色，死珊瑚、默认含水的珊瑚和扇不重复告警', () => {
  const risks = measurePlacementRisks(
    gridOf([
      [6, 3, 3, 'fire_coral_block'],
      [7, 3, 4, 'water'],
      [6, 4, 3, 'spruce_slab[type=top]'],
      [0, 0, 0, 'brain_coral[waterlogged=false]'],
      [0, 0, 2, 'horn_coral_fan[waterlogged=false]'],
      [1, 0, 0, 'tube_coral_wall_fan[waterlogged=false]'],
      [0, 0, 1, 'dead_bubble_coral_block'],
      [10, 1, 0, 'bubble_coral'],
      [12, 1, 0, 'horn_coral_fan'],
      [14, 1, 0, 'brain_coral_wall_fan'],
    ]),
  );
  const coral = risks.find((r) => r.kind === 'coral');
  assert.equal(coral?.count, 4);
  assert.equal(coral.examples.length, 3);
  assert.ok(risks.some((r) => r.kind === 'flow'));
  const one = placementHint(
    measurePlacementRisks(
      gridOf([
        [6, 3, 3, 'fire_coral_block'],
        [7, 3, 3, 'water_cauldron'],
      ]),
    ),
  );
  assert.match(one, /六面.+\[6,3,3\] fire_coral_block → dead_fire_coral_block/);
});

it('珊瑚六向均可接水，认可流动水、海草、含水构件及隐含默认值，斜角和干燥构件不算', () => {
  for (const [dx, dy, dz, block] of [
    [1, 0, 0, 'water[level=3]'],
    [-1, 0, 0, 'sea_pickle'],
    [0, 1, 0, 'oak_slab[waterlogged=true]'],
    [0, -1, 0, 'seagrass'],
    [0, 0, 1, 'kelp'],
    [0, 0, -1, 'bubble_column'],
  ] as const) {
    const risks = measurePlacementRisks(
      gridOf([
        [0, 0, 0, 'bubble_coral_block'],
        [dx, dy, dz, block],
      ]),
    );
    assert.ok(!risks.some((r) => r.kind === 'coral'), block);
  }
  const risks = measurePlacementRisks(
    gridOf([
      [XZ_MIN, Y_MAX, XZ_MAX, 'brain_coral_block'],
      [XZ_MIN + 1, Y_MAX, XZ_MAX, 'sea_pickle[waterlogged=false]'],
      [XZ_MIN + 1, Y_MAX, XZ_MAX - 1, 'water'],
    ]),
  );
  assert.equal(risks.find((r) => r.kind === 'coral')?.count, 1);
});

it('孤立放置时找出无基础重力列，水下混凝土粉末单列为未覆盖情况', () => {
  const risks = measurePlacementRisks(
    gridOf([
      [0, 0, 0, 'sand'],
      [0, 1, 0, 'gravel'],
      [1, 1, 0, 'anvil'],
      [2, 3, 0, 'chipped_anvil'],
      [3, 3, 0, 'red_sand'],
      [4, 3, 0, 'blue_concrete_powder'],
      [5, 1, 0, 'stone'],
      [5, 2, 0, 'damaged_anvil'],
      [6, 1, 0, 'water'],
      [6, 2, 0, 'red_concrete_powder'],
    ]),
  );
  assert.deepEqual(
    risks.map((r) => [r.kind, r.count]),
    [
      ['flow', 1],
      ['gravity', 5],
    ],
  );
  assert.equal(risks[1]?.examples.length, 3);
  assert.match(placementHint(risks), /最低层.+\[0,0,0\] sand/u);
});
it('实测回归，蜡烛贴下半砖、灯笼叠放与在石砖上直接种杜鹃', () => {
  const grid = gridOf([
    [3, 3, 3, 'dark_oak_slab'],
    [3, 4, 3, 'candle'],
    [4, 3, 3, 'dark_oak_slab[type=top]'],
    [4, 4, 3, 'red_candle'],
    [5, 0, -1, 'stone_bricks'],
    [5, 1, -1, 'flowering_azalea'],
    [6, 0, -1, 'clay'],
    [6, 1, -1, 'azalea'],
    [0, 1, 0, 'stone'],
    [0, 2, 0, 'lantern'],
    [0, 3, 0, 'soul_lantern'],
    [0, 4, 0, 'lantern'],
  ]);
  assert.equal(measureQualityFacts(grid, registry)?.lanternSupport?.count, 2);
  const issues = measurePlacementRisks(grid);
  assert.deepEqual(
    issues.map((s) => s.kind),
    ['candle', 'soil'],
  );
  assert.match(placementHint(issues), /\[3,4,3\] candle 下方为 dark_oak_slab/u);
});
it('花草忽略双格上半段，花盆与直接种植分开，铺面要有底', () => {
  const grid = gridOf([
    [0, 1, 0, 'dirt'],
    [0, 2, 0, 'rose_bush'],
    [0, 3, 0, 'rose_bush[half=upper]'],
    [1, 1, 0, 'stone'],
    [1, 2, 0, 'poppy'],
    [2, 1, 0, 'stone'],
    [2, 2, 0, 'potted_poppy'],
    [3, 2, 0, 'orange_carpet'],
    [4, 1, 0, 'stone'],
    [4, 2, 0, 'orange_carpet'],
  ]);
  assert.deepEqual(
    measurePlacementRisks(grid).map((s) => [s.kind, s.count]),
    [
      ['attachment', 1],
      ['plant', 1],
    ],
  );
});

it('普通花草按根部末态复核，玻璃、台阶、楼梯、另一株花和空气不能替代土壤', () => {
  const grid = gridOf([
    [0, 1, 0, 'dirt'],
    [0, 2, 0, 'allium'],
    [0, 1, 0, 'glass'],
    [1, 1, 0, 'spruce_slab[type=top]'],
    [1, 2, 0, 'fern'],
    [2, 1, 0, 'spruce_stairs[facing=south]'],
    [2, 2, 0, 'poppy'],
    [3, 1, 0, 'coarse_dirt'],
    [3, 2, 0, 'white_tulip'],
    [3, 3, 0, 'orange_tulip'],
    [4, Y_MIN, 0, 'lily_of_the_valley'],
    [5, 1, 0, 'stone'],
    [5, 2, 0, 'rose_bush'],
    [5, 3, 0, 'rose_bush[half=upper]'],
  ]);
  const legacy = measurePlacementRisks(grid, { checkSurvival: true });
  assert.equal(legacy[0]?.kind, 'plant');
  assert.deepEqual(measurePlacementRisks(grid, { checkSurvival: true, checkPlants: false }), legacy);
  const risks = measurePlacementRisks(grid, { checkPlants: true });
  assert.deepEqual(
    risks.map((r) => [r.kind, r.count]),
    [['crop', 6]],
  );
  assert.match(
    placementHint(risks),
    /allium 下方 \[0,1,0\] 末态为 glass.*盆栽.*fern.*spruce_slab.*poppy.*spruce_stairs/u,
  );
});

it('草花保留原版实测的十种种植面，盆栽、特种植物与树苗不套用普通花草门槛', () => {
  const soils = [
    'coarse_dirt',
    'dirt',
    'farmland',
    'grass_block',
    'moss_block',
    'mud',
    'muddy_mangrove_roots',
    'mycelium',
    'podzol',
    'rooted_dirt',
  ];
  const grid = gridOf([
    ...soils.map((name, x) => [x, 1, 0, name] as const),
    ...box(0, 2, 0, soils.length - 1, 2, 0, 'dandelion'),
    [0, 1, 1, 'stone'],
    [0, 2, 1, 'potted_poppy'],
    [1, 1, 1, 'soul_sand'],
    [1, 2, 1, 'wither_rose'],
    [2, 0, 1, 'stone'],
    [2, 1, 1, 'sand'],
    [2, 2, 1, 'dead_bush'],
    [3, 1, 1, 'stone'],
    [3, 2, 1, 'oak_sapling'],
  ]);
  const risks = measurePlacementRisks(grid, { checkPlants: true, checkSurvival: true });
  assert.deepEqual(risks, [{ kind: 'plant', count: 1, examples: ['[3,2,1] oak_sapling 下方为 stone'] }]);
});

it('墙上附件检查方块背面，四向和省略默认属性一致', () => {
  for (const [side, x, z] of [
    ['north', 0, 1],
    ['east', -1, 0],
    ['south', 0, -1],
    ['west', 1, 0],
  ] as const) {
    const name = 'wall_torch[facing=' + side + ']';
    assert.deepEqual(
      measurePlacementRisks(
        gridOf([
          [0, 1, 0, name],
          [x, 1, z, 'stone'],
        ]),
      ),
      [],
    );
    assert.equal(
      measurePlacementRisks(
        gridOf([
          [0, 1, 0, name],
          [-x, 1, -z, 'stone'],
        ]),
      )[0]?.count,
      1,
    );
  }
  assert.deepEqual(
    measurePlacementRisks(
      gridOf([
        [0, 1, 0, 'wall_torch'],
        [0, 1, 1, 'stone'],
      ]),
    ),
    [],
  );
});
it('原版实测的悬挂与放置按承托面的方向分别判断', () => {
  for (const [name, top, bottom] of [
    ['chain', true, true],
    ['chain[axis=x]', false, false],
    ['glass', true, true],
    ['oak_leaves', false, false],
    ['oak_stairs', false, true],
    ['oak_stairs[half=top]', true, false],
  ] as const) {
    const grid = gridOf([[0, 1, 0, name]]);
    const state = grid.get(0, 1, 0)?.state;
    assert.equal(supportsLight(grid, state, false), top, name);
    assert.equal(supportsLight(grid, state, true), bottom, name);
  }
});

it('床的两半同色同向且相邻，反向或颜色不符逐格提示，门与双高植物检查自身配对', () => {
  for (const [side, x, z] of [
    ['north', 0, -1],
    ['east', 1, 0],
    ['south', 0, 1],
    ['west', -1, 0],
  ] as const) {
    const a = 'red_bed[facing=' + side + ']',
      b = 'red_bed[part=head,facing=' + side + ']';
    assert.deepEqual(
      measurePlacementRisks(
        gridOf([
          [0, 1, 0, a],
          [x, 1, z, b],
        ]),
      ),
      [],
    );
    for (const wrong of [
      gridOf([
        [0, 1, 0, b],
        [x, 1, z, a],
      ]),
      gridOf([
        [0, 1, 0, a],
        [x, 1, z, b.replace('red', 'blue')],
      ]),
    ]) {
      const result = measurePlacementRisks(wrong);
      assert.equal(result[0]?.count, 2);
      assert.match(placementHint(result), /foot.+head/u);
    }
  }
  assert.deepEqual(
    measurePlacementRisks(
      gridOf([
        [0, 0, 0, 'stone'],
        [0, 1, 0, 'oak_door'],
        [0, 2, 0, 'oak_door[half=upper]'],
      ]),
    ),
    [],
  );
  assert.equal(measurePlacementRisks(gridOf([[1, 3, 0, 'rose_bush[half=upper]']]))[0]?.kind, 'pair');
});
it('牌子和旗帜需要实物承托，墙挂检查背面', () => {
  const result = measurePlacementRisks(
    gridOf([
      [0, 1, 0, 'oak_sign'],
      [1, 1, 0, 'oak_wall_sign'],
      [1, 1, 1, 'stone'],
      [2, 1, 0, 'red_banner'],
      [2, 0, 0, 'stone'],
    ]),
  );
  assert.equal(result[0]?.count, 1);
  assert.match(placementHint(result), /oak_sign/u);
});

it('回归原版更新后的积水，默认含水物和开放水源提示出口，干燥物和围合水池不提示', () => {
  const wet = gridOf([
    [2, 3, 8, 'sea_pickle'],
    [2, 2, 8, 'stone'],
    [2, 3, 9, 'flower_pot'],
    [4, 2, 0, 'water'],
  ]);
  const risks = measurePlacementRisks(wet);
  assert.equal(risks[0]?.count, 2);
  assert.match(placementHint(risks), /sea_pickle 默认含水.+南\(flower_pot\)/u);
  const dry = gridOf([
    [0, 2, 0, 'sea_pickle[waterlogged=false]'],
    [3, 1, 0, 'stone'],
    [3, 2, 0, 'water'],
    [2, 2, 0, 'stone'],
    [4, 2, 0, 'glass'],
    [3, 2, 1, 'stone'],
    [3, 2, -1, 'stone'],
  ]);
  assert.deepEqual(measurePlacementRisks(dry), []);
});
it('土径和耕地从正上方核实，区别栅栏与栅栏门，倒挂植物的承托同样在上方', () => {
  const r = measurePlacementRisks(
    gridOf([
      [0, 1, 0, 'dirt_path'],
      [0, 2, 0, 'spruce_fence'],
      [1, 1, 0, 'farmland'],
      [1, 2, 0, 'stripped_spruce_log'],
      [2, 1, 0, 'dirt_path'],
      [2, 2, 0, 'oak_fence_gate'],
      [3, 1, 0, 'dirt_path'],
      [4, 1, 0, 'hanging_roots'],
      [4, 2, 0, 'stone'],
      [5, 1, 0, 'spore_blossom'],
    ]),
  );
  assert.deepEqual(
    r.map((v) => [v.kind, v.count]),
    [
      ['attachment', 1],
      ['cover', 2],
    ],
  );
  assert.match(placementHint(r), /dirt_path 上方为 spruce_fence/u);
});

it('四向墙钮和拉杆核对背面，楼梯两格净空上悬灯提示跳跃风险', () => {
  const risks = measurePlacementRisks(
    gridOf([
      [1, 2, 0, 'stone_button[face=wall,facing=east]'],
      [2, 2, 0, 'stone'],
      [3, 2, 0, 'lever[face=wall,facing=east]'],
      [4, 2, 0, 'oak_stairs'],
      [4, 5, 0, 'lantern[hanging=true]'],
      [5, 2, 0, 'oak_stairs'],
      [5, 6, 0, 'soul_lantern[hanging=true]'],
    ]),
  );
  assert.deepEqual(
    risks.map((v) => [v.kind, v.count]),
    [
      ['attachment', 1],
      ['jump', 1],
    ],
  );
  assert.match(placementHint(risks), /stone_button.*背后 \[0,2,0\]/u);
});

it('浮冰上的雪层与岩浆块上方水源均可定位，完整雪块、流水与普通池底不误报', () => {
  const risks = measurePlacementRisks(
    gridOf([
      [0, 0, 0, 'packed_ice'],
      [0, 1, 0, 'snow'],
      [1, 0, 0, 'packed_ice'],
      [1, 1, 0, 'snow_block'],
      [2, 0, 0, 'snow_block'],
      [2, 1, 0, 'snow'],
      [5, 0, 0, 'magma_block'],
      [5, 1, 0, 'water'],
      [5, 2, 0, 'water'],
      [6, 0, 0, 'magma_block'],
      [6, 1, 0, 'water[level=1]'],
      [7, 0, 0, 'stone'],
      [7, 1, 0, 'water'],
    ]),
  );
  const hint = placementHint(risks);
  assert.equal(risks.find((r) => r.kind === 'attachment')?.count, 1);
  assert.match(hint, /\[0,1,0\] snow.*packed_ice/u);
  assert.match(hint, /\[5,1,0\] water.*气泡柱/u);
  assert.equal(hint.split('气泡柱').length, 2);
});
it('原版空地更新后脱落的薄层需要实物支点，整块、顶部半砖与墙扇分开处理', () => {
  const risks = measurePlacementRisks(
    gridOf([
      [0, 1, 0, 'spruce_slab'],
      [0, 2, 0, 'snow'],
      [1, 1, 0, 'spruce_slab[type=top]'],
      [1, 2, 0, 'snow'],
      [2, 1, 0, 'chest'],
      [2, 2, 0, 'dead_tube_coral_fan[waterlogged=false]'],
      [3, 1, 0, 'dead_tube_coral_block'],
      [3, 2, 0, 'dead_tube_coral_fan[waterlogged=false]'],
      [4, 2, 0, 'dead_tube_coral_wall_fan[waterlogged=false]'],
    ]),
  );
  assert.equal(risks.find((r) => r.kind === 'attachment')?.count, 2);
  assert.match(placementHint(risks), /snow 下方为 spruce_slab.*dead_tube_coral_fan.*下方为 chest/u);
});

it('新版只单列悬空壁挂件。地面附件、非空气背衬和旧版回执不误入阻断项', () => {
  const unsupported = gridOf([
    [0, 1, 0, 'spruce_wall_sign'],
    [1, 1, 0, 'wall_torch[facing=east]'],
    [5, 1, 0, 'torch'],
    [3, 1, 0, 'ladder[facing=west]'],
    [7, 1, 0, 'wall_torch[facing=east]'],
    [6, 1, 0, 'stone'],
  ]);
  const old = measurePlacementRisks(unsupported);
  assert.equal(
    old.some((r) => r.kind === 'detachedWall'),
    false,
  );
  const next = measurePlacementRisks(unsupported, { separateDetachedWalls: true });
  assert.equal(next.find((r) => r.kind === 'detachedWall')?.count, 2);
  assert.equal(
    next.find((r) => r.kind === 'attachment')?.count,
    (old.find((r) => r.kind === 'attachment')?.count ?? 0) - 2,
  );
  const stable = gridOf([
    [0, 1, 0, 'spruce_wall_sign'],
    [0, 1, 1, 'stone'],
    [3, 2, 0, 'wall_torch[facing=east]'],
    [2, 2, 0, 'stone'],
  ]);
  assert.deepEqual(measurePlacementRisks(stable, { separateDetachedWalls: true }), []);
});

it('上下安装的开关只在指定支承为空时报告，兼容旧试放协议', () => {
  const grid = gridOf([
    [0, 1, 0, 'oak_button[face=ceiling]'],
    [0, 0, 0, 'stone'],
    [1, 1, 0, 'lever[face=floor]'],
    [1, 2, 0, 'stone'],
    [2, 1, 0, 'stone_button[face=ceiling]'],
    [2, 2, 0, 'stone'],
    [3, 1, 0, 'lever[face=floor]'],
    [3, 0, 0, 'stone'],
  ]);
  assert.deepEqual(measurePlacementRisks(grid), []);
  const r = measurePlacementRisks(grid, { checkControls: true });
  assert.deepEqual(
    r.map((x) => [x.kind, x.count]),
    [['detachedControl', 2]],
  );
  assert.match(placementHint(r), /上方为空气.*下方为空气/u);
});

it('种植检查按末态计数，追踪被覆盖的耕地，保留旧协议回执', () => {
  const grid = gridOf([
    ...box(0, 1, 0, 24, 1, 0, 'farmland[moisture=7]'),
    ...box(0, 2, 0, 24, 2, 0, 'wheat[age=7]'),
    ...box(0, 1, 0, 23, 1, 0, 'cobblestone'),
    [0, 1, 0, 'farmland'],
  ]);
  assert.deepEqual(measurePlacementRisks(grid), []);
  assert.deepEqual(measurePlacementRisks(grid, { checkControls: true, checkSurvival: false }), []);
  const risks = measurePlacementRisks(grid, { checkSurvival: true });
  assert.equal(risks.length, 1);
  assert.equal(risks[0]?.kind, 'crop');
  assert.equal(risks[0].count, 23);
  assert.equal(risks[0].examples.length, 3);
  assert.match(
    placementHint(risks),
    /保留作物.*\[1,2,0\] wheat\[age=7\] 下方 \[1,1,0\] 末态为 cobblestone，需要 farmland/u,
  );
});

it('区分耕地、灵魂沙与双格作物根部，瓜果和成熟花不套用种植基底', () => {
  const stable = gridOf([
    ...box(0, 0, 0, 8, 0, 0, 'farmland'),
    [0, 1, 0, 'potatoes'],
    [1, 1, 0, 'carrots'],
    [2, 1, 0, 'beetroots'],
    [3, 1, 0, 'melon_stem'],
    [4, 1, 0, 'pumpkin_stem'],
    [5, 1, 0, 'attached_melon_stem'],
    [5, 1, -1, 'melon'],
    [6, 1, 0, 'attached_pumpkin_stem'],
    [6, 1, -1, 'pumpkin'],
    [7, 1, 0, 'torchflower_crop'],
    [8, 1, 0, 'pitcher_crop[age=4]'],
    [8, 2, 0, 'pitcher_crop[age=4,half=upper]'],
    [9, 0, 0, 'soul_sand'],
    [9, 1, 0, 'nether_wart'],
    [10, 0, 0, 'grass_block'],
    [10, 1, 0, 'torchflower'],
  ]);
  assert.deepEqual(measurePlacementRisks(stable, { checkSurvival: true }), []);
  const failures = measurePlacementRisks(
    gridOf([
      [0, Y_MIN, 0, 'carrots'],
      [1, 0, 0, 'soul_soil'],
      [1, 1, 0, 'nether_wart'],
      [2, 0, 0, 'dirt'],
      [2, 1, 0, 'pitcher_crop[age=4]'],
      [2, 2, 0, 'pitcher_crop[age=4,half=upper]'],
    ]),
    { checkSurvival: true },
  );
  assert.equal(failures[0]?.count, 3);
  assert.match(placementHint(failures), /air，需要 farmland.*soul_soil，需要 soul_sand.*dirt，需要 farmland/u);
});

it('地面按钮和吊装拉杆只查指定侧的半砖，省略的默认 type 也参与判定', () => {
  const grid = gridOf([
    [0, 0, 0, 'dark_oak_slab'],
    [0, 1, 0, 'oak_button[face=floor]'],
    [0, 2, 0, 'stone'],
    [1, 0, 0, 'stone'],
    [1, 1, 0, 'lever[face=ceiling]'],
    [1, 2, 0, 'stone_slab[type=top]'],
    [2, 0, 0, 'dark_oak_slab[type=top]'],
    [2, 1, 0, 'lever[face=floor]'],
    [3, 1, 0, 'oak_button[face=ceiling]'],
    [3, 2, 0, 'stone_slab'],
    [4, 0, 0, 'spruce_slab[type=double]'],
    [4, 1, 0, 'stone_button[face=floor]'],
    [5, 1, 0, 'lever[face=ceiling]'],
    [5, 2, 0, 'spruce_slab[type=double]'],
    [6, 1, 0, 'oak_button[face=wall,facing=east]'],
    [6, 0, 0, 'oak_slab'],
  ]);
  const old = measurePlacementRisks(grid, { checkControls: true });
  assert.deepEqual(
    old.map((x) => x.kind),
    ['attachment'],
  );
  const risks = measurePlacementRisks(grid, { checkSurvival: true });
  assert.deepEqual(
    risks.map((r) => [r.kind, r.count]),
    [
      ['attachment', 1],
      ['detachedControl', 2],
    ],
  );
  const hint = placementHint(risks);
  assert.match(hint, /\[0,1,0\] oak_button.*下方 \[0,0,0\] 末态为 dark_oak_slab.*bottom.*保留开关.*type=top/u);
  assert.match(hint, /\[1,1,0\] lever.*上方 \[1,2,0\] 末态为 stone_slab.*top.*type=bottom/u);
});

it('新旧开关判定同时启用也只计一次空气，旧版提示逐字保留', () => {
  const grid = gridOf([[0, 0, 0, 'lever[face=floor]']]);
  assert.deepEqual(measurePlacementRisks(grid, { checkControls: true }), [
    { kind: 'detachedControl', count: 1, examples: ['[0,0,0] lever[face=floor] 下方为空气'] },
  ]);
  const next = measurePlacementRisks(grid, { checkSurvival: true });
  assert.deepEqual(measurePlacementRisks(grid, { checkControls: true, checkSurvival: true }), next);
  assert.equal(next[0]?.count, 1);
  assert.match(placementHint(next), /下方 \[0,-1,0\] 末态为 air/u);
});

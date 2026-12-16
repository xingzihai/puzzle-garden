import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { parseState } from '@pg/core/block-state';

import { box, gridOf, ground, registry } from './fixtures.test.ts';
import { MAX_DROP, measureReach, measureRoute, walkingView, standableTester, standingFailureTester } from './reach.ts';
import type { RouteDiagnosis } from './reach.ts';

describe('measureRoute 诊断与原始动线分离', () => {
  it('下半砖出发的整格坐标爬升可能实际有 1.5 格。保留旧回执，现行动线另找平缓路径', () => {
    const a = { x: -9, y: 99, z: -15 };
    const b = { x: -8, y: 100, z: -15 };
    const c = { x: -8, y: 99, z: -16 };
    const d = { x: -9, y: 98, z: -16 };
    const grid = gridOf([
      [-9, 98, -15, 'polished_blackstone_slab'],
      [-8, 99, -15, 'deepslate_bricks'],
      [-8, 98, -16, 'polished_blackstone_slab[type=bottom]'],
    ]);
    const strict = { builtOnly: true, clearPassage: true };
    assert.equal(measureRoute(grid, registry, [a, b], { ...strict, clearPassage: 'v2' })[0]?.kind, 'walk');
    assert.equal(measureRoute(grid, registry, [a, b], { ...strict, clearPassage: 'v3' })[0]?.kind, 'unreachable');
    const issues: RouteDiagnosis[] = [];
    assert.equal(
      measureRoute(grid, registry, [a, b], { ...strict, onDiagnosis: (issue) => issues.push(issue) })[0]?.kind,
      'unreachable',
    );
    assert.deepEqual(issues, [{ kind: 'break', from: a, to: b, reason: 'too-high', surfaceDelta: 1.5 }]);
    assert.deepEqual(measureRoute(grid, registry, [b, a], strict), [{ kind: 'walk', steps: 1, drops: 1 }]);
    grid.set(-9, 97, -16, parseState(registry.table, 'stone_bricks'), 0, 0);
    const path: (typeof a)[] = [];
    measureRoute(grid, registry, [a, c], { ...strict, onPath: (cells) => path.push(...cells) });
    assert.deepEqual(path, [a, d, c]);
  });

  it('告示牌、吊牌和旗帜可以穿过，不能作脚下支承；诊断给出真实地面', () => {
    const a = { x: 0, y: 3, z: 0 };
    const floor = { x: 1, y: 3, z: 0 };
    const floating = { ...floor, y: 4 };
    const b = { x: 2, y: 3, z: 0 };
    for (const key of ['oak_sign', 'spruce_wall_sign', 'dark_oak_hanging_sign', 'white_banner', 'red_wall_banner']) {
      const grid = gridOf([
        [0, 2, 0, 'stone'],
        [1, 2, 0, 'stone'],
        [1, 3, 0, key],
        [2, 2, 0, 'stone'],
      ]);
      const opts = { builtOnly: true, clearPassage: true };
      const path: (typeof a)[] = [];
      measureRoute(grid, registry, [a, b], { ...opts, onPath: (cells) => path.push(...cells) });
      assert.deepEqual(path, [a, floor, b], key);
      assert.deepEqual(
        measureRoute(grid, registry, [a, floating], opts)[0],
        {
          kind: 'invalid',
          at: floating,
          reason: 'missing-support',
          nearbyY: [3],
        },
        key,
      );
      assert.equal(measureRoute(grid, registry, [a, floating], { ...opts, clearPassage: 'v3' })[0]?.kind, 'walk', key);
    }
  });

  it('有边壁的容器和非平整摆件不穿行、不垫脚，往返均绕行；旧回执可重放', () => {
    const a = { x: 0, y: 1, z: 0 };
    const b = { x: 2, y: 1, z: 0 };
    const middle = { x: 1, y: 1, z: 0 };
    const strict = { builtOnly: true, clearPassage: true };
    for (const key of [
      'cauldron',
      'water_cauldron',
      'lava_cauldron',
      'powder_snow_cauldron',
      'composter[level=8]',
      'hopper',
      'campfire',
      'soul_campfire',
      'end_rod',
      'lightning_rod',
      'chain',
      'bell',
      'brewing_stand',
      'lectern',
      'grindstone',
      'stonecutter',
      'amethyst_cluster',
      'pointed_dripstone',
      'cake',
      'oak_wall_hanging_sign',
    ]) {
      const grid = gridOf([
        [0, 0, 0, 'stone'],
        [1, 0, 0, 'stone'],
        [2, 0, 0, 'stone'],
        [1, 1, 0, key],
      ]);
      const above = { ...middle, y: 2 };
      assert.equal(measureRoute(grid, registry, [a, middle], strict)[0]?.kind, 'invalid', key);
      assert.equal(measureRoute(grid, registry, [a, above], strict)[0]?.kind, 'invalid', key);
      assert.equal(measureRoute(grid, registry, [a, b], strict)[0]?.kind, 'unreachable', key);
      if (key === 'cauldron' || key.startsWith('composter')) {
        assert.equal(measureRoute(grid, registry, [a, above], { ...strict, clearPassage: 'v3' })[0]?.kind, 'walk', key);
      }
      for (let x = 0; x <= 2; x++) grid.set(x, 0, 1, parseState(registry.table, 'stone'), 0, 0);
      const legs = measureRoute(grid, registry, [a, b, a], strict);
      assert.ok(
        legs.every((leg) => leg.kind === 'walk' && leg.steps === 4),
        key,
      );
    }
  });

  it('显式地表覆盖隐含地面，实体苔藓和杜鹃顶面可以站立', () => {
    const a = { x: 0, y: 1, z: 0 };
    const b = { ...a, x: 1 };
    for (const key of ['cauldron', 'composter', 'oak_sign', 'moss_block', 'azalea', 'flowering_azalea']) {
      const grid = gridOf([
        [0, 0, 0, 'stone'],
        [1, 0, 0, key],
      ]);
      const solid = key === 'moss_block' || key.endsWith('azalea');
      for (const builtOnly of [false, true]) {
        assert.equal(
          measureRoute(grid, registry, [a, b], { builtOnly, clearPassage: true })[0]?.kind,
          solid ? 'walk' : 'invalid',
          key,
        );
      }
    }
  });

  it('上半砖和双层砖需要整格跳跃净空。下半砖支持半格上台，但不能多跌半格', () => {
    const a = { x: 0, y: 4, z: 0 };
    const b = { x: 1, y: 5, z: 0 };
    const strict = { builtOnly: true, clearPassage: true };
    for (const type of ['bottom', 'top', 'double']) {
      const grid = gridOf([
        [0, 3, 0, 'stone'],
        [0, 6, 0, 'stone'],
        [1, 4, 0, `stone_slab[type=${type}]`],
        [-1, 0, 0, `stone_slab[type=${type}]`],
      ]);
      const down = { x: -1, y: 1, z: 0 };
      assert.equal(measureRoute(grid, registry, [a, b], strict)[0]?.kind, type === 'bottom' ? 'walk' : 'unreachable');
      assert.equal(
        measureRoute(grid, registry, [a, down], strict)[0]?.kind,
        type === 'bottom' ? 'unreachable' : 'walk',
      );
    }
  });

  it('严格净空绕过有碰撞的小摆件，也不把它们当垫脚石。旧口径不变', () => {
    const a = { x: 0, y: 1, z: 0 },
      b = { ...a, x: 2 };
    for (const key of ['lantern', 'soul_lantern', 'flower_pot', 'potted_fern', 'candle', 'white_candle']) {
      const grid = gridOf([
        [0, 0, 0, 'stone'],
        [1, 0, 0, 'stone'],
        [2, 0, 0, 'stone'],
        [1, 1, 0, key],
      ]);
      const options = { builtOnly: true, clearPassage: true };
      assert.equal(measureRoute(grid, registry, [a, b], options)[0]?.kind, 'unreachable', key);
      assert.equal(measureRoute(grid, registry, [a, { x: 1, y: 2, z: 0 }], options)[0]?.kind, 'invalid', key);
      if (key === 'potted_fern')
        assert.equal(measureRoute(grid, registry, [a, b], { builtOnly: true })[0]?.kind, 'walk');
      for (let x = 0; x <= 2; x++) grid.set(x, 0, 1, parseState(registry.table, 'stone'), 0, 0);
      const detour = measureRoute(grid, registry, [a, b], options)[0];
      assert.ok(detour?.kind === 'walk' && detour.steps === 4, key);
    }
  });
  it('仅成功段报告路径，含首尾及原段序号，跳落路径不能反走', () => {
    const grid = gridOf([
      [0, 6, 0, 'stone'],
      [1, 6, 0, 'stone'],
      [2, 3, 0, 'stone'],
    ]);
    const a = { x: 0, y: 7, z: 0 },
      b = { x: 2, y: 4, z: 0 };
    const points = [a, b, a, b];
    const paths: unknown[] = [];
    const hints: RouteDiagnosis[] = [];
    const legs = measureRoute(grid, registry, points, {
      builtOnly: true,
      onPath: (path, i) => paths.push([i, path]),
      onDiagnosis: (hint) => hints.push(hint),
    });
    assert.deepEqual(legs, measureRoute(grid, registry, points, { builtOnly: true }));
    const walked = [a, { x: 1, y: 7, z: 0 }, b];
    assert.deepEqual(paths, [
      [0, walked],
      [2, walked],
    ]);
    assert.equal(legs[1]?.kind, 'unreachable');
    assert.equal(hints[0]?.kind, 'break');
    assert.equal(hints[0].reason, 'too-high');
  });

  it('同列能站但连不上时，选择两端间能实走的邻列，原路点仍然无效', () => {
    const grid = gridOf([
      [0, 7, 0, 'stone'],
      [1, 7, 0, 'stone'],
      [2, 7, 0, 'stone'],
      [1, 9, 1, 'stone'],
    ]);
    const from = { x: 0, y: 8, z: 0 },
      to = { x: 2, y: 8, z: 0 };
    const requested = { x: 1, y: 8, z: 1 };
    const hints: RouteDiagnosis[] = [];
    const legs = measureRoute(grid, registry, [from, requested, to], {
      builtOnly: true,
      onDiagnosis: (hint) => hints.push(hint),
    });
    assert.deepEqual(
      legs.map((leg) => leg.kind),
      ['invalid', 'invalid'],
    );
    assert.equal(hints.length, 1);
    const hint = hints[0];
    assert.equal(hint?.kind, 'candidate');
    assert.deepEqual(hint.at, { x: 1, y: 8, z: 0 });
    assert.deepEqual(hint.path, [from, hint.at, to]);
    assert.ok(
      measureRoute(grid, registry, hint.path, { builtOnly: true }).every(
        (leg) => leg.kind === 'walk' && leg.steps === 1,
      ),
    );
  });

  it('起点无效时反查单向路径，不能把只能从高处跳下的低点当作上行起点', () => {
    const grid = gridOf([
      [0, 4, 0, 'stone'],
      [1, 7, 0, 'stone'],
      [2, 7, 0, 'stone'],
    ]);
    const requested = { x: 0, y: 6, z: 0 },
      goal = { x: 2, y: 8, z: 0 };
    const hints: RouteDiagnosis[] = [];
    measureRoute(grid, registry, [requested, goal], { builtOnly: true, onDiagnosis: (hint) => hints.push(hint) });
    const hint = hints[0];
    assert.equal(hint?.kind, 'candidate');
    assert.deepEqual(hint.path, [{ x: 1, y: 8, z: 0 }, goal]);
  });

  it('跳跃卡头时指出实际跳跃净空格，严格保留原段的不可达回执', () => {
    const grid = gridOf([
      [0, 6, 0, 'stone'],
      [0, 9, 0, 'stone'],
      [1, 7, 0, 'stone'],
    ]);
    const from = { x: 0, y: 7, z: 0 },
      to = { x: 1, y: 8, z: 0 };
    const hints: RouteDiagnosis[] = [];
    const legs = measureRoute(grid, registry, [from, to], { builtOnly: true, onDiagnosis: (hint) => hints.push(hint) });
    assert.deepEqual(legs, [{ kind: 'unreachable', closest: from }]);
    assert.deepEqual(hints, [{ kind: 'break', from, to, reason: 'no-headroom', block: { x: 0, y: 9, z: 0 } }]);
  });
});

it('站立诊断与通行判定一致，区分低标高、支承不足、实际挡路方块和可穿过的门与薄毯', () => {
  const grid = gridOf([
    [0, 1, 0, 'white_carpet'],
    [1, 1, 0, 'oak_door'],
    [2, 1, 0, 'stone'],
    [3, 2, 0, 'stone'],
    [4, 0, 0, 'oak_fence'],
  ]);
  const failureAt = standingFailureTester(grid, registry);
  const canStand = standableTester(grid, registry);
  for (const [x, y, expected] of [
    [0, 1, null],
    [1, 1, null],
    [2, 1, 1],
    [2, 2, null],
    [3, 1, 2],
    [4, 1, 0],
    [0, 2, 'missing-support'],
    [5, 0, 'below-ground'],
  ] as const) {
    const point = { x, y, z: 0 };
    assert.equal(failureAt(point), expected);
    assert.equal(canStand(point), expected === null);
  }
});

/** 直跑楼梯：从 (0,1,z0) 起每级 +1，共 n 级，沿 +x 方向。 */
function straightStair(n: number, block = 'oak_stairs[facing=east]'): [number, number, number, string][] {
  const out: [number, number, number, string][] = [];
  for (let i = 0; i < n; i += 1) {
    out.push([i, i + 1, 0, block]);
    for (let y = 1; y <= i; y += 1) out.push([i, y, 0, 'stone']);
  }
  return out;
}

describe('measureReach：好样本', () => {
  it('空网格', () => {
    const r = measureReach(gridOf([]), registry, { targets: [{ x: 0, y: 1, z: 0 }] });
    assert.equal(r.standable, 0);
    assert.equal(r.maxReachedY, undefined);
    assert.deepEqual(r.targets, [{ cell: { x: 0, y: 1, z: 0 }, reached: false }]);
  });

  it('平地可达，最高站立高度为 1', () => {
    const r = measureReach(gridOf(ground(2)), registry);
    assert.equal(r.maxReachedY, 1);
    assert.equal(r.reached, r.standable);
    assert.deepEqual(r.blockers, []);
  });

  it('逐级 +1 的直跑楼梯能走到顶', () => {
    const g = gridOf([...ground(2), ...straightStair(6)]);
    const r = measureReach(g, registry, { targets: [{ x: 5, y: 7, z: 0 }] });
    assert.equal(r.maxReachedY, 7);
    assert.deepEqual(r.targets[0]?.reached, true);
  });

  it('实心块也能一级一级跳上去（头顶有空间时）', () => {
    const g = gridOf([...ground(2), ...straightStair(4, 'stone')]);
    assert.equal(measureReach(g, registry).maxReachedY, 5);
  });

  it('可穿过的方块不挡人，也不能站：草、地毯、开着的门', () => {
    const g = gridOf([
      ...ground(3),
      ...box(-1, 1, -1, 1, 1, 1, 'grass'),
      [2, 1, 2, 'white_carpet'],
      [0, 1, 3, 'oak_door'],
    ]);
    const r = measureReach(g, registry, { targets: [{ x: 0, y: 1, z: 0 }] });
    assert.equal(r.targets[0]?.reached, true);
    assert.equal(r.maxReachedY, 1);
  });

  it('下落不超过 3 格', () => {
    // 一座 4 高的台，台顶用楼梯上去；台的另一侧是 3 格落差与 4 格落差两个平台
    assert.equal(MAX_DROP, 3);
    const g = gridOf([
      ...ground(8),
      ...straightStair(4),
      ...box(4, 1, -1, 5, 4, 1, 'stone'), // 台顶站立高度 5
      ...box(6, 1, -1, 6, 1, 1, 'stone'), // 站立高度 2：从 5 落 3 格
      ...box(4, 1, -4, 5, 0, -3, 'stone'), // 地面高度 1 的一块：从 5 落 4 格（但地面本身从外面能走到）
    ]);
    const r = measureReach(g, registry, { targets: [{ x: 6, y: 2, z: 0 }] });
    assert.equal(r.targets[0]?.reached, true);
  });
});

describe('measureReach：坏样本', () => {
  it('一次高 2 格上不去，报 too-high', () => {
    const g = gridOf([...ground(3), ...box(1, 1, -1, 2, 2, 1, 'stone')]);
    const r = measureReach(g, registry, { targets: [{ x: 1, y: 3, z: 0 }] });
    assert.equal(r.targets[0]?.reached, false);
    assert.equal(r.maxReachedY, 1);
    assert.equal(r.maxStandableY, 3);
    assert.ok(r.blockers.some((b) => b.reason === 'too-high' && b.to.y === 3));
  });

  it('要跳的台阶被楼板盖住头顶：报 no-headroom 并给出挡路方块', () => {
    // 实心块台阶：站立点 (i, i + 2, 0)。从 (1, 3) 跳到 (2, 4) 需要 (1, 5) 是空的，在那里放一块楼板
    const g = gridOf([...ground(4), ...straightStair(4, 'stone'), [1, 5, 0, 'oak_planks']]);
    const r = measureReach(g, registry, { targets: [{ x: 3, y: 5, z: 0 }] });
    assert.equal(r.targets[0]?.reached, false);
    assert.equal(r.maxReachedY, 3);
    const b = r.blockers.find((x) => x.reason === 'no-headroom');
    assert.deepEqual(b?.block, { x: 1, y: 5, z: 0, block: 'oak_planks', call: 0 });
  });

  it('楼梯方块上一级不用跳：同样的楼板下仍能走上去', () => {
    const g = gridOf([...ground(4), ...straightStair(4), [1, 5, 0, 'oak_planks']]);
    const r = measureReach(g, registry, { targets: [{ x: 3, y: 5, z: 0 }] });
    assert.equal(r.targets[0]?.reached, true);
  });

  it('栅栏高 1.5：挡人、不能站，也不能从它上面跨过去', () => {
    const fence = box(-3, 1, -3, 3, 1, 3, 'oak_fence').filter(([x, , z]) => Math.abs(x) === 3 || Math.abs(z) === 3);
    const g = gridOf([...ground(5), ...fence]);
    const r = measureReach(g, registry, { targets: [{ x: 0, y: 1, z: 0 }] });
    assert.equal(r.targets[0]?.reached, false);
  });

  /**
   * 一个 3×3 的实心高台（顶面站立 y = h + 1），四周地面之外用高 2 的墙围住，墙内只有高台一处可站；
   * 高台旁边挖一口井：井底一格，井壁把它与其他地方隔开。唯一进出井底的办法是从高台顶跳下去。
   */
  function platformWithWell(h: number): ReturnType<typeof gridOf> {
    const cells: [number, number, number, string][] = [
      ...box(-1, 0, -1, 1, h, 1, 'stone'), // 高台（含 y = 0）
      ...box(2, 0, 0, 2, 0, 0, 'stone'), // 井底地面（站立 y = 1）
      // 井壁：把 (2, *, 0) 这一列与外界隔开，高到高台顶面以上
      ...box(3, 0, -1, 3, h + 2, 1, 'stone'),
      ...box(2, 0, -1, 2, h + 2, -1, 'stone'),
      ...box(2, 0, 1, 2, h + 2, 1, 'stone'),
      // 高台其余三边也围上墙，只留顶面；再用楼梯从外面上到顶面
      ...straightStair(h).map(([x, y, z, b]) => [x - h - 1, y, z, b] as [number, number, number, string]),
    ];
    return gridOf([...box(-12, 0, -4, 5, 0, 4, 'grass_block'), ...cells]);
  }

  it('下落超过 3 格：报 too-far-down', () => {
    const g = platformWithWell(4); // 顶面站立 y = 5，井底站立 y = 1：落差 4
    const r = measureReach(g, registry, {
      targets: [
        { x: 2, y: 1, z: 0 },
        { x: 0, y: 5, z: 0 },
      ],
    });
    assert.deepEqual(
      r.targets.map((t) => t.reached),
      [false, true],
    );
    assert.ok(r.blockers.some((b) => b.reason === 'too-far-down' && b.to.x === 2 && b.to.y === 1));
  });

  it('落差 3 格以内可以跳下去', () => {
    const g = platformWithWell(3); // 顶面 y = 4，井底 y = 1：落差 3
    const r = measureReach(g, registry, { targets: [{ x: 2, y: 1, z: 0 }] });
    assert.equal(r.targets[0]?.reached, true);
  });

  it('下落时目标上方被挡：报 no-headroom', () => {
    // 井里 y = 3 有一块悬挑贴着井壁（在 z = -1 那侧），井底站立点 (2, 1, 0) 头顶 (2, 2..3) 是空的，
    // 但从高台顶 (1, 4, 0) 走过去要经过 (2, 4, 0) 和 (2, 5, 0) 才能落下，在 (2, 4, 0) 放一块挡住
    const base = platformWithWell(3);
    base.set(2, 4, 0, parseState(registry.table, 'oak_planks'), 0, 0);
    const r = measureReach(base, registry, { targets: [{ x: 2, y: 1, z: 0 }] });
    assert.equal(r.targets[0]?.reached, false);
    const b = r.blockers.find((x) => x.to.x === 2 && x.to.y === 1);
    assert.equal(b!.reason, 'no-headroom');
    assert.deepEqual(b!.block, { x: 2, y: 4, z: 0, block: 'oak_planks', call: 0 });
  });
});

describe('measureReach：确定性', () => {
  it('blockers 按目标高度降序，最多 20 个', () => {
    const pillars: [number, number, number, string][] = [];
    for (let i = 0; i < 30; i += 1) pillars.push(...box(i * 3, 1, 0, i * 3, 1 + (i % 4), 0, 'stone'));
    const r = measureReach(gridOf([...box(-2, 0, -2, 95, 0, 2, 'grass_block'), ...pillars]), registry);
    assert.ok(r.blockers.length <= 20);
    const ys = r.blockers.map((b) => b.to.y);
    assert.deepEqual(
      ys,
      [...ys].sort((a, b) => b - a),
    );
  });
});

it('沿线视高避开紧贴的门板与迎面上坡，不增补路点，没有开阔处时固定最早可用视线', () => {
  const grid = gridOf([
    [0, 3, 0, 'oak_door[half=upper]'],
    [1, 3, 0, 'stone'],
    [2, 3, 0, 'stone'],
  ]);
  const steps = [0, 1, 2, 3, 4].map((x) => ({ x, y: 2, z: 0 }));
  assert.deepEqual(walkingView(grid, steps), { at: [3, 2, 0], next: [4, 2, 0], offset: 3, clear: 3 });
  assert.equal(walkingView(grid, steps.slice(0, 3))?.offset, 0);
  assert.equal(
    walkingView(grid, [
      { x: 0, y: 2, z: 0 },
      { x: 2, y: 2, z: 0 },
    ]),
    undefined,
  );
  assert.equal(walkingView(grid, []), undefined);
});

/**
 * 建筑质量事实（纯函数）：空网格、单块、双翼挑檐、坡/平屋面、洞口对齐、平移不变与确定性。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { BlockRegistry } from '@pg/blocks/registry';
import { parseState } from '@pg/core/block-state';
import { createGrid } from '@pg/core/grid';
import type { Grid } from '@pg/core/grid';
import { createWorld, rect } from '@pg/geometry';

import { gridOf, registry } from './fixtures.test.ts';
import {
  QUALITY_FACTS_MAX_LINES,
  formatQualityFacts,
  luminanceBandOfRgb,
  measureQualityFacts,
  qualityFactLines,
} from './quality-facts.ts';
import type { QualityFacts } from './quality-facts.ts';

function setBlock(grid: Grid, x: number, y: number, z: number, block: string, call = 0, part = 0): void {
  grid.set(x, y, z, parseState(registry.table, block), part, call);
}

function setBox(
  grid: Grid,
  x0: number,
  y0: number,
  z0: number,
  x1: number,
  y1: number,
  z1: number,
  block: string,
  call = 0,
  part = 0,
): void {
  for (let x = x0; x <= x1; x += 1) {
    for (let y = y0; y <= y1; y += 1) {
      for (let z = z0; z <= z1; z += 1) setBlock(grid, x, y, z, block, call, part);
    }
  }
}

function linesOf(facts: QualityFacts): string[] {
  return [...qualityFactLines(facts)];
}

type TestWorld = ReturnType<typeof createWorld>['world'];
function storeyHall(w: TestWorld, maxX: number, maxZ: number) {
  return w.walls({
    footprint: rect(0, 0, maxX, maxZ),
    y: 1,
    storeys: { count: 2, height: 4 },
    thickness: 1,
    material: 'stone_bricks',
  });
}
describe('measureQualityFacts 基础', () => {
  it('区分吊灯和座灯的承托方向，侧墙与花盆不能替代承托', () => {
    const grid = createGrid(registry.table);
    setBlock(grid, 0, 1, 0, 'potted_allium');
    setBlock(grid, 0, 2, 0, 'lantern');
    setBlock(grid, 1, 2, 0, 'stone');
    setBlock(grid, 2, 2, 0, 'lantern[hanging=true]');
    setBlock(grid, 1, 1, 0, 'lantern[hanging=true]');
    setBlock(grid, 1, 3, 0, 'lantern');
    const facts = measureQualityFacts(grid, registry);
    assert.ok(facts);
    assert.deepEqual(facts.lanternSupport, {
      count: 2,
      examples: ['[0,2,0] 下方为 potted_allium', '[2,2,0] 上方为 air'],
    });
    assert.match(formatQualityFacts(facts), /灯笼承托需复核 2 处/u);
  });

  it('按半砖实际接触面核对座灯、吊灯与花盆，缺省状态和显式 bottom 一致', () => {
    for (const type of ['', '[type=bottom]', '[type=top]', '[type=double]', '[waterlogged=true]']) {
      const grid = createGrid(registry.table);
      setBlock(grid, 4, 5, 6, 'smooth_quartz_slab' + type);
      setBlock(grid, 4, 6, 6, 'lantern');
      setBlock(grid, 4, 4, 6, 'soul_lantern[hanging=true]');
      setBlock(grid, 5, 5, 6, 'oak_slab' + type);
      setBlock(grid, 5, 6, 6, 'potted_allium');
      const facts = measureQualityFacts(grid, registry);
      assert.ok(facts);
      if (type === '[type=double]') {
        assert.equal(facts.lanternSupport, undefined);
        assert.equal(facts.potSupport, undefined);
      } else if (type === '[type=top]') {
        assert.deepEqual(facts.lanternSupport, {
          count: 1,
          examples: ['[4,4,6] 上方为 smooth_quartz_slab[type=top]，相隔 0.5 格'],
        });
        assert.equal(facts.potSupport, undefined);
      } else {
        assert.deepEqual(facts.lanternSupport, {
          count: 1,
          examples: ['[4,6,6] 下方为 smooth_quartz_slab[type=bottom]，相隔 0.5 格'],
        });
        assert.deepEqual(facts.potSupport, {
          count: 1,
          examples: ['[5,6,6] 下方为 oak_slab[type=bottom]，相隔 0.5 格'],
        });
        assert.match(formatQualityFacts(facts), /相隔 0\.5 格/u);
      }
    }
  });

  it('空网格返回 undefined 不抛；单块只报明度与体量；缺颜色数据不抛', () => {
    assert.equal(measureQualityFacts(createGrid(registry.table), registry), undefined);

    assert.equal(luminanceBandOfRgb(0x000000), 'dark');
    assert.equal(luminanceBandOfRgb(0xffffff), 'bright');

    const one = gridOf([[0, 0, 0, 'white_concrete']]);
    const facts = measureQualityFacts(one, registry);
    assert.ok(facts !== undefined);
    assert.equal(facts.totalCells, 1);
    assert.equal(facts.luminance.totalCells, 1);
    assert.equal(facts.luminance.bands.find((b) => b.band === 'bright')?.cells, 1);
    assert.equal(facts.luminance.bands.reduce((sum, b) => sum + b.cells, 0) + facts.luminance.unclassifiedCells, 1);
    assert.equal(facts.walls, undefined);
    assert.equal(facts.openings, undefined);
    assert.equal(facts.roofs, undefined);
    assert.deepEqual(
      facts.massing === undefined
        ? undefined
        : {
            spanX: facts.massing.spanX,
            spanZ: facts.massing.spanZ,
            heightCells: facts.massing.heightCells,
            connectedComponents: facts.massing.connectedComponents,
            gridParts: facts.massing.gridParts,
          },
      { spanX: 1, spanZ: 1, heightCells: 1, connectedComponents: 1, gridParts: 0 },
    );
    const lines = linesOf(facts);
    assert.ok(lines.length <= QUALITY_FACTS_MAX_LINES);
    const text = formatQualityFacts(facts);
    assert.ok(text.includes('质量·明度'));
    assert.ok(text.includes('质量·体量'));
    assert.doesNotMatch(text, /通过|不合格|应当|必须修/);

    // registry 查不到方块（缺数据）时归类为无颜色并跳过墙面，不抛给调用方。
    const fakeRegistry = { get: () => undefined } as unknown as BlockRegistry;
    const missing = measureQualityFacts(one, fakeRegistry);
    assert.ok(missing !== undefined);
    assert.equal(missing.luminance.unclassifiedCells, 1);
    assert.equal(
      missing.luminance.bands.reduce((sum, b) => sum + b.cells, 0),
      0,
    );
    assert.equal(missing.walls, undefined);
    assert.equal(missing.massing?.cells, 1);
  });

  it('双翼挑檐：footprint/连通体/部件数只统计非 roof 调用，不把挑檐算进 footprint', () => {
    const grid = createGrid(registry.table);
    const main = grid.definePart('main');
    const wing = grid.definePart('wing');
    const walls = grid.defineCall('walls', 12, { material: 'stone_bricks' });
    // 双翼 + 中间连廊：x 0..11、z 0..4、y 1..3，全部 6-面连通。
    setBox(grid, 0, 1, 0, 4, 3, 4, 'stone_bricks', walls, main);
    setBox(grid, 7, 1, 0, 11, 3, 4, 'oak_planks', walls, wing);
    setBox(grid, 5, 1, 1, 6, 3, 3, 'stone_bricks', walls, main);
    const roof = grid.defineCall('roof', 20, { kind: 'flat' });
    // 屋面调用覆盖到 x -3..14、z -2..6，若算进体量会变成 18×9。
    setBox(grid, -3, 4, -2, 14, 4, 6, 'deepslate_tiles', roof, main);

    const facts = measureQualityFacts(grid, registry);
    assert.ok(facts !== undefined);
    const massing = facts.massing;
    assert.ok(massing !== undefined);
    assert.equal(massing.cells, 168);
    assert.equal(massing.spanX, 12);
    assert.equal(massing.spanZ, 5);
    assert.equal(massing.minX, 0);
    assert.equal(massing.maxX, 11);
    assert.equal(massing.minZ, 0);
    assert.equal(massing.maxZ, 4);
    assert.equal(massing.heightCells, 3);
    assert.equal(massing.minY, 1);
    assert.equal(massing.maxY, 3);
    assert.equal(massing.footprintColumns, 56);
    assert.equal(massing.connectedComponents, 1);
    assert.equal(massing.gridParts, 2);
    const text = formatQualityFacts(facts);
    assert.ok(text.includes('footprint x 12 × z 5 格'));
    assert.ok(text.includes('6-连通体 1 个'));
    assert.ok(text.includes('部件表 2 项'));
    assert.ok(!text.includes('18 × 9'));
  });

  it('两个不连通体量计为两个 6-连通体', () => {
    const grid = gridOf([
      [0, 1, 0, 'stone'],
      [0, 2, 0, 'stone'],
      [5, 1, 0, 'stone'],
      [5, 2, 0, 'stone'],
    ]);
    const facts = measureQualityFacts(grid, registry);
    assert.ok(facts?.massing !== undefined);
    assert.equal(facts.massing.connectedComponents, 2);
    assert.equal(facts.massing.spanX, 6);
    assert.equal(facts.massing.heightCells, 2);
  });
});

describe('measureQualityFacts 地上主连通体与截面', () => {
  it('地坪、地下与流体不拉大主连通体，屋面仍计入主连通体，原体量口径保持不变', () => {
    const grid = createGrid(registry.table);
    setBox(grid, -12, 0, -9, 12, 0, 9, 'stone');
    setBlock(grid, 13, -2, 8, 'stone');
    setBox(grid, -5, 1, 3, 5, 1, 3, 'water');
    assert.equal(measureQualityFacts(grid, registry)?.body, undefined);
    setBox(grid, -1, 1, -1, 1, 2, 1, 'glass');
    const roof = grid.defineCall('roof', 2, { kind: 'flat' });
    setBox(grid, -2, 3, -1, 2, 3, 1, 'stone', roof);
    setBlock(grid, 8, 1, 3, 'stone');
    setBox(grid, 2, 1, 0, 7, 1, 0, 'water');
    const facts = measureQualityFacts(grid, registry);
    assert.ok(facts?.body);
    assert.equal(facts.massing?.spanX, 26);
    assert.equal(facts.massing.maxY, 2);
    const { body } = facts;
    assert.deepEqual(body.bounds, { min: [-2, 1, -1], max: [2, 3, 1] });
    assert.deepEqual(body.boundsAll, { min: [-2, 1, -1], max: [8, 3, 3] });
    assert.deepEqual([body.spanX, body.heightCells, body.spanZ], [5, 3, 3]);
    assert.deepEqual([body.cells, body.totalCells, body.connectedComponents, body.secondCells], [33, 34, 2, 1]);
    assert.equal(body.smallDetachedCount, 0);
    assert.match(formatQualityFacts(facts), /地上主连通体.*33\/34.*5×3×3/);
  });

  it('悬浮主体与次大组、离地独立小组分开描述，对角接触和等规模组不随写入顺序变化', () => {
    const pieces = [
      [-24, 12, 0, 2],
      [21, 12, 0, 2],
      [-21, 13, 1, 1],
      [25, 20, 0, 0],
    ] as const;
    const measure = (reverse: boolean) => {
      const grid = createGrid(registry.table);
      for (const [x, y, z, width] of reverse ? [...pieces].reverse() : pieces)
        setBox(grid, x, y, z, x + width, y, z, 'stone');
      return measureQualityFacts(grid, registry);
    };
    const facts = measure(false);
    assert.ok(facts?.body);
    assert.deepEqual(measure(true), facts);
    const { body } = facts;
    assert.equal(body.connectedComponents, 4);
    assert.deepEqual(body.bounds, { min: [-24, 12, 0], max: [-22, 12, 0] });
    assert.equal(body.secondCells, 3);
    assert.deepEqual(body.secondAnchor, [21, 12, 0]);
    assert.equal(body.smallDetachedCount, 3);
    assert.deepEqual(body.smallDetachedExamples, [
      [21, 12, 0],
      [-21, 13, 1],
    ]);
    assert.doesNotMatch(formatQualityFacts(facts), /非法|悬浮错误|不合格|必须修/);
  });

  it('两个较大离地构件分别给出主体范围和次大组内的真坐标', () => {
    const grid = createGrid(registry.table);
    setBox(grid, -1, 9, -1, 1, 9, 1, 'stone');
    setBox(grid, 2, 11, 2, 3, 12, 3, 'glass');
    const facts = measureQualityFacts(grid, registry);
    assert.ok(facts?.body);
    assert.equal(facts.body.smallDetachedCount, 0);
    assert.match(formatQualityFacts(facts), /次大 8 格，最低格 \[2,11,2\]/);
  });

  it('逐格比较方块状态和位置，同格数不同构造不误报，重复片段按实际范围定位', () => {
    const grid = createGrid(registry.table);
    setBox(grid, 1, 4, 1, 3, 10, 3, 'oak_log[axis=y]');
    const read = () => measureQualityFacts(grid, registry)?.body?.repeat;
    assert.deepEqual(read(), { axis: 'y', start: 4, end: 10, cellsPerSlice: 9 });
    setBlock(grid, 2, 7, 2, 'oak_log[axis=x]');
    assert.equal(read(), undefined);
    setBlock(grid, 2, 7, 2, 'air');
    setBlock(grid, 2, 7, 4, 'oak_log[axis=y]');
    assert.equal(read(), undefined);
    setBox(grid, 1, 11, 1, 3, 11, 3, 'oak_log[axis=y]');
    assert.deepEqual(read(), { axis: 'y', start: 8, end: 11, cellsPerSlice: 9 });
    for (const axis of ['x', 'z'] as const) {
      const flat = createGrid(registry.table);
      setBox(flat, -8, 2, -8, axis === 'x' ? 2 : -6, 4, axis === 'z' ? 2 : -6, 'glass');
      assert.deepEqual(measureQualityFacts(flat, registry)?.body?.repeat, {
        axis,
        start: -8,
        end: 2,
        cellsPerSlice: 9,
      });
    }
  });

  it('大跨度稀疏坐标不按虚空体积分配，屋面独占的网格仍可描述主体', () => {
    const grid = createGrid(registry.table);
    const roof = grid.defineCall('roof', 1, { kind: 'flat' });
    setBlock(grid, -30_000_000, 1, -30_000_000, 'stone', roof);
    setBlock(grid, 30_000_000, 2047, 30_000_000, 'stone', roof);
    setBlock(grid, 30_000_000, 2047, 29_999_999, 'stone', roof);
    const facts = measureQualityFacts(grid, registry);
    assert.ok(facts?.body);
    assert.equal(facts.massing, undefined);
    assert.equal(facts.body.cells, 2);
    assert.equal(facts.body.connectedComponents, 2);
    assert.match(formatQualityFacts(facts), /地上主连通体.*2\/3/);
    assert.ok(qualityFactLines(facts).length <= QUALITY_FACTS_MAX_LINES);
  });
});

describe('measureQualityFacts 屋面与平墙', () => {
  it('坡顶/平顶按 roof 调用分别报顶面高度范围与平面范围；空 roof 调用跳过', () => {
    const grid = createGrid(registry.table);
    const flat = grid.defineCall('roof', 4, { kind: 'flat' });
    for (let x = 0; x <= 2; x += 1) for (let z = 0; z <= 2; z += 1) setBlock(grid, x, 5, z, 'stone', flat);
    // 平屋面下方多一层：顶面仍只取每列最高格。
    setBlock(grid, 0, 4, 0, 'stone', flat);

    const pitched = grid.defineCall('roof', 8, { kind: 'gable' });
    const tops = [4, 5, 6, 5, 4];
    for (let i = 0; i < tops.length; i += 1) {
      const y = tops[i] ?? 4;
      for (let z = 0; z <= 1; z += 1) setBlock(grid, 5 + i, y, z, 'oak_planks', pitched);
    }
    // 同一列下方补一格：顶面取最高格，不改变檐口/屋脊。
    setBlock(grid, 7, 3, 0, 'oak_planks', pitched);

    grid.defineCall('roof', 12, { kind: 'flat' });

    const facts = measureQualityFacts(grid, registry);
    assert.ok(facts?.roofs !== undefined);
    const roofs = facts.roofs.items;
    assert.equal(roofs.length, 2);
    const flatFact = roofs[0];
    const pitchedFact = roofs[1];
    assert.ok(flatFact !== undefined && pitchedFact !== undefined);
    assert.equal(flatFact.callId, flat);
    assert.equal(flatFact.topCells, 9);
    assert.equal(flatFact.eaveY, 5);
    assert.equal(flatFact.ridgeY, 5);
    assert.equal(flatFact.riseCells, 0);
    assert.equal(flatFact.form, 'flat');
    assert.deepEqual([flatFact.minX, flatFact.maxX, flatFact.minZ, flatFact.maxZ], [0, 2, 0, 2]);
    assert.equal(pitchedFact.callId, pitched);
    assert.equal(pitchedFact.topCells, 10);
    assert.equal(pitchedFact.eaveY, 4);
    assert.equal(pitchedFact.ridgeY, 6);
    assert.equal(pitchedFact.riseCells, 2);
    assert.equal(pitchedFact.form, 'pitched');
    assert.deepEqual([pitchedFact.minX, pitchedFact.maxX, pitchedFact.minZ, pitchedFact.maxZ], [5, 9, 0, 1]);

    const text = formatQualityFacts(facts);
    assert.ok(text.includes('平顶 y=5'));
    assert.ok(text.includes('高差 2'));
    assert.ok(text.includes(`roof#${String(flat)}`));
    assert.ok(!text.includes(`roof#12`));
  });

  it('最大同材质平墙 Top3 按连通实体格降序；地面与屋顶调用不计入', () => {
    const grid = createGrid(registry.table);
    const walls = grid.defineCall('walls', 2, {});
    // 三面不同面积的石墙（独立平面）：9、6、4 格。
    setBox(grid, 0, 1, 0, 2, 3, 0, 'stone_bricks', walls); // 3×3 = 9
    setBox(grid, 5, 1, 0, 7, 2, 0, 'oak_planks', walls); // 3×2 = 6
    setBox(grid, 10, 1, 0, 11, 2, 0, 'stone_bricks', walls); // 2×2 = 4
    // 水平地面与 roof 调用：即使同材质且面大，也不应排进平墙。
    const floor = grid.defineCall('floorPlate', 3, {});
    setBox(grid, 0, 0, 0, 20, 0, 20, 'stone_bricks', floor);
    const roof = grid.defineCall('roof', 4, {});
    setBox(grid, 0, 10, 0, 20, 10, 20, 'stone_bricks', roof);

    const facts = measureQualityFacts(grid, registry);
    assert.ok(facts !== undefined);
    const top = facts.walls?.top ?? [];
    assert.equal(top.length, 3);
    assert.deepEqual(
      top.map((w) => [w.material, w.cells, w.widthCells, w.heightCells]),
      [
        ['stone_bricks', 9, 3, 3],
        ['oak_planks', 6, 3, 2],
        ['stone_bricks', 4, 2, 2],
      ],
    );
    const first = top[0];
    assert.ok(first !== undefined);
    assert.equal(first.axis, 'x');
    assert.equal(first.plane, 0);
    assert.deepEqual(first.bounds, { min: [0, 1, 0], max: [2, 3, 0] });
    assert.ok(formatQualityFacts(facts).includes('质量·平墙 Top3'));
  });
});

describe('measureQualityFacts 洞口', () => {
  it('窗台/窗顶对齐、开口宽与同面净距；框材料不放大洞口', () => {
    const grid = createGrid(registry.table);
    const windowCall = grid.defineCall('opening', 6, {
      at: 0,
      fill: 'glass',
      height: 2,
      kind: 'window',
      side: 'south',
      width: 2,
    });
    // 同一调用里两扇 2×2 窗（x 0..1 与 4..5），同面净距 2。
    for (const startX of [0, 4]) {
      for (let x = startX; x <= startX + 1; x += 1) {
        for (let y = 3; y <= 4; y += 1) setBlock(grid, x, y, 2, 'glass', windowCall);
      }
    }
    // 框材料（spruce_log）属于 opening 调用但不是 fill，不计入洞口宽高。
    for (let x = -1; x <= 6; x += 1) {
      setBlock(grid, x, 2, 3, 'spruce_log', windowCall);
      setBlock(grid, x, 5, 3, 'spruce_log', windowCall);
    }
    for (let y = 3; y <= 4; y += 1) {
      setBlock(grid, -1, y, 3, 'spruce_log', windowCall);
      setBlock(grid, 2, y, 3, 'spruce_log', windowCall);
      setBlock(grid, 3, y, 3, 'spruce_log', windowCall);
      setBlock(grid, 6, y, 3, 'spruce_log', windowCall);
    }
    const doorCall = grid.defineCall('opening', 9, {
      at: 0,
      fill: 'air',
      height: 3,
      kind: 'door',
      side: 'east',
      width: 1,
    });
    for (let y = 1; y <= 3; y += 1) setBlock(grid, 8, y, 0, 'air', doorCall);

    const facts = measureQualityFacts(grid, registry);
    assert.ok(facts !== undefined);
    const openings = facts.openings;
    assert.ok(openings !== undefined);
    assert.equal(openings.count, 3);
    assert.equal(openings.windowCount, 2);
    assert.equal(openings.doorCount, 1);
    assert.equal(openings.otherCount, 0);
    assert.deepEqual(openings.widthCells, { min: 1, max: 2, distinct: [1, 2] });
    assert.deepEqual(openings.windows, {
      count: 2,
      sillAligned: true,
      headAligned: true,
      sillMin: 3,
      sillMax: 3,
      sillDistinct: [3],
      headMin: 5,
      headMax: 5,
      headDistinct: [5],
    });
    assert.deepEqual(openings.spacings, [2]);
    const door = openings.items.find((o) => o.subtype === 'door');
    assert.ok(door !== undefined);
    assert.equal(door.widthCells, 1);
    assert.equal(door.heightCells, 3);
    assert.equal(door.sillY, 1);
    assert.equal(door.headY, 4);
    assert.equal(door.axis, 'z');

    const text = formatQualityFacts(facts);
    assert.ok(text.includes('质量·洞口：共 3 处（窗 2、门 1）'));
    assert.ok(text.includes('窗台对齐 y=3'));
    assert.ok(text.includes('窗顶对齐 y=5'));
    assert.ok(text.includes('同面净距 2 格'));
  });

  it('窗台/窗顶不齐时给范围和不同值数；单窗不声称对齐', () => {
    const grid = createGrid(registry.table);
    const callId = grid.defineCall('opening', 3, {
      fill: 'glass',
      height: 2,
      kind: 'window',
      side: 'south',
      width: 2,
    });
    for (let x = 0; x <= 1; x += 1) {
      for (let y = 3; y <= 4; y += 1) setBlock(grid, x, y, 1, 'glass', callId);
      for (let y = 4; y <= 6; y += 2) setBlock(grid, x + 4, y, 1, 'glass', callId);
    }
    // 第二扇为 x 4..5、y 4..6（高 3，窗台 4，窗顶 7）。
    setBlock(grid, 4, 5, 1, 'glass', callId);
    setBlock(grid, 5, 5, 1, 'glass', callId);

    const facts = measureQualityFacts(grid, registry);
    assert.ok(facts !== undefined);
    const openings = facts.openings;
    assert.ok(openings !== undefined);
    assert.equal(openings.windows.count, 2);
    assert.equal(openings.windows.sillAligned, false);
    assert.equal(openings.windows.headAligned, false);
    assert.deepEqual(openings.windows.sillDistinct, [3, 4]);
    assert.deepEqual(openings.windows.headDistinct, [5, 7]);
    const text = formatQualityFacts(facts);
    assert.ok(text.includes('窗台不齐 y 3–4（2 个值）'));
    assert.ok(text.includes('窗顶不齐 y 5–7（2 个值）'));

    const one = createGrid(registry.table);
    const oneCall = one.defineCall('opening', 1, {
      fill: 'glass',
      height: 2,
      kind: 'window',
      side: 'south',
      width: 1,
    });
    setBlock(one, 0, 3, 0, 'glass', oneCall);
    const single = measureQualityFacts(one, registry);
    assert.ok(single !== undefined);
    const singleOpenings = single.openings;
    assert.ok(singleOpenings !== undefined);
    assert.equal(singleOpenings.windows.sillAligned, false);
    assert.equal(singleOpenings.windows.headAligned, false);
    const singleText = formatQualityFacts(single);
    assert.ok(singleText.includes('窗台 y=3，窗顶 y=4'));
    assert.ok(!singleText.includes('窗台对齐'));
  });
});

/** 平移样本：墙体 + 两扇玻璃窗 + 平屋面挑檐；所有坐标随偏移变化。 */
function sampleAt(dx: number, dy: number, dz: number): Grid {
  const grid = createGrid(registry.table);
  const part = grid.definePart('hall');
  const walls = grid.defineCall('walls', 4, { material: 'stone_bricks' });
  // 四面墙壳 x 0..6、z 0..4、y 1..3（墙厚 1）。
  for (let x = 0; x <= 6; x += 1) {
    for (let y = 1; y <= 3; y += 1) {
      setBlock(grid, x + dx, y + dy, 0 + dz, 'stone_bricks', walls, part);
      setBlock(grid, x + dx, y + dy, 4 + dz, 'stone_bricks', walls, part);
    }
  }
  for (let z = 1; z <= 3; z += 1) {
    for (let y = 1; y <= 3; y += 1) {
      setBlock(grid, 0 + dx, y + dy, z + dz, 'stone_bricks', walls, part);
      setBlock(grid, 6 + dx, y + dy, z + dz, 'stone_bricks', walls, part);
    }
  }
  const windowCall = grid.defineCall('opening', 7, {
    fill: 'glass',
    height: 1,
    kind: 'window',
    side: 'south',
    width: 1,
  });
  setBlock(grid, 1 + dx, 2 + dy, 4 + dz, 'glass', windowCall);
  setBlock(grid, 4 + dx, 2 + dy, 4 + dz, 'glass', windowCall);
  const roof = grid.defineCall('roof', 10, { kind: 'flat' });
  setBox(grid, -1 + dx, 4 + dy, -1 + dz, 7 + dx, 4 + dy, 5 + dz, 'deepslate_tiles', roof);
  return grid;
}

describe('measureQualityFacts 确定性、平移不变与文本上限', () => {
  it('同一网格重复计算结果逐字节相同，文本最多 5 行', () => {
    const grid = sampleAt(0, 0, 0);
    const first = measureQualityFacts(grid, registry);
    const second = measureQualityFacts(grid, registry);
    assert.ok(first !== undefined);
    assert.deepEqual(second, first);
    assert.equal(formatQualityFacts(second), formatQualityFacts(first));
    const lines = linesOf(first);
    assert.ok(lines.length <= QUALITY_FACTS_MAX_LINES);
    assert.equal(lines.length, 5);
    assert.equal(new Set(lines).size, lines.length);
    assert.doesNotMatch(formatQualityFacts(first), /通过|不合格|应当|必须修/);
  });

  it('整体平移 (13,5,-7) 后计数、比例、面积、高差与相对位置不变，绝对坐标同步平移', () => {
    const [dx, dy, dz] = [13, 5, -7];
    const baseGrid = sampleAt(0, 0, 0);
    const shiftedGrid = sampleAt(dx, dy, dz);
    const base = measureQualityFacts(baseGrid, registry);
    const shifted = measureQualityFacts(shiftedGrid, registry);
    assert.ok(base !== undefined && shifted !== undefined);

    assert.deepEqual(shifted.luminance, base.luminance);
    assert.equal(shifted.totalCells, base.totalCells);

    const bm = base.massing;
    const sm = shifted.massing;
    assert.ok(bm !== undefined && sm !== undefined);
    assert.equal(sm.cells, bm.cells);
    assert.equal(sm.spanX, bm.spanX);
    assert.equal(sm.spanZ, bm.spanZ);
    assert.equal(sm.heightCells, bm.heightCells);
    assert.equal(sm.footprintColumns, bm.footprintColumns);
    assert.equal(sm.connectedComponents, bm.connectedComponents);
    assert.equal(sm.gridParts, bm.gridParts);
    assert.equal(sm.minX, bm.minX + dx);
    assert.equal(sm.maxX, bm.maxX + dx);
    assert.equal(sm.minZ, bm.minZ + dz);
    assert.equal(sm.maxZ, bm.maxZ + dz);
    assert.equal(sm.minY, bm.minY + dy);
    assert.equal(sm.maxY, bm.maxY + dy);
    // 平屋面挑檐被排除：footprint 恰是墙壳 7×5。
    assert.equal(sm.spanX, 7);
    assert.equal(sm.spanZ, 5);

    const bo = base.openings;
    const so = shifted.openings;
    assert.ok(bo !== undefined && so !== undefined);
    assert.equal(so.count, bo.count);
    assert.equal(so.windowCount, bo.windowCount);
    assert.equal(so.windows.count, bo.windows.count);
    assert.equal(so.windows.sillAligned, bo.windows.sillAligned);
    assert.equal(so.windows.headAligned, bo.windows.headAligned);
    assert.equal(so.windows.sillMin, bo.windows.sillMin + dy);
    assert.equal(so.windows.headMin, bo.windows.headMin + dy);
    assert.deepEqual(so.widthCells, bo.widthCells);
    assert.deepEqual(so.spacings, bo.spacings);
    const firstBaseOpening = bo.items[0];
    const firstShiftedOpening = so.items[0];
    assert.ok(firstBaseOpening !== undefined && firstShiftedOpening !== undefined);
    assert.equal(firstShiftedOpening.bounds.min[0], firstBaseOpening.bounds.min[0] + dx);
    assert.equal(firstShiftedOpening.bounds.min[1], firstBaseOpening.bounds.min[1] + dy);
    assert.equal(firstShiftedOpening.bounds.min[2], firstBaseOpening.bounds.min[2] + dz);

    const br = base.roofs?.items[0];
    const sr = shifted.roofs?.items[0];
    assert.ok(br !== undefined && sr !== undefined);
    assert.equal(sr.topCells, br.topCells);
    assert.equal(sr.riseCells, br.riseCells);
    assert.equal(sr.form, br.form);
    assert.equal(sr.eaveY, br.eaveY + dy);
    assert.equal(sr.ridgeY, br.ridgeY + dy);
    assert.equal(sr.minX, br.minX + dx);
    assert.equal(sr.maxX, br.maxX + dx);
    assert.equal(sr.minZ, br.minZ + dz);
    assert.equal(sr.maxZ, br.maxZ + dz);

    const bw = base.walls?.top ?? [];
    const sw = shifted.walls?.top ?? [];
    assert.equal(sw.length, bw.length);
    for (let i = 0; i < bw.length; i += 1) {
      const a = bw[i];
      const b = sw[i];
      assert.ok(a !== undefined && b !== undefined);
      assert.equal(b.material, a.material);
      assert.equal(b.axis, a.axis);
      assert.equal(b.cells, a.cells);
      assert.equal(b.widthCells, a.widthCells);
      assert.equal(b.heightCells, a.heightCells);
      assert.equal(b.plane, a.plane + (a.axis === 'x' ? dz : dx));
      assert.equal(b.uMin, a.uMin + (a.axis === 'x' ? dx : dz));
      assert.equal(b.uMax, a.uMax + (a.axis === 'x' ? dx : dz));
      assert.equal(b.yMin, a.yMin + dy);
      assert.equal(b.yMax, a.yMax + dy);
    }
  });
});
describe('measureQualityFacts 真实 World 洞口', () => {
  it('两层同面窗按各层比较，不把正常层高报成窗台 / 窗顶不齐', () => {
    const host = createWorld(registry.table);
    const hall = storeyHall(host.world, 14, 12);
    for (const sill of [1, 5]) {
      for (const at of [-3, 3]) {
        host.world.opening({ in: hall.facade('south'), kind: 'window', width: 2, height: 2, sill, at, fill: 'glass' });
      }
    }
    const facts = measureQualityFacts(host.compose().grid, registry);
    assert.ok(facts !== undefined);
    assert.deepEqual(facts.openings?.windows.sillDistinct, [2, 6]);
    assert.deepEqual(facts.openings.spacings, [4, 4]);
    assert.match(formatQualityFacts(facts), /同面竖向重叠的窗共 2 组，组内窗台和窗顶均对齐/);
    assert.doesNotMatch(formatQualityFacts(facts), /不齐/);
  });

  it('北/南/东/西向窗：截断 args 下由几何推断轴向、平面、宽高与边界', () => {
    const host = createWorld(registry.table);
    const w = host.world;
    const hall = storeyHall(w, 10, 8);
    const north = w.opening({ in: hall.facade('north'), kind: 'window', width: 2, height: 2, sill: 1, fill: 'glass' });
    const south = w.opening({ in: hall.facade('south'), kind: 'window', width: 1, height: 3, sill: 1, fill: 'glass' });
    const east = w.opening({ in: hall.facade('east'), kind: 'window', width: 2, height: 2, sill: 1, fill: 'glass' });
    const west = w.opening({ in: hall.facade('west'), kind: 'window', width: 1, height: 2, sill: 1, fill: 'glass' });
    const { grid } = host.compose();
    const openingCalls = grid.calls().filter((c) => c.api === 'opening');
    assert.equal(openingCalls.length, 4);
    for (const call of openingCalls) assert.ok(call.args.endsWith('…'), '真实 World 的 opening args 应已截断');
    const facts = measureQualityFacts(grid, registry);
    assert.ok(facts !== undefined);
    const openings = facts.openings;
    assert.ok(openings !== undefined);
    assert.equal(openings.count, 4);
    assert.equal(openings.windowCount, 4);
    assert.match(formatQualityFacts(facts), /无同面竖向重叠的窗对/);
    assert.doesNotMatch(formatQualityFacts(facts), /不齐|对齐/);
    const byCall = new Map(openings.items.map((item) => [item.callId, item]));
    const cases = [
      [openingCalls[0]?.id, north, 2, 2, 'x', 0],
      [openingCalls[1]?.id, south, 1, 3, 'x', 8],
      [openingCalls[2]?.id, east, 2, 2, 'z', 10],
      [openingCalls[3]?.id, west, 1, 2, 'z', 0],
    ] as const;
    for (const [callId, handle, width, height, axis, plane] of cases) {
      assert.ok(callId !== undefined);
      const item = byCall.get(callId);
      assert.ok(item !== undefined, `call ${String(callId)} 应有洞口事实`);
      assert.equal(item.subtype, 'window');
      assert.equal(item.fill, 'glass');
      assert.equal(item.axis, axis);
      assert.equal(item.plane, plane);
      assert.equal(item.widthCells, width);
      assert.equal(item.heightCells, height);
      assert.deepEqual(item.bounds, handle.bounds);
    }
  });
  it('带 frame/canopy 的截断 opening：墙外 carved 空气不扩大 bounds/plane', () => {
    const host = createWorld(registry.table);
    const w = host.world;
    const hall = storeyHall(w, 10, 10);
    const frameWindow = w.opening({
      in: hall.facade('north'),
      kind: 'window',
      width: 2,
      height: 2,
      sill: 1,
      fill: 'glass',
      frame: { width: 1, material: 'spruce_log' },
      canopy: { depth: 1, material: 'spruce_planks' },
    });
    const { grid } = host.compose();
    const call = grid.calls().find((c) => c.api === 'opening');
    assert.ok(call !== undefined);
    assert.ok(call.args.endsWith('…'));
    assert.ok(
      [...grid.carved()].some((c) => c.call === call.id && c.z === -1),
      'World 应写出墙外 carved 空气',
    );
    const facts = measureQualityFacts(grid, registry);
    assert.ok(facts !== undefined);
    const item = facts.openings?.items[0];
    assert.ok(item !== undefined);
    assert.equal(item.axis, 'x');
    assert.equal(item.plane, 0);
    assert.equal(item.widthCells, 2);
    assert.equal(item.heightCells, 2);
    assert.equal(item.subtype, 'window');
    assert.deepEqual(item.bounds, frameWindow.bounds);
    assert.deepEqual(item.bounds, { min: [4, 2, 0], max: [5, 3, 0] });
    assert.ok(!formatQualityFacts(facts).includes('plane=-1'));
  });
  it('截断的 air 门：几何正确，但 subtype 保守归为 other/opening 不冒充 door', () => {
    const host = createWorld(registry.table);
    const w = host.world;
    const hall = storeyHall(w, 10, 8);
    const door = w.opening({ in: hall.facade('south'), kind: 'door', width: 1, height: 3, fill: 'air' });
    const { grid } = host.compose();
    const call = grid.calls().find((c) => c.api === 'opening');
    assert.ok(call !== undefined);
    assert.ok(call.args.endsWith('…'));
    const facts = measureQualityFacts(grid, registry);
    assert.ok(facts !== undefined);
    const openings = facts.openings;
    assert.ok(openings !== undefined);
    assert.equal(openings.doorCount, 0);
    assert.equal(openings.otherCount, 1);
    const item = openings.items[0];
    assert.ok(item !== undefined);
    assert.equal(item.subtype, 'opening');
    assert.equal(item.fill, 'air');
    assert.equal(item.axis, 'x');
    assert.equal(item.plane, 8);
    assert.equal(item.widthCells, 1);
    assert.equal(item.heightCells, 3);
    assert.deepEqual(item.bounds, door.bounds);
    assert.ok(formatQualityFacts(facts).includes('其他 1'));
  });
  it('无法由几何可靠判断的截断洞口计入 unresolvedCount，不报宽度数字', () => {
    const grid = createGrid(registry.table);
    setBlock(grid, 10, 0, 0, 'stone');
    const call = grid.defineCall('opening', 1, {
      fill: 'air',
      height: 2,
      kind: 'door',
      padding: 'x'.repeat(220),
      side: 'north',
      width: 1,
    });
    for (let y = 1; y <= 2; y += 1) setBlock(grid, 0, y, 0, 'air', call);
    const facts = measureQualityFacts(grid, registry);
    assert.ok(facts !== undefined);
    const openings = facts.openings;
    assert.ok(openings !== undefined);
    assert.equal(openings.unresolvedCount, 1);
    assert.equal(openings.count, 1);
    assert.equal(openings.otherCount, 1);
    assert.deepEqual(openings.widthCells.distinct, []);
    assert.deepEqual(openings.items, []);
    const text = formatQualityFacts(facts);
    assert.ok(text.includes('未识别朝向/尺寸'));
    assert.ok(!text.includes('宽 0 格'));
  });
});
describe('measureQualityFacts 真实 World 屋面', () => {
  it('平顶 / 平顶+女儿墙 / 双坡：中性顶面范围，不把女儿墙误写成檐口→屋脊', () => {
    const flatHost = createWorld(registry.table);
    flatHost.world.roof({ footprint: rect(0, 0, 4, 4), y: 5, kind: 'flat', material: 'stone' });
    const flatFacts = measureQualityFacts(flatHost.compose().grid, registry);
    assert.ok(flatFacts !== undefined);
    const flatRoof = flatFacts.roofs?.items[0];
    assert.ok(flatRoof !== undefined);
    assert.equal(flatRoof.form, 'flat');
    assert.equal(flatRoof.topMinY, 5);
    assert.equal(flatRoof.topMaxY, 5);
    assert.equal(flatRoof.riseCells, 0);
    assert.ok(formatQualityFacts(flatFacts).includes(`roof#${String(flatRoof.callId)} 平顶 y=5`));
    const parapetHost = createWorld(registry.table);
    const pw = parapetHost.world;
    const base = pw.plinth({ footprint: rect(0, 0, 10, 10), height: 1, material: 'stone_bricks' });
    const hall = pw.walls({ on: base.top, height: 6, thickness: 1, material: 'stone_bricks' });
    pw.roof({ on: hall.top, kind: 'flat', material: 'stone', parapet: { height: 1, material: 'stone' } });
    const parapetFacts = measureQualityFacts(parapetHost.compose().grid, registry);
    assert.ok(parapetFacts !== undefined);
    const parapetRoof = parapetFacts.roofs?.items[0];
    assert.ok(parapetRoof !== undefined);
    assert.equal(parapetRoof.form, 'flat');
    assert.equal(parapetRoof.eaveY, 8);
    assert.equal(parapetRoof.ridgeY, 9);
    assert.equal(parapetRoof.topMinY, 8);
    assert.equal(parapetRoof.topMaxY, 9);
    assert.equal(parapetRoof.riseCells, 1);
    const parapetText = formatQualityFacts(parapetFacts);
    assert.ok(parapetText.includes('平顶（顶面 y 8–9'));
    assert.ok(parapetText.includes('含女儿墙/装饰'));
    assert.doesNotMatch(parapetText, /檐口|屋脊/);
    const gableHost = createWorld(registry.table);
    gableHost.world.roof({
      footprint: rect(0, 0, 10, 8),
      y: 8,
      kind: 'gable',
      ridge: 'x',
      pitch: 1,
      overhang: 1,
      material: 'dark_oak_planks',
    });
    const gableFacts = measureQualityFacts(gableHost.compose().grid, registry);
    assert.ok(gableFacts !== undefined);
    const gableRoof = gableFacts.roofs?.items[0];
    assert.ok(gableRoof !== undefined);
    assert.equal(gableRoof.form, 'pitched');
    assert.equal(gableRoof.topMinY, 8);
    assert.equal(gableRoof.topMaxY, 12);
    const gableText = formatQualityFacts(gableFacts);
    assert.ok(gableText.includes('坡顶（顶面 y 8–12，高差 4）'));
    assert.doesNotMatch(gableText, /檐口|屋脊/);
  });
  it('截断 roof args 且顶面有高差时不推断 pitched，只报中性范围', () => {
    const grid = createGrid(registry.table);
    const roof = grid.defineCall('roof', 3, { kind: 'gable', padding: 'x'.repeat(210) });
    setBlock(grid, 0, 5, 0, 'stone', roof);
    setBlock(grid, 1, 6, 0, 'stone', roof);
    const facts = measureQualityFacts(grid, registry);
    assert.ok(facts !== undefined);
    const item = facts.roofs?.items[0];
    assert.ok(item !== undefined);
    assert.equal(item.form, 'unknown');
    assert.equal(item.riseCells, 1);
    const text = formatQualityFacts(facts);
    assert.ok(text.includes('顶面 y 5–6'));
    assert.doesNotMatch(text, /檐口|屋脊|坡顶/);
  });
});
describe('measureQualityFacts 暴露竖直面', () => {
  it('8³ 实心体只报外表面，不把内部切片当平墙', () => {
    const grid = createGrid(registry.table);
    setBox(grid, 0, 0, 0, 7, 7, 7, 'stone_bricks');
    const top = measureQualityFacts(grid, registry)?.walls?.top ?? [];
    assert.deepEqual(
      top.map((w) => [w.axis, w.plane, w.cells, w.widthCells, w.heightCells]),
      [
        ['x', 0, 64, 8, 8],
        ['x', 7, 64, 8, 8],
        ['z', 0, 64, 8, 8],
      ],
    );
  });
  it('厚墙只统计两侧暴露层，不统计中间层', () => {
    const grid = createGrid(registry.table);
    setBox(grid, 0, 1, 0, 4, 4, 2, 'stone_bricks');
    const top = measureQualityFacts(grid, registry)?.walls?.top ?? [];
    assert.deepEqual(
      top.map((w) => [w.axis, w.plane, w.cells, w.widthCells, w.heightCells]),
      [
        ['x', 0, 20, 5, 4],
        ['x', 2, 20, 5, 4],
        ['z', 0, 12, 3, 4],
      ],
    );
    assert.ok(!top.some((w) => w.axis === 'x' && w.plane === 1));
  });
  it('普通四墙统计四面暴露墙；透明邻格不遮挡暴露面', () => {
    const grid = createGrid(registry.table);
    for (let x = 0; x <= 4; x += 1) {
      for (let y = 1; y <= 3; y += 1) {
        setBlock(grid, x, y, 0, 'stone_bricks');
        setBlock(grid, x, y, 4, 'stone_bricks');
      }
    }
    for (let z = 1; z <= 3; z += 1) {
      for (let y = 1; y <= 3; y += 1) {
        setBlock(grid, 0, y, z, 'stone_bricks');
        setBlock(grid, 4, y, z, 'stone_bricks');
      }
    }
    const ringFacts = measureQualityFacts(grid, registry);
    const ringTop = ringFacts?.walls?.top ?? [];
    assert.equal(ringTop.length, 3);
    for (const wall of ringTop) {
      assert.equal(wall.cells, 15);
      assert.equal(wall.widthCells, 5);
      assert.equal(wall.heightCells, 3);
      assert.ok(wall.plane === 0 || wall.plane === 4);
    }
    const transparent = createGrid(registry.table);
    setBox(transparent, 0, 1, 0, 2, 3, 1, 'stone_bricks');
    setBox(transparent, 0, 1, 2, 2, 3, 2, 'ice');
    const transparentTop = measureQualityFacts(transparent, registry)?.walls?.top ?? [];
    assert.deepEqual(
      transparentTop.slice(0, 2).map((w) => [w.axis, w.plane, w.material]),
      [
        ['x', 0, 'stone_bricks'],
        ['x', 1, 'stone_bricks'],
      ],
    );
    assert.ok(!transparentTop.some((w) => w.material === 'ice'));
  });
});
describe('measureQualityFacts 洞口净距分组与重叠区间', () => {
  it('分组在截取前 20 项之前完成，跨层高门不会把上下两排窗合并，高差定位到立面', () => {
    const grid = createGrid(registry.table);
    for (let i = 0; i < 21; i += 1) {
      const call = grid.defineCall('opening', 1, { fill: 'glass', kind: 'window', side: 'south' });
      setBox(grid, i * 3, 1, 0, i * 3, 2, 0, 'glass', call);
    }
    const door = grid.defineCall('opening', 2, { fill: 'air', kind: 'door', side: 'south' });
    setBox(grid, 2, 1, 0, 2, 8, 0, 'air', door);
    for (const [z, y] of [
      [1, 5],
      [5, 6],
    ] as const) {
      const call = grid.defineCall('opening', 3, { fill: 'glass', kind: 'window', side: 'east' });
      setBox(grid, 70, y, z, 70, 7, z, 'glass', call);
    }
    const upper = grid.defineCall('opening', 4, { fill: 'glass', kind: 'window', side: 'south' });
    setBox(grid, 3, 5, 0, 3, 6, 0, 'glass', upper);
    const facts = measureQualityFacts(grid, registry);
    assert.ok(facts !== undefined);
    assert.equal(facts.openings?.omitted, 5);
    assert.match(formatQualityFacts(facts), /同面竖向重叠的窗共 2 组，1 组有高差.*x=70.*窗台不齐 y 5–6.*窗顶对齐 y=8/);
    assert.ok(linesOf(facts).length <= QUALITY_FACTS_MAX_LINES);
  });

  it('分楼层、朝向/平面计算净距，不把上下层洞口错配', () => {
    const grid = createGrid(registry.table);
    const windows: readonly (readonly [number, number, number, number])[] = [
      [0, 1, 1, 2], // 下层左 x0..1, y1..2
      [5, 1, 6, 2], // 下层右 x5..6, y1..2
      [2, 5, 3, 6], // 上层一处 x2..3, y5..6
      [10, 5, 11, 6], // 上层另一处 x10..11, y5..6
    ];
    for (const [x, y, x1, y1] of windows) {
      const call = grid.defineCall('opening', 1, { fill: 'glass', kind: 'window', side: 'south' });
      for (let xx = x; xx <= x1; xx += 1) {
        for (let yy = y; yy <= y1; yy += 1) setBlock(grid, xx, yy, 2, 'glass', call);
      }
    }
    const openings = measureQualityFacts(grid, registry)?.openings;
    assert.ok(openings !== undefined);
    assert.deepEqual(openings.spacings, [3, 6]);
    assert.equal(openings.overlapGroups, undefined);
  });
  it('同层重叠/嵌套区间按并集保守跳过内部并标注 overlapGroups', () => {
    const grid = createGrid(registry.table);
    const a = grid.defineCall('opening', 1, { fill: 'glass', kind: 'window', side: 'south' });
    const b = grid.defineCall('opening', 1, { fill: 'glass', kind: 'window', side: 'south' });
    const c = grid.defineCall('opening', 1, { fill: 'glass', kind: 'window', side: 'south' });
    for (let x = 0; x <= 5; x += 1) {
      for (let y = 1; y <= 2; y += 1) setBlock(grid, x, y, 2, 'glass', a);
    }
    for (let x = 2; x <= 3; x += 1) {
      for (let y = 2; y <= 3; y += 1) setBlock(grid, x, y, 2, 'glass', b);
    }
    for (let x = 8; x <= 9; x += 1) {
      for (let y = 1; y <= 2; y += 1) setBlock(grid, x, y, 2, 'glass', c);
    }
    const facts = measureQualityFacts(grid, registry);
    assert.ok(facts !== undefined);
    const openings = facts.openings;
    assert.ok(openings !== undefined);
    assert.equal(openings.count, 3);
    assert.deepEqual(openings.spacings, [2]);
    assert.equal(openings.overlapGroups, 1);
    assert.ok(formatQualityFacts(facts).includes('重叠区间 1 组已保守跳过'));
  });
});

/* 墙厚 / 屋面方向 / 预检执行 / 语义 bounds 回归共用同一组 BuildSheet fixture。 */
/**
 * build-seed 单测：从 BuildSheet 生成确定性 World 施工骨架，严格转换半开 bounds；
 * 覆盖 slab / wall / opening / roof；恢复已确认 scheme 的墙厚与 gable / shed 屋面方向，
 * 对歧义 / 缺省 / 不合法方向保守回退或跳过并注释；语义断言坐标 / 高度 / 厚度 / 墙体数量 /
 * 跳过原因，生成代码通过真实 World 预检并能执行，且屋面返回 bounds / 峰位与 BuildSheet 一致。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { test } from 'node:test';

import { extractAsBuiltObjects, measureFloorRugs } from '@pg/analysis/as-built';
import { loadRegistry } from '@pg/blocks/load';
import { compileBuildSpec } from '@pg/interaction/brief';
import { expandDesignIntent } from '@pg/interaction/design-expand';
import { exampleIntent, exampleScheme } from '@pg/interaction/example';
import { createWorld, rect } from '@pg/geometry';
import type { World } from '@pg/geometry';
import { BuildSpec, DesignScheme } from '@pg/interaction/schema';
import { createPrechecker } from '@pg/sandbox/precheck';
import { MAX_CODE_BYTES } from '@pg/sandbox/run';

import { loadWorldDts } from './agent-massing-deps.ts';
import type { BuildSheet } from './build-sheet.ts';
import { buildBuildSheet } from './build-sheet.ts';
import { buildSeedCode } from './build-seed.ts';
import { buildConformanceDiffReport } from './conformance-diff.ts';
import { buildFixture } from './conformance-matrix-fixtures.ts';

type SheetObject = BuildSheet['objects'][number];

const RUN9_SPEC = BuildSpec.parse(
  JSON.parse(
    readFileSync(new URL('./fixtures/conformance-run9-v2/build-spec.json', import.meta.url), 'utf8'),
  ) as unknown,
);
const H1_SPEC = buildFixture('H1', 'good').spec;
const H2_SPEC = buildFixture('H2', 'good').spec;
const H3_SPEC = buildFixture('H3', 'good').spec;

function findObject<K extends SheetObject['kind']>(
  sheet: BuildSheet,
  kind: K,
): Extract<SheetObject, { readonly kind: K }> {
  const found = sheet.objects.find(
    (object): object is Extract<SheetObject, { readonly kind: K }> => object.kind === kind,
  );
  assert.ok(found !== undefined, `BuildSheet 缺少 ${kind} 对象`);
  return found;
}

function patchObject<K extends SheetObject['kind']>(
  object: Extract<SheetObject, { readonly kind: K }>,
  patch: Record<string, unknown>,
): Extract<SheetObject, { readonly kind: K }> {
  return { ...object, ...patch };
}

const DESIGN_HOST = {
  schemeId: 'scheme-example-intent',
  revision: 1,
  status: 'confirmed' as const,
  sourceRequirements: { graphId: 'req-tea', revision: 1 },
  maxBlocks: 20_000,
  targetBlocks: 12_000,
  maxCostCny: 100_000,
  forbidden: ['不要做成旅游景点式的售票亭。'],
  defaultMaterialId: 'm-wood',
  floorThickness: 1,
  requirementIds: ['req-use', 'req-view', 'req-budget', 'reqc-budget', 'reqc-forbid'],
};

/** 真实 design-expand 产出的方案（含多段外墙 + 内部共享墙）；外墙厚可覆盖以验证墙厚恢复。 */
function expandedScheme(exteriorThickness = 2): DesignScheme {
  const intent = exampleIntent();
  const modified = {
    ...intent,
    envelope: { ...intent.envelope, wallDefaults: { exteriorThickness, interiorThickness: 1 } },
  };
  const resolved = expandDesignIntent(modified, DESIGN_HOST);
  return DesignScheme.parse({ ...resolved.scheme, meta: { ...resolved.scheme.meta, status: 'confirmed' } });
}

/**
 * 真实 design-expand 的 L 形多段屋面：整体 bbox 宽 12×深 13 会按旧规则推导 ridge z，
 * 但面积最大的主屋面段是 8×7（ridge x），两段方向与整体 bbox 相反/不同。
 */
function oppositeRidgeLShapeScheme(): DesignScheme {
  const base = exampleIntent();
  const resolved = expandDesignIntent(
    {
      ...base,
      meta: { ...base.meta, title: 'L 形反向屋脊茶室', concept: '主厅向北延伸、东厅向东展开的 L 形多段屋面。' },
      site: { ...base.site, outdoorZones: [] },
      program: {
        ...base.program,
        rooms: [
          {
            id: 'sp-tea',
            name: '主厅',
            level: 'lv-ground',
            kind: 'room',
            rect: { x: [5, 9], z: [5, 18] },
            areaM2: 52,
            occupancy: 4,
            adjacency: ['sp-counter'],
            daylight: 'required',
            notes: null,
          },
          {
            id: 'sp-counter',
            name: '东厅',
            level: 'lv-ground',
            kind: 'service',
            rect: { x: [9, 17], z: [11, 18] },
            areaM2: 56,
            occupancy: 2,
            adjacency: ['sp-tea'],
            daylight: 'preferred',
            notes: null,
          },
        ],
      },
      openings: [
        {
          id: 'op-entry',
          name: '北门',
          roomId: 'sp-tea',
          side: 'north',
          kind: 'door',
          role: 'entrance',
          offset: 0,
          width: 2,
          height: 2,
          sill: 0,
          fill: '双扇木门',
          frameMaterial: 'm-wood',
        },
      ],
      furniture: [],
    },
    DESIGN_HOST,
  );
  return DesignScheme.parse({ ...resolved.scheme, meta: { ...resolved.scheme.meta, status: 'confirmed' } });
}

interface RoofCall {
  readonly options: Parameters<World['roof']>[0];
  readonly result: ReturnType<World['roof']>;
}

interface SeedExecution {
  readonly host: ReturnType<typeof createWorld>;
  readonly roofs: readonly RoofCall[];
}

async function executeSeedWithRoofs(code: string): Promise<SeedExecution> {
  const stripped = stripTypeScriptTypes(code, { mode: 'strip' });
  const globals = globalThis as { rect?: typeof rect };
  const previous = globals.rect;
  globals.rect = rect;
  try {
    const module = (await import(
      `data:text/javascript;base64,${Buffer.from(stripped, 'utf8').toString('base64')}`
    )) as unknown as { readonly default: (w: World) => void };
    const host = createWorld(loadRegistry().table);
    const roofs: RoofCall[] = [];
    // host.world 是冻结对象，不能直接 Proxy 出未代理的原属性；浅拷贝后替换 roof 记录返回值。
    const world: World = {
      ...host.world,
      roof(options: Parameters<World['roof']>[0]) {
        const result = host.world.roof(options);
        roofs.push({ options, result });
        return result;
      },
    };
    module.default(world);
    host.compose();
    return { host, roofs };
  } finally {
    if (previous === undefined) Reflect.deleteProperty(globalThis, 'rect');
    else globals.rect = previous;
  }
}

async function executeSeed(code: string): Promise<void> {
  await executeSeedWithRoofs(code);
}

function halfOpenBounds(bounds: { readonly min: readonly number[]; readonly max: readonly number[] }): {
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
} {
  const [minX, minY, minZ] = bounds.min;
  const [maxX, maxY, maxZ] = bounds.max;
  assert.ok(minX !== undefined && minY !== undefined && minZ !== undefined);
  assert.ok(maxX !== undefined && maxY !== undefined && maxZ !== undefined);
  return {
    min: [minX, minY, minZ],
    max: [maxX + 1, maxY + 1, maxZ + 1],
  };
}

/** 在 (x,z) 查找指定材质的最高非空气格 y；用于验证屋面坡度 / 脊向 / 单坡高侧。 */
function topBlockY(
  host: ReturnType<typeof createWorld>,
  x: number,
  z: number,
  block: string,
  fromY: number,
  toY: number,
): number | null {
  for (let y = toY; y >= fromY; y -= 1) {
    if (host.world.get(x, y, z) === block) return y;
  }
  return null;
}

test('茶亭方案 → 施工骨架 → 实体网格检查，西窗、齐平入口、墙板屋面都对齐', async () => {
  for (const scheme of [exampleScheme(), expandedScheme(1), expandedScheme(2)]) {
    const spec = compileBuildSpec(scheme);
    const sheet = buildBuildSheet(spec);
    // 单独验证围护。完整家具与承灯梁的对象归属在下方独立验证。
    const code = buildSeedCode(
      {
        ...sheet,
        furnitureObjects: [],
        objects: sheet.objects.map((o) =>
          o.kind === 'opening' && o.subtype === 'window' ? { ...o, frameMaterialBlock: null } : o,
        ),
      },
      spec,
      scheme,
    );
    assert.ok(code);
    assert.doesNotMatch(code, /跳过 opening:/);
    const { host } = await executeSeedWithRoofs(code);
    for (const side of ['south', 'west']) {
      const window = spec.openings.find((opening) => opening.kind === 'window' && opening.side === side);
      assert.ok(window, `必须保留 ${side} 向窗`);
      const { min, max } = window.bounds;
      for (let x = min[0]; x < max[0]; x += 1) {
        for (let y = min[1]; y < max[1]; y += 1) {
          for (let z = min[2]; z < max[2]; z += 1) assert.equal(host.world.get(x, y, z), 'glass');
        }
      }
    }
    const report = buildConformanceDiffReport({
      spec,
      grid: host.compose().grid,
      registry: loadRegistry(),
      specPath: 'memory/build-spec.json',
      specSha256: '0'.repeat(64),
      archivePath: 'memory/building.pgar',
      archiveSha256: '1'.repeat(64),
      archiveBytes: 0,
    });
    assert.equal(report.summary.pass, sheet.expectedObjects.length);
    assert.equal(report.summary.blocking, false);
    assert.equal(report.summary.fullyVerified, true);
  }
});

test('示例茶亭北立面 36 格米色墙、8 格深木嵌框与 4 格门洞，南侧平台贴地且不压楼板', async () => {
  const scheme = exampleScheme();
  const spec = compileBuildSpec(scheme);
  const sheet = buildBuildSheet(spec);
  const code = buildSeedCode(sheet, spec, scheme);
  assert.ok(code);
  assert.equal(code, buildSeedCode(sheet, spec, scheme));
  assert.match(code, /if \(w\.get\(x, 0, z\) === 'air'\)/);
  assert.match(code, /洞外净空 \[3, 3, 8\]\.\.\[4, 5, 11\)/);
  assert.match(code, /洞外净空 \[6, 2, 14\]\.\.\[12, 4, 15\)/);
  const { host } = await executeSeedWithRoofs(code);
  for (let y = 1; y < 5; y += 1) {
    for (let x = 4; x < 16; x += 1) {
      const isDoor = x >= 9 && x < 11 && y < 3;
      const inFrame = x >= 8 && x < 12 && y <= 3;
      assert.equal(host.world.get(x, y, 4), isDoor ? 'air' : inFrame ? 'dark_oak_planks' : 'smooth_sandstone');
    }
    assert.equal(host.world.get(4, y, 5), 'dark_oak_planks');
    assert.equal(host.world.get(15, y, 5), 'dark_oak_planks');
    assert.equal(host.world.get(15, y, 13), 'dark_oak_planks');
  }
  assert.equal(host.world.get(9, 0, 3), 'stone_bricks');
  for (let x = 4; x < 16; x += 1) {
    for (let z = 14; z < 18; z += 1) {
      assert.equal(host.world.get(x, 0, z), 'stone_bricks');
      assert.equal(host.world.get(x, 1, z), 'air');
    }
  }
  assert.equal(host.world.get(4, 0, 18), 'air');
  assert.equal(host.world.get(3, 0, 14), 'air');
  assert.equal(host.world.get(3, 4, 8), 'air');
  assert.equal(host.compose().overlapSummary.lostDecor, 0);
});

test('异色窗框仅嵌入四周实墙，遇邻窗或窗顶紧贴屋檐时保留原墙', async () => {
  const scheme = exampleScheme();
  const spec = compileBuildSpec(scheme);
  const openings = spec.openings.map((item) =>
    item.kind === 'window' ? { ...item, frameMaterial: 'm-plaster' } : item,
  );
  const framed = { ...spec, openings };
  const code = buildSeedCode(buildBuildSheet(framed), framed, scheme);
  assert.ok(code);
  assert.doesNotMatch(code, /opening:op-west-window 嵌框/);
  const { host } = await executeSeedWithRoofs(code);
  for (let y = 1; y <= 4; y += 1) {
    for (let x = 5; x <= 12; x += 1) {
      const inFrame = x === 5 || x === 12 || y === 1 || y === 4;
      assert.equal(host.world.get(x, y, 13), inFrame ? 'smooth_sandstone' : 'glass');
      assert.equal(host.world.get(x, y, 14), 'air');
    }
  }
  const south = openings.find((item) => item.id === 'op-south-window')!;
  const adjacent = {
    ...south,
    id: 'op-next',
    width: 1,
    bounds: { min: [12, 2, 13] as const, max: [13, 4, 14] as const },
  };
  const crowded = { ...spec, openings: [...openings, adjacent] };
  const skipped = buildSeedCode(buildBuildSheet(crowded), crowded, scheme);
  assert.ok(skipped);
  assert.doesNotMatch(skipped, /opening:(?:op-south-window|op-next) 嵌框/);
});

test('平台需要精确的贴地、共边和空间依据，尊重禁项与其他景观', () => {
  const scheme = exampleScheme();
  const spec = compileBuildSpec(scheme);
  const sheet = buildBuildSheet(spec);
  const platform = spec.elements.find((element) => element.id === 'el-platform')!;
  const detached = { min: [4, 0, 15] as const, max: [16, 1, 18] as const };
  const raised = { min: [4, 1, 14] as const, max: [16, 2, 18] as const };
  const move = (bounds: typeof platform.bounds): BuildSpec => ({
    ...spec,
    elements: spec.elements.map((item) => (item === platform ? { ...item, bounds } : item)),
    spaces: spec.spaces.map((item) => (item.id === platform.spaceId ? { ...item, bounds } : item)),
  });
  for (const input of [
    move(detached),
    move(raised),
    { ...spec, spaces: spec.spaces.filter((item) => item.id !== platform.spaceId) },
    { ...spec, elements: [...spec.elements, { ...platform, id: 'garden' }] },
    { ...spec, elements: spec.elements.map((item) => (item === platform ? { ...item, material: 'm-grass' } : item)) },
    { ...spec, forbidden: [...spec.forbidden, '不得设置檐下平台'] },
  ]) {
    const code = buildSeedCode(buildBuildSheet(input), input, scheme);
    assert.ok(code);
    assert.doesNotMatch(code, /贴地平台/);
  }
  const differentRevision = buildSeedCode(sheet, { ...spec, schemeRevision: 2 }, scheme);
  assert.ok(differentRevision);
  assert.doesNotMatch(differentRevision, /贴地平台|嵌框：/);
});

test('双厚墙按分区换材，转角保留主材，室内不被共享墙填实，楼板两区独立', async () => {
  const base = expandedScheme(2);
  const scheme = DesignScheme.parse({
    ...base,
    elements: base.elements.map((element) => {
      const eastOrShared =
        element.kind === 'wall' && element.bounds.min[0] >= 12 && element.bounds.max[2] - element.bounds.min[2] === 9;
      const counterFloor = element.kind === 'slab' && element.bounds.min[0] === 12;
      return eastOrShared || counterFloor ? { ...element, material: 'm-wood' } : element;
    }),
  });
  const spec = compileBuildSpec(scheme);
  const sheet = buildBuildSheet(spec);
  const code = buildSeedCode(sheet, spec, scheme);
  assert.ok(code);
  assert.match(code, /重叠端保留主材/);
  assert.match(code, /跳过材质分区 .*超出已建结构/);
  const { host } = await executeSeedWithRoofs(code);
  for (const x of [14, 15]) {
    for (let z = 5; z < 14; z += 1) {
      const corner = z < 7 || z >= 12;
      assert.equal(host.world.get(x, 1, z), corner ? 'smooth_sandstone' : 'dark_oak_planks');
    }
  }
  assert.equal(host.world.get(12, 1, 9), 'air');
  assert.equal(host.world.get(11, 0, 9), 'stone_bricks');
  assert.equal(host.world.get(12, 0, 9), 'dark_oak_planks');
  assert.equal(host.world.get(15, 0, 13), 'dark_oak_planks');
  assert.equal(host.world.get(16, 0, 13), 'air');
  // 不可靠投影中的分区也必须一起跳过。
  const multiSpec = BuildSpec.parse({
    ...spec,
    levels: [...spec.levels, { id: 'upper', name: '二层', elevation: 6, height: 4 }],
  });
  const multiCode = buildSeedCode(buildBuildSheet(multiSpec), multiSpec, scheme);
  assert.ok(multiCode);
  assert.doesNotMatch(multiCode, /w\.box\(|w\.walls\(|w\.floorPlate\(/);
});

test('缺失或无效分区材质、无法裁成矩形的相交墙段不会破坏主体', async () => {
  const scheme = exampleScheme();
  const spec = compileBuildSpec(scheme);
  const sheet = buildBuildSheet(spec);
  const wall = findObject(sheet, 'wall');
  const north = wall.materialRegions?.[0];
  assert.ok(north);
  const middle = { ...north, bounds: { min: [5, 1, 4], max: [6, 5, 5] }, materialBlock: 'stone_bricks' };
  for (const regions of [
    [north, middle],
    [{ ...north, materialBlock: 'cave_air' }],
    [{ ...north, materialBlock: 'void_air' }],
    [{ ...north, materialBlock: null }],
    [{ ...north, bounds: { min: [4, 1, 4], max: [16, 6, 5] } }],
    [{ ...north, bounds: null }],
  ]) {
    const code = buildSeedCode({ ...sheet, objects: [patchObject(wall, { materialRegions: regions })] });
    assert.ok(code);
    assert.doesNotMatch(code, /w\.box\(/);
    const { host } = await executeSeedWithRoofs(code);
    assert.equal(host.world.get(5, 1, 4), 'dark_oak_planks');
  }
});

test('主入口仅在齐平且场地有余量时向外续铺，不覆盖场地构件', async () => {
  const scheme = expandedScheme(1);
  const spec = compileBuildSpec(scheme);
  const sheet = buildBuildSheet(spec);
  const code = buildSeedCode(sheet, spec, scheme);
  assert.ok(code);
  const { host } = await executeSeedWithRoofs(code);
  assert.equal(host.world.get(7, 0, 4), 'stone_bricks');
  assert.equal(host.world.get(8, 0, 4), 'stone_bricks');
  assert.equal(host.world.get(7, 1, 4), 'air');
  const noRoom = { ...sheet.siteBounds, min: [0, 0, 5] as const };
  const step = { ...sheet.datum, entryTransition: 'one-step' as const, gradeY: 0 };
  const garden = {
    ...spec.elements[0]!,
    kind: 'landscape' as const,
    bounds: { min: [7, 0, 4] as const, max: [8, 1, 5] as const },
  };
  for (const skipped of [
    buildSeedCode({ ...sheet, siteBounds: noRoom }, spec, scheme),
    buildSeedCode({ ...sheet, datum: step }, spec, scheme),
    buildSeedCode({ ...sheet, datum: { ...sheet.datum, entryThresholdY: 2 } }, spec, scheme),
    buildSeedCode(sheet, { ...spec, elements: [...spec.elements, garden] }, scheme),
  ]) {
    assert.ok(skipped);
    const { host: blocked } = await executeSeedWithRoofs(skipped);
    assert.equal(blocked.world.get(7, 0, 4), 'air');
    assert.equal(blocked.world.get(8, 0, 4), 'air');
    assert.match(skipped, /facade\('north'\)/);
  }
});

test('run9 BuildSheet → 确定性骨架，覆盖楼板/外墙/洞口，并按内部矩形推导 gable 屋脊沿 x', () => {
  const sheet = buildBuildSheet(RUN9_SPEC);
  const code = buildSeedCode(sheet, RUN9_SPEC);
  assert.ok(code !== null);
  assert.equal(code, buildSeedCode(sheet, RUN9_SPEC), '同一 BuildSheet + spec 必须逐字节一致');
  assert.match(code, /^\/\/ 由 BuildSheet 确定性预生成/);
  assert.doesNotMatch(code, /^\s*import\s/m, '沙箱 PG001 禁止 import，World/rect 是全局名');
  assert.match(code, /export default function build\(w: World\): void \{/);

  // floorPlate / walls：BuildSheet 半开 [2,0,2)..[12,1,10) 与 [2,1,2)..[12,5,10) → rect(2,2,11,9)。
  assert.match(
    code,
    /const slab_f1 = w\.floorPlate\(\{\n {4}footprint: rect\(2, 2, 11, 9\),\n {4}y: 0,\n {4}thickness: 1,\n {4}material: 'polished_andesite',\n {2}\}\);/,
  );
  assert.match(
    code,
    /const walls_f1 = w\.walls\(\{\n {4}footprint: rect\(2, 2, 11, 9\),\n {4}y: 1,\n {4}height: 4,\n {4}thickness: 1,\n {4}material: 'dark_oak_planks',\n {2}\}\);/,
  );
  assert.match(code, /thickness 1（BuildSheet 未给墙厚）/);

  // 洞口：hostId 是 BuildSpec 墙元素 id，经传入 spec 唯一映射到 BuildSheet 投影墙 walls_f1。
  // 北门宽 2、墙宽 10，中心起算 start=6，bounds minX=3 → at=-3；南窗 start=5、bounds minX=5 → at=0。
  assert.match(
    code,
    /in: walls_f1\.facade\('north'\),\n {4}kind: 'door',\n {4}width: 2,\n {4}height: 2,\n {4}sill: 0,\n {4}at: -3,/,
  );
  assert.match(
    code,
    /in: walls_f1\.facade\('south'\),\n {4}kind: 'window',\n {4}width: 4,\n {4}height: 2,\n {4}sill: 1,\n {4}at: 0,\n {4}fill: 'glass',/,
  );

  // gable 屋面：内部矩形 10×8（bounds 去两侧 overhang）→ width >= depth → ridge x，peakY 对齐 ridgeY。
  assert.match(code, /const roof = w\.roof\(\{\n {4}on: walls_f1,\n {4}kind: 'gable',\n {4}ridge: 'x',\n {4}peakY: 7,/);
  assert.match(code, /由内部矩形 10×8 按 design-expand width>=depth 规则推导/);
  assert.doesNotMatch(code, /屋面方向不确定/);
  assert.doesNotMatch(code, /high:/, 'gable 不输出 high');

  // 对象 id 与家具占位注释都在代码里，便于 agent 定位。
  assert.match(code, /\/\/ slab:f1/);
  assert.match(code, /\/\/ wall:f1/);
  assert.match(code, /\/\/ opening:op-entry-north/);
  assert.match(code, /\/\/ - furniture:f-bench-north（bench）/);

  // 不传 spec 时 hostId 无法从 BuildSheet 自身映射：保守跳过，不按位置猜测。
  const noSpecCode = buildSeedCode(sheet);
  assert.ok(noSpecCode !== null);
  assert.doesNotMatch(noSpecCode, /w\.opening\(/);
  assert.match(
    noSpecCode,
    /跳过 opening:op-entry-north：hostId=wall-f1-x-p000002-p000002-p000012 找不到对应的已生成外墙（不按位置猜测）/,
  );
});

test('不支持的屋面形式 / 冲突洞口被跳过并注释，其余结构仍生成', () => {
  const base = buildBuildSheet(RUN9_SPEC);
  const mutated: BuildSheet = {
    ...base,
    objects: base.objects.map((object) => {
      if (object.kind === 'roof') return patchObject(object, { form: 'butterfly' });
      if (object.kind === 'opening' && object.subtype === 'door') return patchObject(object, { width: 3 });
      return object;
    }),
  };
  const code = buildSeedCode(mutated, RUN9_SPEC);
  assert.ok(code !== null);
  assert.doesNotMatch(code, /w\.roof\(/);
  assert.match(code, /跳过 roof：屋面形式 butterfly 不受 World roof API 支持/);
  assert.doesNotMatch(code, /facade\('north'\)/);
  assert.match(code, /跳过 opening:op-entry-north：BuildSheet width=3、height=2/);
  assert.match(code, /facade\('south'\)/, '南窗仍应生成');
  assert.match(code, /w\.walls\(/);
});

test('H1 平屋面保留、H2 gable 沿 x、H3 shed 高侧 south、hip / pyramid 无方向歧义可生成', () => {
  const flatSheet = buildBuildSheet(H1_SPEC);
  const flatCode = buildSeedCode(flatSheet, H1_SPEC);
  assert.ok(flatCode !== null);
  assert.match(
    flatCode,
    /const slab_f1 = w\.floorPlate\(\{\n {4}footprint: rect\(1, 1, 6, 5\),\n {4}y: 0,\n {4}thickness: 1,\n {4}material: 'polished_andesite',\n {2}\}\);/,
  );
  assert.match(
    flatCode,
    /const walls_f1 = w\.walls\(\{\n {4}footprint: rect\(1, 1, 6, 5\),\n {4}y: 1,\n {4}height: 4,\n {4}thickness: 1,\n {4}material: 'stone_bricks',\n {2}\}\);/,
  );
  assert.match(
    flatCode,
    /const roof = w\.roof\(\{\n {4}on: walls_f1,\n {4}kind: 'flat',\n {4}overhang: 0,\n {4}thickness: 1,\n {4}material: 'deepslate_tiles',\n {2}\}\);/,
  );
  assert.doesNotMatch(flatCode, /peakY/);
  assert.doesNotMatch(flatCode, /ridge:/);

  const h2Sheet = buildBuildSheet(H2_SPEC);
  const h2Code = buildSeedCode(h2Sheet, H2_SPEC);
  assert.ok(h2Code !== null);
  assert.match(
    h2Code,
    /const roof = w\.roof\(\{\n {4}on: walls_f1,\n {4}kind: 'gable',\n {4}ridge: 'x',\n {4}peakY: 7,/,
  );
  assert.match(h2Code, /由内部矩形 10×8 按 design-expand width>=depth 规则推导/);
  assert.match(h2Code, /w\.walls\(/);

  const h3Sheet = buildBuildSheet(H3_SPEC);
  const h3Code = buildSeedCode(h3Sheet, H3_SPEC);
  assert.ok(h3Code !== null);
  // H3 内部矩形 8×6 → ridge x；overhang=0 时显式传 high='south'（与 ridge 默认高侧一致）。
  assert.match(
    h3Code,
    /const roof = w\.roof\(\{\n {4}on: walls_f1,\n {4}kind: 'shed',\n {4}high: 'south',\n {4}peakY: 7,/,
  );
  assert.match(h3Code, /high south（由内部矩形 8×6 推导 ridge x，高侧取 design-expand 默认）/);
  assert.doesNotMatch(h3Code, /ridge:/, 'shed 同时传 ridge 与 high 会被 roofSchema 拒绝');
  assert.match(h3Code, /w\.walls\(/);

  const hipSpec = BuildSpec.parse({ ...H2_SPEC, roof: { ...H2_SPEC.roof, form: 'hip' } });
  const hipSheet = buildBuildSheet(hipSpec);
  const hipCode = buildSeedCode(hipSheet, hipSpec);
  assert.ok(hipCode !== null);
  assert.match(hipCode, /const roof = w\.roof\(\{\n {4}on: walls_f1,\n {4}kind: 'hip',\n {4}peakY: 7,/);
  assert.doesNotMatch(hipCode, /ridge:/, 'hip 不接受 ridge，不能输出猜测方向');
  assert.match(hipCode, /in: walls_f1\.facade\('north'\)/);

  // pyramid 不在 DesignScheme RoofForm 枚举里，但 BuildSheet.form 是字符串、World roof 支持；直接构造验证不猜方向。
  const pyramidSheet: BuildSheet = {
    ...h2Sheet,
    objects: h2Sheet.objects.map((object) =>
      object.kind === 'roof' ? patchObject(object, { form: 'pyramid' }) : object,
    ),
  };
  const pyramidCode = buildSeedCode(pyramidSheet, H2_SPEC);
  assert.ok(pyramidCode !== null);
  assert.match(pyramidCode, /const roof = w\.roof\(\{\n {4}on: walls_f1,\n {4}kind: 'pyramid',\n {4}peakY: 7,/);
  assert.doesNotMatch(pyramidCode, /ridge:/, 'pyramid 不接受 ridge，不能输出猜测方向');
});

test('平屋面外墙顶与 eaveY 不一致时回落独立 footprint + y', () => {
  const flatSheet = buildBuildSheet(H1_SPEC);
  const detached: BuildSheet = {
    ...flatSheet,
    objects: flatSheet.objects.map((object) =>
      object.kind === 'wall'
        ? patchObject(object, {
            bounds: {
              min: [object.bounds.min[0], object.bounds.min[1], object.bounds.min[2]],
              max: [object.bounds.max[0], object.bounds.max[1] - 1, object.bounds.max[2]],
            },
          })
        : object,
    ),
  };
  const detachedCode = buildSeedCode(detached, H1_SPEC);
  assert.ok(detachedCode !== null);
  assert.match(detachedCode, /外墙 wall:f1 顶面 y=4 与 roof\.eaveY y=5 不一致，改用独立 footprint \+ y/);
  assert.match(
    detachedCode,
    /const roof = w\.roof\(\{\n {4}footprint: rect\(1, 1, 6, 5\),\n {4}y: 5,\n {4}kind: 'flat',/,
  );
});

test('多楼层同 footprint 非重叠墙按 y/height 分别生成；重叠墙整组跳过并注释', () => {
  const base = buildBuildSheet(RUN9_SPEC);
  const slab = findObject(base, 'slab');
  const wall = findObject(base, 'wall');
  const southWindow = base.objects.find(
    (object): object is Extract<SheetObject, { readonly kind: 'opening' }> =>
      object.kind === 'opening' && object.subtype === 'window',
  );
  assert.ok(southWindow !== undefined);

  const lowerWall = patchObject(wall, { id: 'wall:f1', unverifiedReason: null });
  const upperWall = patchObject(wall, {
    id: 'wall:f2',
    bounds: { min: [2, 5, 2], max: [12, 9, 10] },
    unverifiedReason: null,
  });
  const lowerOpening = patchObject(southWindow, {
    id: 'opening:lower',
    hostId: 'wall:f1',
    bounds: { min: [5, 2, 9], max: [9, 4, 10] },
    sillY: 2,
    headY: 4,
  });
  const upperOpening = patchObject(southWindow, {
    id: 'opening:upper',
    hostId: 'wall:f2',
    bounds: { min: [5, 6, 9], max: [9, 8, 10] },
    sillY: 6,
    headY: 8,
  });
  const multiFloor: BuildSheet = {
    ...base,
    objects: [slab, lowerWall, upperWall, lowerOpening, upperOpening],
  };
  const code = buildSeedCode(multiFloor);
  assert.ok(code !== null);
  assert.equal((code.match(/w\.walls\(/g) ?? []).length, 2, '两层应生成两个独立墙体');
  assert.match(code, /const walls_f1 = w\.walls\(\{\n {4}footprint: rect\(2, 2, 11, 9\),\n {4}y: 1,\n {4}height: 4,/);
  assert.match(code, /const walls_f2 = w\.walls\(\{\n {4}footprint: rect\(2, 2, 11, 9\),\n {4}y: 5,\n {4}height: 4,/);
  assert.match(
    code,
    /in: walls_f1\.facade\('south'\),\n {4}kind: 'window',\n {4}width: 4,\n {4}height: 2,\n {4}sill: 1,\n {4}at: 0,/,
  );
  assert.match(
    code,
    /in: walls_f2\.facade\('south'\),\n {4}kind: 'window',\n {4}width: 4,\n {4}height: 2,\n {4}sill: 1,\n {4}at: 0,/,
  );

  const overlapping: BuildSheet = {
    ...base,
    objects: [
      slab,
      lowerWall,
      patchObject(wall, {
        id: 'wall:f2',
        bounds: { min: [2, 3, 2], max: [12, 7, 10] },
        unverifiedReason: null,
      }),
    ],
  };
  const overlapCode = buildSeedCode(overlapping);
  assert.ok(overlapCode !== null);
  assert.doesNotMatch(overlapCode, /w\.walls\(/);
  assert.match(overlapCode, /跳过 wall:f1：墙体包络与 wall:f2 重叠/);
  assert.match(overlapCode, /跳过 wall:f2：墙体包络与 wall:f1 重叠/);
  assert.match(overlapCode, /w\.floorPlate\(/, '冲突墙组的楼板仍生成');
});

test('多墙时洞口按 hostId 精准匹配；hostId 指向错误/不存在墙时跳过，不按位置猜测', () => {
  const base = buildBuildSheet(RUN9_SPEC);
  const slab = findObject(base, 'slab');
  const wall = findObject(base, 'wall');
  const southWindow = base.objects.find(
    (object): object is Extract<SheetObject, { readonly kind: 'opening' }> =>
      object.kind === 'opening' && object.subtype === 'window',
  );
  assert.ok(southWindow !== undefined);

  const wallA = patchObject(wall, {
    id: 'wall:a',
    bounds: { min: [2, 1, 2], max: [12, 5, 10] },
    unverifiedReason: null,
  });
  const wallB = patchObject(wall, {
    id: 'wall:b',
    bounds: { min: [20, 1, 2], max: [30, 5, 10] },
    unverifiedReason: null,
  });
  const baseOpening = patchObject(southWindow, {
    bounds: { min: [5, 2, 9], max: [9, 4, 10] },
    sillY: 2,
    headY: 4,
    side: 'south',
  });
  const okA = patchObject(baseOpening, { id: 'opening:ok-a', hostId: 'wall:a' });
  const wrongHost = patchObject(baseOpening, { id: 'opening:wrong-host', hostId: 'wall:b' });
  const missingHost = patchObject(baseOpening, { id: 'opening:missing-host', hostId: 'wall:ghost' });
  const nullHost = patchObject(baseOpening, { id: 'opening:null-host', hostId: null });
  const sheet: BuildSheet = {
    ...base,
    objects: [slab, wallA, wallB, okA, wrongHost, missingHost, nullHost],
  };
  const code = buildSeedCode(sheet);
  assert.ok(code !== null);
  assert.equal((code.match(/w\.opening\(/g) ?? []).length, 2, '仅 hostId 匹配与 null 唯一几何候选生成');
  assert.match(code, /\/\/ opening:ok-a[\s\S]*?in: walls_a\.facade\('south'\)/);
  assert.match(code, /跳过 opening:wrong-host：洞口 bounds \/ side 与 hostId=wall:b 对应的外墙不匹配/);
  assert.match(code, /跳过 opening:missing-host：hostId=wall:ghost 找不到对应的已生成外墙（不按位置猜测）/);
  assert.doesNotMatch(code, /walls_b\.facade/, '匹配失败不能随意挂到另一面墙');
  assert.match(code, /\/\/ opening:null-host[\s\S]*?in: walls_a\.facade\('south'\)/);
});

test('墙厚：BuildSheet 未给时用 1，提供 thickness 时按真实厚度并校验可用墙身；非法/过大跳过', () => {
  const base = buildBuildSheet(RUN9_SPEC);
  const wall = findObject(base, 'wall');
  const slab = findObject(base, 'slab');
  const southWindow = base.objects.find(
    (object): object is Extract<SheetObject, { readonly kind: 'opening' }> =>
      object.kind === 'opening' && object.subtype === 'window',
  );
  assert.ok(southWindow !== undefined);

  const thickWall = patchObject(wall, { thickness: 2 });
  const centeredOpening = patchObject(southWindow, {
    id: 'opening:thick-window',
    hostId: 'wall:f1',
    bounds: { min: [5, 2, 9], max: [7, 4, 10] },
    width: 2,
    height: 2,
    sillY: 2,
    headY: 4,
    side: 'south',
  });
  const thickSheet: BuildSheet = { ...base, objects: [slab, thickWall, centeredOpening] };
  const thickCode = buildSeedCode(thickSheet);
  assert.ok(thickCode !== null);
  assert.match(thickCode, /\/\/ wall:f1 · .* · thickness 2（BuildSheet 提供）/);
  assert.match(
    thickCode,
    /const walls_f1 = w\.walls\(\{\n {4}footprint: rect\(2, 2, 11, 9\),\n {4}y: 1,\n {4}height: 4,\n {4}thickness: 2,/,
  );
  assert.match(thickCode, /in: walls_f1\.facade\('south'\),[\s\S]*?at: -1,/);

  const tooCloseOpening = patchObject(southWindow, {
    id: 'opening:too-close',
    hostId: 'wall:f1',
    bounds: { min: [3, 2, 9], max: [5, 4, 10] },
    width: 2,
    height: 2,
    sillY: 2,
    headY: 4,
    side: 'south',
  });
  const tooCloseSheet: BuildSheet = { ...base, objects: [slab, thickWall, tooCloseOpening] };
  const tooCloseCode = buildSeedCode(tooCloseSheet);
  assert.ok(tooCloseCode !== null);
  assert.match(tooCloseCode, /跳过 opening:too-close：洞口范围沿立面 \[3, 5\) 越出外墙可用墙身（两端各让 2 格转角）/);

  const tooLargeSheet: BuildSheet = {
    ...base,
    objects: [slab, patchObject(wall, { thickness: 4 })],
  };
  const tooLargeCode = buildSeedCode(tooLargeSheet);
  assert.ok(tooLargeCode !== null);
  assert.doesNotMatch(tooLargeCode, /w\.walls\(/);
  assert.match(tooLargeCode, /跳过 wall:f1：墙厚 thickness=4 相对占地 10×8 过大/);

  const invalidThicknessSheet: BuildSheet = {
    ...base,
    objects: [slab, patchObject(wall, { thickness: 1.5 })],
  };
  const invalidCode = buildSeedCode(invalidThicknessSheet);
  assert.ok(invalidCode !== null);
  assert.doesNotMatch(invalidCode, /w\.walls\(/);
  assert.match(invalidCode, /跳过 wall:f1：thickness=1.5 不是正整数/);
});

test('带 unverifiedReason 的对象跳过并在头部说明原因；其他可信对象继续生成；全部不可信返回 null', () => {
  const base = buildBuildSheet(RUN9_SPEC);
  const slab = findObject(base, 'slab');
  const wall = findObject(base, 'wall');
  const roof = findObject(base, 'roof');
  const door = findObject(base, 'opening');
  const unverifiedSlab = patchObject(slab, {
    id: 'slab:f2',
    bounds: { min: [2, 2, 2], max: [12, 3, 10] },
    unverifiedReason: 'multi-level slab envelope projection is not supported by the first cut',
  });
  const unverifiedWall = patchObject(wall, {
    id: 'wall:f2',
    bounds: { min: [2, 2, 2], max: [12, 6, 10] },
    unverifiedReason: 'multi-level wall envelope projection is not supported by the first cut',
  });
  const unverifiedRoof = patchObject(roof, {
    id: 'roof:unverified',
    unverifiedReason: 'roof segments unsupported',
  });
  const unverifiedOpening = patchObject(door, {
    id: 'opening:unverified',
    unverifiedReason: 'opening head is not above sill',
  });
  const mixed: BuildSheet = {
    ...base,
    objects: [slab, wall, unverifiedSlab, unverifiedWall, unverifiedRoof, unverifiedOpening],
  };
  const code = buildSeedCode(mixed);
  assert.ok(code !== null);
  assert.match(
    code,
    /\/\/ 注意：已跳过 4 个带 unverifiedReason 的对象（投影不可信，可能重叠或几何错误）：slab:f2（multi-level slab envelope projection is not supported by the first cut）；wall:f2（multi-level wall envelope projection is not supported by the first cut）；roof:unverified（roof segments unsupported）；opening:unverified（opening head is not above sill）。/,
  );
  assert.match(
    code,
    /跳过 slab:f2：带 unverifiedReason（multi-level slab envelope projection is not supported by the first cut）/,
  );
  assert.match(
    code,
    /跳过 wall:f2：带 unverifiedReason（multi-level wall envelope projection is not supported by the first cut）/,
  );
  assert.match(code, /跳过 roof:unverified：带 unverifiedReason（roof segments unsupported）/);
  assert.match(code, /跳过 opening:unverified：带 unverifiedReason（opening head is not above sill）/);
  assert.match(code, /w\.floorPlate\(/);
  assert.match(code, /const walls_f1 = w\.walls/);
  assert.doesNotMatch(code, /slab_f2/);
  assert.doesNotMatch(code, /walls_f2/);
  assert.doesNotMatch(code, /w\.opening\(/);

  const allUnverified: BuildSheet = {
    ...base,
    objects: [
      patchObject(slab, { unverifiedReason: 'untrusted slab projection' }),
      patchObject(wall, { unverifiedReason: 'untrusted wall projection' }),
    ],
  };
  assert.equal(buildSeedCode(allUnverified), null);

  // 真实多楼层 BuildSpec 的投影把 wall/slab 标成 unverifiedReason；gable 屋面仍可按 bounds 推导方向，
  // 但没有已生成外墙可锚定，改用独立 footprint + y；全部被跳过时才返回 null。
  const multiSpec = BuildSpec.parse({
    ...RUN9_SPEC,
    schemeId: 'scheme-multi-level-seed',
    levels: [...RUN9_SPEC.levels, { id: 'f2', name: '二层', elevation: 5, height: 4 }],
    counts: { ...RUN9_SPEC.counts, levels: 2 },
  });
  const multiSheet = buildBuildSheet(multiSpec);
  assert.ok(multiSheet.objects.some((object) => object.unverifiedReason?.includes('multi-level') === true));
  const multiCode = buildSeedCode(multiSheet, multiSpec);
  assert.ok(multiCode !== null);
  assert.doesNotMatch(multiCode, /w\.floorPlate\(/);
  assert.doesNotMatch(multiCode, /w\.walls\(/);
  assert.doesNotMatch(multiCode, /w\.opening\(/);
  assert.match(
    multiCode,
    /const roof = w\.roof\(\{\n {4}footprint: rect\(2, 2, 11, 9\),\n {4}y: 5,\n {4}kind: 'gable',\n {4}ridge: 'x',/,
  );
  const allUnverifiedMulti: BuildSheet = {
    ...multiSheet,
    objects: multiSheet.objects.map((object) =>
      object.kind === 'roof' ? patchObject(object, { unverifiedReason: 'roof projection untrusted' }) : object,
    ),
  };
  assert.equal(buildSeedCode(allUnverifiedMulti, multiSpec), null);
});

test('生成代码超过 MAX_CODE_BYTES 返回 null；正常输出不超过上限', () => {
  const base = buildBuildSheet(RUN9_SPEC);
  const huge: BuildSheet = { ...base, title: 'x'.repeat(MAX_CODE_BYTES + 1024) };
  assert.equal(buildSeedCode(huge, RUN9_SPEC), null);
  const normal = buildSeedCode(base, RUN9_SPEC);
  assert.ok(normal !== null);
  assert.ok(Buffer.byteLength(normal, 'utf8') <= MAX_CODE_BYTES);

  // 当代码只有加上分区后才会超限，仍应保留楼板和外墙等主体。
  const mixed = buildBuildSheet(compileBuildSpec(exampleScheme()));
  const wall = findObject(mixed, 'wall');
  const north = wall.materialRegions?.[0];
  assert.ok(north);
  const largeRegion = { ...north, elementId: 'x'.repeat(MAX_CODE_BYTES) };
  const skeleton = buildSeedCode({
    ...mixed,
    objects: [findObject(mixed, 'slab'), { ...wall, materialRegions: [largeRegion] }],
  });
  assert.ok(skeleton);
  assert.match(skeleton, /材质分区超出代码上限/);
  assert.match(skeleton, /w\.floorPlate\(/);
  assert.match(skeleton, /w\.walls\(/);
  assert.doesNotMatch(skeleton, /w\.box\(/);
});

test('异常输入不抛异常：非法 / 空 / 抛异常 Proxy 返回 null，单个坏对象只跳过并注释', () => {
  const base = buildBuildSheet(RUN9_SPEC);
  assert.equal(buildSeedCode(null as unknown as BuildSheet), null);
  assert.equal(buildSeedCode({ ...base, objects: [] }), null);
  const allInvalid = {
    ...base,
    objects: [
      {
        id: 'slab:broken',
        kind: 'slab',
        bounds: { min: [10, 0, 0], max: [5, 1, 5] },
        materialBlock: 'stone_bricks',
      },
    ],
  } as unknown as BuildSheet;
  assert.equal(buildSeedCode(allInvalid), null);

  const throwing = new Proxy(
    {},
    {
      get() {
        throw new Error('boom');
      },
    },
  ) as unknown as BuildSheet;
  assert.equal(buildSeedCode(throwing), null);

  const mixed = {
    ...base,
    objects: [
      base.objects[0],
      {
        id: 'slab:broken',
        kind: 'slab',
        bounds: { min: [1, 1, 1], max: [1, 2, 2] },
        materialBlock: 'stone_bricks',
      },
    ],
  } as unknown as BuildSheet;
  const mixedCode = buildSeedCode(mixed);
  assert.ok(mixedCode !== null);
  assert.match(mixedCode, /跳过 slab:broken：bounds 缺失或非法/);
  assert.match(mixedCode, /w\.walls\(/);
});

test('已确认 scheme 恢复墙厚：真实 design-expand 四侧外墙一致取厚，内部共享墙不干扰；无 scheme 回退 1', async () => {
  const scheme = expandedScheme(2);
  const spec = compileBuildSpec(scheme);
  const sheet = buildBuildSheet(spec);
  const code = buildSeedCode(sheet, spec, scheme);
  assert.ok(code !== null);
  assert.match(code, /thickness 2（来自 scheme）/);
  assert.match(
    code,
    /const walls_lv_ground = w\.walls\(\{\n {4}footprint: rect\(5, 5, 15, 13\),\n {4}y: 1,\n {4}height: 4,\n {4}thickness: 2,/,
  );
  assert.doesNotMatch(code, /thickness 1（BuildSheet 未给墙厚）/);

  const fallback = buildSeedCode(sheet, spec);
  assert.ok(fallback !== null);
  assert.match(fallback, /thickness 1（BuildSheet 未给墙厚）/);
  assert.match(fallback, /thickness: 1,/);

  const prechecker = createPrechecker(loadWorldDts());
  try {
    assert.deepEqual(await prechecker.check(code), { kind: 'ok' });
    await executeSeed(code);
  } finally {
    await prechecker.close();
  }
});

test('墙厚匹配边界：单元素 exact 匹配生效；不一致/缺 thickness/不匹配回退 1；scheme 厚度过大跳过', () => {
  const scheme = expandedScheme(2);
  const spec = compileBuildSpec(scheme);
  const sheet = buildBuildSheet(spec);
  const wallTemplate = scheme.elements.find((element) => element.kind === 'wall');
  assert.ok(wallTemplate !== undefined);

  // 单个 scheme 墙元素 bounds 与 BuildSheet wall 完全一致 → 直接采用它的 thickness。
  const exactScheme = DesignScheme.parse({
    ...scheme,
    elements: [{ ...wallTemplate, id: 'wall-full-envelope', bounds: scheme.site.buildingBounds, thickness: 3 }],
    openings: [],
    circulation: [],
    interiors: [],
    details: [],
    facades: [],
  });
  const exactCode = buildSeedCode(sheet, spec, exactScheme);
  assert.ok(exactCode !== null);
  assert.match(exactCode, /thickness 3（来自 scheme）/);
  assert.match(exactCode, /w\.walls\(\{[\s\S]*?thickness: 3,/);

  // 四侧外墙厚度不一致 → 歧义，回退 1 并注释。
  const northWall = scheme.elements.find(
    (element) => element.kind === 'wall' && element.level === 'lv-ground' && element.name.endsWith('北外墙'),
  );
  assert.ok(northWall !== undefined);
  const inconsistentScheme = DesignScheme.parse({
    ...scheme,
    elements: scheme.elements.map((element) => (element.id === northWall.id ? { ...element, thickness: 3 } : element)),
  });
  const inconsistentCode = buildSeedCode(sheet, spec, inconsistentScheme);
  assert.ok(inconsistentCode !== null);
  assert.match(inconsistentCode, /thickness 1（BuildSheet 未给墙厚；scheme 未采用：scheme 多侧外墙厚度不一致）/);
  assert.match(inconsistentCode, /thickness: 1,/);

  // scheme 外墙缺 thickness → 回退 1 并注释。
  const missingThicknessScheme = DesignScheme.parse({
    ...scheme,
    elements: scheme.elements.map((element) => (element.kind === 'wall' ? { ...element, thickness: null } : element)),
  });
  const missingCode = buildSeedCode(sheet, spec, missingThicknessScheme);
  assert.ok(missingCode !== null);
  assert.match(missingCode, /thickness 1（BuildSheet 未给墙厚；scheme 未采用：scheme 外墙缺少正整数 thickness）/);

  // scheme 与 BuildSheet wall bounds 不匹配（RUN9 wall 与 expanded scheme wall 不同占地）→ 回退 1。
  const run9Sheet = buildBuildSheet(RUN9_SPEC);
  const mismatchCode = buildSeedCode(run9Sheet, RUN9_SPEC, scheme);
  assert.ok(mismatchCode !== null);
  assert.match(mismatchCode, /thickness 1（BuildSheet 未给墙厚；scheme 未采用：scheme 墙元素 bounds 超出/);

  // scheme 给出过大墙厚：保持“内部空间不足则跳过墙”的既有保守行为。
  const tooLargeScheme = DesignScheme.parse({
    ...scheme,
    elements: scheme.elements.map((element) =>
      element.kind === 'wall' && !element.name.includes('共享墙') ? { ...element, thickness: 5 } : element,
    ),
  });
  const tooLargeCode = buildSeedCode(sheet, spec, tooLargeScheme);
  assert.ok(tooLargeCode !== null);
  assert.doesNotMatch(tooLargeCode, /w\.walls\(/);
  assert.match(tooLargeCode, /跳过 wall:lv-ground：墙厚 thickness=5 相对占地 11×9 过大/);
});

test('屋面方向字段优先：BuildSheet ridge/high 覆盖推导；非法/冲突/无承托保守跳过并注释', () => {
  const h2Sheet = buildBuildSheet(H2_SPEC);
  const gableZ = buildSeedCode(
    {
      ...h2Sheet,
      objects: h2Sheet.objects.map((object) => (object.kind === 'roof' ? patchObject(object, { ridge: 'z' }) : object)),
    },
    H2_SPEC,
  );
  assert.ok(gableZ !== null);
  assert.match(gableZ, /kind: 'gable',\n {4}ridge: 'z',/);
  assert.match(gableZ, /ridge z（BuildSheet 提供）/);
  assert.doesNotMatch(gableZ, /由内部矩形 10×8/);

  const h3Sheet = buildBuildSheet(H3_SPEC);
  const shedHighWest = buildSeedCode(
    {
      ...h3Sheet,
      objects: h3Sheet.objects.map((object) =>
        object.kind === 'roof' ? patchObject(object, { high: 'west' }) : object,
      ),
    },
    H3_SPEC,
  );
  assert.ok(shedHighWest !== null);
  assert.match(shedHighWest, /kind: 'shed',\n {4}high: 'west',/);
  assert.match(shedHighWest, /high west（BuildSheet 提供；单坡高侧）/);

  const invalidRidge = buildSeedCode(
    {
      ...h2Sheet,
      objects: h2Sheet.objects.map((object) =>
        object.kind === 'roof' ? patchObject(object, { ridge: 'diagonal' }) : object,
      ),
    },
    H2_SPEC,
  );
  assert.ok(invalidRidge !== null);
  assert.doesNotMatch(invalidRidge, /w\.roof\(/);
  assert.match(invalidRidge, /跳过 roof：屋面方向字段无效（ridge=diagonal 不是 'x' \/ 'z'），不猜测方向/);

  const conflicting = buildSeedCode(
    {
      ...h3Sheet,
      objects: h3Sheet.objects.map((object) =>
        object.kind === 'roof' ? patchObject(object, { ridge: 'x', high: 'east' }) : object,
      ),
    },
    H3_SPEC,
  );
  assert.ok(conflicting !== null);
  assert.doesNotMatch(conflicting, /w\.roof\(/);
  assert.match(conflicting, /跳过 roof：屋面方向字段无效（ridge=x 与 high=east 方向冲突），不猜测方向/);

  // overhang 吃掉整个占地：内部矩形 <= 0，保守跳过。
  const noFootprint = buildSeedCode(
    {
      ...h2Sheet,
      objects: h2Sheet.objects.map((object) =>
        object.kind === 'roof' ? patchObject(object, { overhang: 5 }) : object,
      ),
    },
    H2_SPEC,
  );
  assert.ok(noFootprint !== null);
  assert.doesNotMatch(noFootprint, /w\.roof\(/);
  assert.match(noFootprint, /跳过 roof：屋面 bounds 扣掉 overhang=5 后内部矩形 0×-2 没有承托占地，无法确定屋脊方向/);

  // bounds y 与 eaveY / ridgeY 不一致：保守跳过。
  const badY = buildSeedCode(
    {
      ...h2Sheet,
      objects: h2Sheet.objects.map((object) => (object.kind === 'roof' ? patchObject(object, { ridgeY: 8 }) : object)),
    },
    H2_SPEC,
  );
  assert.ok(badY !== null);
  assert.doesNotMatch(badY, /w\.roof\(/);
  assert.match(badY, /跳过 roof：bounds y \[5, 8\) 与 eaveY=5 \/ ridgeY=8 不一致/);
});

test('屋面语义：真实预检/执行后 bounds 对齐 BuildSheet，gable 沿 x/z、shed 高侧 south/east', async () => {
  const run9Sheet = buildBuildSheet(RUN9_SPEC);
  const h2Sheet = buildBuildSheet(H2_SPEC);
  const h3Sheet = buildBuildSheet(H3_SPEC);
  const h2Roof = findObject(h2Sheet, 'roof');

  const deepBase = {
    min: [20, 5, 2] as const,
    max: [28, 8, 12] as const,
  };
  const deepShedSheet: BuildSheet = {
    ...h2Sheet,
    objects: h2Sheet.objects.map((object) =>
      object.kind === 'roof'
        ? patchObject(object, { id: 'roof:deep-shed', form: 'shed', bounds: deepBase, overhang: 1, pitchDegrees: 20 })
        : object,
    ),
  };
  const deepGableSheet: BuildSheet = {
    ...h2Sheet,
    objects: h2Sheet.objects.map((object) =>
      object.kind === 'roof'
        ? patchObject(object, { id: 'roof:deep-gable', form: 'gable', bounds: deepBase, overhang: 1 })
        : object,
    ),
  };
  // 多屋面 + 孤立屋顶：H2 gable（锚定外墙）与 annex shed（无同占地外墙 → 独立 footprint + y）。
  const annex = patchObject(h2Roof, {
    id: 'roof:annex',
    form: 'shed',
    bounds: { min: [20, 5, 2], max: [28, 8, 12] },
    eaveY: 5,
    ridgeY: 7,
    overhang: 0,
    pitchDegrees: 20,
  });
  const multiRoofSheet: BuildSheet = { ...h2Sheet, objects: [...h2Sheet.objects, annex] };

  const cases: readonly (readonly [string, BuildSheet, BuildSpec])[] = [
    ['run9-gable-x', run9Sheet, RUN9_SPEC],
    ['h2-gable-x', h2Sheet, H2_SPEC],
    ['h3-shed-south', h3Sheet, H3_SPEC],
    ['deep-shed-east', deepShedSheet, H2_SPEC],
    ['deep-gable-z', deepGableSheet, H2_SPEC],
    ['multi-roof', multiRoofSheet, H2_SPEC],
  ];
  const prechecker = createPrechecker(loadWorldDts());
  const executions = new Map<
    string,
    { readonly host: ReturnType<typeof createWorld>; readonly roofs: readonly RoofCall[] }
  >();
  try {
    for (const [name, sheet, spec] of cases) {
      const code = buildSeedCode(sheet, spec);
      assert.ok(code !== null, name);
      assert.deepEqual(await prechecker.check(code), { kind: 'ok' }, name);
      const execution = await executeSeedWithRoofs(code);
      executions.set(name, execution);
      const expectedRoofs = sheet.objects.filter(
        (object): object is Extract<SheetObject, { readonly kind: 'roof' }> => object.kind === 'roof',
      );
      assert.equal(execution.roofs.length, expectedRoofs.length, `${name} 屋面数量`);
      for (let index = 0; index < expectedRoofs.length; index += 1) {
        const expected = expectedRoofs[index];
        const actual = execution.roofs[index];
        assert.ok(expected !== undefined && actual !== undefined, name);
        const expectedForm = expected.form;
        assert.equal(actual.options.kind, expectedForm, `${name} kind`);
        assert.deepEqual(halfOpenBounds(actual.result.bounds), expected.bounds, `${name} roof bounds`);
        if (expectedForm !== 'flat') assert.equal(actual.result.peak[1], expected.ridgeY, `${name} peakY`);
      }
    }
  } finally {
    await prechecker.close();
  }

  const run9Code = buildSeedCode(run9Sheet, RUN9_SPEC);
  assert.ok(run9Code !== null);
  assert.match(run9Code, /kind: 'gable',\n {4}ridge: 'x',/);
  const run9Exec = executions.get('run9-gable-x');
  assert.ok(run9Exec !== undefined);
  const run9Roof = run9Exec.roofs[0];
  assert.ok(run9Roof !== undefined);
  assert.equal(run9Roof.options.ridge, 'x');
  const [run9PeakX, , run9PeakZ] = run9Roof.result.peak;
  const run9Material = findObject(run9Sheet, 'roof').materialBlock;
  assert.equal(topBlockY(run9Exec.host, run9PeakX - 1, run9PeakZ, run9Material, 4, 8), 7, 'ridge x：沿 x 同为脊高');
  assert.equal(topBlockY(run9Exec.host, run9PeakX, run9PeakZ - 1, run9Material, 4, 8), 6, 'ridge x：沿 z 向檐口降坡');

  const h2Code = buildSeedCode(h2Sheet, H2_SPEC);
  assert.ok(h2Code !== null);
  assert.match(h2Code, /kind: 'gable',\n {4}ridge: 'x',/);
  const h2Exec = executions.get('h2-gable-x');
  assert.ok(h2Exec !== undefined);
  const h2RoofCall = h2Exec.roofs[0];
  assert.ok(h2RoofCall !== undefined);
  assert.equal(h2RoofCall.options.ridge, 'x');
  const [h2PeakX, , h2PeakZ] = h2RoofCall.result.peak;
  assert.equal(
    topBlockY(h2Exec.host, h2PeakX - 2, h2PeakZ, h2RoofCall.options.material, 4, 8),
    7,
    'H2 ridge x：沿 x 同高',
  );
  assert.equal(
    topBlockY(h2Exec.host, h2PeakX, h2PeakZ - 1, h2RoofCall.options.material, 4, 8),
    6,
    'H2 ridge x：沿 z 降坡',
  );

  const h3Code = buildSeedCode(h3Sheet, H3_SPEC);
  assert.ok(h3Code !== null);
  assert.match(h3Code, /kind: 'shed',\n {4}high: 'south',/);
  assert.ok(h3Code.includes('high south（由内部矩形 8×6 推导 ridge x'));
  const h3Exec = executions.get('h3-shed-south');
  assert.ok(h3Exec !== undefined);
  const h3RoofCall = h3Exec.roofs[0];
  assert.ok(h3RoofCall !== undefined);
  assert.equal(h3RoofCall.options.high, 'south');
  const [h3PeakX, , h3PeakZ] = h3RoofCall.result.peak;
  assert.equal(
    topBlockY(h3Exec.host, h3PeakX, h3PeakZ, h3RoofCall.options.material, 4, 8),
    7,
    'shed high south：南侧高',
  );
  assert.equal(topBlockY(h3Exec.host, h3PeakX, 1, h3RoofCall.options.material, 4, 8), 5, 'shed high south：北侧檐口');

  const deepShedCode = buildSeedCode(deepShedSheet, H2_SPEC);
  assert.ok(deepShedCode !== null);
  // overhang=1 时显式 high 会取消高侧出檐，改为 ridge 让默认高侧一致且 bounds 仍匹配 BuildSheet。
  assert.match(deepShedCode, /kind: 'shed',\n {4}ridge: 'z',/);
  assert.match(deepShedCode, /单坡默认高侧 east/);
  assert.doesNotMatch(deepShedCode, /kind: 'shed',\n {4}high:/);
  const deepShedExec = executions.get('deep-shed-east');
  assert.ok(deepShedExec !== undefined);
  const deepShedCall = deepShedExec.roofs[0];
  assert.ok(deepShedCall !== undefined);
  assert.equal(deepShedCall.options.ridge, 'z');
  const [deepShedPeakX, , deepShedPeakZ] = deepShedCall.result.peak;
  assert.equal(deepShedPeakX, 27, 'high east：峰位在东侧');
  assert.equal(
    topBlockY(deepShedExec.host, 27, deepShedPeakZ, deepShedCall.options.material, 4, 8),
    7,
    'high east：东侧高',
  );
  assert.equal(
    topBlockY(deepShedExec.host, 25, deepShedPeakZ, deepShedCall.options.material, 4, 8),
    6,
    'high east：向西降坡',
  );

  const deepGableCode = buildSeedCode(deepGableSheet, H2_SPEC);
  assert.ok(deepGableCode !== null);
  assert.match(deepGableCode, /kind: 'gable',\n {4}ridge: 'z',/);
  assert.match(deepGableCode, /由内部矩形 6×8 按 design-expand width>=depth 规则推导/);
  const deepGableExec = executions.get('deep-gable-z');
  assert.ok(deepGableExec !== undefined);
  const deepGableCall = deepGableExec.roofs[0];
  assert.ok(deepGableCall !== undefined);
  assert.equal(deepGableCall.options.ridge, 'z');
  const [deepGablePeakX, , deepGablePeakZ] = deepGableCall.result.peak;
  const deepGableTop = topBlockY(
    deepGableExec.host,
    deepGablePeakX,
    deepGablePeakZ - 1,
    deepGableCall.options.material,
    4,
    8,
  );
  assert.equal(deepGableTop, 7, 'ridge z：沿 z 同为脊高');
  const deepGableSide = topBlockY(
    deepGableExec.host,
    deepGablePeakX - 2,
    deepGablePeakZ,
    deepGableCall.options.material,
    4,
    8,
  );
  assert.ok(deepGableSide !== null && deepGableSide < 7, 'ridge z：沿 x 降坡');

  const multiCode = buildSeedCode(multiRoofSheet, H2_SPEC);
  assert.ok(multiCode !== null);
  assert.equal((multiCode.match(/w\.roof\(/g) ?? []).length, 2);
  assert.match(multiCode, /const roof = w\.roof\(\{\n {4}on: walls_f1,\n {4}kind: 'gable',\n {4}ridge: 'x',/);
  assert.match(
    multiCode,
    /const roof_annex = w\.roof\(\{\n {4}footprint: rect\(20, 2, 27, 11\),\n {4}y: 5,\n {4}kind: 'shed',\n {4}high: 'east',/,
  );
  assert.match(multiCode, /未找到同占地且墙顶等于 eaveY 的外墙锚点，改用独立 footprint \+ y/);
  const multiExec = executions.get('multi-roof');
  assert.ok(multiExec !== undefined);
  assert.equal(multiExec.roofs.length, 2);
  const annexRoof = multiExec.roofs[1];
  assert.ok(annexRoof !== undefined);
  assert.equal(annexRoof.options.high, 'east');
  assert.equal(annexRoof.result.peak[1], 7);
});

test('真实 design-expand 多段 L 形屋面：整体 bbox 方向与主段相反时不生成错误屋脊；唯一匹配到段时才按段 rect 推导', async () => {
  const scheme = oppositeRidgeLShapeScheme();
  const spec = compileBuildSpec(scheme);
  const sheet = buildBuildSheet(spec);
  const segments = scheme.roof.segments ?? [];
  assert.equal(segments.length, 2, '真实 design-expand 应产出 2 段屋面');
  const segmentDims = (
    segment: (typeof segments)[number],
  ): { readonly w: number; readonly d: number; readonly area: number } => {
    const w = segment.bounds.max[0] - segment.bounds.min[0] - 2 * segment.overhang;
    const d = segment.bounds.max[2] - segment.bounds.min[2] - 2 * segment.overhang;
    return { w, d, area: w * d };
  };
  const main = [...segments].sort((a, b) => segmentDims(b).area - segmentDims(a).area || a.id.localeCompare(b.id))[0];
  assert.ok(main !== undefined);
  const mainDims = segmentDims(main);
  const sheetRoof = findObject(sheet, 'roof');
  const internalW = sheetRoof.bounds.max[0] - sheetRoof.bounds.min[0] - 2 * sheetRoof.overhang;
  const internalD = sheetRoof.bounds.max[2] - sheetRoof.bounds.min[2] - 2 * sheetRoof.overhang;
  assert.ok(mainDims.w >= mainDims.d, '主屋面段应推导 ridge x');
  assert.ok(internalW < internalD, '折叠后的整体 bbox 若按旧规则会推导 ridge z（与主段相反）');

  const code = buildSeedCode(sheet, spec, scheme);
  assert.ok(code !== null);
  assert.doesNotMatch(code, /w\.roof\(/, '多段屋面无法唯一匹配时不能按整体 bbox 生成错误方向的屋面');
  assert.match(code, /跳过 roof：多段屋面，留给 agent/);
  assert.match(code, /不按整体 bbox 猜屋脊方向/);
  assert.equal(code, buildSeedCode(sheet, spec, scheme));

  // 只传 spec（同一方案含 roof.segments）也不能用折叠 bbox 猜方向。
  const specOnly = buildSeedCode(sheet, spec);
  assert.ok(specOnly !== null);
  assert.doesNotMatch(specOnly, /w\.roof\(/);
  assert.match(specOnly, /跳过 roof：多段屋面，留给 agent/);

  // 手工把 BuildSheet 屋面对象改成唯一对应主段 bounds/属性：保守匹配允许生成，且按该段 rect 推导。
  const matchedSheet: BuildSheet = {
    ...sheet,
    objects: sheet.objects.map((object) =>
      object.kind === 'roof'
        ? patchObject(object, {
            bounds: main.bounds,
            form: main.form,
            eaveY: main.eaveHeight,
            ridgeY: main.ridgeHeight,
            overhang: main.overhang,
            pitchDegrees: main.pitchDegrees,
          })
        : object,
    ),
  };
  const matchedCode = buildSeedCode(matchedSheet, spec, scheme);
  assert.ok(matchedCode !== null);
  assert.equal((matchedCode.match(/w\.roof\(/g) ?? []).length, 1);
  const expectedRidge = mainDims.w >= mainDims.d ? 'x' : 'z';
  assert.match(matchedCode, new RegExp(`kind: 'gable',\\n {4}ridge: '${expectedRidge}',`));
  assert.match(
    matchedCode,
    new RegExp(`由内部矩形 ${String(mainDims.w)}×${String(mainDims.d)} 按 design-expand width>=depth 规则推导`),
  );
  assert.doesNotMatch(matchedCode, /跳过 roof：多段屋面/);

  const prechecker = createPrechecker(loadWorldDts());
  try {
    assert.deepEqual(await prechecker.check(matchedCode), { kind: 'ok' });
    const execution = await executeSeedWithRoofs(matchedCode);
    assert.equal(execution.roofs.length, 1);
    const actual = execution.roofs[0];
    assert.ok(actual !== undefined);
    assert.deepEqual(halfOpenBounds(actual.result.bounds), main.bounds);
    assert.equal(actual.result.peak[1], main.ridgeHeight);
  } finally {
    await prechecker.close();
  }
});

test('显式 high + overhang>0 与均匀挑檐 BuildSheet bounds 冲突时跳过；high + overhang=0 真实 bounds 对齐 BuildSheet', async () => {
  const h3Sheet = buildBuildSheet(H3_SPEC);
  const h3Roof = findObject(h3Sheet, 'roof');
  const b = h3Roof.bounds;
  const uniformOverhangSheet: BuildSheet = {
    ...h3Sheet,
    objects: h3Sheet.objects.map((object) =>
      object.kind === 'roof'
        ? patchObject(object, {
            overhang: 1,
            high: 'south',
            bounds: {
              min: [b.min[0] - 1, b.min[1], b.min[2] - 1],
              max: [b.max[0] + 1, b.max[1], b.max[2] + 1],
            },
          })
        : object,
    ),
  };
  const skipped = buildSeedCode(uniformOverhangSheet, H3_SPEC);
  assert.ok(skipped !== null);
  assert.doesNotMatch(
    skipped,
    /w\.roof\(/,
    '显式 high+overhang>0 会取消高侧出檐，不能生成与 BuildSheet bounds 不符的屋面',
  );
  assert.match(skipped, /跳过 roof：屋面方向字段无效（显式 high=south 与 overhang=1 冲突/);
  assert.match(skipped, /World 显式 high 会取消高侧出檐/);

  // overhang=0 时显式 high 不改变 bounds：真实 World 结果的 bounds / 峰位必须对齐 BuildSheet。
  const highWestSheet: BuildSheet = {
    ...h3Sheet,
    objects: h3Sheet.objects.map((object) => (object.kind === 'roof' ? patchObject(object, { high: 'west' }) : object)),
  };
  const highWestCode = buildSeedCode(highWestSheet, H3_SPEC);
  assert.ok(highWestCode !== null);
  assert.match(highWestCode, /kind: 'shed',\n {4}high: 'west',/);
  const prechecker = createPrechecker(loadWorldDts());
  try {
    assert.deepEqual(await prechecker.check(highWestCode), { kind: 'ok' });
    const execution = await executeSeedWithRoofs(highWestCode);
    const call = execution.roofs[0];
    assert.ok(call !== undefined);
    assert.deepEqual(halfOpenBounds(call.result.bounds), highWestSheet.objects.find((o) => o.kind === 'roof')?.bounds);
    assert.equal(call.result.peak[1], h3Roof.ridgeY);
  } finally {
    await prechecker.close();
  }
});

test('坡面 maxInset 按 World 实际规则：合法的非长轴 shed high / gable ridge 不被近似值误跳过', async () => {
  const h3Sheet = buildBuildSheet(H3_SPEC);
  const h3Roof = findObject(h3Sheet, 'roof');
  // 6×2 承托占地：shed 显式 high=south 时 World maxInset = D-1 = 1（旧近似取两轴 floor 最小值得 0）。
  const narrowShedSheet: BuildSheet = {
    ...h3Sheet,
    objects: [
      patchObject(h3Roof, {
        form: 'shed',
        high: 'south',
        bounds: { min: [20, 5, 2], max: [26, 7, 4] },
        eaveY: 5,
        ridgeY: 6,
        overhang: 0,
      }),
    ],
  };
  // 3×2 承托占地：gable 显式 ridge=z 时 World maxInset = floor((W-1)/2) = 1（旧近似取两轴最小值得 0）。
  const narrowGableSheet: BuildSheet = {
    ...h3Sheet,
    objects: [
      patchObject(h3Roof, {
        form: 'gable',
        ridge: 'z',
        bounds: { min: [20, 5, 10], max: [23, 7, 12] },
        eaveY: 5,
        ridgeY: 6,
        overhang: 0,
      }),
    ],
  };
  // 6×2 承托 + overhang=1 的单坡（未显式 high，走 ridge 默认高侧）：World maxInset = D-1+overhang = 2。
  const narrowDerivedShedSheet: BuildSheet = {
    ...h3Sheet,
    objects: [
      patchObject(h3Roof, {
        form: 'shed',
        bounds: { min: [20, 5, 2], max: [28, 7, 6] },
        eaveY: 5,
        ridgeY: 6,
        overhang: 1,
      }),
    ],
  };
  const cases: readonly (readonly [string, BuildSheet, string, string])[] = [
    ['narrow-shed', narrowShedSheet, "kind: 'shed',\n    high: 'south',", 'shed'],
    ['narrow-gable', narrowGableSheet, "kind: 'gable',\n    ridge: 'z',", 'gable'],
    ['narrow-derived-shed', narrowDerivedShedSheet, "kind: 'shed',\n    ridge: 'x',", 'shed'],
  ];
  const prechecker = createPrechecker(loadWorldDts());
  try {
    for (const [name, sheet, expectedCall, expectedKind] of cases) {
      const code = buildSeedCode(sheet, H3_SPEC);
      assert.ok(code !== null, name);
      assert.match(code, new RegExp(expectedCall), name);
      assert.doesNotMatch(code, /跳过 roof：/, name);
      assert.deepEqual(await prechecker.check(code), { kind: 'ok' }, name);
      const execution = await executeSeedWithRoofs(code);
      const call = execution.roofs[0];
      assert.ok(call !== undefined, name);
      assert.equal(call.options.kind, expectedKind, name);
      const expectedRoof = findObject(sheet, 'roof');
      assert.deepEqual(halfOpenBounds(call.result.bounds), expectedRoof.bounds, `${name} bounds`);
      assert.equal(call.result.peak[1], expectedRoof.ridgeY, `${name} peakY`);
    }
  } finally {
    await prechecker.close();
  }
});

test('极短外墙段仍按所贴外边界正确归侧恢复墙厚，不因长小于厚被轴比较误记；变量重名自动去重', () => {
  const baseScheme = expandedScheme(2);
  const spec = compileBuildSpec(baseScheme);
  const sheet = buildBuildSheet(spec);
  const wallTemplate = baseScheme.elements.find((element) => element.kind === 'wall');
  assert.ok(wallTemplate !== undefined);
  const makeWall = (id: string, min: readonly [number, number, number], max: readonly [number, number, number]) =>
    ({
      ...wallTemplate,
      id,
      name: id,
      bounds: { min: [...min], max: [...max] },
      thickness: 2,
      spaceId: null,
    }) as typeof wallTemplate;
  // 西墙中段拆成 5 段 1 格长（厚 2 时 xSpan=2 > zSpan=1，旧轴比较会全部误判为 x 向，漏掉西侧）。
  const shortWestWalls = [7, 8, 9, 10, 11].map((z) =>
    makeWall(`wall-short-west-${String(z)}`, [5, 1, z], [7, 5, z + 1]),
  );
  const shortWallScheme = DesignScheme.parse({
    ...baseScheme,
    elements: [
      makeWall('wall-north', [5, 1, 5], [16, 5, 7]),
      makeWall('wall-south', [5, 1, 12], [16, 5, 14]),
      ...shortWestWalls,
      makeWall('wall-east', [14, 1, 7], [16, 5, 12]),
    ],
    openings: [],
    circulation: [],
    interiors: [],
    details: [],
    facades: [],
  });
  const code = buildSeedCode(sheet, spec, shortWallScheme);
  assert.ok(code !== null);
  assert.match(code, /thickness 2（来自 scheme）/);
  assert.doesNotMatch(code, /scheme 未采用/);

  // 同 safeNameSegment 的重复/标点 id 生成互不冲突的变量名。
  const run9Sheet = buildBuildSheet(RUN9_SPEC);
  const slab = findObject(run9Sheet, 'slab');
  const slabA = patchObject(slab, { id: 'slab:side/a' });
  const slabB = patchObject(slab, {
    id: 'slab:side a',
    bounds: { min: [20, 0, 2], max: [30, 1, 10] },
  });
  const duplicateNameSheet: BuildSheet = { ...run9Sheet, objects: [slabA, slabB] };
  const duplicateNameCode = buildSeedCode(duplicateNameSheet);
  assert.ok(duplicateNameCode !== null);
  assert.match(duplicateNameCode, /const slab_side_a = w\.floorPlate\(/);
  assert.match(duplicateNameCode, /const slab_side_a_2 = w\.floorPlate\(/);
});

test('生成代码通过真实 World 预检，并能由 createWorld 执行', async () => {
  const hipSpec = BuildSpec.parse({ ...H2_SPEC, roof: { ...H2_SPEC.roof, form: 'hip' } });
  const pairs: readonly (readonly [BuildSheet, BuildSpec])[] = [
    [buildBuildSheet(H1_SPEC), H1_SPEC],
    [buildBuildSheet(H2_SPEC), H2_SPEC],
    [buildBuildSheet(H3_SPEC), H3_SPEC],
    [buildBuildSheet(RUN9_SPEC), RUN9_SPEC],
    [buildBuildSheet(hipSpec), hipSpec],
  ];
  const base = buildBuildSheet(RUN9_SPEC);
  const slab = findObject(base, 'slab');
  const wall = findObject(base, 'wall');
  const southWindow = base.objects.find(
    (object): object is Extract<SheetObject, { readonly kind: 'opening' }> =>
      object.kind === 'opening' && object.subtype === 'window',
  );
  assert.ok(southWindow !== undefined);
  const multiFloor: BuildSheet = {
    ...base,
    objects: [
      slab,
      patchObject(wall, { id: 'wall:f1', unverifiedReason: null }),
      patchObject(wall, {
        id: 'wall:f2',
        bounds: { min: [2, 5, 2], max: [12, 9, 10] },
        unverifiedReason: null,
      }),
      patchObject(southWindow, {
        id: 'opening:lower',
        hostId: 'wall:f1',
        bounds: { min: [5, 2, 9], max: [9, 4, 10] },
        sillY: 2,
        headY: 4,
      }),
      patchObject(southWindow, {
        id: 'opening:upper',
        hostId: 'wall:f2',
        bounds: { min: [5, 6, 9], max: [9, 8, 10] },
        sillY: 6,
        headY: 8,
      }),
    ],
  };
  const thick: BuildSheet = {
    ...base,
    objects: [slab, patchObject(wall, { thickness: 2 })],
  };
  const extraCodes = [buildSeedCode(multiFloor), buildSeedCode(thick)];
  const prechecker = createPrechecker(loadWorldDts());
  try {
    for (const [sheet, spec] of pairs) {
      const code = buildSeedCode(sheet, spec);
      assert.ok(code !== null);
      assert.deepEqual(await prechecker.check(code), { kind: 'ok' });
      await executeSeed(code);
    }
    for (const code of extraCodes) {
      assert.ok(code !== null);
      assert.deepEqual(await prechecker.check(code), { kind: 'ok' });
      await executeSeed(code);
    }
  } finally {
    await prechecker.close();
  }
});

test('独立茶亭初稿有真实的固定家具和承灯梁，错误对象或占道均不写入', async () => {
  const scheme = exampleScheme();
  const spec = compileBuildSpec(scheme);
  const sheet = buildBuildSheet(spec);
  const code = buildSeedCode(sheet, spec, scheme);
  assert.ok(code);
  const { host } = await executeSeedWithRoofs(code);
  const grid = host.compose().grid;
  const registry = loadRegistry();
  const graph = extractAsBuiltObjects(grid, registry);
  const report = buildConformanceDiffReport({
    spec,
    registry,
    grid,
    graph,
    specPath: 'memory/build-spec.json',
    specSha256: '0'.repeat(64),
    archivePath: 'memory/building.pgar',
    archiveSha256: '1'.repeat(64),
    archiveBytes: 0,
  });
  assert.equal(report.summary.blocking, false);
  assert.equal(report.summary.pass, sheet.expectedObjects.length);
  assert.equal(grid.get(3, 3, 7)?.state.name, 'dark_oak_trapdoor');
  assert.equal(grid.get(3, 2, 8)?.state.name, 'dark_oak_slab');
  for (let y = 2; y <= 3; y++) for (let x = 6; x <= 11; x++) assert.equal(grid.get(x, y, 14), undefined);
  const rugs = measureFloorRugs(grid, registry, graph);
  for (const obj of graph.objects) {
    if (obj.kind !== 'unknown' || obj.unknown.overheadSpan === true) continue;
    // 框件属于贴在墙外的薄板，主结构图不把它们计入墙厚。
    if (
      obj.materials.length &&
      obj.materials.every((m) => m.block === 'dark_oak_trapdoor' || m.block === 'dark_oak_slab')
    ) {
      const { min, max } = obj.bounds;
      const west = min[0] === 3 && max[0] === 4 && min[1] >= 2 && max[1] <= 5 && min[2] >= 7 && max[2] <= 12;
      const south = min[2] === 14 && max[2] === 15 && min[1] >= 2 && max[1] <= 5 && min[0] >= 5 && max[0] <= 13;
      assert.ok(west || south, obj.id);
      continue;
    }
    const rug = rugs.find((r) => JSON.stringify(r.bounds) === JSON.stringify(obj.bounds));
    assert.ok(rug, obj.id);
    assert.equal(rug.cells, obj.cells);
    assert.deepEqual(rug.materials, obj.materials);
  }
  for (const item of sheet.furnitureObjects) {
    assert.ok(item.bounds);
    const { min, max } = item.bounds;
    for (let x = min[0]; x < max[0]; x++)
      for (let y = min[1]; y < max[1]; y++)
        for (let z = min[2]; z < max[2]; z++) {
          assert.ok(grid.get(x, y, z), item.id);
          if (item.furnitureKind === 'light') assert.ok(grid.get(x, y + 1, z), item.id);
        }
  }
  assert.equal(host.compose().overlapSummary.lostDecor, 0);
  const edited = {
    ...sheet,
    furnitureObjects: sheet.furnitureObjects.map((f) =>
      f.furnitureKind === 'table' ? { ...f, materialBlock: 'air' } : f,
    ),
  };
  const changed = buildSeedCode(edited, spec, scheme);
  assert.ok(changed);
  assert.equal((await executeSeedWithRoofs(changed)).host.world.get(6, 1, 9), 'air');
  const rerouted = {
    ...spec,
    routes: spec.routes.map((r) => ({ ...r, points: [[6, 1, 9] as const, [7, 1, 9] as const] })),
  };
  const safe = buildSeedCode(sheet, rerouted, scheme);
  assert.ok(safe);
  assert.equal((await executeSeedWithRoofs(safe)).host.world.get(6, 1, 9), 'air');
});

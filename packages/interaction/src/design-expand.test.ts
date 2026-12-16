import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { compileBuildBrief, lintBrief } from './brief.ts';
import { expandDesignIntent } from './design-expand.ts';
import { DesignIntent } from './design-intent.ts';
import type { DesignHostContext } from './design-intent.ts';
import { boundsOverlap, boundsWithin } from './primitives.ts';
import { renderPreviewBundle } from './preview.ts';
import { compileDesignReport } from './report.ts';
import { DesignScheme } from './scheme.ts';

function host(schemeId: string): DesignHostContext {
  return {
    schemeId,
    revision: 1,
    status: 'draft',
    sourceRequirements: { graphId: 'req-graph', revision: 1 },
    maxBlocks: 20_000,
    targetBlocks: 12_000,
    maxCostCny: 100_000,
    forbidden: ['不得改变已确认方案的主要布局'],
    defaultMaterialId: 'mat-wood',
    floorThickness: 1,
    requirementIds: [],
  };
}

const MATERIALS = [
  { id: 'mat-stone', name: '浅灰石', block: 'stone_bricks', role: 'structure', color: '#9a9a92', notes: null },
  { id: 'mat-wood', name: '深色木', block: 'dark_oak_planks', role: 'structure', color: '#4d3424', notes: null },
  { id: 'mat-plaster', name: '米色墙面', block: 'smooth_sandstone', role: 'wall', color: '#d8cbb0', notes: null },
  { id: 'mat-roof', name: '深瓦屋面', block: 'deepslate_tiles', role: 'roof', color: '#3f4145', notes: null },
  { id: 'mat-glass', name: '清玻璃', block: 'glass', role: 'glass', color: '#b8d4d6', notes: null },
  { id: 'mat-fabric', name: '米色织物', block: 'white_wool', role: 'furniture', color: '#e8e1d4', notes: null },
  { id: 'mat-grass', name: '草地', block: 'grass_block', role: 'landscape', color: '#6f8f4a', notes: null },
] as const;

const FACADES = [
  {
    side: 'north',
    baseMaterialId: 'mat-stone',
    bodyMaterialId: 'mat-wood',
    topMaterialId: null,
    bays: 3,
    windowWallRatio: null,
    notes: null,
  },
  {
    side: 'south',
    baseMaterialId: 'mat-stone',
    bodyMaterialId: 'mat-wood',
    topMaterialId: null,
    bays: 3,
    windowWallRatio: null,
    notes: null,
  },
  {
    side: 'east',
    baseMaterialId: 'mat-stone',
    bodyMaterialId: 'mat-wood',
    topMaterialId: null,
    bays: 2,
    windowWallRatio: null,
    notes: null,
  },
  {
    side: 'west',
    baseMaterialId: 'mat-stone',
    bodyMaterialId: 'mat-wood',
    topMaterialId: null,
    bays: 2,
    windowWallRatio: null,
    notes: null,
  },
] as const;

function teaIntent(): Record<string, unknown> {
  return {
    meta: { title: '稻田茶亭', concept: '面向南侧稻田的单间木构茶亭。', scope: 'exterior+interior' },
    site: {
      bounds: { x: [0, 16], z: [0, 12] },
      orientation: 'south',
      entrance: { side: 'south', notes: null },
      outdoorZones: [
        {
          id: 'zone-terrace',
          name: '南侧平台',
          kind: 'terrace',
          rect: { x: [3, 11], z: [9, 12] },
          materialId: 'mat-stone',
          notes: null,
        },
      ],
      notes: null,
    },
    program: {
      levels: [{ id: 'f1', name: '地面层', height: 3, floorMaterialId: 'mat-stone' }],
      rooms: [
        {
          id: 'tea',
          name: '主茶室',
          level: 'f1',
          kind: 'room',
          rect: { x: [3, 11], z: [3, 9] },
          areaM2: 48,
          occupancy: 8,
          adjacency: [],
          daylight: 'required',
          notes: null,
        },
      ],
    },
    envelope: { wallDefaults: { exteriorThickness: 1, interiorThickness: 1 }, walls: [], stairs: [] },
    openings: [
      {
        id: 'op-entry',
        name: '南侧入口',
        roomId: 'tea',
        side: 'south',
        kind: 'door',
        role: 'entrance',
        offset: 3,
        width: 2,
        height: 2,
        sill: 0,
        fill: '木框玻璃门',
        frameMaterial: 'mat-wood',
      },
      {
        id: 'win-north',
        name: '北向长窗',
        roomId: 'tea',
        side: 'north',
        kind: 'window',
        offset: 2,
        width: 4,
        height: 1,
        sill: 1,
        fill: '透明玻璃',
        frameMaterial: 'mat-wood',
      },
    ],
    structure: { system: 'post-and-beam', materialId: 'mat-wood', floorThickness: 1, cantilever: 0, notes: null },
    roof: {
      form: 'gable',
      materialId: 'mat-roof',
      pitchDegrees: 25,
      overhang: 1,
      ridgeAxis: 'x',
      drainage: null,
      skylights: [],
      notes: null,
    },
    facades: FACADES,
    materials: MATERIALS,
    furniture: [
      {
        id: 'f-table',
        name: '长茶桌',
        kind: 'table',
        roomId: 'tea',
        anchor: { kind: 'center' },
        footprint: { x: 2, z: 1 },
        orientation: 'south',
        height: 1,
        materialId: 'mat-wood',
        notes: null,
      },
      {
        id: 'f-bench',
        name: '北墙长凳',
        kind: 'bench',
        roomId: 'tea',
        anchor: { kind: 'wall', side: 'north', offset: 4 },
        footprint: { x: 3, z: 1 },
        orientation: 'south',
        height: 1,
        materialId: 'mat-wood',
        notes: null,
      },
    ],
    decisions: [],
    open: [],
  };
}

/** L 形顶层：主茶室 + 东侧扩展间，用于多段屋面。 */
function lShapeIntent(): Record<string, unknown> {
  const base = structuredClone(teaIntent());
  const meta = base['meta'] as Record<string, unknown>;
  meta['title'] = 'L 形茶室';
  meta['concept'] = '主茶室向东延伸一间，形成 L 形顶层平面。';
  const program = base['program'] as { rooms: Record<string, unknown>[] };
  const tea = program.rooms[0];
  if (tea === undefined) throw new Error('缺少主茶室');
  tea['adjacency'] = ['extension'];
  program.rooms.push({
    id: 'extension',
    name: '东侧扩展间',
    level: 'f1',
    kind: 'room',
    rect: { x: [11, 15], z: [3, 7] },
    occupancy: 2,
    adjacency: ['tea'],
    daylight: 'preferred',
    notes: null,
  });
  const furniture = base['furniture'] as Record<string, unknown>[];
  furniture.push({
    id: 'f-extension-table',
    name: '扩展间小桌',
    kind: 'table',
    roomId: 'extension',
    anchor: { kind: 'center' },
    footprint: { x: 2, z: 1 },
    orientation: null,
    height: 1,
    materialId: 'mat-wood',
    notes: null,
  });
  return base;
}

function houseIntent(): Record<string, unknown> {
  const base = teaIntent();
  return {
    ...base,
    meta: { title: '两层住宅', concept: '两层矩形住宅，首层起居与厨房，二层两间卧室。', scope: 'exterior+interior' },
    site: {
      bounds: { x: [0, 20], z: [0, 14] },
      orientation: 'south',
      entrance: { side: 'south', notes: null },
      outdoorZones: [],
      notes: null,
    },
    program: {
      levels: [
        { id: 'f1', name: '首层', height: 3, floorMaterialId: 'mat-stone' },
        { id: 'f2', name: '二层', height: 3, floorMaterialId: 'mat-wood' },
      ],
      rooms: [
        {
          id: 'living',
          name: '起居室',
          level: 'f1',
          kind: 'room',
          rect: { x: [2, 10], z: [2, 10] },
          areaM2: 64,
          occupancy: 4,
          adjacency: ['kitchen'],
          daylight: 'required',
          notes: null,
        },
        {
          id: 'kitchen',
          name: '厨房',
          level: 'f1',
          kind: 'service',
          rect: { x: [10, 16], z: [2, 10] },
          areaM2: 48,
          occupancy: 2,
          adjacency: ['living'],
          daylight: 'preferred',
          notes: null,
        },
        {
          id: 'bed1',
          name: '主卧',
          level: 'f2',
          kind: 'room',
          rect: { x: [2, 9], z: [2, 10] },
          areaM2: 56,
          occupancy: 2,
          adjacency: ['bed2'],
          daylight: 'required',
          notes: null,
        },
        {
          id: 'bed2',
          name: '次卧',
          level: 'f2',
          kind: 'room',
          rect: { x: [9, 16], z: [2, 10] },
          areaM2: 56,
          occupancy: 2,
          adjacency: ['bed1'],
          daylight: 'preferred',
          notes: null,
        },
      ],
    },
    envelope: {
      wallDefaults: { exteriorThickness: 1, interiorThickness: 1 },
      walls: [],
      stairs: [
        {
          id: 'stair-main',
          name: '主楼梯',
          roomId: 'living',
          fromLevel: 'f1',
          toLevel: 'f2',
          start: { x: 3, z: 9 },
          direction: 'north',
          width: 2,
          treads: 5,
          materialId: 'mat-wood',
        },
      ],
    },
    openings: [
      {
        id: 'op-entry',
        name: '南侧入口',
        roomId: 'living',
        side: 'south',
        kind: 'door',
        role: 'entrance',
        offset: 2,
        width: 2,
        height: 2,
        sill: 0,
        fill: '木门',
        frameMaterial: 'mat-wood',
      },
      {
        id: 'win-bed1',
        name: '主卧北窗',
        roomId: 'bed1',
        side: 'north',
        kind: 'window',
        offset: 2,
        width: 2,
        height: 1,
        sill: 1,
        fill: '玻璃',
        frameMaterial: 'mat-wood',
      },
    ],
    roof: { form: 'flat', materialId: 'mat-roof', overhang: 1, drainage: null, skylights: [], notes: null },
    structure: { system: 'frame', materialId: 'mat-wood', floorThickness: 1, cantilever: 0, notes: null },
    furniture: [
      {
        id: 'f-living-table',
        name: '起居桌',
        kind: 'table',
        roomId: 'living',
        anchor: { kind: 'center' },
        footprint: { x: 2, z: 1 },
        orientation: null,
        materialId: 'mat-wood',
        notes: null,
      },
      {
        id: 'f-kitchen-counter',
        name: '厨房台面',
        kind: 'counter',
        roomId: 'kitchen',
        anchor: { kind: 'center' },
        footprint: { x: 2, z: 1 },
        orientation: null,
        materialId: 'mat-wood',
        notes: null,
      },
      {
        id: 'f-bed1',
        name: '主卧床',
        kind: 'bed',
        roomId: 'bed1',
        anchor: { kind: 'center' },
        footprint: { x: 2, z: 2 },
        orientation: null,
        materialId: 'mat-fabric',
        notes: null,
      },
      {
        id: 'f-bed2',
        name: '次卧床',
        kind: 'bed',
        roomId: 'bed2',
        anchor: { kind: 'center' },
        footprint: { x: 2, z: 2 },
        orientation: null,
        materialId: 'mat-fabric',
        notes: null,
      },
    ],
    decisions: [],
    open: [],
  };
}

function courtyardIntent(): Record<string, unknown> {
  const base = teaIntent();
  return {
    ...base,
    meta: { title: '稻田小院', concept: '8×6 茶室与南侧平台、东侧草地。', scope: 'exterior+entry' },
    site: {
      bounds: { x: [0, 20], z: [0, 16] },
      orientation: 'south',
      entrance: { side: 'south', notes: null },
      outdoorZones: [
        {
          id: 'zone-terrace',
          name: '南侧平台',
          kind: 'terrace',
          rect: { x: [3, 11], z: [9, 12] },
          materialId: 'mat-stone',
          notes: null,
        },
        {
          id: 'zone-garden',
          name: '东侧草地',
          kind: 'garden',
          rect: { x: [12, 18], z: [3, 9] },
          materialId: 'mat-grass',
          notes: null,
        },
      ],
      notes: null,
    },
    furniture: [
      {
        id: 'f-outdoor-table',
        name: '平台茶桌',
        kind: 'table',
        roomId: 'zone-terrace',
        anchor: { kind: 'center' },
        footprint: { x: 2, z: 1 },
        orientation: null,
        materialId: 'mat-wood',
        notes: null,
      },
    ],
    decisions: [],
    open: [],
  };
}

test('8×6 茶亭：房间、外墙、门窗、家具、报告 / lint / preview 全链路可跑', () => {
  const resolved = expandDesignIntent(teaIntent(), host('scheme-tea'));
  const { scheme, facts } = resolved;
  assert.equal(DesignScheme.safeParse(scheme).success, true);
  assert.equal(facts.counts.rooms, 1);
  assert.equal(facts.counts.exteriorWalls, 4);
  assert.equal(facts.counts.sharedWalls, 0);
  assert.equal(facts.counts.openings, 2);
  assert.equal(facts.counts.furniture, 2);
  assert.equal(facts.rooms[0]?.nominalAreaM2, 48);
  const entry = scheme.openings.find((opening) => opening.id === 'op-entry');
  assert.ok(entry !== undefined);
  assert.deepEqual(entry.bounds, { min: [6, 1, 8], max: [8, 3, 9] });
  assert.ok(scheme.elements.some((element) => element.id === entry.host && element.kind === 'wall'));
  const interior = scheme.interiors.find((item) => item.spaceId === 'tea');
  assert.equal(interior?.furnitureSpecs.length, 2);
  assert.ok(resolved.warnings.some((warning) => warning.code === 'entry-route-not-modeled'));
  const brief = compileBuildBrief(scheme);
  assert.deepEqual(lintBrief(brief), []);
  assert.match(compileDesignReport(scheme), /稻田茶亭/);
  assert.ok(renderPreviewBundle(scheme).files.length >= 5);
});

test('净室 4×4：优先保留通行带，再搜索全部空位，实际家具数不包含丢弃项', () => {
  const base = DesignIntent.parse(
    JSON.parse(readFileSync(new URL('../fixtures/design-intent-furniture-fit.json', import.meta.url), 'utf8')),
  );
  const furniture = Array.from({ length: 15 }, (_, index) => ({
    ...base.furniture[0],
    id: `item-${String(index)}`,
    footprint: { x: 1, z: 1 },
    anchor: { kind: 'center' },
  }));
  const input = { ...base, furniture };
  const resolved = expandDesignIntent(input, host('scheme-crowded'));
  const specs = resolved.scheme.interiors[0]!.furnitureSpecs;
  assert.equal(specs.length, 14);
  assert.equal(resolved.facts.counts.furniture, specs.length);
  assert.equal(resolved.warnings.filter((item) => item.code === 'furniture-dropped').length, 1);
  assert.ok(resolved.conflicts.some((item) => item.kind === 'furniture-drop' && item.severity === 'blocking'));
  const clear = { min: [4, 1, 6], max: [6, 3, 7] } as const;
  for (const [index, item] of specs.entries()) {
    assert.equal(boundsOverlap(item.bounds, clear), false);
    assert.ok(specs.slice(0, index).every((previous) => !boundsOverlap(previous.bounds, item.bounds)));
  }
  assert.deepEqual(expandDesignIntent(input, host('scheme-crowded')), resolved);
});

test('茶亭常用锚点占满后仍有连续空位，长桌保持 2×1，门内地毯不触发避让', () => {
  const base = DesignIntent.parse(teaIntent());
  const anchors = [
    { kind: 'center' },
    ...['north', 'west', 'east'].map((side) => ({ kind: 'wall', side, offset: side === 'north' ? 4 : 3 })),
    ...['nw', 'ne', 'sw', 'se'].map((corner) => ({ kind: 'corner', corner })),
  ];
  const furniture = [
    ...anchors.map((anchor, index) => ({
      ...base.furniture[0],
      kind: 'chair',
      id: `chair-${String(index)}`,
      anchor,
      footprint: { x: 1, z: 1 },
    })),
    base.furniture[0],
    { ...base.furniture[0], id: 'rug', kind: 'rug', anchor: { kind: 'wall', side: 'south', offset: 4 } },
  ];
  const { scheme, warnings } = expandDesignIntent({ ...base, furniture }, host('scheme-gap'));
  const specs = scheme.interiors[0]!.furnitureSpecs;
  assert.equal(specs.length, furniture.length);
  assert.deepEqual(specs.find((item) => item.kind === 'table')?.bounds, { min: [4, 1, 5], max: [6, 2, 6] });
  assert.deepEqual(specs.find((item) => item.kind === 'rug')?.bounds, { min: [6, 1, 7], max: [8, 2, 8] });
  assert.ok(warnings.some((item) => item.code === 'furniture-relocated' && item.path === 'furniture.f-table.anchor'));
  assert.ok(!warnings.some((item) => item.code === 'furniture-shrunk'));
});

test('决策 requirementIds 引用不存在时自动丢弃并警告，不阻断展开', () => {
  const intent = teaIntent();
  intent['decisions'] = [
    {
      id: 'dec-known',
      topic: '朝向',
      choice: '主要开口朝南。',
      rationale: '南侧看稻田。',
      source: 'user',
      requirementIds: ['req-known'],
    },
    {
      id: 'dec-bad',
      topic: '材料',
      choice: '木构。',
      rationale: '与需求一致。',
      source: 'agent',
      requirementIds: ['req-known', 'req-missing'],
    },
  ];

  const { scheme, warnings } = expandDesignIntent(intent, {
    ...host('scheme-decision-ref'),
    requirementIds: ['req-known'],
  });
  const decision = scheme.decisions.find((item) => item.id === 'dec-bad');
  assert.ok(decision !== undefined);
  assert.equal(decision.topic, '材料');
  assert.equal(decision.choice, '木构。');
  assert.deepEqual(decision.requirementIds, ['req-known']);
  const dropped = warnings.filter((warning) => warning.code === 'requirement-reference-dropped');
  assert.equal(dropped.length, 1);
  const droppedWarning = dropped[0];
  assert.ok(droppedWarning !== undefined);
  assert.equal(droppedWarning.path, 'decisions.dec-bad.requirementIds');
  assert.match(droppedWarning.message, /dec-bad/);
  assert.match(droppedWarning.message, /req-missing/);
  assert.match(droppedWarning.message, /不影响几何展开/);
  const brief = compileBuildBrief(scheme);
  assert.deepEqual(lintBrief(brief), []);
  assert.match(compileDesignReport(scheme), /稻田茶亭/);
});

test('决策 requirementIds 全部不存在时清空引用并保留决策，仍成功展开', () => {
  const intent = teaIntent();
  intent['decisions'] = [
    {
      id: 'dec-all-missing',
      topic: '材料',
      choice: '木构。',
      rationale: '与已删除的需求一致。',
      source: 'agent',
      requirementIds: ['req-gone-a', 'req-gone-b'],
    },
  ];

  const { scheme, warnings } = expandDesignIntent(intent, {
    ...host('scheme-decision-all-missing'),
    requirementIds: ['req-known'],
  });
  const decision = scheme.decisions.find((item) => item.id === 'dec-all-missing');
  assert.ok(decision !== undefined);
  assert.deepEqual(decision.requirementIds, []);
  assert.equal(decision.topic, '材料');
  const dropped = warnings.find((warning) => warning.code === 'requirement-reference-dropped');
  assert.ok(dropped !== undefined);
  assert.equal(dropped.path, 'decisions.dec-all-missing.requirementIds');
  assert.match(dropped.message, /req-gone-a/);
  assert.match(dropped.message, /req-gone-b/);
  assert.deepEqual(lintBrief(compileBuildBrief(scheme)), []);
  assert.match(compileDesignReport(scheme), /稻田茶亭/);
});

test('真实失败形态：dec-material 引用 pref-color-muted 时丢弃标签但保留决策', () => {
  const intent = teaIntent();
  intent['decisions'] = [
    {
      id: 'dec-material',
      topic: '材料',
      choice: '深色木搭配浅灰石。',
      rationale: '参考已改名的配色需求。',
      source: 'agent',
      requirementIds: ['req-known', 'pref-color-muted'],
    },
  ];

  const { scheme, warnings } = expandDesignIntent(intent, {
    ...host('scheme-decision-material-ref'),
    requirementIds: ['req-known'],
  });
  const decision = scheme.decisions.find((item) => item.id === 'dec-material');
  assert.ok(decision !== undefined);
  assert.deepEqual(decision.requirementIds, ['req-known']);
  const dropped = warnings.find((warning) => warning.code === 'requirement-reference-dropped');
  assert.ok(dropped !== undefined);
  assert.equal(dropped.path, 'decisions.dec-material.requirementIds');
  assert.match(dropped.message, /pref-color-muted/);
  assert.match(dropped.message, /不影响几何展开/);
  assert.deepEqual(lintBrief(compileBuildBrief(scheme)), []);
  assert.match(compileDesignReport(scheme), /稻田茶亭/);
});

test('两层住宅：楼板、楼梯占位、共享墙去重', () => {
  const { scheme, facts } = expandDesignIntent(houseIntent(), host('scheme-house'));
  assert.equal(facts.counts.levels, 2);
  assert.equal(facts.counts.sharedWalls, 2);
  assert.equal(
    facts.counts.sharedWalls,
    new Set(
      scheme.elements
        .filter((element) => element.kind === 'wall' && element.spaceId === null)
        .map((element) => JSON.stringify(element.bounds)),
    ).size,
  );
  assert.equal(facts.counts.slabs, 4);
  assert.equal(facts.counts.stairs, 1);
  assert.equal(scheme.elements.filter((element) => element.kind === 'stair').length, 1);
  const route = scheme.circulation.find((item) => item.kind === 'stair');
  assert.ok(route !== undefined);
  assert.equal(route.fromSpaceId, 'living');
  assert.equal(route.toSpaceId, 'bed1');
  assert.equal(scheme.interiors.length, 4);
  assert.ok(scheme.interiors.every((interior) => interior.furnitureSpecs.length === 1));
  const brief = compileBuildBrief(scheme);
  assert.deepEqual(lintBrief(brief), []);
});

test('两层住宅：共享门两侧各留一格，硬家具不占用上下两层楼梯投影', () => {
  const base = DesignIntent.parse(houseIntent());
  const input = {
    ...base,
    openings: [
      ...base.openings,
      { ...base.openings[0], id: 'shared', side: 'east', offset: 3, role: 'interior', kind: 'opening' },
    ],
    furniture: [
      { ...base.furniture[0], anchor: { kind: 'wall', side: 'east', offset: 4 } },
      { ...base.furniture[1], anchor: { kind: 'wall', side: 'west', offset: 4 } },
      { ...base.furniture[2], anchor: { kind: 'corner', corner: 'nw' } },
      { ...base.furniture[2], id: 'lower', roomId: 'living', anchor: { kind: 'corner', corner: 'nw' } },
    ],
  };
  const { scheme, warnings } = expandDesignIntent(input, host('scheme-passage'));
  const specs = scheme.interiors.flatMap((item) => item.furnitureSpecs);
  assert.equal(specs.length, 4);
  assert.equal(warnings.filter((item) => item.code === 'furniture-relocated').length, 4);
  const door = { min: [9, 1, 5], max: [12, 3, 7] } as const;
  const stair = { min: [2, 1, 4], max: [4, 7, 9] } as const;
  assert.ok(specs.every((item) => !boundsOverlap(item.bounds, door) && !boundsOverlap(item.bounds, stair)));
});

test('小院与室外家具：分区正面积、家具支承在分区表面、外墙不覆盖分区', () => {
  const { scheme, facts, warnings } = expandDesignIntent(courtyardIntent(), host('scheme-court'));
  assert.equal(facts.counts.rooms, 1);
  assert.equal(scheme.spaces.filter((space) => space.kind === 'outdoor').length, 2);
  assert.equal(scheme.site.outdoorZones.length, 2);
  const terrace = scheme.site.outdoorZones.find((zone) => zone.id === 'zone-terrace');
  assert.ok(terrace !== undefined);
  assert.equal(boundsWithin(terrace.bounds, scheme.site.bounds), true);
  const interior = scheme.interiors.find((item) => item.spaceId === 'zone-terrace');
  const furniture = interior?.furnitureSpecs[0];
  assert.ok(furniture !== undefined);
  assert.equal(furniture.bounds.min[1], terrace.bounds.max[1]);
  assert.equal(furniture.bounds.min[1], scheme.levels[0]!.elevation);
  assert.equal(boundsOverlap(furniture.bounds, terrace.bounds), false);
  for (const axis of [0, 2] as const) {
    assert.ok(furniture.bounds.min[axis] >= terrace.bounds.min[axis]);
    assert.ok(furniture.bounds.max[axis] <= terrace.bounds.max[axis]);
  }
  assert.ok(
    scheme.elements
      .filter((element) => element.kind === 'wall')
      .every((element) => !boundsOverlap(element.bounds, terrace.bounds)),
  );
  assert.ok(warnings.some((warning) => warning.code === 'interior-furniture-missing'));
  const brief = compileBuildBrief(scheme);
  assert.deepEqual(lintBrief(brief), []);
  assert.ok(renderPreviewBundle(scheme).files.length >= 5);
});

test('平台家具留出门外落脚面，漂浮或跨出平台的室外家具仍被拒绝', () => {
  const base = DesignIntent.parse(courtyardIntent());
  const furniture = [{ ...base.furniture[0]!, footprint: { x: 2, z: 2 } }];
  const { scheme } = expandDesignIntent({ ...base, furniture }, host('scheme-terrace'));
  const outside = scheme.interiors.find((item) => item.spaceId === 'zone-terrace')!;
  const table = outside.furnitureSpecs[0]!;
  assert.ok(!boundsOverlap(table.bounds, { min: [6, 1, 9], max: [8, 3, 10] }));
  assert.equal(table.bounds.min[1], 1);
  for (const bounds of [
    { min: [6, 2, 9], max: [8, 3, 11] },
    { min: [10, 1, 9], max: [12, 2, 11] },
  ]) {
    const interiors = scheme.interiors.map((item) =>
      item === outside ? { ...item, furnitureSpecs: [{ ...table, bounds }] } : item,
    );
    const result = DesignScheme.safeParse({ ...scheme, interiors });
    assert.ok(!result.success);
    assert.match(result.error.message, /家具 f-outdoor-table 与所属空间 zone-terrace 没有重叠/);
  }
});

test('真实失败形态：共享边被写 exterior 仍派生 shared，保留材质覆盖并记录 warning', () => {
  // 房间布局取自 .work/r2-live-tea-2026-10-19T16-01-47-338Z/intent.draft.raw.json；
  // 显式把 room-hall:east / room-storage:west 写成 exterior，复现真实 wall-kind-conflict。
  const raw = JSON.parse(
    readFileSync(new URL('../fixtures/design-intent-wall-kind-conflict.json', import.meta.url), 'utf8'),
  ) as unknown;
  const intent = DesignIntent.parse(raw);
  const { scheme, facts, warnings } = expandDesignIntent(intent, host('scheme-wall-kind'));

  assert.equal(facts.counts.sharedWalls, 3);
  assert.equal(warnings.filter((warning) => warning.code === 'wall-kind-ignored').length, 2);
  assert.equal(
    warnings.some((warning) => warning.code === 'wall-kind-conflict'),
    false,
  );

  const shared = scheme.elements.find(
    (element) => element.kind === 'wall' && element.name.includes('茶亭主厅 / 储物间'),
  );
  assert.ok(shared !== undefined);
  assert.equal(shared.spaceId, null);
  assert.equal(shared.material, 'mat-wood-column');

  const exterior = scheme.elements.find((element) => element.kind === 'wall' && element.name === '茶亭主厅 南外墙');
  assert.ok(exterior !== undefined);
  assert.equal(exterior.material, 'mat-wood-column');
});

test('L 形顶层自动分解为 2 段屋面，elements / lint / preview 通过', () => {
  const { scheme, warnings } = expandDesignIntent(lShapeIntent(), host('scheme-l-roof'));
  const roofs = scheme.elements.filter((element) => element.kind === 'roof');
  assert.equal(roofs.length, 2);
  assert.equal(scheme.roof.segments?.length, 2);
  assert.equal(
    warnings.some((warning) => warning.code === 'multi-roof-mvp'),
    true,
  );
  assert.equal(new Set(roofs.map((roof) => roof.bounds.min[1])).size, 1);
  const brief = compileBuildBrief(scheme);
  assert.deepEqual(lintBrief(brief), []);
  assert.ok(renderPreviewBundle(scheme).files.length >= 5);
  assert.match(compileDesignReport(scheme), /多段屋面：共 2 段/);
});

test('L 形平屋面自动分解为 2 段，不伪造屋脊', () => {
  const base = lShapeIntent();
  const roof = base['roof'] as Record<string, unknown>;
  roof['form'] = 'flat';
  Reflect.deleteProperty(roof, 'pitchDegrees');
  const { scheme } = expandDesignIntent(base, host('scheme-l-flat'));
  assert.equal(scheme.roof.form, 'flat');
  const segments = scheme.roof.segments;
  assert.ok(segments !== undefined);
  assert.equal(segments.length, 2);
  assert.equal(
    segments.every(
      (segment) => segment.form === 'flat' && segment.pitchDegrees === 0 && segment.ridgeHeight === segment.eaveHeight,
    ),
    true,
  );
});

test('16×11 书屋按檐边到脊顶的格心测角，校准只影响建议坡度', () => {
  const base = DesignIntent.parse(teaIntent());
  const input = {
    ...base,
    site: { ...base.site, bounds: { x: [0, 30], z: [0, 24] }, outdoorZones: [] },
    program: {
      levels: base.program.levels.map((level) => ({ ...level, height: 5 })),
      rooms: base.program.rooms.map((room) => ({ ...room, rect: { x: [7, 23], z: [5, 16] }, areaM2: 176 })),
    },
    roof: { ...base.roof, pitchDegrees: 30 },
  };
  const source = { ...host('scheme-library'), allowRoofPitchCalibration: true };
  const { scheme, intent, warnings } = expandDesignIntent(input, source);
  assert.equal(scheme.roof.eaveHeight, 6);
  assert.equal(scheme.roof.ridgeHeight, 10);
  assert.equal(scheme.roof.pitchDegrees, 33.7);
  assert.equal(intent.roof.pitchDegrees, 30);
  assert.ok(warnings.some((w) => w.code === 'roof-pitch-calibrated' && w.path === 'roof.pitchDegrees'));
  for (const sourceWithLock of [
    { ...source, allowRoofPitchCalibration: false },
    { ...source, status: 'confirmed' as const },
    host('scheme-library'),
  ]) {
    const locked = expandDesignIntent(input, sourceWithLock);
    assert.equal(locked.scheme.roof.pitchDegrees, 30);
    assert.ok(locked.warnings.some((w) => w.code === 'roof-pitch-unrepresentable'));
  }
  const nearby = expandDesignIntent({ ...input, roof: { ...input.roof, pitchDegrees: 34 } }, source);
  assert.equal(nearby.scheme.roof.pitchDegrees, 34);
  assert.equal(nearby.scheme.roof.ridgeHeight, 10);
  assert.ok(!nearby.warnings.some((w) => w.code.startsWith('roof-pitch')));
});

test('偶数跨双坡、四坡按首列脊顶测角，单坡按一侧全跨测角', () => {
  const base = DesignIntent.parse(teaIntent());
  const source = { ...host('scheme-pitch'), allowRoofPitchCalibration: true };
  for (const form of ['gable', 'hip', 'shed']) {
    const { scheme } = expandDesignIntent({ ...base, roof: { ...base.roof, form, pitchDegrees: 45 } }, source);
    assert.equal(scheme.roof.ridgeHeight - scheme.roof.eaveHeight, form === 'shed' ? 7 : 3);
    assert.equal(scheme.roof.pitchDegrees, 45);
  }
  const steep = expandDesignIntent({ ...base, roof: { ...base.roof, overhang: 0, pitchDegrees: 60 } }, source);
  assert.equal(steep.scheme.roof.pitchDegrees, 56.3);
  assert.equal(steep.intent.roof.pitchDegrees, 60);
});

test('显式 roof.segments 按给定分段展开，主屋面取面积最大段', () => {
  const base = lShapeIntent();
  const roof = base['roof'] as Record<string, unknown>;
  roof['segments'] = [
    {
      id: 'r-west',
      rect: { x: [3, 11], z: [3, 9] },
      form: 'gable',
      materialId: 'mat-roof',
      pitchDegrees: 30,
      overhang: 1,
    },
    {
      id: 'r-east',
      rect: { x: [11, 15], z: [3, 7] },
      form: 'shed',
      materialId: 'mat-roof',
      pitchDegrees: 20,
      overhang: 1,
    },
  ];
  const { scheme, warnings } = expandDesignIntent(base, host('scheme-l-explicit'));
  assert.equal(scheme.elements.filter((element) => element.kind === 'roof').length, 2);
  assert.deepEqual(
    scheme.roof.segments?.map((segment) => segment.id),
    ['r-west', 'r-east'],
  );
  assert.equal(scheme.roof.form, 'gable');
  assert.equal(
    warnings.some((warning) => warning.code === 'multi-roof-mvp'),
    true,
  );
});

test('屋面段重叠 / 越界 / 面积不完整都明确失败', () => {
  const overlap = lShapeIntent();
  (overlap['roof'] as Record<string, unknown>)['segments'] = [
    { id: 'a', rect: { x: [3, 11], z: [3, 9] }, form: 'gable', materialId: 'mat-roof', pitchDegrees: 30, overhang: 1 },
    { id: 'b', rect: { x: [5, 13], z: [4, 8] }, form: 'gable', materialId: 'mat-roof', pitchDegrees: 30, overhang: 1 },
  ];
  assert.throws(() => DesignIntent.parse(overlap), /重叠/);

  const outside = lShapeIntent();
  (outside['roof'] as Record<string, unknown>)['segments'] = [
    { id: 'a', rect: { x: [3, 17], z: [3, 9] }, form: 'gable', materialId: 'mat-roof', pitchDegrees: 30, overhang: 1 },
  ];
  assert.throws(() => DesignIntent.parse(outside), /超出场地范围/);

  const incomplete = lShapeIntent();
  (incomplete['roof'] as Record<string, unknown>)['segments'] = [
    { id: 'a', rect: { x: [3, 11], z: [3, 9] }, form: 'gable', materialId: 'mat-roof', pitchDegrees: 30, overhang: 1 },
  ];
  assert.throws(() => expandDesignIntent(incomplete, host('scheme-l-incomplete')), /面积与顶层房间并集不一致/);
});

test('真实失败形态：同墙段重叠窗合并为 union，lint / preview 通过', () => {
  const raw = JSON.parse(
    readFileSync(new URL('../fixtures/design-intent-opening-conflict.json', import.meta.url), 'utf8'),
  ) as unknown;
  const { scheme, warnings } = expandDesignIntent(raw, host('scheme-opening-merge'));
  const south = scheme.openings.filter((opening) => opening.side === 'south');
  assert.equal(south.length, 1);
  const merged = south[0];
  assert.ok(merged !== undefined);
  assert.equal(merged.id, 'op-south-win');
  assert.equal(merged.bounds.max[0] - merged.bounds.min[0], 4);
  assert.equal(
    warnings.some((warning) => warning.code === 'opening-merged'),
    true,
  );
  const brief = compileBuildBrief(scheme);
  assert.deepEqual(lintBrief(brief), []);
  assert.ok(renderPreviewBundle(scheme).files.length >= 5);
});

test('入口 offset 越界时 clamp 到墙段合法区间，并记录 opening-clamped', () => {
  const base = JSON.parse(
    readFileSync(new URL('../fixtures/design-intent-opening-conflict.json', import.meta.url), 'utf8'),
  ) as { openings: Record<string, unknown>[] };
  const entry = base.openings[0];
  if (entry === undefined) throw new Error('fixture 缺少入口');
  entry['offset'] = 0;
  entry['width'] = 2;
  const { scheme, warnings } = expandDesignIntent(base, host('scheme-opening-clamp'));
  const resolved = scheme.openings.find((opening) => opening.id === 'op-entry');
  assert.ok(resolved !== undefined);
  assert.equal(resolved.bounds.min[0], 3);
  assert.equal(
    warnings.some((warning) => warning.code === 'opening-clamped'),
    true,
  );
  const brief = compileBuildBrief(scheme);
  assert.deepEqual(lintBrief(brief), []);
  assert.ok(renderPreviewBundle(scheme).files.length >= 5);
});

test('门 + 窗重叠：保留门，窗缩窄到剩余墙段', () => {
  const base = JSON.parse(
    readFileSync(new URL('../fixtures/design-intent-opening-conflict.json', import.meta.url), 'utf8'),
  ) as { openings: Record<string, unknown>[] };
  const first = base.openings[1];
  if (first === undefined) throw new Error('fixture 缺少南侧洞口');
  first['id'] = 'op-south-door';
  first['name'] = '南侧内门';
  first['kind'] = 'door';
  first['role'] = 'interior';
  first['sill'] = 0;
  const { scheme, warnings } = expandDesignIntent(base, host('scheme-opening-door'));
  assert.ok(scheme.openings.some((opening) => opening.id === 'op-south-door'));
  const window = scheme.openings.find((opening) => opening.id === 'op-south-glass');
  assert.ok(window !== undefined);
  // 墙身 x=[3,7)，门占 [3,6)，x=7 是东墙转角，不能再拿来开窗。
  assert.deepEqual(window.bounds, { min: [6, 2, 7], max: [7, 3, 8] });
  assert.equal(
    warnings.some((warning) => warning.code === 'opening-shrunk'),
    true,
  );
});

test('同一 intent 两次展开逐字节相同', () => {
  const first = expandDesignIntent(teaIntent(), host('scheme-tea'));
  const second = expandDesignIntent(teaIntent(), host('scheme-tea'));
  assert.equal(JSON.stringify(first.scheme), JSON.stringify(second.scheme));
  assert.equal(JSON.stringify(first.facts), JSON.stringify(second.facts));
  assert.equal(JSON.stringify(first.warnings), JSON.stringify(second.warnings));
});

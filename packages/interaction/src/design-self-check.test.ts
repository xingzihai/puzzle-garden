import assert from 'node:assert/strict';
import { test } from 'node:test';

import { expandDesignIntent } from './design-expand.ts';
import { designSelfCheck, designSelfCheckSummary, DESIGN_SELF_CHECK_MAX_LINES } from './design-self-check.ts';
import { exampleIntent } from './example-intent.ts';
import { exampleScheme } from './example.ts';
import type { DesignScheme } from './scheme.ts';

function mutatedExample(mutate: (value: Record<string, unknown>) => void): DesignScheme {
  const value = structuredClone(exampleScheme()) as unknown as Record<string, unknown>;
  mutate(value);
  return value as unknown as DesignScheme;
}

test('空方案 / 缺字段 / 异常结构安全返回 4 行且不抛错', () => {
  const inputs: readonly (DesignScheme | null | undefined)[] = [
    null,
    undefined,
    {} as DesignScheme,
    { meta: null, levels: 'bad', openings: [42], interiors: [{ furnitureSpecs: 'bad' }] } as unknown as DesignScheme,
    {
      site: { buildingBounds: { min: [1], max: null } },
      roof: { form: 3, pitchDegrees: 'steep' },
      spaces: [null],
    } as unknown as DesignScheme,
  ];
  for (const input of inputs) {
    const lines = designSelfCheck(input);
    assert.equal(lines.length, DESIGN_SELF_CHECK_MAX_LINES);
    for (const line of lines) assert.ok(line.length > 0);
  }
  const text = designSelfCheckSummary(null);
  assert.match(text, /体量：未提供/);
  assert.match(text, /屋面：未提供/);
  assert.match(text, /洞口 0/);
  assert.match(text, /open 0/);
  assert.equal(text.split('\n').length, 4);
  const expectedEmpty = [
    '体量：未提供',
    '屋面：未提供',
    '立面：开间 未提供，窗墙比 未提供；洞口 0；窗标高 —',
    '室内：记录 0，家具 0 件，空房/无家具 0；未决：open 0',
  ].join('\n');
  assert.equal(text, expectedEmpty);
  assert.equal(designSelfCheckSummary(undefined), expectedEmpty);
  assert.equal(designSelfCheckSummary({} as DesignScheme), expectedEmpty);
  assert.equal(DESIGN_SELF_CHECK_MAX_LINES, 4);
});

test('完整样例输出体量、屋面、立面洞口、室内与未决事实', () => {
  const text = designSelfCheckSummary(exampleScheme(), { openConflicts: 0 });
  const lines = text.split('\n');
  assert.equal(lines.length, 4);
  for (const expected of [
    '体量：占地 12×10m，1 层，层高 4m，墙高 4m',
    '屋面：gable 30°，挑檐 1m（檐口 5m / 屋脊 8m，挑檐/墙高 25%）',
    '立面：开间 北3/东2/南4/西2，窗墙比 北0/东0/南0.25/西0.15',
    '洞口 门1/窗2',
    '窗标高 同层同侧 1 档',
    '入口门 北 y1/首层 y1',
    '室内：记录 3，家具 10 件，空房/无家具 0',
    '未决：open 0，冲突 0',
  ]) {
    assert.ok(text.includes(expected), `自检缺少：${expected}\n实际：${text}`);
  }
  for (const line of lines) assert.ok(line.length <= 300);
  assert.doesNotMatch(text, /硬家具与墙体|四面有墙/);
});

test('硬家具贴墙不相交，嵌入墙内时标出家具与墙体，排除未纳入的室内', () => {
  const collision = (included: boolean) =>
    mutatedExample((value) => {
      value['interiors'] = [
        {
          included,
          spaceId: 'sp-counter',
          furnitureSpecs: [
            {
              id: 'fu-counter-shelf',
              kind: 'shelf',
              bounds: { min: [15, 1, 6], max: [16, 4, 9] },
            },
          ],
        },
      ];
    });
  assert.match(designSelfCheckSummary(collision(true)), /硬家具与墙体包围盒相交 1（fu-counter-shelf \/ el-wall-east）/);
  assert.doesNotMatch(designSelfCheckSummary(collision(false)), /硬家具与墙体/);
});

test('相邻房间的共墙须有实际门洞，窗和相邻关系都不等于通行', () => {
  const intent = exampleIntent();
  const host = {
    schemeId: 'closed',
    revision: 1,
    sourceRequirements: { graphId: 'req-tea', revision: 1 },
    maxBlocks: 20_000,
  };
  const opening = {
    ...intent.openings[0]!,
    id: 'op-shared',
    name: '传递口',
    side: 'east',
    role: 'interior',
    width: 1,
  } as const;
  const expanded = (kind: 'window' | 'opening') =>
    expandDesignIntent(
      {
        ...intent,
        openings: [...intent.openings, { ...opening, kind }],
      },
      host,
    ).scheme;
  assert.match(designSelfCheckSummary(expanded('window')), /四面有墙且无门洞 1（柜台与储物）/);
  assert.doesNotMatch(designSelfCheckSummary(expanded('opening')), /四面有墙且无门洞/);
});

test('入口为敞口与院门时也报告底部标高，不把窗当入口', () => {
  const summary = (kind: string) =>
    designSelfCheckSummary(
      mutatedExample((value) => {
        const openings = value['openings'] as Record<string, unknown>[];
        openings[0]!['kind'] = kind;
      }),
    );
  assert.match(summary('opening'), /入口洞口 北 y1\/首层 y1/);
  assert.match(summary('gate'), /入口院门 北 y1\/首层 y1/);
  assert.doesNotMatch(summary('window'), /入口/);
});

test('确定性：同输入两次结果逐字节一致；冲突数可选且只报数字', () => {
  const first = designSelfCheck(exampleScheme());
  const second = designSelfCheck(exampleScheme());
  assert.deepEqual(first, second);
  const without = designSelfCheckSummary(exampleScheme());
  assert.equal(without.includes('冲突'), false);
  assert.ok(designSelfCheckSummary(exampleScheme(), { openConflicts: 2 }).includes('未决：open 0，冲突 2'));
  assert.ok(designSelfCheckSummary(exampleScheme(), { openConflicts: -1 }).includes('未决：open 0'));
});

test('未决 open / deferred、空房 / 无家具按数字与位置报告', () => {
  const withOpen = mutatedExample((value) => {
    value['open'] = [
      {
        id: 'o-entry',
        question: '入口方向？',
        impact: 'layout',
        owner: 'user',
        status: 'open',
        defaultAssumption: null,
        freeForBuilder: false,
      },
      {
        id: 'o-light',
        question: '灯具色温？',
        impact: 'other',
        owner: 'agent',
        status: 'deferred',
        defaultAssumption: '暖光',
        freeForBuilder: true,
      },
    ];
  });
  const openText = designSelfCheckSummary(withOpen);
  assert.ok(openText.includes('open 1（deferred 1）'), openText);

  const emptyInteriors = mutatedExample((value) => {
    value['interiors'] = [];
  });
  const emptyText = designSelfCheckSummary(emptyInteriors);
  assert.ok(emptyText.includes('记录 0，家具 0 件，空房/无家具 2（喝茶区、柜台与储物）'), emptyText);

  const noFurniture = mutatedExample((value) => {
    const interiors = value['interiors'] as { furnitureSpecs: unknown[] }[];
    interiors[0]!.furnitureSpecs = [];
  });
  const noFurnitureText = designSelfCheckSummary(noFurniture);
  assert.equal(noFurnitureText.includes('空房/无家具 1（喝茶区）'), true, noFurnitureText);
});

test('缺省字段回退：无有效楼层、仅坡度/仅形式、多段屋面、未知洞口与孤立空室内', () => {
  const fallback = mutatedExample((value) => {
    value['levels'] = 'bad';
    value['roof'] = {
      form: '',
      pitchDegrees: 20,
      eaveHeight: 5,
      ridgeHeight: 7,
      segments: [{ id: 'r1' }, { id: 'r2' }],
    };
    value['openings'] = [
      {
        id: 'op-x',
        name: '未知洞口',
        level: 'lv-ground',
        host: 'el-wall-north',
        kind: 'skylight',
        side: 'north',
        bounds: { min: [6, 2, 4], max: [8, 4, 5] },
        fill: 'm-glass',
        frameMaterial: null,
        notes: null,
      },
    ];
    const interiors = value['interiors'] as Record<string, unknown>[];
    interiors.push({
      id: 'in-orphan',
      spaceId: 'zone-terrace',
      name: '平台空室内',
      furniture: [],
      furnitureSpecs: [],
      included: false,
      notes: null,
    });
  });
  const text = designSelfCheckSummary(fallback);
  assert.match(text, /体量：占地 12×10m，墙高 7m/);
  assert.match(text, /屋面：20°，多段 2，檐口 5m \/ 屋脊 7m/);
  assert.match(text, /洞口 其他1/);
  assert.match(text, /空房\/无家具 1（平台空室内）/);

  const formOnly = mutatedExample((value) => {
    value['roof'] = { form: 'flat' };
  });
  assert.match(designSelfCheckSummary(formOnly), /屋面：flat/);

  const overhangOnly = { roof: { overhang: 1 } } as unknown as DesignScheme;
  assert.match(designSelfCheckSummary(overhangOnly), /屋面：挑檐 1m$/m);
});

test('多层、窗标高不一致与缺省窗墙比按洞口事实计算', () => {
  const multi = mutatedExample((value) => {
    value['levels'] = [
      { id: 'lv-ground', name: '首层', elevation: 1, height: 3 },
      { id: 'lv-2', name: '二层', elevation: 4, height: 4 },
    ];
    const openings = value['openings'] as Record<string, unknown>[];
    openings.push({
      id: 'op-south-window-2',
      name: '南侧高窗',
      level: 'lv-ground',
      host: 'el-wall-south',
      kind: 'window',
      side: 'south',
      bounds: { min: [7, 3, 13], max: [9, 4, 14] },
      fill: 'm-glass',
      frameMaterial: 'm-wood',
      notes: null,
    });
    openings.push({
      id: 'op-south-window-3',
      name: '二层南窗',
      level: 'lv-2',
      host: 'el-wall-south',
      kind: 'window',
      side: 'south',
      bounds: { min: [6, 5, 13], max: [12, 7, 14] },
      fill: 'm-glass',
      frameMaterial: 'm-wood',
      notes: null,
    });
  });
  const multiText = designSelfCheckSummary(multi);
  assert.ok(multiText.includes('2 层，层高 3m/4m，墙高 7m'), multiText);
  assert.ok(multiText.includes('挑檐/墙高 14%'), multiText);
  assert.ok(multiText.includes('窗标高 南/lv-ground 窗台[2,3]/窗顶[4]'), multiText);

  const derived = mutatedExample((value) => {
    const facades = value['facades'] as { windowWallRatio: number | null }[];
    for (const facade of facades) facade.windowWallRatio = null;
  });
  const derivedText = designSelfCheckSummary(derived);
  assert.ok(derivedText.includes('窗墙比 北0/东0/南0.25/西0.15'), derivedText);
});

test('窗墙比保留真实比值，重叠与越界窗只标事实不截断为 1', () => {
  const outOfBounds = mutatedExample((value) => {
    for (const facade of value['facades'] as { windowWallRatio: number | null }[]) facade.windowWallRatio = null;
    value['openings'] = [
      {
        id: 'op-south-oversize',
        name: '越界南窗',
        level: 'lv-ground',
        host: 'el-wall-south',
        kind: 'window',
        side: 'south',
        bounds: { min: [4, 1, 13], max: [20, 5, 14] },
        fill: 'm-glass',
        frameMaterial: null,
        notes: null,
      },
    ];
  });
  const outText = designSelfCheckSummary(outOfBounds);
  assert.ok(outText.includes('窗墙比 北0/东0/南1.33/西0（南：窗口越界/比值>1）'), outText);
  assert.equal(outText.includes('窗口重叠'), false, outText);

  const overlapBig = mutatedExample((value) => {
    for (const facade of value['facades'] as { windowWallRatio: number | null }[]) facade.windowWallRatio = null;
    const openings = value['openings'] as Record<string, unknown>[];
    for (let index = 0; index < 5; index += 1) {
      openings.push({
        id: `op-south-dup-${String(index)}`,
        name: '重复南窗',
        level: 'lv-ground',
        host: 'el-wall-south',
        kind: 'window',
        side: 'south',
        bounds: { min: [6, 2, 13], max: [12, 4, 14] },
        fill: 'm-glass',
        frameMaterial: null,
        notes: null,
      });
    }
  });
  const overlapBigText = designSelfCheckSummary(overlapBig);
  assert.ok(overlapBigText.includes('窗墙比 北0/东0/南1.5/西0.15（南：窗口重叠/比值>1）'), overlapBigText);
  assert.equal(overlapBigText.includes('窗口越界'), false, overlapBigText);

  const overlapSmall = mutatedExample((value) => {
    for (const facade of value['facades'] as { windowWallRatio: number | null }[]) facade.windowWallRatio = null;
    const openings = value['openings'] as Record<string, unknown>[];
    openings.push({
      id: 'op-south-dup',
      name: '重复南窗',
      level: 'lv-ground',
      host: 'el-wall-south',
      kind: 'window',
      side: 'south',
      bounds: { min: [6, 2, 13], max: [12, 4, 14] },
      fill: 'm-glass',
      frameMaterial: null,
      notes: null,
    });
  });
  const overlapSmallText = designSelfCheckSummary(overlapSmall);
  assert.ok(overlapSmallText.includes('窗墙比 北0/东0/南0.5/西0.15（南：窗口重叠）'), overlapSmallText);
  assert.equal(overlapSmallText.includes('比值>1'), false, overlapSmallText);
});

test('入口门按明确标记、最低层与最小窗台稳定选择，不固定取首个门', () => {
  const door = (id: string, level: string, minY: number, role?: string): Record<string, unknown> => ({
    id,
    name: id,
    level,
    host: 'el-wall-north',
    kind: 'door',
    side: 'north',
    bounds: { min: [9, minY, 4], max: [11, minY + 2, 5] },
    fill: 'm-door',
    frameMaterial: 'm-wood',
    notes: null,
    ...(role === undefined ? {} : { role }),
  });
  const multiLevel = (reverse: boolean): DesignScheme =>
    mutatedExample((value) => {
      value['levels'] = [
        { id: 'lv-ground', name: '首层', elevation: 1, height: 3 },
        { id: 'lv-2', name: '二层', elevation: 4, height: 4 },
      ];
      const doors = [
        door('op-balcony-a', 'lv-2', 4),
        door('op-balcony-b', 'lv-2', 4),
        door('op-entry', 'lv-ground', 1),
      ];
      value['openings'] = reverse ? [...doors].reverse() : doors;
    });
  const forward = designSelfCheckSummary(multiLevel(false));
  assert.equal(forward, designSelfCheckSummary(multiLevel(true)));
  assert.ok(forward.includes('入口门 北 y1/首层 y1'), forward);
  assert.doesNotMatch(forward, /入口门 北 y4/);

  const sameLevel = mutatedExample((value) => {
    value['openings'] = [door('op-high', 'lv-ground', 2), door('op-low', 'lv-ground', 1)];
  });
  assert.ok(designSelfCheckSummary(sameLevel).includes('入口门 北 y1/首层 y1'));

  const marked = mutatedExample((value) => {
    value['openings'] = [door('op-low', 'lv-ground', 1), door('op-marked', 'lv-ground', 2, 'entrance')];
  });
  assert.ok(designSelfCheckSummary(marked).includes('入口门 北 y2/首层 y1'));
});

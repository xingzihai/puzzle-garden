/**
 * probe 的单元测试（OPTIMIZATION-ROADMAP Phase 3C；R4 §2.2 / Leak 3）：
 * 覆盖点查询（空气 / 方块 / 来源 / 顺序）、盒汇总与截断、剖面两个轴与图例、上限与存档错误。
 * 纯函数测试：不发请求、不渲染、不读文件（registry 只提供方块表）。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { loadRegistry } from '@pg/blocks/load';
import { writeArchive } from '@pg/core/archive';
import { parseState } from '@pg/core/block-state';
import type { BlockTable } from '@pg/core/block-state';
import { createGrid } from '@pg/core/grid';
import type { Grid } from '@pg/core/grid';

import { PASSAGE_RULE, PASSAGE_RULE_V4, probeBuilding, routePreflight } from './probe.ts';
import type { ProbeInput } from './probe.ts';

const registry = loadRegistry();

function archiveOf(build: (grid: Grid, table: BlockTable) => void): Uint8Array {
  const grid = createGrid(registry.table);
  build(grid, registry.table);
  return writeArchive(grid, 7);
}

function input(archive: Uint8Array, rest: Omit<ProbeInput, 'archive'>): ProbeInput {
  return { archive, ...rest };
}

/** 3×3×3 的小屋角：三种方块、三个调用，x/z 两个方向都有内容。 */
function cornerArchive(): Uint8Array {
  return archiveOf((grid, table) => {
    const walls = grid.defineCall('walls', 3, {});
    const floorPlate = grid.defineCall('floorPlate', 5, {});
    const box = grid.defineCall('box', 8, {});
    const set = (x: number, y: number, z: number, name: string, call: number): void => {
      grid.set(x, y, z, parseState(table, name), 0, call);
    };
    set(0, 0, 0, 'stone', walls);
    set(1, 0, 0, 'stone', walls);
    set(2, 0, 0, 'stone', walls);
    set(0, 0, 1, 'stone', walls);
    set(0, 0, 2, 'glass', box);
    set(0, 1, 0, 'oak_planks', floorPlate);
    set(0, 2, 0, 'glass', box);
  });
}

describe('probeBuilding points', () => {
  it('空气 / 方块 / 来源调用，且保持输入顺序', () => {
    const archive = cornerArchive();
    const result = probeBuilding(
      input(archive, {
        archiveVersion: 7,
        draftVersion: 9,
        points: [
          [5, 2, 9],
          [0, 2, 0],
          [0, 0, 0],
        ],
      }),
      { registry },
    );
    assert.equal(result.status, 'ok');
    assert.match(result.text, /^存档 v7 · 当前稿 v9\n/);
    assert.ok(result.text.includes('(5,2,9) air ← 无'));
    assert.ok(result.text.includes('(0,0,0) stone ← walls#1'));
    assert.ok(result.text.includes('(0,2,0) glass ← box#3'));
    assert.ok(result.text.indexOf('(5,2,9)') < result.text.indexOf('(0,0,0)'));
  });

  it('当前稿为 0 时头部写“无”', () => {
    const result = probeBuilding(
      input(cornerArchive(), { archiveVersion: 3, draftVersion: null, points: [[0, 0, 0]] }),
      { registry },
    );
    assert.equal(result.status, 'ok');
    assert.match(result.text, /^存档 v3 · 当前稿 无\n/);
  });
});

describe('probeBuilding box', () => {
  it('半开盒：汇总总数 / 非空气数，按 y 降序、z 升序、x 升序', () => {
    const result = probeBuilding(
      input(cornerArchive(), {
        archiveVersion: 1,
        draftVersion: 1,
        box: { min: [0, 0, 0], max: [3, 1, 3] },
      }),
      { registry },
    );
    assert.equal(result.status, 'ok');
    assert.ok(result.text.includes('box x[0,3) y[0,1) z[0,3)：共 9 格，非空气 5 格。'));
    const coords = [...result.text.matchAll(/^\((\d+),(\d+),(\d+)\)/gm)].map((m) => [m[1], m[2], m[3]].join(','));
    assert.deepEqual(coords, ['0,0,0', '1,0,0', '2,0,0', '0,0,1', '0,0,2']);
  });

  it('最多列出 40 格，并注明剩余数量', () => {
    const archive = archiveOf((grid, table) => {
      const call = grid.defineCall('box', 1, {});
      for (let x = 0; x < 50; x += 1) grid.set(x, 0, 0, parseState(table, 'stone'), 0, call);
    });
    const result = probeBuilding(
      input(archive, { archiveVersion: 1, draftVersion: 1, box: { min: [0, 0, 0], max: [50, 1, 1] } }),
      { registry },
    );
    assert.equal(result.status, 'ok');
    assert.ok(result.text.includes('共 50 格，非空气 50 格。'));
    assert.equal(result.text.match(/^\(\d+/gm)?.length, 40);
    assert.ok(result.text.includes('…另有 10 格未列出'));
  });

  it('体积超过 4096 格时自动裁剪到上限并标注原请求，不报错也不逐格超扫', () => {
    const query = (): ReturnType<typeof probeBuilding> =>
      probeBuilding(
        input(cornerArchive(), {
          archiveVersion: 1,
          draftVersion: 1,
          box: { min: [0, 0, 0], max: [100, 100, 1] },
        }),
        { registry },
      );
    const result = query();
    assert.equal(result.status, 'ok');
    assert.ok(
      result.text.includes(
        '已裁剪到上限 4096 格：裁剪后 x[0,64) y[0,64) z[0,1)（共 4096 格）；原请求 x[0,100) y[0,100) z[0,1) 共 10000 格。',
      ),
    );
    assert.ok(result.text.includes('box x[0,64) y[0,64) z[0,1)：共 4096 格，非空气 5 格。'));
    assert.equal(query().text, result.text, '同一请求裁剪结果必须确定');
  });
});

describe('probeBuilding section', () => {
  it('axis=x 扫 z：行按 y 降序、固定宽度、图例含方块与首次来源', () => {
    const result = probeBuilding(
      input(cornerArchive(), { archiveVersion: 7, draftVersion: 7, section: { axis: 'x', at: 0 } }),
      { registry },
    );
    assert.equal(result.status, 'ok');
    assert.ok(result.text.includes('横向 z 0–2（左→右）'));
    assert.ok(result.text.includes('y=2 |#..|'));
    assert.ok(result.text.includes('y=1 |=..|'));
    assert.ok(result.text.includes('y=0 |++#|'));
    assert.ok(result.text.indexOf('y=2 |') < result.text.indexOf('y=1 |'));
    assert.ok(result.text.indexOf('y=1 |') < result.text.indexOf('y=0 |'));
    assert.ok(result.text.includes('# glass ← box#3'));
    assert.ok(result.text.includes('= oak_planks ← floorPlate#2'));
    assert.ok(result.text.includes('+ stone ← walls#1'));
    assert.ok(result.text.includes('. 空气'));
  });

  it('axis=z 扫 x，并支持 y 闭区间裁剪', () => {
    const result = probeBuilding(
      input(cornerArchive(), {
        archiveVersion: 7,
        draftVersion: 7,
        section: { axis: 'z', at: 0, y: [0, 0] },
      }),
      { registry },
    );
    assert.equal(result.status, 'ok');
    assert.ok(result.text.includes('横向 x 0–2（左→右）'));
    assert.ok(result.text.includes('y 0–0'));
    assert.ok(result.text.includes('y=0 |###|'));
    assert.ok(result.text.includes('# stone ← walls#1'));
    assert.ok(!result.text.includes('y=1 |'));
    assert.ok(!result.text.includes('y=2 |'));
  });

  it('同一存档连续调用输出逐字节相同', () => {
    const archive = cornerArchive();
    const query = (): string =>
      probeBuilding(input(archive, { archiveVersion: 7, draftVersion: 7, section: { axis: 'x', at: 0 } }), {
        registry,
      }).text;
    assert.equal(query(), query());
  });

  it('宽度 × 高度超过 1200 时自动裁剪到上限并标注原请求', () => {
    const archive = archiveOf((grid, table) => {
      const call = grid.defineCall('box', 1, {});
      grid.set(0, 0, 0, parseState(table, 'stone'), 0, call);
      grid.set(39, 39, 39, parseState(table, 'stone'), 0, call);
    });
    const query = (): ReturnType<typeof probeBuilding> =>
      probeBuilding(input(archive, { archiveVersion: 1, draftVersion: 1, section: { axis: 'x', at: 0 } }), {
        registry,
      });
    const result = query();
    assert.equal(result.status, 'ok');
    assert.ok(
      result.text.includes(
        '已裁剪到上限 1200 格：裁剪后横向 z 0–33、y 0–33（34×34 = 1156 格）；原请求横向 z 0–39、y 0–39（40×40 = 1600 格）。',
      ),
    );
    assert.ok(result.text.includes('剖面 x=0：横向 z 0–33（左→右），y 0–33（行按 y 降序）。'));
    assert.match(result.text, /y= 0 \|#\.+/);
    assert.ok(!result.text.includes('y=39 |'));
    assert.equal(query().text, result.text, '同一请求裁剪结果必须确定');
  });
});

describe('probeBuilding 取消', () => {
  it('signal 已中止时以 AbortError 拒绝，不返回正常结果', () => {
    const controller = new AbortController();
    controller.abort();
    assert.throws(
      () =>
        probeBuilding(
          { archive: cornerArchive(), archiveVersion: 1, draftVersion: 1, points: [[0, 1, 0]] },
          { registry, signal: controller.signal },
        ),
      (error: unknown) => error instanceof Error && error.name === 'AbortError',
    );
  });
});

describe('probeBuilding 空 / 坏输入', () => {
  it('没有实体格时 section 为空但不报错', () => {
    const archive = writeArchive(createGrid(registry.table), 7);
    const result = probeBuilding(
      input(archive, { archiveVersion: 1, draftVersion: 1, section: { axis: 'x', at: 0 } }),
      { registry },
    );
    assert.equal(result.status, 'ok');
    assert.ok(result.text.includes('存档没有实体格'));
  });

  it('坏存档返回 invalid-archive；缺选择器返回 invalid-input；点数超限返回 invalid-input', () => {
    const bad = probeBuilding(input(Uint8Array.from([1, 2, 3]), { archiveVersion: 1, draftVersion: 1 }), {
      registry,
    });
    assert.equal(bad.status, 'invalid-archive');

    const none = probeBuilding(input(cornerArchive(), { archiveVersion: 1, draftVersion: 1 }), { registry });
    assert.equal(none.status, 'invalid-input');

    const tooMany = probeBuilding(
      input(cornerArchive(), {
        archiveVersion: 1,
        draftVersion: 1,
        points: Array.from({ length: 33 }, () => [0, 0, 0] as const),
      }),
      { registry },
    );
    assert.equal(tooMany.status, 'invalid-input');
  });
});

it('严格净空向模型指出下半砖的真实断差，旧回执仍按整格复核', () => {
  const archive = archiveOf((grid, table) => {
    const source = grid.defineCall('set', 1, {});
    grid.set(0, 1, 0, parseState(table, 'stone_slab'), 0, source);
    grid.set(1, 2, 0, parseState(table, 'stone'), 0, source);
  });
  const input = {
    archive,
    archiveVersion: 1,
    draftVersion: 1,
    builtOnly: true,
    route: [
      [0, 2, 0],
      [1, 3, 0],
    ],
  } as const;
  const current = probeBuilding({ ...input, clearPassage: true }, { registry });
  assert.equal(current.routePassed, false);
  assert.match(current.routeHint ?? '', /上升 1\.5 格，超过 1 格/);
  assert.equal(probeBuilding({ ...input, clearPassage: 'v2' }, { registry }).routePassed, true);
});

it('指定脚部坐标核实悬空动线，单向可下落，逆向不能跳高，逐段返回证据', () => {
  const archive = archiveOf((grid, table) => {
    const source = grid.defineCall('set', 1, {});
    for (const [x, y] of [
      [0, 14],
      [1, 14],
      [2, 12],
      [3, 12],
      [3, 14],
    ] as const)
      grid.set(x, y, 0, parseState(table, 'stone'), 0, source);
  });
  const inspect = (route: NonNullable<ProbeInput['route']>) =>
    probeBuilding({ archive, archiveVersion: 1, draftVersion: 1, route }, { registry });
  const down = inspect([
    [0, 15, 0],
    [1, 15, 0],
    [2, 13, 0],
  ]);
  assert.equal(down.routePassed, true);
  assert.equal(down.routeHint, undefined);
  const both = probeBuilding(
    {
      archive,
      archiveVersion: 1,
      draftVersion: 1,
      clearPassage: true,
      builtOnly: true,
      route: [
        [0, 15, 0],
        [1, 15, 0],
        [2, 13, 0],
      ],
    },
    { registry },
  );
  assert.equal(both.routePassed, true, '有意单向的去程证据保留');
  assert.equal(both.returnPassed, false);
  const strict = (route: NonNullable<ProbeInput['route']>) =>
    probeBuilding(
      {
        archive,
        archiveVersion: 1,
        draftVersion: 1,
        clearPassage: true,
        builtOnly: true,
        requireRoundTrip: true,
        route,
      },
      { registry },
    );
  const rejected = strict([
    [0, 15, 0],
    [1, 15, 0],
    [2, 13, 0],
  ]);
  assert.equal(rejected.routePassed, false);
  assert.equal(rejected.returnPassed, false);
  assert.equal(rejected.walk, undefined);
  assert.match(rejected.routeHint ?? '', /返程方向.*首个断点/su);
  assert.match(rejected.text, /暂不满足往返要求/u);
  const ok = strict([
    [0, 15, 0],
    [1, 15, 0],
  ]);
  assert.equal(ok.routePassed, true);
  assert.equal(ok.returnPassed, true);
  assert.deepEqual(ok.walk, both.walk);
  assert.deepEqual(both.walk, { at: [0, 15, 0], next: [1, 15, 0] });
  assert.match(both.text, /返程复核未通过.*\(2,13,0\) → \(1,15,0\)/);
  assert.match(
    inspect([
      [2, 13, 0],
      [2, 14, 0],
    ]).routeHint ?? '',
    /同列可站 y=13/,
  );
  assert.match(
    inspect([
      [2, 13, 0],
      [0, 15, 0],
    ]).routeHint ?? '',
    /\(1,14,0\) stone ← set#/,
  );
  assert.match(
    inspect([
      [2, 13, 0],
      [3, 13, 0],
    ]).routeHint ?? '',
    /\(3,14,0\) stone ← set#/,
  );
  assert.match(down.text, /落差大于 1 格 1 次/);
  assert.match(
    inspect([
      [2, 13, 0],
      [0, 15, 0],
    ]).text,
    /不可达/,
  );
  assert.match(
    inspect([
      [2, 13, 0],
      [3, 13, 0],
    ]).text,
    /被 y=14/,
  );
  assert.match(
    inspect([
      [2, 13, 0],
      [2, 14, 0],
    ]).text,
    /脚下没有/,
  );
  assert.match(
    inspect([
      [2, 13, 0],
      [900, 14, 0],
    ]).text,
    /超出场景/,
  );
  assert.equal(
    inspect([
      [2, 13, 0],
      [2, 13, 0],
    ]).status,
    'invalid-input',
  );
});

it('跨空处检查不得借隐含地面抄近路，普通地块仍可按默认地表走', () => {
  const inspect = (builtOnly: boolean, connected: boolean) => {
    const archive = archiveOf((grid, table) => {
      for (const x of connected ? [0, 1, 2] : [0, 2]) grid.set(x, 0, 0, parseState(table, 'stone'), 0, 0);
    });
    return probeBuilding(
      {
        archive,
        archiveVersion: 1,
        draftVersion: 1,
        route: [
          [0, 1, 0],
          [2, 1, 0],
        ],
        builtOnly,
      },
      { registry },
    );
  };
  assert.equal(inspect(false, false).routePassed, true);
  assert.equal(inspect(true, false).routePassed, false);
  assert.match(inspect(true, false).routeHint ?? '', /缺少脚下支承 \(1,0,0\)/);
  assert.equal(inspect(true, true).routePassed, true);
  assert.match(inspect(true, true).text, /禁用隐含地表/);
});

it('实走候选只出现在提示里，不改变原路点及验收证明', () => {
  const archive = archiveOf((grid, table) => {
    for (const x of [0, 1, 2]) grid.set(x, 18, 0, parseState(table, 'stone'), 0, 0);
  });
  const result = probeBuilding(
    {
      archive,
      archiveVersion: 5,
      draftVersion: 5,
      builtOnly: true,
      route: [
        [0, 19, 0],
        [1, 19, 1],
        [2, 19, 0],
      ],
    },
    { registry },
  );
  assert.equal(result.routePassed, false);
  assert.match(result.routeHint ?? '', /候选脚位 \(1,19,0\).*\(0,19,0\) → \(1,19,0\) → \(2,19,0\)/);
  assert.equal(
    result.text,
    [
      '存档 v5 · 当前稿 v5',
      '仅允许实际方块支承，已禁用隐含地表。',
      '动线逐段核对（脚部坐标，有向，近似行走，可跳上 1 格、下落 3 格，忽略楼梯朝向，不模拟梯子）：',
      '(0,19,0) → (1,19,1) (1,19,1)脚下没有可站支承。',
      '(1,19,1) → (2,19,0) (1,19,1)脚下没有可站支承。',
    ].join('\n'),
  );
});

it('仅能走到候选点时明确注明后续仍未接通，不将候选当作通过', () => {
  const archive = archiveOf((grid, table) => {
    for (const x of [0, 1, 9]) grid.set(x, 10, 0, parseState(table, 'stone'), 0, 0);
  });
  const result = probeBuilding(
    {
      archive,
      archiveVersion: 1,
      draftVersion: 1,
      builtOnly: true,
      route: [
        [0, 11, 0],
        [1, 11, 1],
        [9, 11, 0],
      ],
    },
    { registry },
  );
  assert.equal(result.routePassed, false);
  assert.match(result.routeHint ?? '', /候选脚位 \(1,11,0\).*未接通后续路点 \(9,11,0\)/);
});

it('断点列位于起点和目标之间时，直接列出阻断脚位的实际格和调用来源', () => {
  const archive = archiveOf((grid, table) => {
    const call = grid.defineCall('set', 1, {});
    grid.set(0, 10, 0, parseState(table, 'stone'), 0, call);
    grid.set(1, 12, 0, parseState(table, 'stone'), 0, call);
    grid.set(2, 10, 0, parseState(table, 'stone'), 0, call);
  });
  const result = probeBuilding(
    {
      archive,
      archiveVersion: 1,
      draftVersion: 1,
      builtOnly: true,
      route: [
        [0, 11, 0],
        [2, 11, 0],
      ],
    },
    { registry },
  );
  assert.equal(result.routePassed, false);
  assert.match(result.routeHint ?? '', /头部受阻 \(1,12,0\)/);
  assert.match(result.routeHint ?? '', /\(1,12,0\) stone ← set#/);
});

it('点、盒、断路提示区分主动挖空与无记录空气，并指向原稿行号', () => {
  const archive = archiveOf((grid, table) => {
    const id = grid.defineCall('set', 143, {});
    grid.set(-1, 2, 0, parseState(table, 'stone'), 0, id);
    grid.set(0, 2, 0, parseState(table, 'air'), 0, id);
    grid.set(1, 2, 0, parseState(table, 'stone'), 0, id);
  });
  const common = { archive, archiveVersion: 1, draftVersion: 1, builtOnly: true };
  const points = probeBuilding(
    {
      ...common,
      points: [
        [0, 2, 0],
        [0, 1, 0],
      ],
    },
    { registry },
  );
  assert.match(points.text, /air ← 挖空 set#1（第 143 行）/u);
  assert.match(points.text, /\(0,1,0\) air ← 无/u);
  const box = probeBuilding({ ...common, box: { min: [0, 2, 0], max: [1, 3, 1] } }, { registry });
  assert.match(box.text, /1 格有挖空记录.*第 143 行.*opening/u);
  assert.doesNotMatch(box.text, /同层以最后一次写入/u);
  for (const part of [{ box: { min: [0, 2, 0], max: [1, 3, 1] } }, { points: [[0, 2, 0]] }] as const) {
    const fresh = probeBuilding({ ...common, ...part, refill: true }, { registry });
    assert.match(fresh.text, /第 143 行[\s\S]*同层以最后一次写入/u);
  }
  const probe = probeBuilding(
    {
      ...common,
      route: [
        [-1, 3, 0],
        [1, 3, 0],
      ],
    },
    { registry },
  );
  assert.match(probe.routeHint ?? '', /air ← 挖空 set#1（第 143 行）/u);
  assert.equal(probe.routePassed, false);
});

it('严格实体路线合并全部成功段后取景，重合节点不造步，首段回放及失败结果保持兼容', () => {
  const archive = archiveOf((grid, table) => {
    const source = grid.defineCall('set', 1, {});
    for (let x = 0; x <= 8; x++) grid.set(x, 0, 0, parseState(table, 'stone'), 0, source);
    for (const x of [6, 7]) grid.set(x, 4, 0, parseState(table, 'stone'), 0, source);
    grid.set(9, 1, 0, parseState(table, 'barrel'), 0, source);
  });
  const input = {
    archive,
    archiveVersion: 1,
    draftVersion: 1,
    builtOnly: true,
    clearPassage: true,
    route: [
      [0, 1, 0],
      [2, 1, 0],
      [2, 1, 0],
      [8, 1, 0],
    ],
  } as const;
  const current = probeBuilding(input, { registry });
  assert.deepEqual(current.walk, { at: [6, 1, 0], next: [7, 1, 0] });
  assert.match(current.text, /沿线 \[6,1,0\] 朝 \[7,1,0\]/);
  const original = { at: [0, 1, 0], next: [1, 1, 0] };
  assert.deepEqual(probeBuilding({ ...input, routeView: 'entry' }, { registry }).walk, original);
  assert.deepEqual(probeBuilding({ ...input, firstStepReceipt: true }, { registry }).walk, original);
  assert.equal(probeBuilding({ ...input, clearPassage: 'v3' }, { registry }).walk, undefined);
  const failed = probeBuilding({ ...input, route: [...input.route, [8, 6, 0]] }, { registry });
  assert.equal(failed.routePassed, false);
  assert.equal(failed.walk, undefined);
});

it('room-v2 在通过实体净空的相邻脚步上允许低地毯，room-v1 保留原回执', () => {
  const archive = archiveOf((grid, table) => {
    const source = grid.defineCall('set', 1, {});
    for (let x = 0; x <= 7; x++) grid.set(x, 0, 0, parseState(table, 'stone'), 0, source);
    for (const x of [5, 6]) grid.set(x, 4, 0, parseState(table, 'stone'), 0, source);
    grid.set(6, 1, 0, parseState(table, 'blue_carpet'), 0, source);
    grid.set(8, 1, 0, parseState(table, 'chest'), 0, source);
  });
  const input = {
    archive,
    archiveVersion: 3,
    draftVersion: 3,
    builtOnly: true,
    clearPassage: true,
    route: [
      [0, 1, 0],
      [2, 1, 0],
      [7, 1, 0],
    ],
  } as const;
  const before = probeBuilding({ ...input, routeView: 'room-v1' }, { registry });
  const after = probeBuilding({ ...input, routeView: 'room-v2' }, { registry });
  assert.deepEqual(before.walk, { at: [0, 1, 0], next: [1, 1, 0] });
  assert.deepEqual(after.walk, { at: [5, 1, 0], next: [6, 1, 0] });
  assert.deepEqual(probeBuilding(input, { registry }), after);
  assert.equal(before.text.replace('[0,1,0] 朝 [1,1,0]', '[5,1,0] 朝 [6,1,0]'), after.text);
});

describe('步行涉水提醒', () => {
  function routeWithWater(distance: number, barrier?: 'wall' | 'gap'): ProbeInput {
    const archive = archiveOf((grid, table) => {
      const source = grid.defineCall('set', 1, {});
      for (let x = -1; x <= 1; x++) grid.set(x, 0, 0, parseState(table, 'stone'), 0, source);
      for (let z = 1; z <= distance; z++) {
        if (z !== 1 || barrier !== 'gap') grid.set(0, 0, z, parseState(table, 'stone'), 0, source);
      }
      if (barrier === 'wall') grid.set(0, 1, 1, parseState(table, 'stone'), 0, source);
      grid.set(0, 1, distance, parseState(table, 'water'), 0, source);
    });
    return {
      archive,
      archiveVersion: 7,
      draftVersion: 7,
      builtOnly: true,
      clearPassage: true,
      reviewAccess: true,
      route: [
        [-1, 1, 0],
        [1, 1, 0],
      ],
    };
  }

  it('直接涉水仅影响 v5 新回执，v4 保留旧视点和旧文字', () => {
    const input = routeWithWater(0);
    const legacy = probeBuilding({ ...input, clearPassage: 'v4' }, { registry });
    const current = probeBuilding(input, { registry });
    const silent = probeBuilding({ ...input, reviewAccess: false }, { registry });
    assert.equal(current.routePassed, true);
    assert.match(current.text, /步行站位 \[0,1,0\] 含水/);
    assert.match(current.text, /净空复核 v5.*海泡菜/);
    assert.doesNotMatch(silent.text, /涉水提醒/);
    assert.deepEqual(legacy, { ...silent, text: silent.text.replace(PASSAGE_RULE, PASSAGE_RULE_V4) });
    assert.ok(legacy.walk);
    assert.match(
      legacy.text,
      /净空复核 v4。标牌和旗帜不承重，避开摆件、坩埚和堆肥桶。下半砖落脚面低半格，向上高差最多一格。/,
    );
  });

  it('同层来水仅提示风险，阻隔、断面或超出抽查范围时不推断漫水', () => {
    const exposed = routeWithWater(7);
    const result = probeBuilding(exposed, { registry });
    assert.equal(result.routePassed, true);
    assert.match(result.text, /水体 \[0,1,7\].*步行站位 \[0,1,0\].*漫水风险.*未模拟流体更新/);
    for (const input of [routeWithWater(8), routeWithWater(4, 'wall'), routeWithWater(4, 'gap')]) {
      const dry = probeBuilding(input, { registry });
      assert.equal(dry.routePassed, true);
      assert.doesNotMatch(dry.text, /涉水提醒/);
    }
  });
});

it('开工预排按最大单级高差和水平步数奇偶给出必要条件，不签发路线证明', () => {
  assert.equal(
    routePreflight([
      [4, 1, 0],
      [4, 1, 0],
    ]),
    undefined,
  );
  assert.equal(routePreflight([[0, 0, 0]]), undefined);
  const note = routePreflight([
    [0, 1, 0],
    [1, 5, 0],
    [1, 2, 0],
    [8, 2, 0],
  ]);
  assert.ok(note);
  assert.match(note, /不作走通证明/u);
  assert.match(note, /第1段高差4格，水平最短1步，往返共用通道单程至少5步。至少多绕4步/u);
  assert.match(note, /第2段高差3格，水平最短0步，往返共用通道单程至少4步/u);
  assert.doesNotMatch(note, /第3段/u);
});

it('room-v7 近景剖面以实际相机朝向区分整面空墙与可读工作高度，保留旧回执', () => {
  const read = (tabletop: boolean, routeView: 'room-v6' | 'room-v7') => {
    const archive = archiveOf((grid, table) => {
      const source = grid.defineCall('set', 1, {});
      for (let x = 0; x <= 3; x++) grid.set(x, 0, 0, parseState(table, 'stone'), 0, source);
      for (const x of [-1, 4])
        for (let z = -1; z <= 1; z++)
          for (let y = 1; y <= 3; y++) {
            const block = tabletop && y === 2 && z === 0 ? 'barrel' : 'bricks';
            grid.set(x, y, z, parseState(table, block), 0, source);
          }
    });
    return probeBuilding(
      {
        archive,
        archiveVersion: 1,
        draftVersion: 1,
        builtOnly: true,
        clearPassage: true,
        route: [
          [0, 1, 0],
          [3, 1, 0],
        ],
        routeView,
      },
      { registry },
    );
  };
  const plain = read(false, 'room-v7');
  assert.ok(plain.walk);
  assert.ok(plain.text.includes('近景剖面 ' + plain.walk.at.join(',') + ' 朝 ' + plain.walk.next.join(',')));
  assert.match(plain.text, /脚眼两层合计不足两种实物/u);
  assert.doesNotMatch(read(false, 'room-v6').text, /近景剖面/u);
  const detail = read(true, 'room-v7').text;
  assert.match(detail, /bricks@\d\/barrel@\d\/bricks@\d/u);
  assert.doesNotMatch(detail, /脚眼两层合计不足两种实物/u);
});

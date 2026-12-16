/** schema 的默认值、拒绝路径与候选状态；不依赖具体构件实现。 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { componentSchemas, footprintSchema, rect, parse, plinthSchema, wallsSchema, openingSchema } from './schema.ts';
import type { ApiStatus } from './schema.ts';

test('底层 rect 拒绝 min>max 并只对顺序颠倒附正确示例；非整数/越界不附顺序提示', () => {
  assert.deepEqual(rect(-3, -4, 3, 4), { minX: -3, minZ: -4, maxX: 3, maxZ: 4 });
  assert.equal(Object.isFrozen(rect(-3, -4, 3, 4)), true);
  for (const [args, example] of [
    [[10, 0, 0, 10], 'rect(0, 0, 10, 10)'],
    [[2, 0, 1, 0], 'rect(1, 0, 2, 0)'],
    [[0, 1, 0, 0], 'rect(0, 0, 0, 1)'],
    [[3, 4, 1, 2], 'rect(1, 2, 3, 4)'],
  ] as const) {
    assert.throws(
      () => rect(args[0], args[1], args[2], args[3]),
      (error: unknown) =>
        error instanceof Error &&
        error.message.includes('参数顺序颠倒') &&
        error.message.includes('rect(minX, minZ, maxX, maxZ)') &&
        error.message.includes(example),
    );
  }
  for (const args of [
    [0.5, 0, 1, 1],
    [0, 0, 2 ** 25, 1],
    [Number.NaN, 0, 1, 1],
  ] as const) {
    assert.throws(
      () => rect(args[0], args[1], args[2], args[3]),
      (error: unknown) =>
        error instanceof Error &&
        error.message.includes('构件参数不合法') &&
        !error.message.includes('参数顺序') &&
        !error.message.includes('rect(minX'),
    );
  }
});

test('外部 footprint 输入在 schema 解析层自动排序 min/max；rect() 本体不经过该归一化', () => {
  const direct = parse(footprintSchema, { minX: 3, minZ: 4, maxX: 1, maxZ: 2 });
  assert.deepEqual(direct, { minX: 1, minZ: 2, maxX: 3, maxZ: 4 });
  assert.equal(Object.isFrozen(direct), true);
  const walls = parse(wallsSchema, {
    footprint: { minX: 3, minZ: 4, maxX: 1, maxZ: 2 },
    y: 1,
    height: 4,
    material: 'stone',
  });
  assert('footprint' in walls);
  assert.deepEqual(walls.footprint, { minX: 1, minZ: 2, maxX: 3, maxZ: 4 });
  assert.equal(Object.isFrozen(walls.footprint), true);
  assert.throws(
    () =>
      parse(wallsSchema, {
        footprint: { minX: 0.5, minZ: 0, maxX: 1, maxZ: 1 },
        y: 1,
        height: 4,
        material: 'stone',
      }),
    /构件参数不合法/,
  );
  assert.throws(
    () =>
      parse(wallsSchema, {
        footprint: { minX: 0, minZ: 0, maxX: 2 ** 25, maxZ: 1 },
        y: 1,
        height: 4,
        material: 'stone',
      }),
    /构件参数不合法/,
  );
});

test('基础参数默认值明确，额外参数不被静默丢弃，构件状态集中在登记表', () => {
  const footprint = rect(-3, -3, 3, 3);
  const p = parse(plinthSchema, { footprint, height: 2, material: 'stone' });
  assert.equal(p.y, 1);
  assert.equal(p.project, 0);
  assert(Object.isFrozen(p));
  assert.throws(() => parse(plinthSchema, { ...p, surprise: 1 }), /surprise/);
  assert.throws(() => parse(plinthSchema, { ...p, height: 0 }), /height/);
  assert.throws(() => parse(wallsSchema, { footprint, height: 3, material: 'stone' }));
  assert.throws(() => parse(wallsSchema, { footprint, y: 1, on: { footprint, y: 1 }, height: 3, material: 'stone' }));
  const opening = parse(openingSchema, {
    in: { footprint, y: 1, height: 6, thickness: 1, side: 'south' },
    kind: 'door',
    width: 1,
    height: 2,
  });
  assert.equal(opening.fill, 'air');
  assert.equal(opening.shape, 'rect');
  assert.equal(Object.keys(componentSchemas).length, 13);
  const statuses: readonly ApiStatus[] = Object.values(componentSchemas).map((component) => component.status);
  assert.deepEqual(
    statuses.filter((status) => status !== 'offline-pass'),
    [],
    '所有构件都离线通过，没有候选构件',
  );
  for (const component of Object.values(componentSchemas)) assert(component.schema.description);
});

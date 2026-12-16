import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';

import { loadRegistry } from '@pg/blocks/load';
import { readArchive, writeArchive } from '@pg/core/archive';
import { createBlockTable, parseState, type BlockState } from '@pg/core/block-state';
import { createGrid } from '@pg/core/grid';

import { studioStructure } from './studio-structure.ts';

const { table } = loadRegistry();

/** 独立按大端 NBT 标签读回，核验类型、长度、键唯一性、根名称与结束位置。 */
function unpack(bytes: Buffer): unknown {
  assert.equal(bytes.readUInt16BE(0), 0x1f8b);
  const buf = gunzipSync(bytes);
  let offset = 0;
  const byte = () => buf.readUInt8(offset++);
  function int(): number {
    const result = buf.readInt32BE(offset);
    offset += 4;
    return result;
  }
  function string(): string {
    const length = buf.readUInt16BE(offset);
    offset += 2;
    const result = buf.toString('utf8', offset, offset + length);
    offset += length;
    return result;
  }
  function value(type: number): unknown {
    if (type === 3) return int();
    if (type === 8) return string();
    if (type === 9) {
      const item = byte();
      const length = int();
      assert.ok(length >= 0 && length <= 48 ** 3);
      assert.ok(item === 3 || item === 10);
      return Array.from({ length }, () => value(item));
    }
    assert.equal(type, 10);
    const result: Record<string, unknown> = {};
    for (let tag = byte(); tag !== 0; tag = byte()) {
      const key = string();
      assert.ok(!Object.hasOwn(result, key));
      result[key] = value(tag);
    }
    return result;
  }
  assert.equal(byte(), 10);
  assert.equal(string(), '');
  const root = value(10);
  assert.equal(offset, buf.length);
  return root;
}

test('PGAR 实体原样写入单件，保留默认与非默认变体，挖空、地面、出处均不加入', () => {
  const grid = createGrid(table);
  const call = grid.defineCall('set', 5, { note: 'private' });
  const blocks = [
    'oak_slab',
    'oak_slab[type=top,waterlogged=true]',
    'oak_stairs[half=top,facing=east,shape=inner_left]',
    'stone',
    'minecraft:oak_slab[type=bottom]',
    'lantern[hanging=true]',
  ];
  for (const [i, name] of blocks.entries()) grid.set(i - 4, 37, -1, parseState(table, name), 0, call);
  grid.set(100, 0, 0, parseState(table, 'air'), 0, call);
  const bytes = writeArchive(grid, 9);
  const { grid: original } = readArchive(table, bytes);
  const actual = studioStructure(original);
  assert.deepEqual(writeArchive(original, 9), bytes);
  assert.equal(actual.dataVersion, 3465);
  assert.deepEqual(actual.origin, [-4, 37, -1]);
  assert.deepEqual(actual.size, [6, 1, 1]);
  assert.equal(actual.blocks, 6);
  assert.equal(actual.parts.length, 1);
  const part = actual.parts[0];
  assert.ok(part);
  assert.equal(part.file, 'building.nbt');
  assert.deepEqual(part.offset, [0, 0, 0]);
  assert.deepEqual(part.size, [6, 1, 1]);
  assert.equal(part.blocks, 6);
  assert.deepEqual(unpack(part.bytes), {
    DataVersion: 3465,
    size: [6, 1, 1],
    palette: [
      { Name: 'minecraft:oak_slab', Properties: { type: 'bottom', waterlogged: 'false' } },
      { Name: 'minecraft:oak_slab', Properties: { type: 'top', waterlogged: 'true' } },
      {
        Name: 'minecraft:oak_stairs',
        Properties: { facing: 'east', half: 'top', shape: 'inner_left', waterlogged: 'false' },
      },
      { Name: 'minecraft:stone' },
      { Name: 'minecraft:lantern', Properties: { hanging: 'true', waterlogged: 'false' } },
    ],
    blocks: [0, 1, 2, 3, 0, 4].map((state, x) => ({ pos: [x, 0, 0], state })),
    entities: [],
  });
});

test('三轴恰好 48 格时仍为单件，大调色板保留所有整数属性的字符串值', () => {
  const grid = createGrid(table);
  const blocks = Array.from({ length: 25 }, (_, i) => {
    const v = i === 24 ? 47 : i;
    grid.set(v, v, v, parseState(table, `note_block[note=${String(i)}]`), 0, 0);
    return { pos: [v, v, v], state: i };
  });
  const result = studioStructure(grid);
  assert.equal(result.parts.length, 1);
  const [part] = result.parts;
  assert.ok(part);
  assert.deepEqual(unpack(part.bytes), {
    DataVersion: 3465,
    size: [48, 48, 48],
    palette: blocks.map(({ state }) => ({
      Name: 'minecraft:note_block',
      Properties: { instrument: 'harp', note: String(state), powered: 'false' },
    })),
    blocks,
    entities: [],
  });
});

test('以包围盒最小角为零，三轴每 48 格分片，跳过空片，逆序写入也得到相同字节', () => {
  const positions = [
    [-60, 3, -94],
    [-13, 50, -47],
    [-12, 3, -94],
    [-60, 3, -46],
    [-60, 51, -94],
    [84, 99, 2],
  ] as const;
  const make = (points: readonly (typeof positions)[number][]) => {
    const grid = createGrid(table);
    for (const [x, y, z] of points) grid.set(x, y, z, parseState(table, 'stone'), 0, 0);
    return studioStructure(grid);
  };
  const actual = make(positions);
  assert.deepEqual(make(positions.toReversed()), actual);
  assert.deepEqual(actual.origin, [-60, 3, -94]);
  assert.deepEqual(actual.size, [145, 97, 97]);
  assert.equal(actual.blocks, 6);
  assert.deepEqual(
    actual.parts.map((p) => [p.file, p.offset, p.size, p.blocks]),
    [
      ['building_x0_y0_z0.nbt', [0, 0, 0], [48, 48, 48], 2],
      ['building_x48_y0_z0.nbt', [48, 0, 0], [48, 48, 48], 1],
      ['building_x0_y0_z48.nbt', [0, 0, 48], [48, 48, 48], 1],
      ['building_x0_y48_z0.nbt', [0, 48, 0], [48, 48, 48], 1],
      ['building_x144_y96_z96.nbt', [144, 96, 96], [1, 1, 1], 1],
    ],
  );
  for (const part of actual.parts) {
    const [dx, dy, dz] = part.offset;
    const blocks = positions
      .map(([x, y, z]) => ({ pos: [x + 60 - dx, y - 3 - dy, z + 94 - dz], state: 0 }))
      .filter(({ pos }) => pos.every((v) => v >= 0 && v < 48));
    assert.deepEqual(unpack(part.bytes), {
      DataVersion: 3465,
      size: part.size,
      palette: [{ Name: 'minecraft:stone' }],
      blocks,
      entities: [],
    });
  }
});

test('来源方块表若有不同默认值，按原稿语义显式写出', () => {
  const source = createBlockTable({
    blocks: [
      { name: 'air', properties: [] },
      { name: 'oak_log', properties: [{ name: 'axis', type: 'enum', values: ['x', 'y', 'z'], default: 'x' }] },
    ],
  });
  const grid = createGrid(source);
  grid.set(0, 0, 0, parseState(source, 'oak_log'), 0, 0);
  const part = studioStructure(grid).parts[0];
  assert.ok(part);
  assert.deepEqual(unpack(part.bytes), {
    DataVersion: 3465,
    size: [1, 1, 1],
    palette: [{ Name: 'minecraft:oak_log', Properties: { axis: 'x' } }],
    blocks: [{ pos: [0, 0, 0], state: 0 }],
    entities: [],
  });
});

test('空稿、非原版键、无法映射的状态与伪造状态码明确失败，不能返回部分成功', () => {
  assert.throws(() => studioStructure(createGrid(table)), /没有实体方块/u);
  const extra = { name: 'mode', type: 'enum', values: ['custom'], default: 'custom' };
  const source = createBlockTable({
    blocks: [
      { name: 'air', properties: [] },
      { name: 'stone', properties: [] },
      { name: 'nonvanilla', properties: [] },
      { name: 'oak_log', properties: [{ ...extra, name: 'axis' }] },
      { name: 'spruce_log', properties: [] },
      { name: 'glass', properties: [extra] },
    ],
  });
  const run = (state: BlockState) => {
    const grid = createGrid(source);
    grid.set(0, 0, 0, parseState(source, 'stone'), 0, 0);
    grid.set(48, 0, 0, state, 0, 0);
    return studioStructure(grid);
  };
  assert.throws(() => run(parseState(source, 'nonvanilla')), /原版没有方块键 minecraft:nonvanilla/u);
  assert.throws(() => run(parseState(source, 'oak_log')), /原版没有属性值 axis=custom/u);
  assert.throws(() => run(parseState(source, 'spruce_log')), /原稿缺少属性 axis/u);
  assert.throws(() => run(parseState(source, 'glass')), /原版没有属性 mode/u);
  const fake = { ...parseState(source, 'stone'), canonical: 'minecraft:stone' };
  assert.throws(() => run(fake), /状态码与属性不一致/u);
});

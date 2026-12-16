import assert from 'node:assert/strict';
import { test } from 'node:test';

import { loadRegistry } from '@pg/blocks/load';
import { parseState } from '@pg/core/block-state';
import { createGrid } from '@pg/core/grid';

import { readZipDirectory, readZipEntry } from './mc/zip.ts';
import { studioPack } from './studio-pack.ts';
import { studioStructure } from './studio-structure.ts';

const digest = '0123456789abcdef'.repeat(4);
const ns = 'pg_0123456789ab';
const base = 'data/' + ns + '/';
const fn = base + 'functions/place.mcfunction';
const table = loadRegistry().table;

function markers(points: readonly (readonly [number, number, number])[]) {
  const grid = createGrid(table);
  const state = parseState(table, 'stone');
  for (const [x, y, z] of points) grid.set(x, y, z, state, 0, 0);
  return grid;
}

function unpack(bytes: Buffer) {
  const files = new Map<string, Buffer>();
  for (const entry of readZipDirectory(bytes)) {
    assert.ok(!files.has(entry.name));
    const start = entry.localHeaderOffset + 30;
    assert.equal(bytes.toString('ascii', start, start + entry.name.length), entry.name);
    files.set(entry.name, Buffer.from(readZipEntry(bytes, entry)));
  }
  return files;
}

test('单个标记落在玩家脚下，ZIP 只有元数据、原版结构和手动函数，不注册自动操作', () => {
  const grid = markers([[82, 12, -99]]);
  const pack = studioPack(grid, digest);
  assert.equal(pack.file, ns + '.zip');
  assert.equal(pack.command, '/function ' + ns + ':place');
  assert.equal(pack.count, 1);
  assert.deepEqual(pack.origin, [82, 12, -99]);
  assert.deepEqual(pack.size, [1, 1, 1]);
  const files = unpack(pack.bytes);
  const nbt = base + 'structures/building.nbt';
  assert.deepEqual([...files.keys()], ['pack.mcmeta', nbt, fn]);
  assert.deepEqual(JSON.parse(files.get('pack.mcmeta')?.toString() ?? ''), {
    pack: { pack_format: 15, description: 'Puzzle Garden · ' + ns },
  });
  assert.deepEqual(files.get(nbt), studioStructure(grid).parts[0]?.bytes);
  assert.equal(files.get(fn)?.toString(), 'place template ' + ns + ':building ~ ~ ~\n');
  assert.deepEqual(studioPack(grid, digest.toUpperCase()), pack);
  assert.deepEqual(studioPack(grid, digest), pack);
});

test('跨片标记保持相对坐标，奇偶宽度分别居中，空片不写；先低层再高层', () => {
  const grid = markers([
    [24, 93, 104],
    [-26, 45, 9],
    [-26, -3, 57],
    [-74, -3, 9],
    [-26, -3, 9],
  ]);
  const pack = studioPack(grid, digest);
  assert.deepEqual(pack.origin, [-74, -3, 9]);
  assert.deepEqual(pack.size, [99, 97, 96]);
  assert.equal(pack.count, 5);
  const files = unpack(pack.bytes);
  assert.equal(files.size, pack.count + 2);
  const lines = files.get(fn)?.toString().trimEnd().split('\n');
  assert.deepEqual(lines, [
    'place template ' + ns + ':building_x0_y0_z0 ~-49 ~ ~-48',
    'place template ' + ns + ':building_x48_y0_z0 ~-1 ~ ~-48',
    'place template ' + ns + ':building_x48_y0_z48 ~-1 ~ ~',
    'place template ' + ns + ':building_x48_y48_z0 ~-1 ~48 ~-48',
    'place template ' + ns + ':building_x96_y96_z48 ~47 ~96 ~',
  ]);
  for (const part of studioStructure(grid).parts)
    assert.deepEqual(files.get(base + 'structures/' + part.file), part.bytes);
});

test('拒绝非法摘要、目录穿越、换行注入和空原稿，校验覆盖完整摘要', () => {
  const grid = markers([[0, 0, 0]]);
  for (const hash of [
    '',
    digest.slice(0, 12),
    digest + '0',
    digest.slice(0, -1) + 'g',
    '../minecraft' + digest.slice(12),
    'a\nb' + digest.slice(3),
    digest + '\n',
  ])
    assert.throws(() => studioPack(grid, hash), /SHA-256/u);
  assert.throws(() => studioPack(markers([]), digest), /实体/u);
});

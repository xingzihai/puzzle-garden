/** 将已校验 PGAR 的实体格导出为 Java 1.20.1 结构。只返回内存字节，不执行施工代码或写入文件。 */
import { gzipSync } from 'node:zlib';
import { createBlockTable, parseState, type BlockState, type BlockTable } from '@pg/core/block-state';
import type { Cell, Grid } from '@pg/core/grid';

import states from '../assets/mc-1.20.1/block-states.json' with { type: 'json' };

const vanilla = createBlockTable(states);
const dataVersion = 3465;
const side = 48;
type Position = readonly [number, number, number];

export interface StudioStructurePart {
  readonly file: string;
  /** 相对整件原稿最小角的格数，按 x、y、z 排列。 */
  readonly offset: Position;
  readonly size: Position;
  readonly blocks: number;
  readonly bytes: Buffer;
}

export interface StudioStructure {
  readonly dataVersion: typeof dataVersion;
  readonly origin: Position;
  readonly size: Position;
  readonly blocks: number;
  readonly parts: readonly StudioStructurePart[];
}

interface PaletteEntry {
  name: string;
  properties: [string, string][];
}

/** PGAR 仅保留偏离默认值的属性。先按来源表还原，再逐项核对固定版本原版表，禁止隐式降级。 */
function paletteEntry(source: BlockTable, state: BlockState): PaletteEntry {
  const { name, canonical, props } = state;
  const fail = (reason: string): never => {
    throw new Error(`不能无损导出 Java 1.20.1 方块 ${canonical}，${reason}`);
  };
  const target = vanilla.blocks.get(name);
  if (!target) return fail(`原版没有方块键 minecraft:${name}`);
  const def = source.blocks.get(name);
  if (!def) return fail(`原稿缺少方块定义 ${name}`);
  const checked = parseState(source, canonical);
  if (
    checked.name !== name ||
    checked.canonical !== canonical ||
    Object.keys(checked.props).length !== Object.keys(props).length ||
    Object.entries(checked.props).some(([key, value]) => props[key] !== value)
  ) {
    return fail('原稿状态码与属性不一致');
  }
  for (const key of def.props.keys()) {
    if (!target.props.has(key)) return fail(`原版没有属性 ${key}`);
  }
  const properties: [string, string][] = [];
  for (const [key, property] of target.props) {
    const value = props[key] ?? def.props.get(key)?.default;
    if (value === undefined) return fail(`原稿缺少属性 ${key}`);
    if (!property.values.includes(value)) return fail(`原版没有属性值 ${key}=${value}`);
    properties.push([key, value]);
  }
  return { name: 'minecraft:' + name, properties };
}

const END = 0;
const INT = 3;
const STRING = 8;
const LIST = 9;
const COMPOUND = 10;

/** 只支持结构文件使用的 NBT 子集。字符串限固定标签名与已校验的原版 ASCII 标识符。 */
class StructureWriter {
  #buf: Buffer;
  #pos = 0;

  constructor(blocks: number) {
    // 一个无方块实体数据的 {pos, state} 恰好 36 字节。调色板按需扩容。
    this.#buf = Buffer.alloc(1024 + 36 * blocks);
  }

  #reserve(length: number): void {
    if (this.#pos + length <= this.#buf.length) return;
    const next = Buffer.alloc(Math.max(this.#pos + length, this.#buf.length * 2));
    this.#buf.copy(next, 0, 0, this.#pos);
    this.#buf = next;
  }

  #byte(value: number): void {
    this.#reserve(1);
    this.#buf[this.#pos++] = value;
  }

  int(value: number): void {
    this.#reserve(4);
    this.#pos = this.#buf.writeInt32BE(value, this.#pos);
  }

  text(value: string): void {
    this.#reserve(2 + value.length);
    this.#pos = this.#buf.writeUInt16BE(value.length, this.#pos);
    this.#pos += this.#buf.write(value, this.#pos, 'ascii');
  }

  tag(type: number, key: string): void {
    this.#byte(type);
    this.text(key);
  }

  list(key: string, type: number, count: number): void {
    this.tag(LIST, key);
    this.#byte(type);
    this.int(count);
  }

  position(key: string, x: number, y: number, z: number): void {
    this.list(key, INT, 3);
    this.int(x);
    this.int(y);
    this.int(z);
  }

  end(): void {
    this.#byte(END);
  }

  gzip(): Buffer {
    return gzipSync(this.#buf.subarray(0, this.#pos));
  }
}

interface Tile {
  offset: Position;
  cells: Cell[];
}

function encode(tile: Tile, origin: Position, size: Position, table: BlockTable): Buffer {
  const { cells, offset } = tile;
  cells.sort((a, b) => a.y - b.y || a.z - b.z || a.x - b.x);
  const palette = new Map<string, PaletteEntry & { index: number }>();
  for (const { state } of cells) {
    if (!palette.has(state.canonical)) {
      palette.set(state.canonical, { index: palette.size, ...paletteEntry(table, state) });
    }
  }
  const out = new StructureWriter(cells.length);
  out.tag(COMPOUND, '');
  out.tag(INT, 'DataVersion');
  out.int(dataVersion);
  out.position('size', ...size);
  out.list('palette', COMPOUND, palette.size);
  for (const { name, properties } of palette.values()) {
    out.tag(STRING, 'Name');
    out.text(name);
    if (properties.length) {
      out.tag(COMPOUND, 'Properties');
      for (const [key, value] of properties) {
        out.tag(STRING, key);
        out.text(value);
      }
      out.end();
    }
    out.end();
  }
  out.list('blocks', COMPOUND, cells.length);
  for (const { x, y, z, state } of cells) {
    const index = palette.get(state.canonical)?.index;
    if (index === undefined) throw new Error('结构调色板缺失方块状态 ' + state.canonical);
    out.position('pos', x - origin[0] - offset[0], y - origin[1] - offset[1], z - origin[2] - offset[2]);
    out.tag(INT, 'state');
    out.int(index);
    out.end();
  }
  out.list('entities', COMPOUND, 0);
  out.end();
  return out.gzip();
}

const start = (distance: number): number => Math.floor(distance / side) * side;

/** 只写实体格。挖空出处、隐含地面和空白不生成方块，导入时宜选择净空区域。 */
export function studioStructure(grid: Grid): StudioStructure {
  const bounds = grid.bounds();
  if (!bounds) throw new Error('原稿没有实体方块，无法导出结构');
  const { min: origin, max } = bounds;
  const size: Position = [max[0] - origin[0] + 1, max[1] - origin[1] + 1, max[2] - origin[2] + 1];
  // 只访问实体格，避免按可能极为空旷的包围盒枚举分片。
  const tiles = new Map<string, Tile>();
  for (const cell of grid.cells()) {
    const offset: Position = [start(cell.x - origin[0]), start(cell.y - origin[1]), start(cell.z - origin[2])];
    const key = offset.join(',');
    let tile = tiles.get(key);
    if (!tile) {
      tile = { offset, cells: [] };
      tiles.set(key, tile);
    }
    tile.cells.push(cell);
  }
  const ordered = [...tiles.values()].sort(
    (a, b) => a.offset[1] - b.offset[1] || a.offset[2] - b.offset[2] || a.offset[0] - b.offset[0],
  );
  const parts = ordered.map((tile): StudioStructurePart => {
    const { offset } = tile;
    const [x, y, z] = offset;
    const span: Position = [Math.min(side, size[0] - x), Math.min(side, size[1] - y), Math.min(side, size[2] - z)];
    return {
      file: tiles.size === 1 ? 'building.nbt' : `building_x${String(x)}_y${String(y)}_z${String(z)}.nbt`,
      offset,
      size: span,
      blocks: tile.cells.length,
      bytes: encode(tile, origin, span, grid.table),
    };
  });
  return { dataVersion, origin, size, blocks: grid.size, parts };
}

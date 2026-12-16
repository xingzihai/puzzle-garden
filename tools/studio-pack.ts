/** Java 1.20.1 数据包。安装时不执行命令，只有玩家调用 place 函数才会放置结构。 */
import { crc32 } from 'node:zlib';
import type { Grid } from '@pg/core/grid';

import { studioStructure } from './studio-structure.ts';

export interface StudioPack {
  readonly file: string;
  readonly bytes: Buffer;
  readonly command: string;
  /** 非空分片数，每片对应一条 place template。 */
  readonly count: number;
  readonly origin: readonly [number, number, number];
  readonly size: readonly [number, number, number];
}

interface Entry {
  readonly name: string;
  readonly bytes: Buffer;
}

/** NBT 已经 gzip 压缩。使用 ZIP STORE，固定 DOS 日期和顺序，避免二次压缩和时间戳差异。 */
function zip(entries: readonly Entry[]): Buffer {
  const localSize = 30;
  const centralSize = 46;
  const endSize = 22;
  let directory = 0;
  let length = 0;
  for (const { name, bytes } of entries) {
    // 所有内部路径均由固定 ASCII 字段、十六进制和坐标组成。
    directory += localSize + name.length + bytes.length;
    length += centralSize + name.length;
  }
  const total = directory + length + endSize;
  if (entries.length >= 0xffff || total >= 0xffffffff) throw new Error('结构超出普通 ZIP 的条目或容量上限。');
  const out = Buffer.alloc(total);
  let local = 0;
  let central = directory;
  for (const { name, bytes } of entries) {
    out.writeUInt32LE(0x04034b50, local);
    out.writeUInt16LE(20, local + 4);
    out.writeUInt16LE(33, local + 12); // 1980-01-01
    out.writeUInt32LE(crc32(bytes), local + 14);
    out.writeUInt32LE(bytes.length, local + 18);
    out.writeUInt32LE(bytes.length, local + 22);
    out.writeUInt16LE(name.length, local + 26);
    out.write(name, local + localSize, 'ascii');
    bytes.copy(out, local + localSize + name.length);
    out.writeUInt32LE(0x02014b50, central);
    out.writeUInt16LE(20, central + 4);
    // 从“解压所需版本”到“额外字段长度”与本地文件头相同。
    out.copy(out, central + 6, local + 4, local + localSize);
    out.writeUInt32LE(local, central + 42);
    out.write(name, central + centralSize, 'ascii');
    local += localSize + name.length + bytes.length;
    central += centralSize + name.length;
  }
  out.writeUInt32LE(0x06054b50, central);
  out.writeUInt16LE(entries.length, central + 8);
  out.writeUInt16LE(entries.length, central + 10);
  out.writeUInt32LE(length, central + 12);
  out.writeUInt32LE(directory, central + 16);
  return out;
}

function relative(n: number): string {
  if (!Number.isSafeInteger(n)) throw new Error('分片放置坐标须为整数。');
  return n === 0 ? '~' : '~' + String(n);
}

/** 按玩家脚下格的水平中心对齐，偶数跨度向负轴多一格。sha256 为已核验的原稿存档摘要。 */
export function studioPack(grid: Grid, sha256: string): StudioPack {
  if (typeof sha256 !== 'string' || !/^[0-9a-fA-F]{64}$/u.test(sha256)) throw new Error('需要完整的 SHA-256 摘要。');
  const ns = 'pg_' + sha256.slice(0, 12).toLowerCase();
  const { origin, size, parts } = studioStructure(grid);
  const cx = Math.floor(size[0] / 2);
  const cz = Math.floor(size[2] / 2);
  const prefix = 'data/' + ns + '/';
  const entries: Entry[] = [
    {
      name: 'pack.mcmeta',
      bytes: Buffer.from(JSON.stringify({ pack: { pack_format: 15, description: 'Puzzle Garden · ' + ns } })),
    },
  ];
  const commands: string[] = [];
  const names = new Set<string>();
  for (const part of parts.toSorted(
    (a, b) => a.offset[1] - b.offset[1] || a.offset[2] - b.offset[2] || a.offset[0] - b.offset[0],
  )) {
    const {
      file,
      offset: [x, y, z],
    } = part;
    if (!/^[a-z0-9_]+\.nbt$/u.test(file) || names.has(file)) throw new Error('分片名称无效或重复。');
    names.add(file);
    entries.push({ name: prefix + 'structures/' + file, bytes: part.bytes });
    commands.push(
      ['place', 'template', ns + ':' + file.slice(0, -4), relative(x - cx), relative(y), relative(z - cz)].join(' '),
    );
  }
  entries.push({ name: prefix + 'functions/place.mcfunction', bytes: Buffer.from(commands.join('\n') + '\n') });
  return {
    file: ns + '.zip',
    bytes: zip(entries),
    command: '/function ' + ns + ':place',
    count: parts.length,
    origin,
    size,
  };
}

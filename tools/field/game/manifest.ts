/** Prepare a read-only reference for the isolated GameTest server. No model source is executed. */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadRegistry } from '@pg/blocks/load';
import { readArchive } from '@pg/core/archive';

type Point = readonly [number, number, number];

function isPoint(p: unknown): p is Point {
  return (
    Array.isArray(p) && p.length === 3 && p.every((v: unknown) => typeof v === 'number' && Number.isSafeInteger(v))
  );
}

export function pathsOf(html: string): readonly (readonly Point[])[] {
  const raw = /const data=(.*);\n/.exec(html)?.[1];
  if (!raw) throw new Error('无法读取路线');
  const data: unknown = JSON.parse(raw);
  if (
    !data ||
    typeof data !== 'object' ||
    !('routes' in data) ||
    !Array.isArray(data.routes) ||
    data.routes.length < 1 ||
    data.routes.length > 2
  ) {
    throw new Error('导览必须包含一条或两条动线');
  }
  return data.routes.map((route: unknown) => {
    if (!route || typeof route !== 'object' || !('path' in route) || !Array.isArray(route.path))
      throw new Error('缺少站位');
    const path: unknown[] = route.path;
    if (path.length < 2 || path.length > 120001 || !path.every(isPoint)) throw new Error('站位坐标异常');
    for (const [i, p] of path.entries()) {
      const prev = path[i - 1];
      if (!prev) continue;
      const dy = p[1] - prev[1];
      if (Math.abs(p[0] - prev[0]) + Math.abs(p[2] - prev[2]) !== 1 || dy > 1 || dy < -3) {
        throw new Error('导览跨过了相邻站位');
      }
    }
    return path;
  });
}

export function writeReference(name: string, destination: string): void {
  const file = join(name, 'building.pgar');
  const { table } = loadRegistry();
  const { grid } = readArchive(table, readFileSync(file));
  const bounds = grid.bounds();
  if (!bounds) throw new Error('空原稿');
  const { min, max } = bounds;
  const center = [Math.floor((min[0] + max[0] + 1) / 2), min[1], Math.floor((min[2] + max[2] + 1) / 2)];
  const lines = [center.join(' '), min.join(' '), max.join(' ')];
  const palette = new Map<string, number>();
  const cells: string[] = [];
  for (const { x, y, z, state } of grid.cells()) {
    const def = table.blocks.get(state.name);
    if (!def) throw new Error('未知方块');
    const props = [...def.props].map(([key, p]) => key + '=' + (state.props[key] ?? p.default)).sort();
    const key = 'minecraft:' + state.name + (props.length ? '[' + props.join(',') + ']' : '');
    if (!palette.has(key)) palette.set(key, palette.size);
    cells.push([x, y, z, palette.get(key)].join(' '));
  }
  lines.push(String(palette.size), ...palette.keys(), String(cells.length));
  for (const row of cells) lines.push(row);
  const routeFile = join(name, 'route.html');
  const routes = existsSync(routeFile) ? pathsOf(readFileSync(routeFile, 'utf8')) : [];
  lines.push(String(routes.length));
  for (const path of routes) {
    lines.push(String(path.length));
    for (const point of path) {
      const [x, y, z] = point;
      if (x < min[0] || x > max[0] || z < min[2] || z > max[2] || y <= min[1] || y > max[1] + 1)
        throw new Error('站位越界');
      lines.push(point.join(' '));
    }
  }
  writeFileSync(destination, lines.join('\n') + '\n', { flag: 'wx' });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const temp = process.argv[2];
  if (!temp) throw new Error('缺少临时目录');
  for (const [i, name] of process.argv.slice(3).entries()) writeReference(name, join(temp, String(i) + '.manifest'));
}

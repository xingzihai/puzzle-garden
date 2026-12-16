/** 无 walls 调用记录时，只从实际可画的格子推测机位。封闭空腔不代表有入口。 */
import type { InteriorPose } from './camera.ts';
import { PAINT } from './mesh.ts';
import type { ParsedScene } from './mesh.ts';

const DIRECTIONS = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
] as const;
const MAX_SAMPLES = 128_000;
const MAX_HEIGHT = 12;
const MAX_DEPTH = 24;

function solid(paint: number): boolean {
  return paint === PAINT.cube || paint === PAINT.axis_cube || paint === PAINT.glass;
}

function wall(paint: number): boolean {
  return solid(paint) || paint === PAINT.pane || paint === PAINT.door;
}

export function inferInterior(
  scene: ParsedScene,
  at: (x: number, y: number, z: number) => number,
): InteriorPose | undefined {
  const [ox, oy, oz] = scene.origin;
  let best: InteriorPose | undefined;
  let score = -1;

  function covered(x: number, y: number, z: number): boolean {
    for (let h = 3; h <= MAX_HEIGHT; h++) {
      const p = at(x, y + h, z);
      if (solid(p) || p === PAINT.slab || p === PAINT.stairs) return true;
    }
    return false;
  }

  // 只认可眼高处至少连续两格高的围护。栏杆和吊灯仍会挡住镜头，不穿过它们找墙。
  function depth(x: number, y: number, z: number, dx: number, dz: number): number {
    for (let d = 1; d <= MAX_DEPTH; d++) {
      const u = x + dx * d;
      const v = z + dz * d;
      const p = at(u, y + 2, v);
      if (p === PAINT.skip) continue;
      return wall(p) && (wall(at(u, y + 1, v)) || wall(at(u, y + 3, v))) ? d : 0;
    }
    return 0;
  }

  // 格表按 y、z、x 排序。等分采样控制大场景开销，分数相同时保留先遇到的机位。
  const stride = Math.max(1, scene.cells.length / MAX_SAMPLES);
  for (let index = 0; index < scene.cells.length; index += stride) {
    const cell = scene.cells[Math.floor(index)];
    if (!cell || !solid(scene.palette[cell.palette]?.paint ?? PAINT.skip)) continue;
    const x = ox + cell.dx;
    const y = oy + cell.dy;
    const z = oz + cell.dz;
    if (at(x, y + 1, z) !== PAINT.skip || at(x, y + 2, z) !== PAINT.skip || !covered(x, y, z)) continue;
    const rays = DIRECTIONS.map(([dx, dz]) => depth(x, y, z, dx, dz));
    const sides = rays.filter((d) => d > 0).length;
    if (sides < 3) continue;
    // 至少两侧的围护横向连续，几根独立柱子不算房间。
    let walls = 0;
    for (const [i, [dx, dz]] of DIRECTIONS.entries()) {
      const distance = rays[i] ?? 0;
      if (distance === 0) continue;
      const u = x + distance * dx;
      const v = z + distance * dz;
      if (wall(at(u + dz, y + 2, v + dx)) || wall(at(u - dz, y + 2, v - dx))) walls++;
    }
    if (walls < 2) continue;

    for (const [i, facing] of DIRECTIONS.entries()) {
      const distance = rays[i] ?? 0;
      if (distance < 3) continue;
      const [dx, dz] = facing;
      // 向前至少有两步平坦地面，侧边有铺装，避免站在梁头、薄壳或跨空望向远墙。
      let length = 0;
      let width = 0;
      for (let d = 0; d < Math.min(distance, 10); d++) {
        const u = x + dx * d;
        const v = z + dz * d;
        if (!solid(at(u, y, v)) || at(u, y + 1, v) !== PAINT.skip) break;
        length++;
        for (const side of [-1, 1]) {
          const a = u + side * dz;
          const b = v + side * dx;
          if (solid(at(a, y, b)) && at(a, y + 2, b) === PAINT.skip) width++;
        }
      }
      if (length < 3 || width < 4 || !covered(x + 2 * dx, y, z + 2 * dz)) continue;
      if (!covered(x + dx - dz, y, z + dz - dx) || !covered(x + dx + dz, y, z + dz + dx)) continue;
      const value = 2 * length + width + 3 * sides + Math.min(distance, 12);
      if (value > score) {
        score = value;
        best = { floor: [x, y, z], facing };
      }
    }
  }
  return best;
}

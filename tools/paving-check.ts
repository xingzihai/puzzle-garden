import { isDeepStrictEqual } from 'node:util';

import type { loadRegistry } from '@pg/blocks/load';
import type { Grid } from '@pg/core/grid';

import type { DesignSession } from './design-build.ts';

type Registry = ReturnType<typeof loadRegistry>;

/** 只按明确的铺装平面检查最终落格，排除花园、草坪及没有给出地面材质的室外空间。 */
export function inspectPaving(
  { spec, confirmedScheme }: Pick<DesignSession, 'spec' | 'confirmedScheme'>,
  grid: Grid,
  registry: Registry,
): { warnings: string[]; blocked: boolean } {
  const floor = Math.min(...spec.levels.map((level) => level.elevation));
  const outdoor = spec.spaces.filter((s) => s.kind === 'outdoor');
  const surfaces = spec.elements.filter(
    (e) =>
      e.kind === 'slab' ||
      (e.kind === 'landscape' &&
        !confirmedScheme &&
        outdoor.some((s) => s.id === e.spaceId && isDeepStrictEqual(s.bounds, e.bounds)) &&
        spec.materials.some((m) => m.id === e.material && (m.role === 'floor' || m.role === 'structure'))),
  );
  const zones =
    confirmedScheme?.site.outdoorZones.filter(
      (zone) =>
        (zone.kind === 'terrace' || zone.kind === 'path') &&
        outdoor.some((s) => isDeepStrictEqual(s.bounds, zone.bounds)) &&
        confirmedScheme.materials.some(
          (m) => m.id === zone.material && m.block === spec.materials.find((mat) => mat.id === m.id)?.block,
        ),
    ) ?? [];
  const calls = new Map(grid.calls().map((call) => [call.id, call]));
  const warnings: string[] = [];
  let blocked = false;
  let remaining = 500_000;
  for (const {
    name,
    bounds: { min, max },
    material,
  } of [...surfaces, ...zones]) {
    if (max[1] !== floor) continue;
    const target = spec.materials.find((m) => m.id === material)?.block.split('[')[0];
    if (!target || /^(?:grass_block|dirt|coarse_dirt|rooted_dirt|podzol|moss_block)$/.test(target)) continue;
    const shape = registry.get(target)?.shape;
    if (shape !== 'cube' && shape !== 'slab') continue;
    const total = (max[0] - min[0]) * (max[2] - min[2]);
    if (total > remaining) {
      warnings.push('铺装复核范围过大，剩余区域未逐格核对。');
      break;
    }
    remaining -= total;
    const counts = new Map<string, number>();
    const examples = new Map<number, string>();
    const y = floor - 1;
    let missing = 0;
    let matched = 0;
    for (let x = min[0]; x < max[0]; x++) {
      for (let z = min[2]; z < max[2]; z++) {
        const cell = grid.get(x, y, z);
        const actual = cell?.state.name ?? '空缺';
        if (actual === target) {
          matched++;
          continue;
        }
        counts.set(actual, (counts.get(actual) ?? 0) + 1);
        if (cell && actual !== 'grass_block') continue;
        missing++;
        const id = cell?.call ?? 0;
        if (examples.size >= 3 || examples.has(id)) continue;
        const call = calls.get(id);
        const source = call ? ` ${call.api} #${String(id)}${call.line ? ` 第 ${String(call.line)} 行` : ''}` : '';
        examples.set(id, `[${[x, y, z].join(',')}] ${actual}${source}`);
      }
    }
    if (matched === total) continue;
    const severe = missing * 2 >= total;
    blocked ||= severe;
    const actual = [...counts]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 4)
      .map(([key, n]) => `${key} ${String(n)} 格`)
      .join('、');
    warnings.push(
      `铺装${severe ? '阻断' : '复核'} · ${name} 目标 ${target} 实测 ${String(matched)}/${String(total)} 格，${actual}。` +
        (examples.size ? `请检查 ${[...examples.values()].join('、')}，避免场地填充覆盖铺装。` : ''),
    );
  }
  return { warnings, blocked };
}

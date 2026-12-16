/** 从已验真的 Studio 画廊生成匿名看图包。输入始终按数据读取，绝不执行画廊脚本。 */
import { createHash, randomInt } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { measureRoute, walkingView } from '@pg/analysis/reach';
import { loadRegistry } from '@pg/blocks/load';
import type { Grid } from '@pg/core/grid';
import { XZ_MIN, XZ_MAX, Y_MAX } from '@pg/core/coord';
import { readArchive } from '@pg/core/archive';
import { createRenderer } from '@pg/render/render';
import { z } from 'zod';
import { panelPage } from './studio-panel-page.ts';

const views = ['iso-se', 'iso-nw', 'north', 'east', 'south', 'west', 'top', 'interior'] as const;
const point = z.tuple([z.number().int(), z.number().int(), z.number().int()]);
const route = z.object({ routes: z.array(z.object({ path: z.array(point).min(2) })).min(1) });
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

function checkedFile(path: string, limit: number) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > limit) throw new Error('不是合法的普通文件或过大 ' + path);
  return readFileSync(path);
}

interface PanelSource {
  card: string;
  path: z.infer<typeof point>[];
  walk: { at: z.infer<typeof point>; next: z.infer<typeof point> };
  routeHash: string;
  manifest: string;
  loadArchive: () => Buffer;
}
export function panelSources(gallery: string): PanelSource[] {
  const manifest = checkedFile(join(gallery, 'SHA256SUMS'), 8 * 1024 * 1024);
  const sums = new Map<string, string>();
  for (const line of manifest.toString('utf8').trimEnd().split('\n')) {
    const m = /^([a-f0-9]{64}) {2}(A[0-9]{3})\/(building\.pgar|route\.html)$/.exec(line);
    if (!m?.[1] || !m[2] || !m[3]) continue;
    const [, digest, id, asset] = m;
    const key = id + '/' + asset;
    if (sums.has(key)) throw new Error('校验清单重复 ' + key);
    sums.set(key, digest);
  }
  const cards = readdirSync(gallery)
    .filter((n) => /^A[0-9]{3}$/.test(n))
    .sort();
  if (!cards.length || sums.size !== cards.length * 2)
    throw new Error('画廊不完整，需要每份原稿的存档与路线。保留未交付记录，不能跳过缺件。');
  return cards.map((card) => {
    if (!lstatSync(join(gallery, card)).isDirectory()) throw new Error('非法作品目录 ' + card);
    function load(name: string) {
      const bytes = checkedFile(join(gallery, card, name), 64 * 1024 * 1024);
      if (sha(bytes) !== sums.get(card + '/' + name)) throw new Error('与画廊清单不符 ' + card + '/' + name);
      return bytes;
    }
    const raw = load('route.html');
    const match = /(?:^|>)const data=(.*);$/m.exec(raw.toString('utf8'));
    if (!match?.[1]) throw new Error('路线数据缺失 ' + card);
    const path = route.parse(JSON.parse(match[1])).routes[0]?.path;
    const at = path?.[0],
      next = path?.[1];
    if (!at || !next || Math.abs(at[0] - next[0]) + Math.abs(at[2] - next[2]) !== 1)
      throw new Error('首段不是相邻步 ' + card);
    return {
      card,
      path,
      walk: { at, next },
      routeHash: sha(raw),
      manifest: sha(manifest),
      loadArchive: () => load('building.pgar'),
    };
  });
}

/** 只从已验证的相邻脚步中选机位。沿线均匀采样，偏好看得见使用设施的开阔室内。
 * 室外路线和遮挡严重的路径保留入口机位。观察值只影响镜头，不参与方案评分。 */
export function contestWalk(grid: Grid, path: readonly [number, number, number][]): ReturnType<typeof walkingView> {
  const fallback = walkingView(
    grid,
    path.slice(0, 65).map(([x, y, z]) => ({ x, y, z })),
  );
  const stride = Math.max(1, Math.ceil((path.length - 1) / 384));
  const uses =
    /^(?:barrel|(?:trapped_)?chest|(?:crafting|cartography|smithing|enchanting|fletching)_table|(?:blast_)?furnace|smoker|lectern|loom|grindstone|stonecutter|brewing_stand|.+_bed|(?:chiseled_)?bookshelf|jukebox|anvil|flower_pot|potted_.+)$/u;
  let best = fallback,
    highest = -1;
  for (let i = 0; i + 1 < path.length; i += stride) {
    const at = path[i],
      next = path[i + 1];
    if (!at || at[1] !== next?.[1] || at[1] < 1) continue;
    const [x, y, z] = at;
    const dx = next[0] - x,
      dz = next[2] - z;
    if (Math.abs(dx) + Math.abs(dz) !== 1) continue;
    const sample = (along: number, side: number, up: number) => {
      const u = x + along * dx - side * dz,
        v = z + along * dz + side * dx;
      return u < XZ_MIN || u > XZ_MAX || v < XZ_MIN || v > XZ_MAX || y + up > Y_MAX
        ? undefined
        : grid.get(u, y + up, v)?.state.name;
    };
    let depth = 0;
    while (depth < 8 && !sample(depth, 0, 1)) depth++;
    if (depth < 3 || sample(1, 0, 0)) continue;
    let roof = false;
    for (let h = 2; h <= 64; h++) {
      if (sample(0, 0, h) && sample(1, 0, h)) {
        roof = true;
        break;
      }
    }
    if (!roof) continue;
    // 视场内的近景。仅统计射线首次遇到的实物，控制单一材料和成排设施的影响。
    const fixtures = new Set<string>(),
      states = new Set<string>();
    let rays = 0;
    for (const side of [-3, -2, -1, 0, 1, 2, 3]) {
      for (const vert of [-1, 0, 1]) {
        for (let d = 1; d <= 8; d++) {
          const block = sample(d, Math.round((side * d) / 5), Math.max(0, 1 + Math.round((vert * d) / 4)));
          if (!block) continue;
          states.add(block);
          if (uses.test(block)) fixtures.add(block);
          rays++;
          break;
        }
      }
    }
    const merit =
      Math.min(3, fixtures.size) * 8 + Math.min(7, states.size) * 2 + Math.min(12, rays) / 3 + Math.min(6, depth);
    if (merit > highest) {
      highest = merit;
      best = { at, next, offset: i, clear: 3 };
    }
  }
  return best;
}

export async function renderPanel(
  galleries: readonly string[],
  out: string,
  assetDir?: string,
  viewpoint: 'entry' | 'inside' = 'entry',
): Promise<number> {
  const inputs = galleries.flatMap((gallery, group) =>
    panelSources(gallery).map((source) => ({ group: group + 1, ...source })),
  );
  if (!inputs.length || inputs.length > 999) throw new Error('需 1–999 份存档');
  for (let i = inputs.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    const a = inputs[i],
      b = inputs[j];
    if (a && b) {
      inputs[i] = b;
      inputs[j] = a;
    }
  }
  const registry = loadRegistry();
  const jury = join(out, 'jury');
  mkdirSync(dirname(resolve(out)), { recursive: true });
  mkdirSync(out, { mode: 0o700 });
  mkdirSync(jury);
  const renderer = createRenderer(registry, { renderTimeoutMs: 120000, ...(assetDir ? { assetDir } : {}) });
  const cards = [];
  try {
    for (const [index, { group, card, path, routeHash, manifest, loadArchive }] of inputs.entries()) {
      const id = 'J' + String(index + 1).padStart(3, '0');
      const bytes = loadArchive();
      const { grid } = readArchive(registry.table, bytes);
      const pick =
        viewpoint === 'inside'
          ? contestWalk(grid, path)
          : walkingView(
              grid,
              path.slice(0, 65).map(([x, y, z]) => ({ x, y, z })),
            );
      if (!pick) throw new Error('找不到沿线机位 ' + id);
      const walk = { at: pick.at, next: pick.next };
      const steps = [walk.at, walk.next].map(([x, y, z]) => ({ x, y, z }));
      const leg = measureRoute(grid, registry, steps, { builtOnly: true, clearPassage: true })[0];
      if (leg?.kind !== 'walk' || leg.steps !== 1) throw new Error('无法复核沿线机位 ' + id);
      const result = await renderer.render(bytes, { views, width: 768, height: 576, walk });
      if (result.kind !== 'ok') throw new Error('补拍未完成 ' + id + ' ' + result.kind);
      if (assetDir && result.scene.assets.source !== 'official') throw new Error('指定的本机材质包不可用');
      if (result.images.length !== views.length || result.images.at(-1)?.interiorSource !== 'route')
        throw new Error('缺评审视角 ' + id);
      mkdirSync(join(jury, id));
      const images = result.images.map(({ view, png, sha256, camera }) => {
        writeFileSync(join(jury, id, view + '.png'), png);
        return { view, sha256, camera };
      });
      cards.push({
        id,
        group,
        card,
        manifest,
        routeHash,
        archive: sha(bytes),
        walk,
        offset: pick.offset,
        clear: pick.clear,
        images,
        assets: result.scene.assets.source,
        officialCells: result.scene.officialCells,
        cells: result.scene.cells,
        protocol: result.version.protocol,
      });
    }
  } finally {
    await renderer.close();
  }
  // 成功后才创建入口页。映射留在外层，未完成的批次不会与后续批次混合。
  writeFileSync(join(out, 'key.json'), JSON.stringify(cards, null, 2), { mode: 0o600 });
  writeFileSync(join(jury, 'index.html'), panelPage(cards.map((c) => c.id)));
  return cards.length;
}
if (import.meta.main) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { out: { type: 'string' }, assets: { type: 'string' } },
  });
  if (!values.out || !positionals.length)
    throw new Error('npm run studio:panel -- --out <新目录> [--assets <资源目录>] <画廊> ...');
  console.log('完成匿名补拍', await renderPanel(positionals, values.out, values.assets), '件。请仅分享 jury 子目录。');
}

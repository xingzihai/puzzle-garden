/** 从已验真的 Studio 画廊生成匿名看图包。输入始终按数据读取，绝不执行画廊脚本。 */
import { createHash, randomInt } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { interiorWalkingView, measureRoute, walkingView } from '@pg/analysis/reach';
import { loadRegistry } from '@pg/blocks/load';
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

export { interiorWalkingView as contestWalk };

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
          ? interiorWalkingView(grid, path)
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

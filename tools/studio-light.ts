/** 仅消费 PGAR 和可选的导览数据。既不载入建筑脚本，也不请求模型。 */
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, writeFileSync, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';
import { measureLighting, SKIES, type LightingStudy } from '@pg/agent/tools/lighting';
import { interiorWalkingView } from '@pg/analysis/reach';
import { loadRegistry } from '@pg/blocks/load';
import { buildLightField, type LightField } from '@pg/blocks/optics';
import { readArchive } from '@pg/core/archive';
import type { Grid } from '@pg/core/grid';
import { XZ_MIN, XZ_MAX, Y_MIN, Y_MAX } from '@pg/core/coord';
import { createRenderer, type Renderer, type RenderVersion, type RenderedView, type ViewName } from '@pg/render/render';
import { pathsOf } from './field/game/manifest.ts';
import { decodePng, type DecodedPng } from './mc/png.ts';
import { lightPage } from './studio-light-page.ts';

const sha = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
const usage = 'npm run studio:light -- <building.pgar 或 A001 目录> --out <新目录>';
type Point = readonly [number, number, number];
type Sky = (typeof SKIES)[number];
export interface LightPair {
  view: ViewName;
  sky: Sky;
  on: string;
  off: string;
  onHash: string;
  offHash: string;
  camera: RenderedView['camera'];
  delta: ReturnType<typeof measureImageDelta>;
}
export interface LightReport {
  schema: 1;
  archive: string;
  routeSha256?: string;
  version: RenderVersion;
  width: number;
  height: number;
  views: readonly ViewName[];
  study: LightingStudy;
  walk?: { at: Point; next: Point };
  bounds: NonNullable<LightField['bounds']>;
  pairs: LightPair[];
}

/** 同机位真实像素在编码后 0–255 亮度上的变化，不冒充游戏内光级。 */
export function measureImageDelta(
  on: DecodedPng,
  off: DecodedPng,
): { affected: number; pixels: number; fraction: number; peak: number; mean: number; gains: number[] } {
  if (
    !Number.isSafeInteger(on.width) ||
    !Number.isSafeInteger(on.height) ||
    on.width < 1 ||
    on.height < 1 ||
    on.width !== off.width ||
    on.height !== off.height ||
    on.rgba.length !== on.width * on.height * 4 ||
    on.rgba.length !== off.rgba.length ||
    !on.rgba.length
  )
    throw new Error('对照帧尺寸不匹配');
  let affected = 0,
    peak = 0,
    sum = 0;
  const a = on.rgba,
    b = off.rgba;
  // 以像素中心归入画面九宫格，左上开始按行保存。仅累计达到原有阈值的正增量。
  const gains = Array<number>(9).fill(0);
  for (let i = 0; i < a.length; i += 4) {
    const delta =
      0.2126 * ((a[i] ?? 0) - (b[i] ?? 0)) +
      0.7152 * ((a[i + 1] ?? 0) - (b[i + 1] ?? 0)) +
      0.0722 * ((a[i + 2] ?? 0) - (b[i + 2] ?? 0));
    if (delta >= 4) {
      affected++;
      const pixel = i / 4;
      const col = Math.floor((((pixel % on.width) + 0.5) * 3) / on.width);
      const row = Math.floor(((Math.floor(pixel / on.width) + 0.5) * 3) / on.height);
      const k = row * 3 + col;
      gains[k] = (gains[k] ?? 0) + delta;
    }
    peak = Math.max(delta, peak);
    sum += delta;
  }
  const pixels = on.width * on.height;
  return { affected, pixels, fraction: affected / pixels, peak, mean: sum / pixels, gains };
}

/** 高度切片，XZ 行优先。低半字节为方块光，高半字节为天空光。第二字节为占用标志和光源强度。 */
export function packLightSlices(grid: Grid, field: LightField): string {
  if (field.status !== 'ok' || !field.bounds) throw new Error('空档或光照计算超限');
  const {
    min: [x0, y0, z0],
    max: [x1, y1, z1],
  } = field.bounds;
  const w = x1 - x0 + 29,
    d = z1 - z0 + 29,
    h = y1 - y0 + 2;
  const size = w * d * h;
  if (size > 16 * 1024 * 1024) throw new Error('光场切片超限');
  const data = new Uint8Array(size * 2);
  let i = 0;
  for (let y = y0; y <= y1 + 1; y++)
    for (let z = z0 - 14; z <= z1 + 14; z++)
      for (let x = x0 - 14; x <= x1 + 14; x++) {
        data[i] = (field.sky(x, y, z) << 4) | field.block(x, y, z);
        i += 2;
      }
  for (const { x, y, z } of grid.cells()) {
    const index = ((y - y0) * d + z - z0 + 14) * w + x - x0 + 14;
    data[2 * index + 1] = 1 + field.emission(x, y, z);
  }
  return gzipSync(data).toString('base64');
}

function readFile(file: string, max: number) {
  const st = lstatSync(file);
  if (!st.isFile() || st.size > max) throw new Error('文件必须是限额内的普通文件');
  return readFileSync(file);
}
export function lightInput(source: string): { archive: Buffer; path: readonly Point[]; routeSha256?: string } {
  const dir = lstatSync(source).isDirectory();
  const archive = readFile(dir ? join(source, 'building.pgar') : source, 128 * 1024 * 1024);
  const route = join(source, 'route.html');
  if (!dir || !lstatSync(route, { throwIfNoEntry: false })) return { archive, path: [] };
  const data = readFile(route, 16 * 1024 * 1024);
  const path = pathsOf(data.toString('utf8'))[0] ?? [];
  for (const [x, y, z] of path)
    if (x < XZ_MIN || x > XZ_MAX || z < XZ_MIN || z > XZ_MAX || y < Y_MIN || y > Y_MAX) throw new Error('导览坐标越界');
  return { archive, path, routeSha256: sha(data) };
}

export async function buildLightingReport(source: string, out: string, renderer?: Renderer): Promise<LightReport> {
  const target = resolve(out);
  if (!out.trim() || lstatSync(target, { throwIfNoEntry: false })) throw new Error('请提供新的输出目录');
  const { archive, path, routeSha256 } = lightInput(resolve(source));
  const registry = loadRegistry();
  const grid = readArchive(registry.table, archive).grid;
  const field = buildLightField(grid, registry);
  if (field.bounds) {
    const { min, max } = field.bounds;
    for (const [x, y, z] of path)
      if (x < min[0] - 14 || x > max[0] + 14 || z < min[2] - 14 || z > max[2] + 14 || y < min[1] || y > max[1] + 1)
        throw new Error('导览坐标超出光场范围');
  }
  const study = measureLighting(grid, field, path);
  if (study.status !== 'ok' || !field.bounds) throw new Error('无法评测空存档或体积超限的光场');
  const position = path.length
    ? interiorWalkingView(
        grid,
        path.map(([x, y, z]) => [x, y, z]),
        'room-v7',
      )
    : undefined;
  const walk = position ? { at: position.at, next: position.next } : undefined;
  const views: ViewName[] = ['iso-se', 'iso-nw', ...(walk ? ['interior' as const] : [])];
  const request = {
    width: 1024,
    height: 768,
    views: views.flatMap((view) => SKIES.map(() => view)),
    conditions: views.flatMap(() => SKIES),
    ...(walk ? { walk } : {}),
  };
  mkdirSync(dirname(target), { recursive: true });
  const engine = renderer ?? createRenderer(registry, { renderTimeoutMs: 90000 });
  const tmp = mkdtempSync(join(dirname(target), '.pg-light-'));
  try {
    const lit = await engine.render(archive, request);
    if (lit.kind !== 'ok') throw new Error('开灯渲染失败 ' + lit.kind);
    const dark = await engine.render(archive, { ...request, suppressEmission: true });
    if (dark.kind !== 'ok') throw new Error('关灯渲染失败 ' + dark.kind);
    if (
      !isDeepStrictEqual(lit.version, dark.version) ||
      !isDeepStrictEqual(lit.scene, dark.scene) ||
      lit.images.length !== request.views.length ||
      dark.images.length !== lit.images.length
    )
      throw new Error('两次渲染版本、场景或数量不一致');
    const pairs = lit.images.map((frame, i): LightPair => {
      const ref = dark.images[i],
        sky = request.conditions[i];
      if (
        !sky ||
        !ref ||
        frame.view !== request.views[i] ||
        ref.view !== frame.view ||
        frame.lighting !== sky ||
        ref.lighting !== sky ||
        !isDeepStrictEqual(frame.camera, ref.camera) ||
        !isDeepStrictEqual(frame.camera, lit.images[i - (i % SKIES.length)]?.camera)
      )
        throw new Error('光照对照必须使用一致机位、条件与构图');
      const on = frame.view + '-' + sky + '.png',
        off = frame.view + '-' + sky + '-off.png';
      if (
        sha(frame.png) !== frame.sha256 ||
        sha(ref.png) !== ref.sha256 ||
        (!study.sources && frame.sha256 !== ref.sha256)
      )
        throw new Error('图像摘要与发光对照不符');
      const decoded = decodePng(frame.png);
      if (
        frame.suppressEmission !== undefined ||
        ref.suppressEmission !== true ||
        decoded.width !== request.width ||
        decoded.height !== request.height
      )
        throw new Error('开关灯标记或渲染尺寸不匹配');
      if (frame.view === 'interior' && (frame.interiorSource !== 'route' || ref.interiorSource !== 'route'))
        throw new Error('近景未按导览取景');
      const delta = measureImageDelta(decoded, decodePng(ref.png));
      writeFileSync(join(tmp, on), frame.png);
      writeFileSync(join(tmp, off), ref.png);
      return { view: frame.view, sky, on, off, onHash: frame.sha256, offHash: ref.sha256, camera: frame.camera, delta };
    });
    const report: LightReport = {
      schema: 1,
      archive: sha(archive),
      ...(routeSha256 ? { routeSha256 } : {}),
      version: lit.version,
      width: request.width,
      height: request.height,
      views,
      study,
      ...(walk ? { walk } : {}),
      bounds: field.bounds,
      pairs,
    };
    writeFileSync(join(tmp, 'lighting.json'), JSON.stringify(report, null, 2) + '\n');
    writeFileSync(join(tmp, 'index.html'), lightPage(report, packLightSlices(grid, field), path));
    if (lstatSync(target, { throwIfNoEntry: false })) throw new Error('输出目录已存在');
    renameSync(tmp, target);
    return report;
  } catch (e) {
    rmSync(tmp, { recursive: true, force: true });
    throw e;
  } finally {
    if (!renderer) await engine.close();
  }
}

export async function lightingCli(args: readonly string[], print: (line: string) => void): Promise<number> {
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      args: [...args],
      options: { out: { type: 'string', multiple: true }, help: { type: 'boolean' } },
    });
    if (values.help) {
      print(usage);
      return 0;
    }
    if (values.out?.length !== 1 || !values.out[0] || positionals.length !== 1 || !positionals[0]) {
      print(usage);
      return 2;
    }
    const study = await buildLightingReport(positionals[0], values.out[0]);
    print(
      '光环境报告 ' +
        pathToFileURL(join(values.out[0], 'index.html')).href +
        ' · ' +
        String(study.study.sources) +
        ' 格发光',
    );
    return 0;
  } catch (error) {
    print(error instanceof Error ? error.message : usage);
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  process.exitCode = await lightingCli(process.argv.slice(2), console.log);

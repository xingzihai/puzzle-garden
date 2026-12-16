/** 离线协议测试。仅用两格光学夹具和纯色 PNG 桩，不启动浏览器，不生成建筑。 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, type TestContext } from 'node:test';
import { crc32, gunzipSync } from 'node:zlib';

import { loadRegistry } from '@pg/blocks/load';
import { buildLightField } from '@pg/blocks/optics';
import { writeArchive } from '@pg/core/archive';
import { parseState } from '@pg/core/block-state';
import { createGrid } from '@pg/core/grid';
import type { Renderer, RenderedView, RenderResult } from '@pg/render/render';

import { pngOf } from './mc/png-fixture.ts';
import { buildLightingReport, lightingCli, lightInput, measureImageDelta, packLightSlices } from './studio-light.ts';

const registry = loadRegistry();
const sha = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');

function sample(lit = true) {
  const grid = createGrid(registry.table);
  grid.set(-2, 0, -3, parseState(registry.table, lit ? 'glowstone' : 'stone'), 0, 0);
  grid.set(-1, 0, -3, parseState(registry.table, 'stone'), 0, 0);
  return grid;
}
function fixture(t: TestContext, lit = true) {
  const dir = mkdtempSync(join(tmpdir(), 'pg-light-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const archive = Buffer.from(writeArchive(sample(lit), 1));
  const source = join(dir, 'building.pgar');
  writeFileSync(source, archive);
  return { dir, source, archive, out: join(dir, 'report'), route: join(dir, 'route.html') };
}

it('对照帧按像素亮度差计数，保留负差，不把透明度计入亮度', () => {
  const frame = (...values: number[]) => ({ width: values.length / 4, height: 1, rgba: Uint8Array.from(values) });
  const a = frame(3, 3, 3, 255, 4, 4, 4, 255, 0, 10, 0, 255, 0, 0, 0, 255);
  const b = frame(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 10, 0, 0, 0);
  const d = measureImageDelta(a, b);
  assert.equal(d.affected, 2);
  assert.equal(d.pixels, 4);
  assert.equal(d.fraction, 0.5);
  assert.ok(Math.abs(d.peak - 7.152) < 1e-9);
  assert.ok(Math.abs(d.mean - (3 + 4 + 7.152 - 2.126) / 4) < 1e-9);
  assert.throws(() => measureImageDelta(frame(), frame()), /尺寸/u);
  assert.throws(() => measureImageDelta(a, { ...b, width: 2, height: 2 }), /尺寸/u);
  assert.throws(() => measureImageDelta(a, { ...b, rgba: b.rgba.slice(1) }), /尺寸/u);
  assert.throws(() => measureImageDelta({ ...a, width: 0.5, height: 8 }, { ...b, width: 0.5, height: 8 }), /尺寸/u);
});

it('画面九宫格按所在位置累计正增量，剔除阈下噪声与负差，空图不虚构焦点', () => {
  const frame = (values: number[]) => ({
    width: 3,
    height: 3,
    rgba: Uint8Array.from(values.flatMap((v) => [v, v, v, 255])),
  });
  const on = frame([12, 13, 14, 20, 17, 18, 10, 0, 24]);
  const off = frame(Array<number>(9).fill(10));
  const delta = measureImageDelta(on, off);
  assert.equal(delta.affected, 5);
  assert.deepEqual(delta.gains.map(Math.round), [0, 0, 4, 10, 7, 8, 0, 0, 14]);
  assert.deepEqual(measureImageDelta(on, on).gains, Array<number>(9).fill(0));
  const point = (v: number) => ({ width: 1, height: 1, rgba: Uint8Array.of(v, v, v, 255) });
  assert.deepEqual(measureImageDelta(point(4), point(0)).gains, [0, 0, 0, 0, 4, 0, 0, 0, 0]);
});

it('切片逐格还原 X、Z、Y 顺序、天空光、发光、占用和外围 14 格', () => {
  const grid = sample();
  const field = buildLightField(grid, registry);
  const packed = gunzipSync(Buffer.from(packLightSlices(grid, field), 'base64'));
  assert.equal(packed.length, 30 * 29 * 2 * 2);
  let pos = 0;
  for (let y = 0; y <= 1; y++)
    for (let z = -17; z <= 11; z++)
      for (let x = -16; x <= 13; x++) {
        const intensity = packed.readUInt8(pos++);
        assert.equal(intensity >> 4, field.sky(x, y, z));
        assert.equal(intensity & 15, field.block(x, y, z));
        const occupied = packed.readUInt8(pos++);
        assert.equal(occupied, y === 0 && z === -3 ? (x === -2 ? 16 : x === -1 ? 1 : 0) : 0);
      }
  assert.throws(() => packLightSlices(grid, { ...field, status: 'too-large' }), /超限/u);
  assert.throws(() => packLightSlices(grid, { ...field, bounds: { min: [0, 0, 0], max: [500, 500, 500] } }), /超限/u);
});

const path = [
  [-2, 1, -3],
  [-1, 1, -3],
] as const;
const data = (points: readonly (readonly number[])[]) =>
  'const data=' + JSON.stringify({ routes: [{ path: points }] }) + ';\nthrow Error()';
it('只从目录读取相邻导览，校验原始摘要，拒绝软链接、越界和跳步', (t) => {
  const { dir, source, archive, route } = fixture(t);
  assert.deepEqual(lightInput(dir), { archive, path: [] });
  writeFileSync(route, data(path));
  assert.deepEqual(lightInput(source), { archive, path: [] });
  assert.deepEqual(lightInput(dir), { archive, path, routeSha256: sha(data(path)) });
  writeFileSync(
    route,
    data([
      [0, 0, 0],
      [2, 0, 0],
    ]),
  );
  assert.throws(() => lightInput(dir), /相邻/u);
  writeFileSync(
    route,
    data([
      [0, 9999999, 0],
      [1, 9999999, 0],
    ]),
  );
  assert.throws(() => lightInput(dir), /越界/u);
  const link = join(dir, 'link.pgar');
  symlinkSync(source, link);
  assert.throws(() => lightInput(link), /普通文件/u);
});

it('CLI 区分帮助、用法错误和读写失败，已有目录保留', async (t) => {
  const { source, archive, dir, out } = fixture(t);
  const lines: string[] = [];
  const run = (...args: string[]) => lightingCli(args, (s) => lines.push(s));
  assert.equal(await run('--help'), 0);
  assert.match(lines.join(''), /studio:light/u);
  for (const args of [[], [source], [source, '--out', out, '--out', out], [source, source, '--out', out]]) {
    assert.equal(await run(...args), 2);
  }
  assert.equal(await run('--unknown'), 1);
  assert.equal(await run(source, '--out', dir), 1);
  assert.equal(await run(out, '--out', out), 1);
  assert.deepEqual(readFileSync(source), archive);
  assert.deepEqual(readdirSync(dir), ['building.pgar']);
});

function solid(value: number, width = 1024, height = 768) {
  const pixels = Buffer.alloc(width * height * 4, Buffer.from([value, value, value, 255]));
  const png = Buffer.from(pngOf(width, height, pixels));
  // 共享夹具将 CRC 留空，这里填好后再模拟渲染器回传。
  for (let i = 8; i < png.length;) {
    const end = i + 8 + png.readUInt32BE(i);
    png.writeUInt32BE(crc32(png.subarray(i + 4, end)), end);
    i = end + 4;
  }
  return { png, sha256: sha(png) };
}
const on = solid(10),
  off = solid(0);
const camera: RenderedView['camera'] = {
  position: [2, 2, 2],
  target: [0, 0, 0],
  up: [0, 1, 0],
  left: -1,
  right: 1,
  top: 1,
  bottom: -1,
  near: 0.1,
  far: 10,
};
const assets = {
  source: 'fallback',
  mcVersion: null,
  models: 0,
  coveredBlocks: 0,
  states: 0,
  textures: 0,
  reason: 'fixture',
} as const;
const version = {
  protocol: 1,
  chrome: 'test',
  puppeteer: 'test',
  three: 'test',
  flags: [],
  webglRenderer: 'stub',
  cpuModel: 'cpu',
  assets,
};
type Success = Extract<RenderResult, { kind: 'ok' }>;
function renderer(
  archive: Uint8Array,
  alter: (result: Success, dark: boolean) => RenderResult = (result) => result,
): Renderer {
  return {
    render(bytes, req) {
      assert.deepEqual(bytes, archive);
      const views = req.walk ? ['iso-se', 'iso-nw', 'interior'] : ['iso-se', 'iso-nw'];
      assert.deepEqual(
        req.views,
        views.flatMap((view) => [view, view, view]),
      );
      assert.deepEqual(
        req.conditions,
        views.flatMap(() => ['day', 'dusk', 'night']),
      );
      assert.equal(req.width, 1024);
      assert.equal(req.height, 768);
      const dark = !!req.suppressEmission;
      const images = req.views.map((view, i): RenderedView => {
        const lighting = req.conditions?.[i];
        assert.ok(lighting);
        return {
          view,
          lighting,
          ...(view === 'interior' ? { interiorSource: 'route' } : {}),
          ...(dark ? { suppressEmission: true, ...off } : on),
          camera,
          pixelsPerCell: 12,
          bbox: [0, 0, 10, 10],
          frameFill: 0.5,
        };
      });
      const scene = {
        cells: 2,
        faces: 10,
        belowGround: 0,
        skipped: 0,
        fallbackColor: [],
        simplified: {},
        blockedRequests: 0,
        officialCells: 0,
        assets,
      };
      return Promise.resolve(alter({ kind: 'ok', images, scene, version, wallMs: 1 }, dark));
    },
    version: () => Promise.resolve(version),
    close: () => assert.fail('不应关闭外部注入的渲染器'),
  };
}

it('完整发布六组同机位对照、可复查的 PNG 摘要和存档摘要', async (t) => {
  const { source, out, archive } = fixture(t);
  const report = await buildLightingReport(source, out, renderer(archive));
  assert.equal(report.archive, sha(archive));
  assert.deepEqual(report.views, ['iso-se', 'iso-nw']);
  assert.equal(report.pairs.length, 6);
  assert.equal(new Set(report.pairs.flatMap((p) => [p.on, p.off])).size, 12);
  for (const pair of report.pairs) {
    assert.equal(pair.onHash, sha(readFileSync(join(out, pair.on))));
    assert.equal(pair.offHash, sha(readFileSync(join(out, pair.off))));
    assert.equal(pair.delta.pixels, 1024 * 768);
    assert.equal(pair.delta.fraction, 1);
    assert.ok(Math.abs(pair.delta.mean - 10) < 1e-8);
    assert.deepEqual(
      pair.delta.gains.map(Math.round),
      Array.from({ length: 9 }, (_, i) => (i % 3 === 1 ? 342 : 341) * 256 * 10),
    );
  }
  assert.deepEqual(JSON.parse(readFileSync(join(out, 'lighting.json'), 'utf8')), report);
  assert.ok(readFileSync(join(out, 'index.html'), 'utf8').includes(report.archive));
  assert.deepEqual(readFileSync(source), archive);
});

it('目录附带导览时，三种天光各增加一组沿途近景对照', async (t) => {
  const { dir, route, archive, out } = fixture(t);
  writeFileSync(route, data(path));
  const report = await buildLightingReport(dir, out, renderer(archive));
  assert.equal(report.routeSha256, sha(data(path)));
  assert.deepEqual(report.walk, { at: path[0], next: path[1] });
  assert.equal(report.study.route.count, 2);
  assert.deepEqual(
    report.pairs.filter((p) => p.view === 'interior').map((p) => p.sky),
    ['day', 'dusk', 'night'],
  );
});

it('导览的后一步超出切片水平或高度范围，渲染前即拒绝', async (t) => {
  const { dir, route, archive, out } = fixture(t);
  const engine = renderer(archive, () => assert.fail('越界路线不应触发渲染'));
  for (const points of [
    [
      [13, 1, -3],
      [14, 1, -3],
    ],
    [
      [-16, 1, -3],
      [-17, 1, -3],
    ],
    [
      [-2, 1, 11],
      [-2, 1, 12],
    ],
    [
      [-2, 1, -17],
      [-2, 1, -18],
    ],
    [
      [-2, 1, -3],
      [-1, 2, -3],
    ],
  ]) {
    writeFileSync(route, data(points));
    await assert.rejects(buildLightingReport(dir, out, engine), /光场范围/u);
  }
});

it('任一侧近景退回推测机位时，整份报告撤回', async (t) => {
  const { dir, route, archive, out } = fixture(t);
  writeFileSync(route, data(path));
  for (const offSide of [false, true]) {
    const engine = renderer(archive, (r, dark) =>
      dark === offSide
        ? {
            ...r,
            images: r.images.map((f) => (f.view === 'interior' ? { ...f, interiorSource: 'geometry' } : f)),
          }
        : r,
    );
    await assert.rejects(buildLightingReport(dir, out, engine), /近景未按导览/u);
    assert.deepEqual(readdirSync(dir).sort(), ['building.pgar', 'route.html']);
  }
});

it('错误机位、摘要、开关、尺寸或场景不发布，先写出的帧也清空', async (t) => {
  const { dir, source, out, archive } = fixture(t);
  const check = async (alter: Parameters<typeof renderer>[1]) => {
    await assert.rejects(
      buildLightingReport(source, out, renderer(archive, alter)),
      /机位|条件|摘要|场景|尺寸|开关|关灯/u,
    );
    assert.deepEqual(readdirSync(dir), ['building.pgar']);
  };
  // 故障设在第二帧，确保首对已经成功落盘时也能回滚。
  const second = (transform: (frame: RenderedView, dark: boolean) => RenderedView) =>
    check((r, dark) => ({ ...r, images: r.images.map((f, i) => (i === 1 ? transform(f, dark) : f)) }));
  await second((f) => ({ ...f, sha256: '0'.repeat(64) }));
  await second((f, dark) => (dark ? { ...f, camera: { ...camera, far: 99 } } : f));
  await second((f) => ({ ...f, camera: { ...camera, far: 99 } }));
  await second((f) => ({ ...f, lighting: 'night' }));
  await second((f) => ({ ...f, suppressEmission: true }));
  await second(({ suppressEmission, ...rest }, dark) => {
    assert.equal(suppressEmission, dark ? true : undefined);
    return rest;
  });
  const tiny = solid(10, 1, 1);
  await check((r) => ({ ...r, images: r.images.map((f) => ({ ...f, ...tiny })) }));
  await check((r, dark) => (dark ? { ...r, scene: { ...r.scene, cells: 3 } } : r));
  await check((r, dark) => (dark ? { kind: 'closed' } : r));
});
it('渲染期间目标路径被创建时，保留新文件并清理暂存目录', async (t) => {
  const { dir, source, out, archive } = fixture(t);
  const engine = renderer(archive, (r, dark) => {
    if (dark) writeFileSync(out, 'existing', { flag: 'wx' });
    return r;
  });
  await assert.rejects(buildLightingReport(source, out, engine), /已存在/u);
  assert.equal(readFileSync(out, 'utf8'), 'existing');
  assert.deepEqual(readdirSync(dir).sort(), ['building.pgar', 'report']);
});

it('无光源却出现亮度变化时停止发布', async (t) => {
  const { dir, source, out, archive } = fixture(t, false);
  await assert.rejects(buildLightingReport(source, out, renderer(archive)), /摘要|发光/u);
  assert.deepEqual(readdirSync(dir), ['building.pgar']);
});

/** 只解析离线报告，不执行报告里的 JS，不依赖浏览器。 */
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { Script } from 'node:vm';

import { measureLighting } from '@pg/agent/tools/lighting';
import { loadRegistry } from '@pg/blocks/load';
import { buildLightField } from '@pg/blocks/optics';
import { parseState } from '@pg/core/block-state';
import { createGrid } from '@pg/core/grid';

import { cameraSteps, lightPage } from './studio-light-page.ts';
import { packLightSlices, type LightReport } from './studio-light.ts';

function fixture() {
  const registry = loadRegistry();
  const grid = createGrid(registry.table);
  grid.set(-3, 2, -4, parseState(registry.table, 'glowstone'), 0, 0);
  const path = [
    [-3, 3, -4],
    [-2, 3, -4],
  ] as const;
  const field = buildLightField(grid, registry);
  const study = measureLighting(grid, field, path);
  assert.ok(study.status === 'ok' && field.bounds);
  const slices = packLightSlices(grid, field);
  const report: LightReport = {
    schema: 1,
    archive: 'c'.repeat(64),
    width: 1024,
    height: 768,
    views: ['iso-se'],
    bounds: field.bounds,
    study,
    pairs: [],
    version: {
      protocol: 1,
      chrome: '</script><script>unexpected()</script>',
      puppeteer: 'offline',
      three: 'test',
      flags: [],
      webglRenderer: 'fixture',
      cpuModel: 'cpu',
      assets: {
        source: 'fallback',
        mcVersion: null,
        models: 0,
        coveredBlocks: 0,
        states: 0,
        textures: 0,
        reason: '<测试>&',
      },
    },
  };
  const html = lightPage(report, slices, path);
  const scripts = Array.from(html.matchAll(/<script>([\s\S]*?)<\/script>/gu));
  assert.equal(scripts.length, 1);
  const script = scripts[0]?.[1];
  assert.ok(script);
  return { report, slices, path, html, script };
}
it('内嵌原始测量、切片和路线可无损取回，工具元数据不能转义为脚本标签', () => {
  const { report, slices, path, html, script } = fixture();
  assert.doesNotMatch(html, /<script>unexpected\(\)<\/script>/u);
  assert.match(html, /Content-Security-Policy[^>]*default-src 'none'/u);
  assert.doesNotMatch(html, /<(?:script|img|link)\b[^>]*(?:href|src)=["'](?:https?:)?\/\//iu);
  const data = /^const \{report,slices,path\}=(.+);$/mu.exec(script)?.[1];
  assert.ok(data);
  assert.deepEqual(JSON.parse(data), { report, slices, path });
  // 仅编译，不调用 runInContext。
  assert.doesNotThrow(() => new Script(script));
});
it('报告控件有唯一节点、可访问名称和相对导出链接', () => {
  const { html, script } = fixture();
  const ids = Array.from(html.matchAll(/\bid="([^"]+)"/gu), (m) => m[1]);
  assert.equal(new Set(ids).size, ids.length);
  for (const [, id] of script.matchAll(/\b(?:el|txt|buttons|bars)\('([^']+)'/gu)) {
    assert.ok(ids.includes(id), '缺少节点 ' + String(id));
  }
  for (const id of ['split', 'level', 'step']) {
    assert.ok(
      html.match(/<input\b[^>]*>/gu)?.some((tag) => tag.includes('id="' + id + '"') && /aria-label="[^"]+"/u.test(tag)),
    );
  }
  assert.match(html, /href="lighting\.json"/u);
  assert.match(html, /id="gains" role="group" aria-label="[^"]+"/u);
  assert.match(html, /占本图明显变亮像素总增量的比例/u);
});

it('近景标注同层去程和回望，往返经过保留各次序号，缺方向或缺路线不猜机位', () => {
  const at = [2, 3, 4] as const,
    next = [2, 3, 5] as const,
    other = [3, 3, 4] as const;
  const walk = { at, next };
  assert.deepEqual(cameraSteps(walk, [at, next, at, other]), [0, 2]);
  assert.deepEqual(cameraSteps(walk, [next, at, other]), [1]);
  assert.deepEqual(cameraSteps(walk, [at, other, next]), []);
  assert.deepEqual(cameraSteps(walk, []), []);
  assert.deepEqual(cameraSteps(undefined, [at, next]), []);
});

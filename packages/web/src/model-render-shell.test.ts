/**
 * model-render-shell.ts 的单元测试：无头渲染页 HTML 的结构、控件 id、确定性与转义，
 * 并确认页面不含内联模型代码或可执行注入面。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { modelRenderHtml } from './model-render-shell.ts';

const MODEL_IDS = [
  'mesh-viewport',
  'mesh-view-overall',
  'mesh-view-top',
  'mesh-view-side',
  'mesh-clip-axis',
  'mesh-clip-value',
  'mesh-selection-details',
  'mesh-status',
];

test('modelRenderHtml 是完整的 HTML 文档并确定性输出，只指向 mesh-viewer 入口', () => {
  const html = modelRenderHtml();
  assert.ok(html.startsWith('<!doctype html>'));
  assert.ok(html.includes('</html>'));
  assert.equal(html, modelRenderHtml());
  assert.ok(html.includes('type="importmap"'));
  assert.ok(html.includes('"three":"/vendor/three.module.js"'));
  assert.ok(html.includes('src="/page/mesh-viewer.ts"'));
  assert.ok(!html.includes('/page/main.ts'));
  for (const id of MODEL_IDS) assert.ok(html.includes(`id="${id}"`), `缺少 #${id}`);
  assert.ok(html.includes('整体视角'));
  assert.ok(html.includes('俯视'));
  assert.ok(html.includes('侧视'));
  assert.ok(html.includes('函数草模'));
});

test('modelRenderHtml 剖切轴 / 位置控件齐备，默认不剖切且滑杆禁用', () => {
  const html = modelRenderHtml();
  for (const axis of ['none', 'x', 'y', 'z']) assert.ok(html.includes(`<option value="${axis}"`), axis);
  assert.ok(html.includes('id="mesh-clip-value"'));
  assert.ok(html.includes('disabled'));
  assert.ok(html.includes('范围按实际顶点浮点取值'));
});

test('modelRenderHtml 不含内联模型代码或 HTML 注入面', () => {
  const html = modelRenderHtml();
  assert.ok(!html.includes('@pg/modeling'));
  assert.ok(!html.includes('createModel'));
  assert.ok(!html.includes('new Function'));
  assert.ok(html.includes('不接收可执行脚本'));
});

test('modelRenderHtml 转义自定义标题', () => {
  const html = modelRenderHtml({ title: '<b>危险</b>&"x"' });
  assert.ok(html.includes('&lt;b&gt;危险&lt;/b&gt;&amp;&quot;x&quot;'));
  assert.ok(!html.includes('<b>危险</b>'));
});

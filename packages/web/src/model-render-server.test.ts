/**
 * model-render-server.ts 的单元测试：渲染页路由白名单、安全拒绝、静态资源擦除与真实回环监听。
 *
 * 只服务函数草模渲染所需的四个页面模块、three 与 `/api/model`；蓝图查看器路由不再存在。
 */

import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import { test } from 'node:test';

import { createModel } from '@pg/modeling/model';
import type { ModelDocument } from '@pg/modeling/schema';

import {
  buildServerAssets,
  createRequestHandler,
  routeRequest,
  startModelRenderServer,
  writeResponse,
} from './model-render-server.ts';
import type { RouteResponse, ServerDeps, WritableResponse } from './model-render-server.ts';

/** 最小合法 ModelDocument：一个 box 部件；用于 `/api/model` 与渲染页路由测试。 */
function minimalModel(): ModelDocument {
  const model = createModel();
  model.box({ id: 'part-box', name: '盒', role: 'volume', color: '#8899aa', size: [2, 3, 4] });
  return model.finish();
}

function fakeDeps(overrides: Partial<ServerDeps> = {}): ServerDeps {
  return {
    assets: {
      pageModules: {
        'mesh-viewer': 'mesh-viewer-js',
        'mesh-scene': 'mesh-scene-js',
        controls: 'controls-js',
        'json-narrow': 'json-narrow-js',
      },
      vendorFiles: {
        'three.module.js': 'three-module',
        'three.core.js': 'three-core',
        'addons/controls/OrbitControls.js': 'orbit-controls',
      },
    },
    model: minimalModel(),
    ...overrides,
  };
}

/** 只用三个方法的最小假响应，验证 writeResponse 而不是 http 栈。 */
class FakeResponse implements WritableResponse {
  statusCode = 0;
  readonly headers: Record<string, string> = {};
  body: string | undefined;
  setHeader(name: string, value: string): void {
    this.headers[name] = value;
  }
  end(body?: string): void {
    this.body = body;
  }
}

test('routeRequest 返回无头渲染页外壳，带 nosniff / no-store，且不发 CORS 头', () => {
  const response = routeRequest({ method: 'GET', url: '/' }, fakeDeps());
  assert.equal(response.status, 200);
  assert.equal(response.headers['content-type'], 'text/html; charset=utf-8');
  assert.equal(response.headers['x-content-type-options'], 'nosniff');
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.equal(response.headers['access-control-allow-origin'], undefined);
  assert.ok(response.body.startsWith('<!doctype html>'));
  assert.ok(response.body.includes('id="mesh-viewport"'));
  assert.ok(response.body.includes('src="/page/mesh-viewer.ts"'));
});

test('渲染页模块与 vendor 以 JS Content-Type 返回注入内容，仅四个白名单模块', () => {
  const deps = fakeDeps();
  for (const [url, body] of [
    ['/page/mesh-viewer.ts', 'mesh-viewer-js'],
    ['/page/mesh-scene.ts', 'mesh-scene-js'],
    ['/page/controls.ts', 'controls-js'],
    ['/page/json-narrow.ts', 'json-narrow-js'],
    ['/vendor/three.module.js', 'three-module'],
    ['/vendor/three.core.js', 'three-core'],
    ['/vendor/addons/controls/OrbitControls.js', 'orbit-controls'],
  ] as const) {
    const response = routeRequest({ method: 'GET', url }, deps);
    assert.equal(response.status, 200, url);
    assert.equal(response.headers['content-type'], 'text/javascript; charset=utf-8', url);
    assert.equal(response.body, body, url);
  }
  for (const removed of ['/page/main.ts', '/page/scene.ts', '/page/lathe.ts']) {
    assert.equal(routeRequest({ method: 'GET', url: removed }, deps).status, 404, removed);
  }
});

test('未知路径 404（含旧蓝图 API），写方法 405 且带 Allow', () => {
  const deps = fakeDeps();
  for (const url of ['/etc/passwd', '/page/other.ts', '/api/blueprints', '/api/report']) {
    assert.equal(routeRequest({ method: 'GET', url }, deps).status, 404, url);
  }
  const post = routeRequest({ method: 'POST', url: '/' }, deps);
  assert.equal(post.status, 405);
  assert.equal(post.headers['allow'], 'GET, HEAD');
});

test('favicon.ico 返回 204，无正文与安全头', () => {
  const response = routeRequest({ method: 'GET', url: '/favicon.ico' }, fakeDeps());
  assert.equal(response.status, 204);
  assert.equal(response.body, '');
  assert.equal(response.headers['x-content-type-options'], 'nosniff');
});

test('路径穿越、反斜杠与恶意编码一律 400', () => {
  const deps = fakeDeps();
  for (const url of [
    '/../package.json',
    '/page/../page/mesh-viewer.ts',
    '/page\\mesh-viewer.ts',
    '/page/%6desh-viewer.ts',
    '/%2e%2e/secret',
    'no-leading-slash',
  ]) {
    assert.equal(routeRequest({ method: 'GET', url }, deps).status, 400, url);
  }
});

test('未知查询串一律 400', () => {
  const deps = fakeDeps();
  for (const url of [
    '/?x=1',
    '/page/mesh-viewer.ts?x=1',
    '/page/json-narrow.ts?x=1',
    '/vendor/three.module.js?x=1',
    '/api/model?x=1',
  ]) {
    assert.equal(routeRequest({ method: 'GET', url }, deps).status, 400, url);
  }
});

test('/api/model 返回注入模型的 JSON，Content-Type 正确', () => {
  const deps = fakeDeps();
  const response = routeRequest({ method: 'GET', url: '/api/model' }, deps);
  assert.equal(response.status, 200);
  assert.equal(response.headers['content-type'], 'application/json; charset=utf-8');
  const parsed = JSON.parse(response.body) as ModelDocument;
  assert.equal(parsed.version, 2);
  assert.equal(parsed.parts[0]?.id, 'part-box');
  assert.deepEqual(parsed, deps.model);
  const post = routeRequest({ method: 'POST', url: '/api/model' }, deps);
  assert.equal(post.status, 405);
});

test('HEAD 在路由层仍产生 body，由 writeResponse 负责不发送', () => {
  const response = routeRequest({ method: 'HEAD', url: '/page/mesh-viewer.ts' }, fakeDeps());
  assert.equal(response.status, 200);
  assert.equal(response.body, 'mesh-viewer-js');
  const out = new FakeResponse();
  writeResponse(out, response, 'HEAD');
  assert.equal(out.statusCode, 200);
  assert.equal(out.body, undefined);
});

test('writeResponse 设置状态与头；HEAD 不写 body', () => {
  const route: RouteResponse = {
    status: 204,
    headers: { 'cache-control': 'no-store' },
    body: '',
  };
  const get = new FakeResponse();
  writeResponse(get, route, 'GET');
  assert.equal(get.statusCode, 204);
  assert.equal(get.headers['cache-control'], 'no-store');
  assert.equal(get.body, '');
});

test('createRequestHandler 按请求方法与 URL 分发', () => {
  const handler = createRequestHandler(fakeDeps());
  const response = new FakeResponse();
  handler({ method: 'GET', url: '/page/mesh-scene.ts' }, response);
  assert.equal(response.statusCode, 200);
  assert.equal(response.body, 'mesh-scene-js');
});

test('buildServerAssets 擦除页面类型、读取全部白名单模块与 three，且不含 eval', () => {
  const assets = buildServerAssets();
  for (const module of ['mesh-viewer', 'mesh-scene', 'controls', 'json-narrow'] as const) {
    const source = assets.pageModules[module];
    assert.ok(source.length > 0, module);
    assert.ok(!source.includes('import type'), module);
    assert.ok(!source.includes('interface '), module);
    assert.ok(!source.includes('eval('), module);
    assert.ok(!source.includes('new Function'), module);
  }
  assert.ok(assets.pageModules['mesh-scene'].includes('parseModelDocument'));
  assert.ok(assets.pageModules['mesh-viewer'].includes('pgModelReady'));
  assert.ok(assets.pageModules.controls.includes('overallPose'));
  assert.ok(assets.pageModules['json-narrow'].includes('requireRecord'));
  assert.ok(assets.vendorFiles['three.module.js'].length > 10000);
  assert.ok(assets.vendorFiles['three.core.js'].length > 10000);
  assert.ok(assets.vendorFiles['addons/controls/OrbitControls.js'].includes('OrbitControls'));
});

test('startModelRenderServer 真实监听 127.0.0.1 随机端口并只提供模型渲染页', async (t) => {
  const server = await startModelRenderServer({ port: 0, model: minimalModel() });
  t.after(async () => {
    await server.close();
  });
  assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+$/);

  const get = (path: string): Promise<{ status: number; headers: IncomingHttpHeaders; body: string }> => {
    const target = new URL(server.url);
    return new Promise((resolve, reject) => {
      const req = httpRequest({ hostname: target.hostname, port: target.port, path, method: 'GET' }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
        });
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') });
        });
      });
      req.on('error', reject);
      req.end();
    });
  };

  const home = await get('/');
  assert.equal(home.status, 200);
  assert.ok(home.body.includes('id="mesh-viewport"'));
  const model = await get('/api/model');
  assert.equal(model.status, 200);
  assert.equal((JSON.parse(model.body) as ModelDocument).parts[0]?.id, 'part-box');
  assert.equal((await get('/api/blueprints')).status, 404);
  const module = await get('/page/json-narrow.ts');
  assert.equal(module.status, 200);
  assert.equal(module.headers['content-type'], 'text/javascript; charset=utf-8');
});

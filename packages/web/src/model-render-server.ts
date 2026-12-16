/**
 * `@pg/web/model-render` 内部的临时只读渲染服务：只给无头 Chrome 加载函数草模渲染页与模型 JSON。
 *
 * 负责：绑定 `127.0.0.1`（端口默认系统分配，渲染结束立即关闭）、路由白名单与安全拒绝
 * （方法 / 路径 / 查询串）、把渲染页模块擦除类型后作为 ES 模块提供、只提供 three 所需发行文件
 * 与 `/api/model`。没有 CLI、没有常驻端口、不服务蓝图查看器或任何示例页面。
 * 不负责：页面 DOM 与几何（page/*.ts、model-render-shell.ts）、Chrome 驱动（model-render.ts）。
 *
 * 安全边界：只监听 127.0.0.1；只读白名单资源，绝不按请求拼任意文件路径；不读 env、不写、不 CORS；
 * 请求体一律忽略（没有写接口）。模型数据只来自 schema 校验过的 ModelDocument。
 */

import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { ModelDocument } from '@pg/modeling/schema';

import { modelRenderHtml } from './model-render-shell.ts';

/** 只监听回环地址；不暴露到局域网。 */
const LOOPBACK_ADDRESS = '127.0.0.1';

/** 渲染页脚本白名单；对应本包的 `src/page/<名字>.ts`。 */
export type PageModule = 'mesh-viewer' | 'mesh-scene' | 'controls' | 'json-narrow';

/** three 发行文件白名单；键是相对 `node_modules/three` 的路径。 */
export type VendorFile = 'three.module.js' | 'three.core.js' | 'addons/controls/OrbitControls.js';

/** 请求路径 → three 文件；只列出的路径可服务，其余一律 404。 */
const VENDOR_ROUTES: ReadonlyMap<string, VendorFile> = new Map([
  ['/vendor/three.module.js', 'three.module.js'],
  ['/vendor/three.core.js', 'three.core.js'],
  ['/vendor/addons/controls/OrbitControls.js', 'addons/controls/OrbitControls.js'],
]);

const PAGE_MODULES: readonly PageModule[] = ['mesh-viewer', 'mesh-scene', 'controls', 'json-narrow'];

const HTML_TYPE = 'text/html; charset=utf-8';
const JS_TYPE = 'text/javascript; charset=utf-8';
const JSON_TYPE = 'application/json; charset=utf-8';
const TEXT_TYPE = 'text/plain; charset=utf-8';

/** 已读入并擦除类型的静态资源：渲染页脚本与 three 发行文件。 */
export interface ServerAssets {
  readonly pageModules: Readonly<Record<PageModule, string>>;
  readonly vendorFiles: Readonly<Record<VendorFile, string>>;
}

/** 路由逻辑的注入依赖：单测用假件替换文件内容与模型数据。 */
export interface ServerDeps {
  readonly assets: ServerAssets;
  readonly model: ModelDocument;
}

/** 启动临时渲染服务的参数；模型必填，端口缺省由系统分配。 */
export interface StartServerOptions {
  readonly port?: number;
  readonly model: ModelDocument;
}

/** 运行中的服务：`url` 可直接打开，`close` 幂等。 */
export interface RunningServer {
  readonly url: string;
  close(): Promise<void>;
}

export interface RouteRequest {
  readonly method: string;
  readonly url: string;
}

/** 路由结果：不依赖 http 对象，单测可直接断言。 */
export interface RouteResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

/** `writeResponse` 只需要这三件事，便于单测用假件替换 ServerResponse。 */
export interface WritableResponse {
  statusCode: number;
  setHeader(name: string, value: string): void;
  end(body?: string): void;
}

/** 请求只需要方法与目标；IncomingMessage 结构上满足此接口。 */
export interface IncomingRequest {
  readonly method?: string | undefined;
  readonly url?: string | undefined;
}

// ---------------------------------------------------------------------------
// 真实依赖组装（读渲染页 TS 与 three 发行文件）
// ---------------------------------------------------------------------------

/** 页面源码擦除类型后作为 ES 模块提供（不增加打包器）。 */
function stripModule(source: string): string {
  return stripTypeScriptTypes(source, { mode: 'strip' });
}

/** 读取并擦除渲染页脚本、读取 three 的 module / core / OrbitControls。 */
export function buildServerAssets(): ServerAssets {
  const pageDir = fileURLToPath(new URL('./page/', import.meta.url));
  const threeMain = fileURLToPath(import.meta.resolve('three'));
  const threeBuild = dirname(threeMain);
  return {
    pageModules: {
      'mesh-viewer': stripModule(readFileSync(join(pageDir, 'mesh-viewer.ts'), 'utf8')),
      'mesh-scene': stripModule(readFileSync(join(pageDir, 'mesh-scene.ts'), 'utf8')),
      controls: stripModule(readFileSync(join(pageDir, 'controls.ts'), 'utf8')),
      'json-narrow': stripModule(readFileSync(join(pageDir, 'json-narrow.ts'), 'utf8')),
    },
    vendorFiles: {
      'three.module.js': readFileSync(threeMain, 'utf8'),
      'three.core.js': readFileSync(join(threeBuild, 'three.core.js'), 'utf8'),
      'addons/controls/OrbitControls.js': readFileSync(
        fileURLToPath(import.meta.resolve('three/addons/controls/OrbitControls.js')),
        'utf8',
      ),
    },
  };
}

// ---------------------------------------------------------------------------
// 路由（纯函数：不改文件、不碰网络）
// ---------------------------------------------------------------------------

function baseHeaders(contentType: string): Record<string, string> {
  return {
    'content-type': contentType,
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-store',
  };
}

function textResponse(status: number, message: string, extra: Readonly<Record<string, string>> = {}): RouteResponse {
  return { status, headers: { ...baseHeaders(TEXT_TYPE), ...extra }, body: `${message}\n` };
}

function htmlResponse(body: string): RouteResponse {
  return { status: 200, headers: baseHeaders(HTML_TYPE), body };
}

function jsResponse(body: string): RouteResponse {
  return { status: 200, headers: baseHeaders(JS_TYPE), body };
}

function jsonResponse(status: number, value: unknown): RouteResponse {
  return { status, headers: baseHeaders(JSON_TYPE), body: JSON.stringify(value) };
}

/** 204：无正文。用于浏览器自动请求的 favicon，避免控制台出现 404。 */
function noContentResponse(): RouteResponse {
  return {
    status: 204,
    headers: { 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' },
    body: '',
  };
}

/** 拆出原始 path 与 query；不做 URL 归一化，避免 `..` 被折叠成合法路径。 */
function splitTarget(target: string): readonly [string, string] {
  const question = target.indexOf('?');
  if (question < 0) return [target, ''];
  return [target.slice(0, question), target.slice(question + 1)];
}

/** 任何编码字节、反斜杠或 `..` 都拒绝；白名单路径本身不需要百分号编码。 */
function isForbiddenPath(path: string): boolean {
  return !path.startsWith('/') || path.includes('%') || path.includes('\\') || path.includes('..');
}

function pageModuleFor(path: string): PageModule | undefined {
  if (!path.startsWith('/page/') || !path.endsWith('.ts')) return undefined;
  const name = path.slice('/page/'.length, path.length - '.ts'.length);
  for (const module of PAGE_MODULES) {
    if (module === name) return module;
  }
  return undefined;
}

/**
 * 把请求映射为响应。拒绝顺序：写方法 → 非法路径 → 路径/查询白名单。
 * 只服务渲染页、四个页面模块、three 白名单与 `/api/model`；其余一律 404，未知查询串一律 400。
 */
export function routeRequest(request: RouteRequest, deps: ServerDeps): RouteResponse {
  const method = request.method.toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    return textResponse(405, `只允许 GET / HEAD，收到 ${method}`, { allow: 'GET, HEAD' });
  }
  const [path, query] = splitTarget(request.url);
  if (isForbiddenPath(path)) return textResponse(400, `非法请求路径：${path}`);
  if (path === '/favicon.ico') {
    if (query !== '') return textResponse(400, `未知查询串：${query}`);
    return noContentResponse();
  }
  if (path === '/') {
    if (query !== '') return textResponse(400, `未知查询串：${query}`);
    return htmlResponse(modelRenderHtml());
  }
  const pageModule = pageModuleFor(path);
  if (pageModule !== undefined) {
    if (query !== '') return textResponse(400, `未知查询串：${query}`);
    return jsResponse(deps.assets.pageModules[pageModule]);
  }
  const vendorFile = VENDOR_ROUTES.get(path);
  if (vendorFile !== undefined) {
    if (query !== '') return textResponse(400, `未知查询串：${query}`);
    return jsResponse(deps.assets.vendorFiles[vendorFile]);
  }
  if (path === '/api/model') {
    if (query !== '') return textResponse(400, `未知查询串：${query}`);
    return jsonResponse(200, deps.model);
  }
  return textResponse(404, `未知路径：${path}`);
}

/** HEAD 只回响应头；其余方法按 body 返回。 */
export function writeResponse(response: WritableResponse, route: RouteResponse, method: string): void {
  response.statusCode = route.status;
  for (const [name, value] of Object.entries(route.headers)) response.setHeader(name, value);
  if (method.toUpperCase() === 'HEAD') response.end();
  else response.end(route.body);
}

/** 返回 node:http 的请求监听器；单测可直接喂假 req / res。 */
export function createRequestHandler(deps: ServerDeps): (request: IncomingRequest, response: WritableResponse) => void {
  return (request, response) => {
    const method = request.method ?? '';
    const url = request.url ?? '';
    writeResponse(response, routeRequest({ method, url }, deps), method);
  };
}

// ---------------------------------------------------------------------------
// 监听与关闭
// ---------------------------------------------------------------------------

function closeServer(server: Server): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (!server.listening) {
      resolve();
      return;
    }
    server.close((error) => {
      if (error === undefined) resolve();
      else reject(error);
    });
  });
}

function listen(deps: ServerDeps, port: number): Promise<RunningServer> {
  const server = createServer(createRequestHandler(deps));
  return new Promise<RunningServer>((resolve, reject) => {
    const onError = (error: Error): void => {
      reject(error);
    };
    server.once('error', onError);
    server.listen(port, LOOPBACK_ADDRESS, () => {
      server.removeListener('error', onError);
      const address = server.address();
      const actualPort = typeof address === 'object' && address !== null ? address.port : port;
      resolve({
        url: `http://${LOOPBACK_ADDRESS}:${String(actualPort)}`,
        close: () => closeServer(server),
      });
    });
  });
}

/**
 * 启动临时渲染服务；`port` 缺省由系统分配（0）。只监听 127.0.0.1；
 * 调用方（model-render.ts）负责在渲染结束后 `close()`。
 */
export function startModelRenderServer(options: StartServerOptions): Promise<RunningServer> {
  return Promise.resolve()
    .then(() => ({ assets: buildServerAssets(), model: options.model }))
    .then((deps) => listen(deps, options.port ?? 0));
}

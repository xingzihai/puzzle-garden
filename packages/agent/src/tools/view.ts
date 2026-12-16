/**
 * view_building 的执行（AGENT-SPEC §4.3、MODEL-SPEC §3.4）：渲染最近一次执行成功的存档，
 * 返回图片数据与要追加的 user 消息内容（每张图前一段视角说明；图放 user 消息，C13）。
 *
 * 负责：默认两张斜视图、迭代画幅（1024×768）、图片预算判断、把 `RenderedView` 编成 data URL 与图片块、
 * 按 (存档 hash, views, 画幅, focus) 复用 PNG；生成 tool 消息文本。
 * 不负责：Chrome 生命周期与渲染本身（注入的 render）、把图片块拼进事实行（runner）、同一轮多次调用的取舍（runner）。
 * 本文件是纯函数文件：只 import 纯入口（guards/image、tools/schemas），render 只 import type。
 */

import type { RenderRequest, RenderResult, RenderVersion, RenderedView, ViewFocus, ViewName } from '@pg/render/render';

import { constructionLight } from './lighting.ts';
import { IMAGE_BYTES_HARD, viewAllowed } from '@pg/agent/guards/image';
import { VIEW_NAMES, ViewBuildingArgs } from '@pg/agent/tools/schemas';

/** 迭代默认视角（AGENT-SPEC §4、RENDER-SPEC §11）；交付视角由 runner 用 `DEFAULT_REQUESTS.deliver`。 */
export const DEFAULT_VIEWS: readonly ViewName[] = ['iso-se', 'iso-nw'];
/** 迭代画幅（RENDER-SPEC §5.2 的 `DEFAULT_REQUESTS.iterate`）。纯函数文件不 import render，故写死并在此注明来源。 */
const ITERATE = { width: 1024, height: 768 } as const;

/** 每张图前的视角说明（RENDER-SPEC §5.2 与 §11 的示例写法）。 */
const VIEW_LABELS: Readonly<Record<ViewName, string>> = {
  south: '南立面',
  east: '东立面',
  north: '北立面',
  west: '西立面',
  top: '俯视，北在上',
  'iso-se': '东南斜上 30°',
  'iso-nw': '西北斜上 30°',
  'iso-sw': '西南斜上 30°',
  'iso-ne': '东北斜上 30°',
  interior: '室内站立高度，横看主空间',
  cutaway: '剖视，移除屋面上部与近侧外墙',
};

/** user 消息内容块：与 `@pg/llm/schema` 的 TextPart / ImagePart 同形，但不 import llm。 */
export type ViewContentPart =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image_url'; readonly image_url: { readonly url: string } };

/** 一张渲染好的图；`png` 给 runner 存 blob，`dataUrl` 进请求体。 */
export interface ViewImage {
  readonly view: ViewName;
  readonly focus?: ViewFocus;
  readonly png: Uint8Array;
  readonly sha256: string;
  readonly pixelsPerCell: number;
  readonly frameFill: number;
  readonly description: string;
  readonly lighting?: 'day' | 'night';
  /** data URL 中 base64 部分的字符数（不含前缀），用于当前保留图片预算。 */
  readonly imageBytes: number;
  readonly dataUrl: string;
}

/** 按 key 复用 PNG 的显式缓存（DESIGN §5）；runner 传入，view 自己不持有状态。 */
export interface ViewCache {
  get(key: string): readonly ViewImage[] | undefined;
  set(key: string, images: readonly ViewImage[]): void;
}

export interface ViewInput {
  /** 最近一次执行成功的存档字节。 */
  readonly archive: Uint8Array;
  /** 存档对应的当前稿版本。 */
  readonly archiveVersion: number;
  /** 存档 hash，用作记忆键（DESIGN §5）。 */
  readonly archiveHash: string;
  /** 当前稿版本；与 archiveVersion 不同时说明图是旧版。 */
  readonly draftVersion: number | null;
  readonly illumination?: boolean;
  readonly views?: readonly ViewName[];
  readonly walk?: RenderRequest['walk'];
  /** 指定时只看半开盒 [min,max) 中的方块，不算全景。 */
  readonly focus?: ViewFocus;
  /** 当前请求上下文保留的图片 base64 字节（不含前缀），用于软上限判断（AGENT-SPEC §6.2）。 */
  readonly imageBytes: number;
}

export interface ViewDeps {
  readonly render: (
    archive: Uint8Array,
    request: RenderRequest,
    options?: { readonly signal?: AbortSignal },
  ) => Promise<RenderResult>;
  readonly clock: () => number;
  readonly cache?: ViewCache;
  /** 外部取消/墙钟合并信号；render 不支持 signal 时仍会在前后检查并在中止后拒绝结果。 */
  readonly signal?: AbortSignal;
}

export type ViewStatus =
  | 'ok'
  | 'image-budget'
  | 'timeout'
  | 'crashed'
  | 'unsupported'
  | 'too-large'
  | 'empty'
  | 'invalid-archive'
  | 'page-error'
  | 'closed';

export interface ViewOk {
  readonly kind: 'ok';
  readonly status: 'ok';
  readonly text: string;
  readonly images: readonly ViewImage[];
  /** 要追加到本轮 user 消息的块；runner 在事实行文本之后拼接。 */
  readonly content: readonly ViewContentPart[];
  /** 这次真的渲染时才有；命中缓存时为 undefined（不重复写 `versions.render`）。 */
  readonly version: RenderVersion | undefined;
  readonly wallMs: number;
  readonly rendered: boolean;
}

export interface ViewFailure {
  readonly kind: 'failed';
  readonly status: Exclude<ViewStatus, 'ok'>;
  readonly text: string;
  readonly wallMs: number;
  /** invalid-archive / page-error / closed 说明宿主有缺陷，runner 应以 `internal-error` 停止（§4.3）。 */
  readonly internal: boolean;
}

export type ViewResult = ViewOk | ViewFailure;

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** 纯 TS 的 base64 编码；纯函数文件不能用 Buffer（STANDARDS §7）。 */
function base64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i] ?? 0;
    const b1 = bytes[i + 1];
    const b2 = bytes[i + 2];
    out += BASE64.charAt(b0 >> 2);
    out += BASE64.charAt(((b0 & 0x03) << 4) | ((b1 ?? 0) >> 4));
    out += b1 === undefined ? '=' : BASE64.charAt(((b1 & 0x0f) << 2) | ((b2 ?? 0) >> 6));
    out += b2 === undefined ? '=' : BASE64.charAt(b2 & 0x3f);
  }
  return out;
}

function focusKey(focus?: ViewFocus): string {
  return focus === undefined ? '' : `|focus=${focus.min.join(',')}:${focus.max.join(',')}`;
}

function focusLabel(focus: ViewFocus): string {
  return `局部裁剪（非全景），[${focus.min.join(',')}] ≤ [x,y,z] < [${focus.max.join(',')}]`;
}

function descriptionOf({ view, pixelsPerCell, camera, focus, interiorSource, lighting }: RenderedView): string {
  const projection =
    camera.fov === undefined
      ? `正交，1 格 ≈ ${String(Math.round(pixelsPerCell))} 像素`
      : `透视，垂直视场角 ${String(camera.fov)}°`;
  const label =
    interiorSource === 'unavailable'
      ? '未能可靠定位室内，仅供参考，请用 focus 核对局部'
      : interiorSource === 'geometry'
        ? '按实际围护推测的室内机位，未验证通行'
        : interiorSource === 'route'
          ? '沿本版已核对的路径向前看，近似玩家视高，不验证游戏内通行'
          : VIEW_LABELS[view];
  // 保留视角名前缀以便 retainViewImages 正常淘汰旧图。
  return `${view}（${lighting === 'night' ? '夜景，' : lighting === 'day' ? '日景，' : ''}${label}，${projection}）${focus === undefined ? '' : focusLabel(focus)}`;
}

function toViewImage(view: RenderedView): ViewImage {
  const b64 = base64(view.png);
  return {
    view: view.view,
    ...(view.lighting === 'day' || view.lighting === 'night' ? { lighting: view.lighting } : {}),
    ...(view.focus === undefined ? {} : { focus: view.focus }),
    png: view.png,
    sha256: view.sha256,
    pixelsPerCell: view.pixelsPerCell,
    frameFill: view.frameFill,
    description: descriptionOf(view),
    imageBytes: b64.length,
    dataUrl: `data:image/png;base64,${b64}`,
  };
}

function okResult(
  input: ViewInput,
  images: readonly ViewImage[],
  version: RenderVersion | undefined,
  rendered: boolean,
  started: number,
  deps: ViewDeps,
): ViewOk {
  const stale =
    input.draftVersion !== null && input.draftVersion !== input.archiveVersion
      ? `图是第 v${String(input.archiveVersion)} 版（当前稿第 v${String(input.draftVersion)} 版尚未检查）。`
      : '';
  const content: ViewContentPart[] = [];
  for (const image of images) {
    content.push({ type: 'text', text: image.description });
    content.push({ type: 'image_url', image_url: { url: image.dataUrl } });
  }
  return {
    kind: 'ok',
    status: 'ok',
    text: `已渲染第 v${String(input.archiveVersion)} 版 ${String(images.length)} 张，图附在本轮末尾。${input.focus === undefined ? '' : focusLabel(input.focus) + '。'}${stale}`,
    images,
    content,
    version,
    wallMs: deps.clock() - started,
    rendered,
  };
}

function failureFromRender(
  result: Exclude<RenderResult, { kind: 'ok' }>,
  started: number,
  deps: ViewDeps,
  focus?: ViewFocus,
): ViewFailure {
  const wallMs = deps.clock() - started;
  switch (result.kind) {
    case 'invalid-archive':
      return {
        kind: 'failed',
        status: 'invalid-archive',
        text: `存档读不回：${result.message}`,
        wallMs,
        internal: true,
      };
    case 'empty':
      return {
        kind: 'failed',
        status: 'empty',
        text:
          focus === undefined
            ? '存档里没有地面以上的方块：没有渲染。'
            : `${focusLabel(focus)} 内没有可见方块，请调整 focus。`,
        wallMs,
        internal: false,
      };
    case 'too-large':
      return {
        kind: 'failed',
        status: 'too-large',
        text: `${focus === undefined ? '建筑' : '局部范围'}太大（${result.what} ${String(result.value)} 超过 ${String(result.limit)}），请缩小 focus 范围查看局部。`,
        wallMs,
        internal: false,
      };
    case 'unsupported':
      return {
        kind: 'failed',
        status: 'unsupported',
        text: `本机无法启动 Chrome：${result.reason}`,
        wallMs,
        internal: false,
      };
    case 'timeout':
      return { kind: 'failed', status: 'timeout', text: '渲染超时。', wallMs, internal: false };
    case 'crashed':
      return { kind: 'failed', status: 'crashed', text: '渲染进程异常退出。', wallMs, internal: false };
    case 'page-error':
      return { kind: 'failed', status: 'page-error', text: `页面出错：${result.detail}`, wallMs, internal: true };
    case 'closed':
      return { kind: 'failed', status: 'closed', text: '渲染器已关闭。', wallMs, internal: true };
  }
}

/** 取消错误：纯函数文件不 import 非纯入口，这里本地生成 name=AbortError 的 Error。 */
function viewAbortError(): Error {
  const error = new Error('渲染已中止');
  error.name = 'AbortError';
  return error;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw viewAbortError();
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return promise;
  if (signal.aborted) {
    promise.catch(() => undefined);
    return Promise.reject(viewAbortError());
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => {
      signal.removeEventListener('abort', onAbort);
    };
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(viewAbortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

/**
 * 渲染最近一次执行成功的存档。当前保留图片超过软上限时直接拒绝，不调用 render（AGENT-SPEC §6.2）。
 * `views` / `focus` 非法属宿主 / 参数解析缺陷，抛 RangeError。
 * signal 中止时以 AbortError 拒绝；即使底层 render 忽略 signal，也不把迟到结果写进缓存或返回成功。
 */
export async function viewBuilding(input: ViewInput, deps: ViewDeps): Promise<ViewResult> {
  const started = deps.clock();
  throwIfAborted(deps.signal);
  const args = ViewBuildingArgs.safeParse({ views: input.views, focus: input.focus });
  if (!args.success) throw new RangeError(args.error.message);
  const { views = DEFAULT_VIEWS, focus } = args.data;
  const imageBudget = (text: string): ViewFailure => ({
    kind: 'failed',
    status: 'image-budget',
    text,
    wallMs: deps.clock() - started,
    internal: false,
  });
  if (!Number.isSafeInteger(input.imageBytes) || input.imageBytes < 0 || !viewAllowed(input.imageBytes))
    return imageBudget('当前保留图片已超过上限，view_building 不再可用。');
  const remaining = IMAGE_BYTES_HARD - input.imageBytes;
  const overBudget = '加入这些图片将超过图片硬上限，请减少一次查看的视角数。';

  const region = focusKey(focus);
  const walk =
    !focus && views.includes('interior') && input.archiveVersion === input.draftVersion ? input.walk : undefined;
  const conditions = input.illumination ? views.map(constructionLight) : undefined;
  const key = `${conditions ? 'light1:' + conditions.join(',') + '|' : ''}${input.archiveHash}|${views.join(',')}|${String(ITERATE.width)}x${String(ITERATE.height)}${region}${walk ? '|walk=' + JSON.stringify(walk) : ''}`;
  const cached = deps.cache?.get(key);
  if (
    cached?.length === views.length &&
    cached.every((im, i) => im.view === views[i] && im.lighting === conditions?.[i] && focusKey(im.focus) === region)
  ) {
    throwIfAborted(deps.signal);
    if (cached.reduce((sum, im) => sum + im.imageBytes, 0) > remaining) return imageBudget(overBudget);
    return okResult(input, cached, undefined, false, started, deps);
  }

  const request: RenderRequest = {
    views: [...views],
    ...(conditions ? { conditions } : {}),
    width: ITERATE.width,
    height: ITERATE.height,
    ...(walk ? { walk } : {}),
    ...(focus === undefined ? {} : { focus }),
  };
  const renderPromise =
    deps.signal === undefined
      ? deps.render(input.archive, request)
      : deps.render(input.archive, request, { signal: deps.signal });
  const result = await raceWithAbort(renderPromise, deps.signal);
  throwIfAborted(deps.signal);
  if (result.kind !== 'ok') return failureFromRender(result, started, deps, focus);
  if (
    conditions &&
    (result.images.length !== views.length ||
      result.images.some((im, i) => im.lighting !== conditions[i] || im.view !== views[i]))
  )
    return failureFromRender(
      { kind: 'page-error', detail: '昼夜机位或光照回执不符。', wallMs: result.wallMs },
      started,
      deps,
      focus,
    );
  if (result.images.some((im) => focusKey(im.focus) !== region))
    return failureFromRender(
      { kind: 'page-error', detail: '返回图像与请求的 focus 范围不符。', wallMs: result.wallMs },
      started,
      deps,
      focus,
    );
  // 在编码前用含末尾补位的精确字节数判断，超限时不组装 data URL 或写入缓存。
  if (result.images.reduce((sum, im) => sum + 4 * Math.ceil(im.png.byteLength / 3), 0) > remaining)
    return imageBudget(overBudget);

  const images = result.images.map(toViewImage);
  deps.cache?.set(key, images);
  return okResult(input, images, result.version, true, started, deps);
}

/** 供 runner / 测试断言工具名与参数一致：view_building 的合法视角集合。 */
export { VIEW_NAMES };

/**
 * 模型无头渲染页外壳（`@pg/web/model-render` 内部使用）。
 *
 * 负责：产出一整页 HTML（内联 CSS、three 的 importmap、指向 `/page/mesh-viewer.ts` 的模块脚本），
 * 提供 three 画布容器与整体 / 俯视 / 侧视按钮等无头截图所需的最小 DOM 骨架。
 * 不负责：任何几何、模型或 three 代码（都在 `page/*.ts`，由服务端擦除类型后单独提供）；
 * 本文件不含内联模型代码，页面由渲染器在临时回环端口启动并在截图后立即关闭。
 *
 * 这不是面向用户的常驻网页查看器：没有 CLI 入口、没有 npm script，也不服务蓝图查看器。
 */

/** 页面外壳选项：服务端把返回值直接写进 HTML 响应。 */
export interface ModelRenderShellOptions {
  /** 页面标题；缺省为“函数草模渲染页”。 */
  readonly title?: string;
}

const DEFAULT_TITLE = '函数草模渲染页';

/**
 * 生成无头渲染页 HTML。`title` 会做最小转义（只允许作为文本节点，拒绝标签与引号）。
 * 输出是纯函数：同参数同结果，不含时间或随机值。
 */
export function modelRenderHtml(options: ModelRenderShellOptions = {}): string {
  const title = options.title === undefined ? DEFAULT_TITLE : escapeText(options.title);
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
:root { color-scheme: light; --line: #d5dbe3; --ink: #1f2933; --muted: #5c6b7a; --panel: #f7f9fc; --accent: #2f6fed; }
* { box-sizing: border-box; }
html, body { height: 100%; margin: 0; }
body { font: 13px/1.5 "Segoe UI", "Microsoft YaHei", system-ui, sans-serif; color: var(--ink); background: #eef1f5; }
#app { display: grid; grid-template-columns: 264px minmax(0, 1fr) 336px; grid-template-rows: 48px 1fr; height: 100vh; }
#app > header { grid-column: 1 / -1; display: flex; align-items: center; gap: 10px; padding: 0 16px; background: #fff; border-bottom: 1px solid var(--line); }
#app > header h1 { font-size: 15px; margin: 0; font-weight: 600; }
.badge { font-size: 12px; color: #8a5a00; background: #fff3d6; border: 1px solid #f0d48a; border-radius: 10px; padding: 1px 8px; }
.badge.drill { color: #1d5c8a; background: #e8f2fb; border-color: #b8d8ef; }
#controls { overflow: auto; padding: 12px; background: var(--panel); border-right: 1px solid var(--line); }
#mesh-viewport { position: relative; min-width: 0; min-height: 0; background: #dfe5ec; }
#mesh-viewport canvas { display: block; width: 100%; height: 100%; }
#inspector { overflow: auto; padding: 12px; background: #fff; border-left: 1px solid var(--line); }
fieldset { border: 1px solid var(--line); border-radius: 6px; margin: 0 0 12px; padding: 8px 10px 10px; background: #fff; }
legend { font-weight: 600; color: var(--muted); padding: 0 4px; }
.row { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin: 7px 0; }
.row > label { color: var(--muted); }
select, input[type="range"] { max-width: 130px; }
select { padding: 2px 4px; border: 1px solid var(--line); border-radius: 4px; background: #fff; color: inherit; }
button { border: 1px solid var(--line); background: #fff; border-radius: 4px; padding: 4px 10px; cursor: pointer; color: inherit; }
button:hover { border-color: var(--accent); color: var(--accent); }
.buttons { display: flex; gap: 8px; margin-top: 4px; }
.hint { color: var(--muted); font-size: 12px; margin: 6px 0 0; }
section h2 { font-size: 13px; margin: 14px 0 6px; }
#mesh-selection-details { font-size: 12px; }
dl.kv { display: grid; grid-template-columns: 64px 1fr; gap: 2px 8px; margin: 0; }
dl.kv dt { color: var(--muted); }
dl.kv dd { margin: 0; word-break: break-word; }
details.source { margin-top: 8px; }
details.source summary { cursor: pointer; color: var(--accent); }
details.source pre { max-height: 260px; overflow: auto; background: var(--panel); border: 1px solid var(--line); border-radius: 4px; padding: 6px; font-size: 11px; white-space: pre-wrap; }
#mesh-status:empty { display: none; }
#mesh-status { padding: 6px 12px; font-size: 12px; border-radius: 4px; margin: 8px 0 0; }
#mesh-status.error { background: #fdecea; color: #b3261e; border: 1px solid #f5c2be; }
</style>
<script type="importmap">
{"imports":{"three":"/vendor/three.module.js","three/addons/":"/vendor/addons/"}}
</script>
</head>
<body>
<div id="app">
  <header>
    <h1>${title}</h1>
    <span class="badge">函数草模</span>
    <span class="badge drill">无头截图渲染 · 非交互网站</span>
  </header>

  <aside id="controls">
    <fieldset>
      <legend>查看</legend>
      <div class="buttons">
        <button type="button" id="mesh-view-overall">整体视角</button>
        <button type="button" id="mesh-view-top">俯视</button>
        <button type="button" id="mesh-view-side">侧视</button>
      </div>
      <p class="hint">左键旋转、滚轮缩放、右键或中键平移。默认显示全部部件。</p>
    </fieldset>

    <fieldset>
      <legend>剖切</legend>
      <div class="row">
        <label for="mesh-clip-axis">剖切轴</label>
        <select id="mesh-clip-axis">
          <option value="none">不剖切</option>
          <option value="x">x（东西）</option>
          <option value="y">y（标高）</option>
          <option value="z">z（南北）</option>
        </select>
      </div>
      <div class="row">
        <label for="mesh-clip-value">剖切位置</label>
        <input type="range" id="mesh-clip-value" min="0" max="1" step="1" value="0" disabled>
      </div>
      <p class="hint">剖切只改变查看方式，不改动模型内容；范围按实际顶点浮点取值。</p>
    </fieldset>

    <fieldset>
      <legend>说明</legend>
      <p class="hint">模型由隔离进程按函数生成，浏览器只接收校验后的顶点与索引，不接收可执行脚本。</p>
      <p class="hint">选中部件可查看用途、操作、尺寸与 source 参数；source 只作 JSON 文本展示。</p>
    </fieldset>
  </aside>

  <main id="mesh-viewport"></main>

  <aside id="inspector">
    <section>
      <h2>选中部件</h2>
      <div id="mesh-selection-details"><p class="hint">在三维视图中点击部件，查看名称、用途、尺寸与 source 参数。</p></div>
    </section>
    <section>
      <h2>状态</h2>
      <div id="mesh-status"></div>
    </section>
  </aside>
</div>
<script type="module" src="/page/mesh-viewer.ts"></script>
</body>
</html>
`;
}

/** 文本节点最小转义：标题里出现 `<` `>` `&` `"` `'` 时替换为实体，避免结构注入。 */
function escapeText(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

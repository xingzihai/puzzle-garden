/** 施工核对单页。所有视图内嵌，切换、展开与打印只用 HTML / CSS。 */
import type { GateOutcome } from '@pg/agent/gates';
import type { FloatingGroup } from '@pg/analysis/floating';
import type { DiffItem } from '@pg/analysis/object-diff';
import type { RenderedView } from '@pg/render/render';

import type { ConformanceDiffReport } from './conformance-diff.ts';
import type { ConformanceEvidence } from './conformance-shadow.ts';
import { routeWarning, type RouteAudit } from './route-check.ts';

export interface Inspection extends RouteAudit {
  readonly title: string;
  readonly source: 'seed' | 'archive' | 'code';
  readonly materialWarnings: readonly string[];
  readonly confirmed: boolean;
  readonly report: ConformanceDiffReport;
  readonly evidence: ConformanceEvidence;
  readonly furnitureItems: readonly DiffItem[];
  readonly gates: GateOutcome;
  readonly budget: number;
  readonly conflicts: readonly string[];
  readonly floating: number;
  readonly floatingGroups: readonly Pick<FloatingGroup, 'cells' | 'bounds'>[];
  readonly reached: number;
  readonly targetCount: number;
  readonly quality: readonly string[];
}

export type InspectionView = Pick<RenderedView, 'view' | 'png'> & { readonly assets?: 'official' | 'fallback' };

const escape = (text: string): string =>
  text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
const viewNotes: Readonly<Record<InspectionView['view'], readonly [string, string]>> = {
  'iso-sw': ['西南轴测', '从西南看南侧与西侧交接处。'],
  'iso-ne': ['东北轴测', '从东北看东侧与北侧交接处。'],
  'iso-se': ['东南轴测', '从东南看整体轮廓、屋面和场地的衔接。'],
  'iso-nw': ['西北轴测', '从另一侧检查背面收口、挑檐和墙角。'],
  south: ['南立面', '检查南侧的开窗、窗台和檐下净空。'],
  east: ['东立面', '检查东侧的层高、洞口和屋面边缘。'],
  north: ['北立面', '检查北侧的门窗位置与地面高差。'],
  west: ['西立面', '检查西侧的高窗和外挑构件有无遮挡。'],
  top: ['俯视', '从上方检查屋面轮廓、出檐和场地边界。'],
  cutaway: ['剖切轴测', '隐藏上部构件，检查内部布局和通道。切面只影响此图。'],
  interior: ['室内平视', '从室内查看家具、照明和头顶净空。'],
};
const kinds = { wall: '外墙', slab: '楼板', roof: '屋面', opening: '门窗', furniture: '家具', unknown: '其他构件' };
const states = {
  pass: '通过',
  fail: '不符',
  missing: '缺失',
  extra: '额外',
  unverified: '待核实',
  met: '已证实',
  'not-met': '未满足',
  waived: '已豁免',
};

function label(state: keyof typeof states): string {
  return `<strong class="${state}">${states[state]}</strong>`;
}

function diffs(items: readonly DiffItem[]): string {
  return items
    .map((item) => {
      const delta = Object.entries(item.delta)
        .map(
          ([field, change]) =>
            `<li>${escape(field)} 预期 <code>${escape(JSON.stringify(change.expected ?? null))}</code> 实测 <code>${escape(JSON.stringify(change.actual ?? null))}</code></li>`,
        )
        .join('');
      const summary = `${label(item.status)} <b>${kinds[item.kind]}</b> <code>${escape(item.expectedId ?? item.actualId ?? item.id)}</code>`;
      return `<details><summary>${summary}</summary><div class="detail">${item.reason ? escape(item.reason) : ''}${delta ? `<ul>${delta}</ul>` : ''}
      <pre>${escape(JSON.stringify({ 方案: item.expected, 实测: item.actual }, null, 2))}</pre></div></details>`;
    })
    .join('');
}

function gallery(views: readonly InspectionView[]): string {
  if (!views.length) return '';
  return `<fieldset><legend>切换建筑视角</legend>${views
    .map(({ view, png }, i) => {
      const [title, note] = viewNotes[view];
      const id = `v${String(i)}`;
      return `<input name="view" type="radio" id="${id}" aria-describedby="${id}-note"${i === 0 ? ' checked' : ''}><label for="${id}">${title}</label>
      <figure><img src="data:image/png;base64,${Buffer.from(png).toString('base64')}" alt="${title}">
      <figcaption><b>${title}</b><span id="${id}-note">${note}</span><small>${String(i + 1)} / ${String(views.length)}</small></figcaption></figure>`;
    })
    .join('')}</fieldset>`;
}

function routePanel({ routes, plan }: RouteAudit): string {
  if (!plan && routes.length === 0) return '';
  const legend = [
    ['#29473f', '不可站立'],
    ['#c1c9b5', '有铺面'],
    ['#16717d', '路线点'],
    ['#ba431e', '受阻点'],
  ] as const;
  let drawing = '';
  if (plan) {
    const width = plan.rows[0]?.length ?? 0;
    const height = plan.rows.length;
    const paths = new Map<string, string[]>();
    const add = (color: string, path: string): void => {
      const list = paths.get(color) ?? [];
      list.push(path);
      paths.set(color, list);
    };
    for (const [z, row] of plan.rows.entries()) {
      for (let x = 0; x < row.length; x++) {
        const c = row[x];
        if (c === '.') continue;
        const mark = c === 'o' || c === '!';
        const color = c === '!' ? legend[3][0] : c === 'o' ? legend[2][0] : c === '#' ? legend[0][0] : legend[1][0];
        const point = `M${String(x * 10 + 1)} ${String(z * 10 + 1)}`;
        add(color, point + (mark ? 'm4 0 4 4 -4 4 -4 -4z' : 'h8v8h-8z'));
      }
    }
    drawing = `<div class="map"><svg role="img" aria-label="站立面俯视，北向上" viewBox="0 0 ${String(width * 10)} ${String(height * 10)}" xmlns="http://www.w3.org/2000/svg">
      <defs><pattern id="floor-grid" width="10" height="10" patternUnits="userSpaceOnUse"><rect x="1" y="1" width="8" height="8" fill="#e5e6dc"/></pattern></defs>
      <rect width="100%" height="100%" fill="url(#floor-grid)"/>
      ${[...paths].map(([fill, d]) => `<path fill="${fill}" d="${d.join('')}"/>`).join('')}</svg>
      <small>↑ 北 · 站立面 y = ${String(plan.y)} · 左上角 x = ${String(plan.x)}，z = ${String(plan.z)} · 每格 1 m</small>
      <div class="legend">${legend.map(([color, name]) => `<span><i style="background:${color}"></i>${name}</span>`).join('')}</div></div>`;
  }
  const list = routes
    .map((r) => {
      const warning = routeWarning(r);
      return `<div class="path"><b>${escape(r.name)}</b><p>已测 ${String(r.checked)} 个站立点，其中 ${String(r.blocked)} 个无法站立。</p>${warning ? `<p class="problem">${escape(warning)}</p>` : ''}</div>`;
    })
    .join('');
  return `<section><h2>站立面与路线</h2><div class="${drawing ? 'routes' : ''}">${drawing}<div><p>按实际方块检查脚下支承和两格净空。${drawing ? '图中仅显示最低楼层同标高的点，y = 1 时空地按默认地表计算。' : ''}</p>
  ${list || '<p>方案未指定路线。</p>'}
  <small>同高的横向和纵向直线逐格检查。斜线、跨层和过长的区段仅核对给定点。通道全宽与无障碍通行仍需复核。</small></div></div></section>`;
}

const CSS = `
:root{color-scheme:light;--paper:#f6f5ef;--ink:#1f342f;--quiet:#50655c;--line:#d0d9d2;--rust:#a34024}
*{box-sizing:border-box}
body{margin:0;background:var(--paper);color:var(--ink);font:15px/1.7 system-ui,"Noto Sans CJK SC","Microsoft YaHei",sans-serif;overflow-wrap:anywhere}
main{max-width:1240px;margin:auto;padding:0 4vw 4rem}
header,footer,.row{display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px 20px}
header,footer{padding:20px 0;color:var(--quiet);font-size:13px;border-bottom:1px solid var(--line)}
header b{color:var(--ink);letter-spacing:.08em} header b:before{content:"";display:inline-block;width:11px;height:11px;background:#bb603d;margin-right:10px;transform:rotate(45deg)}
h1,h2,h3,p{margin:0}h1{font:600 clamp(32px,4vw,54px)/1.3 "Noto Serif CJK SC",serif;margin:.7em 0 .15em}
h2{font-size:21px;margin-bottom:14px}h3{font-size:16px;margin:1.3em 0 .4em}
p,small,code{color:var(--quiet)}small{font-size:13px} code,pre{font:12px/1.6 ui-monospace,monospace}pre{padding:12px;background:#efeee7;max-height:360px;overflow:auto;white-space:pre-wrap}
.hero:not(:has(fieldset)){display:block}.hero{display:grid;grid-template-columns:1.85fr 1fr;gap:clamp(20px,3vw,40px);margin:2em 0;align-items:start}
fieldset{border:0;padding:0;margin:0;display:flex;flex-wrap:wrap;gap:4px;min-inline-size:0;container-type:inline-size}
legend,input{position:absolute;width:1px;height:1px;clip-path:inset(50%);overflow:hidden}
label{cursor:pointer;font-size:14px;padding:9px 4px;border-radius:4px;flex:auto;text-align:center;background:#e8ede7}
input:focus-visible+label{outline:2px solid var(--rust);outline-offset:1px}label:hover{background:#d9e4db}
input:checked+label{background:#203d34;color:white}
figure{margin:0 0 8px;display:none;order:-1;width:100%}input:checked+label+figure{display:block}
img{display:block;width:100%;border-radius:6px;aspect-ratio:4/3;object-fit:contain;background:#fff}
figcaption{display:flex;align-items:baseline;gap:4px 12px;margin-top:10px;font-size:13px}
figcaption span{color:var(--quiet);flex:1}figcaption small{font-variant-numeric:tabular-nums}
@container (max-width:565px){label{flex:1 0 29%}figcaption{flex-wrap:wrap;justify-content:space-between}figcaption span{order:1;flex:1 0 100%}}
.metrics{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px}
.metrics b{display:block;font:500 clamp(22px,2.1vw,32px)/1.5 ui-monospace,monospace;letter-spacing:-1px}
section,aside{min-width:0}section,footer{padding:24px 0;border-top:1px solid var(--line)}
.row{border-bottom:1px solid var(--line);padding:12px 0}
strong{font-size:13px;font-weight:600;color:#82520a}
.fail,.missing,.not-met,.problem{color:var(--rust)}.met,.pass{color:#196446}
details{border-bottom:1px solid var(--line)}summary{padding:12px 0;cursor:pointer}
summary strong{display:inline-block;min-width:68px}summary code{margin-left:12px}
.detail{padding:0 16px 14px;color:var(--quiet);font-size:14px}
ul{margin:.6em 0;padding-left:1.3em}li+li{margin-top:.6em}
.fact{margin:.8em 0}
.routes{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.3fr);gap:28px}
.map svg{display:block;max-height:380px;max-width:100%;margin:0 auto 12px}
.legend{display:flex;gap:4px 16px;flex-wrap:wrap;font-size:13px}.legend i{display:inline-block;width:10px;height:10px;margin-right:5px}
.path{padding:15px 0;border-top:1px solid var(--line);margin-top:14px}.path p{font-size:14px}
@media(max-width:800px){.routes{grid-template-columns:minmax(0,1fr)}}
footer{border-bottom:0;align-items:flex-start}footer code{display:block;word-break:break-all}
@media(max-width:800px){main{padding:0 5vw 32px}.hero{grid-template-columns:1fr}.metrics{grid-template-columns:repeat(4,1fr)}}
@media(max-width:500px){.metrics{grid-template-columns:repeat(2,1fr)}summary code{display:block;margin-left:0}}
@media print{body{background:white;font-size:11pt}.hero{display:block}fieldset{display:grid;grid-template-columns:repeat(3,1fr)}fieldset figure,figcaption{display:block}label,figcaption span,figcaption small{display:none}details,.row,figure{break-inside:avoid}aside{margin-top:18px}}
`;

export function inspectionHtml(input: Inspection, views: readonly InspectionView[]): string {
  const { title, report, evidence, source, floating, reached, targetCount, gates, furnitureItems } = input;
  const mode = source === 'seed' ? '施工初稿' : source === 'code' ? '指定施工稿' : '已有存档';
  const appearance =
    views[0]?.assets === 'fallback'
      ? '图中使用简化模型和程序纹理，供检查造型与空间。'
      : views[0]?.assets === 'official'
        ? '已加载本地材质包。'
        : '';
  const passed = report.items.filter((i) => i.expectedId !== null && i.status === 'pass').length;
  const furnishings = furnitureItems.filter((item) => item.expectedId !== null);
  const furniturePass = furnishings.filter((item) => item.status === 'pass').length;
  const metric = (name: string, value: string) => `<div><small>${name}</small><b>${value}</b></div>`;
  const line = (name: string, ok: boolean, value: string) =>
    `<div class="row">${name}<strong class="${ok ? 'pass' : 'problem'}">${value}</strong></div>`;
  const priorities = [...gates.failed, ...input.materialWarnings];
  const evidenceIssues = [...evidence.clauseSummary.globalBlockers, ...evidence.clauseSummary.unattributedHardFails];
  const flagged = input.routes.filter((route) => route.blocked || route.uncertainSegments);
  if (flagged.length) priorities.push(`有 ${String(flagged.length)} 条方案路线需要复核，请查看下方站立点和标高。`);
  if (input.conflicts.length) priorities.push(`施工图冲突待核对：${input.conflicts.join('、')}。`);
  if (report.summary.blocking)
    priorities.push(`先核对 ${String(report.summary.blockingCount)} 项阻断差异，展开构件明细查看方案和实测值。`);
  if (report.summary.unverified > 0)
    priorities.push(`还有 ${String(report.summary.unverified)} 项构件待核实，请查看下方明细。`);
  if (floating > 0)
    priorities.push(
      `优先检查悬空组（最多列出五组，坐标含两端）：${input.floatingGroups.map((g) => `${String(g.cells)} 格 [${g.bounds.min.join(',')}]–[${g.bounds.max.join(',')}]`).join('、')}。`,
    );
  if (furniturePass < furnishings.length)
    priorities.push(
      `还有 ${String(furnishings.length - furniturePass)} 项家具未通过核对，请对照清单检查位置、尺寸和净空。`,
    );
  if (evidence.musts.some((m) => m.status === 'not-met'))
    priorities.push('展开未满足的必须项，根据证据修正后重新核对。');
  if (evidence.musts.some((m) => m.status === 'unverified'))
    priorities.push('逐条复核缺少证据的必须项，尤其注意室内使用和视线。');
  const musts = evidence.musts
    .map(
      (m) =>
        `<details><summary>${label(m.status)}${escape(m.text)}</summary><div class="detail"><code>${escape(m.mustId)}</code> ${escape(m.reason ?? '')}<ul>${m.evidence.map((e) => `<li>${escape(e.summary)}</li>`).join('')}</ul></div></details>`,
    )
    .join('');
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>${escape(title)} · 施工核对</title><style>${CSS}</style></head>
<body><main>
<header><b>拼图花园 / 施工核对</b><span>${escape(report.spec.schemeId)} · 第 ${String(report.spec.schemeRevision)} 版 · ${input.confirmed ? '方案已确认' : '未核实方案确认记录'}</span></header>
<h1>${escape(title)}</h1><p>${mode} / ${source === 'seed' ? '初稿只搭建可确定的构件，家具与场地仍需细化。' : '依据当前施工简报核对存档中的实际方块。'}${views.length ? appearance : '本次未生成渲染图。'}</p>
<div class="hero">${gallery(views)}<aside>
<h2>实测摘要</h2>
<div class="metrics">${metric('实体方块', String(report.actual.summary.totalCells))}${metric('预算上限', String(input.budget))}${metric('悬空方块', String(floating))}${metric('可达楼板与屋面目标', targetCount ? `${String(reached)}/${String(targetCount)}` : '无目标')}</div>
${line('骨架门槛', gates.passed, gates.passed ? '已通过' : `${String(gates.failed.length)} 项未通过`)}
${line('结构与门窗', !report.summary.blocking && report.summary.fullyVerified, `${String(passed)} / ${String(report.expected.count)} 通过`)}
${line('必须项证据', evidence.summary.met === evidence.musts.length, `${String(evidence.summary.met)} / ${String(evidence.musts.length)} 已证实`)}
${priorities.length ? `<h3>下一步</h3><ul>${priorities.map((p) => `<li>${escape(p)}</li>`).join('')}</ul>` : ''}
</aside></div>
${routePanel(input)}
<section><h2>必须项</h2>${musts || '<p>本方案没有额外必须项。</p>'}</section>
<section><h2>结构与门窗</h2><p>展开查看差异。坐标区间包含下界，不含上界。</p>${diffs(report.items)}</section>
${furnitureItems.length ? `<section><h2>家具 ${String(furniturePass)} / ${String(furnishings.length)} 通过</h2>${diffs(furnitureItems)}</section>` : ''}
${evidenceIssues.length ? `<section><h2>专项核对未通过</h2><ul>${evidenceIssues.map((issue) => `<li>${escape(issue)}</li>`).join('')}</ul></section>` : ''}
<section><h2>形体与材质</h2>${input.quality.map((q) => `<p class="fact">${escape(q.replace(/^质量·/u, ''))}</p>`).join('')}</section>
<footer><p>本页记录自动核对结果。视觉品质、禁项和待核实内容仍需人工评审。</p>
<div>存档 SHA-256<code>${escape(report.archive.sha256)}</code>方案 SHA-256<code>${escape(report.spec.sha256)}</code></div></footer>
</main></body></html>
`;
}

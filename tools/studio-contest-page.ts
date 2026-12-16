/** 可离线打开的评选记录。所有外部文本都只进 HTML 文本节点，脚本不接收模型 JSON。 */
import { createHash } from 'node:crypto';

import type { Impression } from './studio-impression.ts';

interface Entry {
  id: string;
  parent: string | null;
  version: number | null;
  costCny: number;
  eligible: boolean;
  issues: readonly string[];
  hash: string | null;
  impression?: Impression;
}
interface Review {
  id: string;
  scores: readonly number[];
  strength: string;
  weakness: string;
  requirements: string;
  fix: string;
}
interface Round {
  focus?: boolean;
  winner: string;
  why: string;
  costCny: number;
  reviews: readonly Review[];
}
export interface ContestPageData {
  task: string;
  selected: string | null;
  reason: string;
  costCny: number;
  budgetCny: number;
  extraCny?: number;
  entries: readonly Entry[];
  rounds: readonly Round[];
}

const views = [
  ['iso-se', '东南全景'],
  ['iso-nw', '西北全景'],
  ['north', '北面'],
  ['east', '东面'],
  ['south', '南面'],
  ['west', '西面'],
  ['top', '俯视'],
  ['interior', '玩家视角'],
] as const;
const dimensions = ['轮廓', '比例', '材料', '接合', '使用'];
const mask = (s: string) =>
  /\bsk-[a-z0-9_-]{16,}|\bBearer\s+[\w.=-]{16,}|-----BEGIN [A-Z ]*PRIVATE KEY-----/iu.test(s) ? '已隐藏敏感标识' : s;
const esc = (s: string) =>
  mask(s)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
const cspHash = (s: string) => "'sha256-" + createHash('sha256').update(s).digest('base64') + "'";
const validCost = (n: number) => Number.isFinite(n) && n >= 0;
const fee = (n: number) => (validCost(n) ? '¥' + n.toFixed(4) : '未记录');
const nameOf = (entry: Entry) => (entry.parent === null ? '原稿 ' + entry.id : '精修稿 ' + entry.id);
const version = (entry: Entry) =>
  entry.version !== null && Number.isSafeInteger(entry.version) ? 'v' + String(entry.version) : '未提交';
const pathOf = (entry: Entry) => 'artifacts/' + entry.id + '/';
const usable = (entry: Entry) => entry.hash !== null && entry.eligible;
const tone = (entry: Entry, selected?: Entry) => (selected === entry ? '采用' : !usable(entry) ? '未入选' : '候选');

function links(e: Entry): string {
  if (e.hash === null) return '';
  const path = pathOf(e);
  return `<a href="${path}gallery/index.html">原稿与数据包 ↗</a><a href="${path}route.html">步行导览 ↗</a><a download href="${path}building.pgar">PGAR ↓</a>`;
}

function entryCard(e: Entry, selected?: Entry): string {
  const issues = e.issues.length ? '<ul>' + e.issues.map((x) => '<li>' + esc(x) + '</li>').join('') + '</ul>' : '';
  const header = `<div class="row"><h3>${nameOf(e)} <small>${version(e)}</small></h3><span class="tag ${usable(e) ? '' : 'warn'}">${tone(e, selected)}</span></div>`;
  const media =
    e.hash === null
      ? '<p class="missing">未提供可核验的存档与图片</p>'
      : `<a class="thumb" href="${pathOf(e)}iso-se.png"><img loading="lazy" alt="${nameOf(e)}东南全景" width="768" height="576" src="${pathOf(e)}iso-se.png"></a>`;
  const origin = e.parent === null ? '独立生成' : '从原稿 ' + e.parent + ' 精修';
  const proof = e.hash === null ? '' : `<details><summary>存档摘要</summary><code>${esc(e.hash)}</code></details>`;
  return `<article class="submission" id="entry-${e.id}">${header}${media}
    <p class="meta">${origin} · ${fee(e.costCny)}</p>${issues}
    ${!e.eligible && !issues && e.hash !== null ? '<p class="warn">未通过入选检查，未记录具体原因。</p>' : ''}
    ${proof}<div class="links">${links(e)}</div></article>`;
}

function impressions(entries: readonly Entry[]): string {
  if (!entries.some((e) => e.impression)) return '';
  const cards = entries.map((entry) => {
    const title = `<h3>${nameOf(entry)}</h3>`;
    const item = entry.impression;
    if (!item)
      return `<article>${title}<p class="notice">未记录八图第一印象。<a href="#entry-${entry.id}">查看提交记录</a></p></article>`;
    const confidence =
      Number.isInteger(item.confidence) && item.confidence >= 0 && item.confidence <= 4
        ? String(item.confidence) + ' / 4'
        : '未记录';
    const details = [
      ['外形联想', item.identity],
      ['入口判断', item.entrance],
      ['使用者与活动', item.inhabitant],
      ['玩家视角的故事线索', item.story],
      ['容易误读之处', item.weakness],
    ] as const;
    return `<article class="review">
      <div class="row">${title}<span class="meta">${fee(item.costCny)}</span></div>
      <p>辨认信心 ${confidence}</p>
      <dl>${details.map(([label, text]) => `<dt>${label}</dt><dd>${text.trim() ? esc(text) : '未记录'}</dd>`).join('')}</dl>
    </article>`;
  });
  return `<section id="impressions"><h2>八图第一印象</h2>
    <p class="notice">同一 DeepSeek 模型为每稿另开新会话，只看八张图，未提供原题。这里保留模型的误读和疑点，非独立玩家盲评。辨认信心仅表示模型有多大把握认出建筑，不计入评审得分。</p>
    <div class="cards">${cards.join('')}</div></section>`;
}

function pitch(r: Review, winner: string, head: string): string {
  const valid = r.scores.length === 5 && Array.from(r.scores).every((n) => Number.isInteger(n) && n >= 0 && n <= 4);
  const total = valid ? String(r.scores.reduce((a, b) => a + b, 0)) + '<small> / 20</small>' : '评分不完整';
  const scores = valid
    ? dimensions
        .map((title, i) => {
          const score = r.scores[i] ?? 0;
          return `<div class="axis"><span>${title}</span><span class="segments" aria-hidden="true">${[1, 2, 3, 4].map((k) => (k <= score ? '<i class="lit"></i>' : '<i></i>')).join('')}</span><b>${String(score)}</b></div>`;
        })
        .join('')
    : '';
  const specs = [
    ['题意与用途', r.requirements],
    ['最强之处', r.strength],
    ['薄弱之处', r.weakness],
    ['精修建议', r.fix],
  ] as const;
  return `<article class="review">
    <div class="row"><h3>${head}</h3>${winner === r.id ? '<span class="tag">本轮推荐</span>' : ''}</div>
    <div class="total">${total}</div><div class="chart">${scores}</div>
    <dl>${specs.map(([k, v]) => `<dt>${k}</dt><dd>${esc(v) || '未记录'}</dd>`).join('')}</dl>
  </article>`;
}

function ballot(round: Round, index: number, entries: readonly Entry[]): string {
  const label = (id: string) => {
    const item = entries.find((x) => x.id === id);
    return item ? nameOf(item) : esc(id);
  };
  const revision = round.reviews.some((r) => entries.some((e) => e.id === r.id && e.parent !== null));
  return `<section class="round"><div class="row"><h3>第 ${String(index + 1)} 轮 · ${revision ? '精修复评' : '匿名对照'}</h3><span class="meta">评审费用 ${fee(round.costCny)}</span></div>
  <p class="why"><b>推荐${label(round.winner)}</b>&emsp;${esc(round.why)}</p>
  <div class="cards">${round.reviews.map((r) => pitch(r, round.winner, label(r.id))).join('')}</div></section>`;
}

function frame(index: number, entry: Entry, options: readonly Entry[], selected?: Entry): string {
  const src = pathOf(entry) + 'iso-se.png';
  const option = options
    .map(
      (e) =>
        `<option value="${e.id}"${entry === e ? ' selected' : ''}>${nameOf(e)} · ${version(e)}${e === selected ? ' · 采用' : usable(e) ? '' : ' · 未入选'}</option>`,
    )
    .join('');
  return `<figure>
    <figcaption class="row"><select aria-label="方案 ${String(index + 1)}"${options.length === 1 ? ' disabled' : ''}>${option}</select><a href="#entry-${entry.id}">提交记录 ↓</a></figcaption>
    <a class="picture" aria-label="放大${nameOf(entry)}" href="${src}"><img alt="${nameOf(entry)}东南全景" width="768" height="576" src="${src}"><span>放大 ↗</span></a>
    <p class="error" role="alert" hidden>图片加载失败，请检查报告旁的 artifacts 目录。</p>
  </figure>`;
}

function comparison(entries: readonly Entry[], selected?: Entry): string {
  const images = entries.filter((x) => x.hash !== null);
  const revision = images.find((e) => e.parent !== null);
  const parent = images.find((e) => e.id === revision?.parent);
  const pair = revision && parent ? [parent, revision] : undefined;
  const primary = selected ?? images[0];
  if (!primary)
    return '<section id="compare"><h2>同视角对照</h2><p class="notice">没有可对照的图片。请在提交记录中查看各次尝试和未入选原因。</p></section>';
  const order =
    pair && (!selected || pair.includes(selected))
      ? pair
      : [primary, ...images.filter((e) => e !== primary)].slice(0, 2);
  const controls =
    pair && parent && revision
      ? `<button id="before" data-original="${parent.id}" data-revision="${revision.id}">精修前后</button>`
      : '';
  const choices = views
    .map(([id, label], i) => `<button data-view="${id}" aria-pressed="${String(i === 0)}">${label}</button>`)
    .join('');
  return `<section id="compare"><div class="row">
    <h2>${images.length > 1 ? '同视角对照' : '查看原稿'}</h2>
    <div class="tools">${controls}${images.length > 1 ? '<button id="swap">交换两侧</button>' : ''}</div></div>
    <div class="angles" role="group" aria-label="切换视角">${choices}</div>
    <div class="pair">${order.map((e, i) => frame(i, e, images, selected)).join('')}</div>
    <div class="row sub"><span>存档渲染图 · 各稿独立取景，比例可能不同</span><span>← → 切换视角 · 点图放大</span></div>
    <p class="sr" id="announce" aria-live="polite"></p>
  </section>
  <dialog id="zoom" aria-labelledby="caption">
    <div class="row"><b id="caption"></b><div class="tools"><button id="back" aria-label="上一视角">←</button><button id="next" aria-label="下一视角">→</button><button id="close">关闭</button></div></div>
    <img id="large" alt="">
    <div class="row"><a id="actual" target="_blank" rel="noopener">查看原图 ↗</a>${images.length > 1 ? '<button id="other">切换另一稿</button>' : ''}</div>
  </dialog>`;
}

function spend(data: ContestPageData, selected?: Entry): string {
  const rows = [
    ...data.entries.map((e) => ({ label: nameOf(e), value: e.costCny })),
    ...data.entries.flatMap((e) =>
      e.impression ? [{ label: nameOf(e) + ' · 八图第一印象', value: e.impression.costCny }] : [],
    ),
    ...data.rounds.map((r, i) => ({ label: '第 ' + String(i + 1) + ' 轮评审', value: r.costCny })),
  ];
  if (data.extraCny !== undefined && data.extraCny !== 0) {
    rows.push({ label: '中断请求费用或预留', value: data.extraCny });
  }
  const subtotal = rows.reduce((n, r) => n + r.value, 0);
  const unmatched =
    !validCost(data.costCny) || rows.some((r) => !validCost(r.value)) || Math.abs(data.costCny - subtotal) > 0.00005;
  const partial = unmatched || !selected || data.entries.some((e) => e.hash === null);
  const over = validCost(data.budgetCny) && validCost(data.costCny) && data.costCny > data.budgetCny + 0.00005;
  return `<details class="spend"><summary>已记录费用 <b>${fee(data.costCny)}</b> ／ 预算 ${fee(data.budgetCny)}</summary>
    <dl>${rows.map((r) => `<div class="row"><dt>${r.label}</dt><dd>${fee(r.value)}</dd></div>`).join('')}</dl>
    ${unmatched ? '<p class="warn">明细与合计未能对齐，请核对原始用量记录。</p>' : ''}</details>
    <p class="meta${partial || over ? ' warn' : ''}">${over ? '已记录费用超过预算。' : ''}${partial ? '费用可能不完整。' : ''}中断或未收到回执的请求可能未计入，实际费用以服务商账单为准。</p>`;
}

// ID 既是目录名又是选择器的一部分。只有约定内的单字母可以用来生成路径。
const ids = new Set(['A', 'B', 'C', 'R']);
export function contestPage(data: ContestPageData): string {
  const entries = data.entries;
  if (
    entries.some((e) => !ids.has(e.id) || (e.parent !== null && !ids.has(e.parent))) ||
    new Set(entries.map((e) => e.id)).size !== entries.length
  ) {
    throw new Error('评选记录包含非法或重复的方案编号');
  }
  const selected = entries.find((e) => e.id === data.selected && usable(e));
  const title = selected ? '采用' + nameOf(selected) : '未选出方案';
  const csp =
    "default-src 'none'; base-uri 'none'; form-action 'none'; img-src 'self' file:; style-src " +
    cspHash(css) +
    '; script-src ' +
    cspHash(script);
  const originals = entries.filter((e) => e.parent === null).length;
  const hasRevision = entries.some((e) => e.parent !== null);
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · 拼图花园</title>
<style>${css}</style>
</head>
<body>
<header><div class="wrap row"><strong class="brand">拼图花园 <span>方案评选</span></strong>
<nav aria-label="页内导航"><a href="#compare">对照</a><a href="#jury">评审</a><a href="#archive">提交记录</a></nav></div></header>
<main class="wrap">
<section class="lead"><div>
<div class="meta steps"><span>独立方案 ${String(originals)}</span><span>模型评审 ${String(data.rounds.length)} 轮</span><span>${hasRevision ? '已尝试精修' : '未精修'}</span></div>
<h1>${title}</h1>
<p>${esc(data.reason) || '未记录决策原因。'}</p>
${selected ? '<div class="links">' + links(selected) + '</div>' : ''}
</div>
<aside><details class="task"><summary>查看任务原文</summary><p>${esc(data.task)}</p></details>
${spend(data, selected)}</aside></section>
${comparison(entries, selected)}
${data.rounds.some((r) => r.focus) ? '<section><h2>局部变化</h2><p class="notice">同一位置剖开对照。部分动态方块可能只显示支架。</p><div class="pair closeup"><a href="focus/before.png">原稿<img alt="精修前局部" src="focus/before.png"></a><a href="focus/after.png">精修稿<img alt="精修后局部" src="focus/after.png"></a></div></section>' : ''}
${impressions(entries)}
<section id="jury">
<h2>评审依据</h2>
<p class="notice">对照评委知道原题，评语来自模型。每项 0–4 分，合计 20 分。模型推荐仅作参考，最终采用结果见页首。存档渲染无法替代真人试玩与游戏内验证。</p>
${data.rounds.map((round, i) => ballot(round, i, entries)).join('') || '<p>暂无有效评审记录。</p>'}
</section>
<section id="archive">
<h2>提交记录</h2>
<div class="cards">${entries.map((e) => entryCard(e, selected)).join('') || '<p>暂无提交记录。</p>'}</div>
</section>
</main>
<footer class="wrap">拼图花园&emsp;/&emsp;建筑 Agent · DeepSeek&emsp;/&emsp;离线评选报告</footer>
<script>${script}</script>
</body>
</html>`;
}

const script = String.raw`
(() => {
  const all = s => Array.from(document.querySelectorAll(s));
  const get = id => document.getElementById(id);
  const frames = all('#compare figure');
  if (!frames.length) return;
  const views = all('.angles button');
  const selectors = frames.map(f=>f.querySelector('select'));
  const choices = selectors.map(s=>s.value);
  const zoom = get('zoom');
  const large = get('large');
  let view = 0, side = 0;
  const label = () => views[view].textContent;
  const heading = i => selectors[i].selectedOptions[0].textContent.split(' · ')[0] + ' · ' + label();
  const path = i => 'artifacts/'+choices[i]+'/'+views[view].dataset.view+'.png';
  const enlarge = () => {
    get('caption').textContent = heading(side);
    get('actual').href = path(side);
    large.alt = heading(side);
    large.src = path(side);
  };
  const refresh = () => {
    views.forEach((b,i)=>b.setAttribute('aria-pressed',String(i===view)));
    frames.forEach((frame,i)=>{
      const picture = frame.querySelector('.picture');
      const img = frame.querySelector('img');
      selectors[i].value = choices[i];
      frame.querySelector('figcaption a').href = '#entry-'+choices[i];
      picture.setAttribute('aria-label','放大'+heading(i));
      picture.href = path(i);
      img.alt = heading(i);
      if (img.getAttribute('src') !== path(i)) {
        frame.querySelector('.error').hidden = true;
        img.src = path(i);
      }
    });
    get('announce').textContent = frames.map((_,i)=>heading(i)).join('，');
    if (zoom.open) enlarge();
  };
  frames.forEach((frame,i)=>{
    const img = frame.querySelector('img');
    const error = frame.querySelector('.error');
    img.addEventListener('error',()=>{error.hidden=false});
    img.addEventListener('load',()=>{error.hidden=true});
    if (img.complete && !img.naturalWidth) error.hidden=false;
    selectors[i].addEventListener('change',()=>{
      const id = selectors[i].value;
      const match = choices.indexOf(id);
      if (match>=0) choices[match]=choices[i];
      choices[i] = id;
      refresh();
    });
    frame.querySelector('.picture').addEventListener('click',e=>{
      if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey || !zoom.showModal) return;
      e.preventDefault();
      side = i;
      enlarge();
      zoom.showModal();
    });
  });
  const move = delta => {
    view = (view+delta+views.length)%views.length;
    refresh();
    if (views.includes(document.activeElement)) views[view].focus();
  };
  const click = (id,fn) => get(id)?.addEventListener('click',fn);
  views.forEach((button,i)=>button.addEventListener('click',()=>{view=i;refresh()}));
  click('before',e=>{
    choices[0]=e.currentTarget.dataset.original;
    choices[1]=e.currentTarget.dataset.revision;
    refresh();
  });
  click('swap',()=>{choices.reverse();refresh()});
  click('other',()=>{side=1-side;enlarge()});
  click('back',()=>move(-1));
  click('next',()=>move(1));
  click('close',()=>zoom.close());
  document.addEventListener('keydown',e=>{
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.target.closest('select')) return;
    if (e.key==='ArrowLeft' || e.key==='ArrowRight') {
      e.preventDefault();
      move(e.key==='ArrowLeft'?-1:1);
    }
  });
  refresh();
})();
`;

const css = String.raw`
.closeup img{display:block;width:100%;height:auto;margin-top:.6rem;border-radius:12px}
:root {
  --ink:#172d26; --pine:#16523e; --muted:#52665d; --line:#d5dcd3; --paper:#fffefa;
  --wash:#e4f0e7; --clay:#913b1b; --stage:#eeeae1; --radius:16px;
  font:16px/1.65 system-ui, "PingFang SC", "Microsoft YaHei", sans-serif;
  background:#f5f5ef; color:var(--ink);
}
*{box-sizing:border-box}
[hidden]{display:none!important}
body,h1,h2,h3,p,dl,dd,figure{margin:0}
body{overflow-wrap:anywhere}
h1,h2,h3{line-height:1.28;letter-spacing:.015em}
h1{font-size:clamp(1.85rem,4vw,2.75rem);margin:.25em 0}
h2{font-size:1.4rem}
h3{font-size:1.1rem}
p,dd,li{white-space:pre-wrap}
a,summary{color:var(--pine);font-weight:620;text-underline-offset:4px;text-decoration-thickness:1px}
a:hover,summary:hover{color:var(--clay)}
summary,button,select{cursor:pointer}
button,select{color:var(--ink);background:var(--paper);border:1px solid var(--line);font:inherit;font-size:.9rem;line-height:1.5;padding:8px 14px;border-radius:9px}
button:hover,select:hover{background:var(--wash);border-color:var(--pine)}
button[aria-pressed=true]{background:var(--pine);border-color:var(--pine);color:white;font-weight:bold}
select:disabled{cursor:default;opacity:1}
:focus-visible{outline:3px solid #bd670b;outline-offset:3px}
.wrap{width:min(94%,1280px);margin-inline:auto}
.row,.tools,.links,nav{display:flex;flex-wrap:wrap;align-items:center;gap:10px}
.row{justify-content:space-between}
.row>*,.lead>*,.cards>*,figure{min-width:0}
header{border-bottom:1px solid var(--line);background:var(--paper)}
header .wrap{padding-block:16px}
.brand{display:flex;align-items:center;gap:10px;font-size:1.07rem}
.brand::before{content:"";width:22px;height:22px;border-radius:2px 10px;
 background:conic-gradient(var(--pine) 0 25%,#d29141 0 50%,var(--pine) 0 75%,#94b29e 0)}
.brand span{font-size:.94rem;color:var(--muted);font-weight:500}
nav,.links{gap:10px 20px;font-size:.9rem}
nav a{text-decoration:none}
.meta,small,.sub,footer{color:var(--muted);font-size:.84rem;font-variant-numeric:tabular-nums;font-weight:470}
.steps{display:flex;gap:1em;flex-wrap:wrap}
.steps span+span{border-left:1px solid #b8c9b8;padding-left:1em}
section[id]{scroll-margin-top:20px;border-top:1px solid var(--line);padding-block:28px}
.lead{display:grid;grid-template-columns:1.6fr 1fr;gap:4%;padding-block:30px;align-items:center}
.lead p{max-width:72ch}
.lead .links{margin-top:16px}
.lead .links a:first-child{background:var(--pine);color:#fff;border-radius:9px;padding:8px 15px;text-decoration:none}
.lead .links a:first-child:hover{background:#0c372a}
aside{border-left:3px solid #b8c9b8;padding:0 0 0 24px}
summary{padding-block:5px;font-size:.92rem}
summary b{font-variant-numeric:tabular-nums}
aside p{margin-top:5px}
.task p,.spend dl{font-size:.92rem;padding:10px 12px;background:var(--paper);border-radius:8px;margin-bottom:10px}
.spend dt{font-weight:500}
.spend dd{font-variant-numeric:tabular-nums}
.spend p{font-size:.88rem}
.angles{display:grid;grid-template-columns:repeat(8,minmax(0,1fr));gap:6px;margin-block:14px}
.angles button{font-size:.92rem;padding-inline:2px}
.pair,.cards{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}
figure,article,dialog{border:1px solid var(--line);border-radius:var(--radius);background:var(--paper)}
figure{padding:10px}
figure:only-child{grid-column:1/-1;width:min(100%,850px);margin-inline:auto}
figcaption{padding:0 2px 10px}
figcaption a{font-size:.84rem}
figcaption select{max-width:100%;font-weight:670;background-color:var(--wash);border-color:transparent}
.picture,.thumb{display:block;position:relative;background:var(--stage);border-radius:9px;cursor:zoom-in}
.picture span{position:absolute;right:8px;bottom:8px;padding:5px 9px;color:white;background:#103728d9;font-size:.8rem;border-radius:7px}
.picture:hover span{background:#0d3126}
img{display:block;width:100%;height:auto;object-fit:contain;border-radius:inherit}
.error,.warn{color:var(--clay)}
.sub{margin-top:10px}
.sr{position:absolute;overflow:hidden;clip-path:inset(50%);width:1px;height:1px;white-space:nowrap}
dialog{padding:14px;color:inherit;width:min(1250px,97vw);max-width:none;max-height:97dvh}
dialog::backdrop{background:#091c16dc}
dialog img{height:calc(97dvh - 136px);margin-block:10px;background:var(--stage)}
dialog a{font-size:.93rem}
.notice{margin-block:12px;color:var(--muted);font-size:.94rem}
.round{margin-top:24px}
.round+.round{margin-top:34px}
.why{margin-block:12px;padding:14px 18px;border-radius:10px;background:var(--wash);color:#173f2e}
.cards{grid-template-columns:repeat(auto-fit,minmax(min(100%,285px),1fr));margin-top:16px}
article{padding:20px}
.tag{font-size:.82rem;color:var(--pine);padding:2px 10px;border-radius:20px;background:var(--wash);font-weight:670}
.tag.warn{color:var(--clay);background:#f9e5d6}
.total{font-size:1.9rem;color:var(--pine);font-weight:650;margin-top:12px}
.total small{font-size:1rem}
.chart{display:grid;gap:4px}
.axis,.segments{display:grid;align-items:center;gap:12px;grid-template-columns:auto 1fr auto;font-size:.91rem;color:var(--muted)}
.axis b{width:1ch;color:var(--pine);font-variant-numeric:tabular-nums}
.segments{grid-template-columns:repeat(4,1fr);gap:3px}
.segments i{height:7px;border-radius:2px;background:#e2e6de}
.segments .lit{background:#287458}
.review dl{margin-top:16px;border-top:1px solid var(--line);font-size:.95rem}
.review dt{font-weight:670;font-size:.86rem;color:var(--muted);margin-top:14px}
.submission{scroll-margin-top:20px;display:flex;flex-direction:column;gap:12px}
.submission:target{outline:2px solid var(--pine)}
.submission ul{padding-left:18px;margin:0;color:var(--clay)}
.submission .links{margin-top:auto}
.submission .links:empty{display:none}
.missing{background:var(--stage);border-radius:8px;padding:32px 12px;text-align:center;color:var(--muted)}
code{font-size:.84rem}
footer{border-top:1px solid var(--line);padding-block:22px}
@media(max-width:900px){
  .angles{grid-template-columns:repeat(4,minmax(0,1fr))}
  .lead{grid-template-columns:1fr;gap:14px;padding-block:17px}
  aside{padding-left:13px}
  .pair,.cards{gap:10px}
  .tools{gap:6px}
}
@media(max-width:690px){
  .pair{grid-template-columns:1fr}
  .brand span{display:none}
  .wrap{width:92%}
  section[id]{padding-block:20px}
  nav{gap:10px;font-size:.85rem}
  button,select{padding:10px}
  .angles button{font-size:.85rem}
  h2{font-size:1.19rem}
  .sub{gap:0}
  .sub span+span{display:none}
  article{padding:16px}
  dialog img{height:min(65dvh,90vw)}
}
@media(max-width:380px){
  .steps{gap:.65em}
  .steps span+span{padding-left:.65em}
  .links,figcaption a,figcaption select{font-size:.81rem}
  .links{gap:11px}
  .lead .links a:first-child{padding:8px}
}
@media print{
  .tools,.angles,nav,.sub,.picture span{display:none}
  .wrap{width:100%}
  article,figure{break-inside:avoid}
}
`;

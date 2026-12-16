/** 最终存档的步行导览。仅嵌入数值坐标和投影，不嵌入施工代码、部件名称或模型文本。 */
import { createHash } from 'node:crypto';

import { measureRoute } from '@pg/analysis/reach';
import type { BlockRegistry } from '@pg/blocks/registry';
import { XZ_MAX, XZ_MIN, Y_MAX } from '@pg/core/coord';
import type { Grid } from '@pg/core/grid';

type Point = readonly [number, number, number];

function valid(p: unknown): p is Point {
  if (!Array.isArray(p) || p.length !== 3) return false;
  const x: unknown = p[0];
  const y: unknown = p[1];
  const z: unknown = p[2];
  return (
    typeof x === 'number' &&
    typeof y === 'number' &&
    typeof z === 'number' &&
    [x, y, z].every(Number.isSafeInteger) &&
    x >= XZ_MIN &&
    x <= XZ_MAX &&
    z >= XZ_MIN &&
    z <= XZ_MAX &&
    y >= 1 &&
    y <= Y_MAX
  );
}

/** 仅保留沿途附近的方块投影。同一行连续的格合并为 [x,z,长度]，不分配整个包围盒。 */
function projection(grid: Grid, path: readonly Point[]) {
  const rows = new Map<number, Map<number, Set<number>>>();
  const heights = new Set<number>();
  let west = Infinity,
    east = -Infinity,
    north = Infinity,
    south = -Infinity;
  for (const [x, y, z] of path) {
    west = Math.min(west, x);
    east = Math.max(east, x);
    north = Math.min(north, z);
    south = Math.max(south, z);
    heights.add(y - 1);
    heights.add(y);
  }
  const add = (y: number, x: number, z: number): void => {
    let plane = rows.get(y);
    if (!plane) rows.set(y, (plane = new Map<number, Set<number>>()));
    let line = plane.get(z);
    if (!line) plane.set(z, (line = new Set<number>()));
    line.add(x);
  };
  for (const { x, y, z } of grid.cells()) {
    if (y < 0 || x < west - 12 || x > east + 12 || z < north - 12 || z > south + 12) continue;
    add(-1, x, z);
    if (heights.has(y)) add(y, x, z);
  }
  const planes: Record<number, number[]> = {};
  for (const [y, plane] of rows) {
    const runs: number[] = [];
    for (const [z, line] of [...plane].sort(([a], [b]) => a - b)) {
      let start = -Infinity,
        end = -Infinity;
      for (const x of [...line].sort((a, b) => a - b)) {
        if (x !== end + 1) {
          if (Number.isFinite(start)) runs.push(start, z, end - start + 1);
          start = x;
        }
        end = x;
      }
      runs.push(start, z, end - start + 1);
    }
    planes[y] = runs;
  }
  return { planes, west, east, north, south };
}

const css = `
*{box-sizing:border-box}
body{margin:0;background:#f5f3ec;color:#163f38;font:15px/1.6 system-ui,"PingFang SC","Microsoft YaHei",sans-serif;font-variant-numeric:tabular-nums}
main{max-width:1180px;margin:auto;padding:32px 32px 44px}
header,.line,.legend,nav,.controls{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
header,.line{justify-content:space-between}
header{padding-bottom:22px}
.trip{margin-bottom:18px;padding:12px 16px;border-radius:14px;background:#e2ede2;font-size:14px}
.trip b{display:block}
.trip nav{background:#fffef9}
.trip.warning{background:#ffe9d6;color:#833214}
.trip.warning span{display:inline-block}
h1,h2,p{margin:0}
h1{font-size:clamp(27px,3vw,36px);letter-spacing:.04em;line-height:1.2}
h2{font-size:17px}
.brand{font-size:11px;font-weight:800;letter-spacing:.18em;margin-bottom:8px}
.stats{display:flex;gap:26px;font-size:13px}
.stats b{font-size:24px;display:block;line-height:1.25}
.layout{display:grid;grid-template-columns:minmax(0,1fr) 320px;gap:20px;align-items:start}
.panel{background:#fffef9;border:1px solid #d8ded4;border-radius:18px;padding:18px}
button,input,select{font:inherit;color:inherit;cursor:pointer;accent-color:#096858}
button{background:transparent;border:1px solid #cdd7cf;border-radius:9px;padding:8px 13px;min-height:40px}
button:hover:not(:disabled){background:#e9f1e7}
button:focus-visible,input:focus-visible{outline:3px solid #ce5928;outline-offset:3px}
button:disabled{opacity:.4;cursor:default}
nav{gap:4px;background:#f0f1e9;padding:4px;border-radius:12px}
nav button{border:0;font-size:13px;min-height:34px;padding:5px 10px}
nav button[aria-pressed=true],nav button[aria-pressed=true]:hover{background:#154e43;color:white}
canvas{display:block;width:100%;cursor:crosshair}
#plan{height:clamp(300px,43vh,510px);border-radius:10px;margin:14px 0 10px;background:#f2f3eb}
.legend{gap:6px 14px;font-size:12px;color:#50635b}
.legend b:before{content:"";display:inline-block;width:10px;height:10px;border-radius:3px;background:#b9c8bd;margin-right:5px}
.legend b:nth-child(2):before{background:#137764}
.legend b:nth-child(3):before{background:#dc561f;border-radius:50%}
.legend span{margin-left:auto}
.profile{border-top:1px solid #e0e4db;margin-top:15px;padding-top:15px}
#profile{height:104px}
small,footer{color:#5c6c65;font-size:13px}
aside{display:grid;gap:14px}
.current{background:#103f37;color:#f8fbf3;border-radius:18px;padding:20px}
.current .line{color:#cbe2d3;font-size:13px}
#coords{font-size:24px;font-weight:650;letter-spacing:.015em;margin:4px 0}
#direction{color:#ffd098;font-weight:600}
#seek{display:block;width:100%;margin:16px 0;accent-color:#ffa263}
.controls{gap:8px}
.controls button{flex:1;border-color:#6b9282;font-size:14px}
.controls button:hover:not(:disabled){background:#25564b}
.stops h2{margin-bottom:10px}
.stop{display:flex;gap:11px;align-items:center;text-align:left;width:100%;padding:9px;border:1px solid transparent}
.stop strong{display:block;font-size:14px}
.stop i{font:600 13px system-ui;background:#e2eee6;border-radius:50%;width:28px;height:28px;display:grid;place-content:center}
.stop[aria-current=true]{border-color:#96b4a7;background:#edf5ee}
.stop[aria-current=true] i{background:#12594b;color:white}
footer{padding-top:18px;line-height:1.85}
footer b{color:#214c42}
@media(max-width:820px){
 main{padding:20px 12px}.layout{display:flex;flex-direction:column;gap:12px}
 .panel{padding:12px}article,aside{width:100%}aside{display:contents}
 .current,.stops{width:100%}.current{padding:14px;order:-1}
 #coords{font-size:20px}#seek{margin:10px 0}
 .stats{gap:20px}.stats b{font-size:19px}
 header{padding-bottom:14px}#plan{height:320px}
}
@media print{.controls,nav,input{display:none!important}body{background:white}main{padding:0}}
`;

// 所有绘图与跳转都使用同一条路径的步号。重叠的楼梯可切到脚位高度或用高度图定位。
const script = `
'use strict';
const {routes,planes,west,east,north,south}=data;
const by=id=>document.getElementById(id), plan=by('plan'),profile=by('profile'),seek=by('seek');
let step=0,mode=0,locate,route=0,path,stops,minY,maxY,last,buttons;
const ink='#125748', orange='#dc561f';
const clamp=(n,l,r)=>Math.min(r,Math.max(l,n));
function setup(el){
  const w=el.clientWidth,h=el.clientHeight,r=Math.min(3,devicePixelRatio||1);
  el.width=Math.round(w*r);el.height=Math.round(h*r);
  const c=el.getContext('2d');c.scale(r,r);c.lineJoin='round';c.lineCap='round';c.font='600 12px system-ui';
  return {c,w,h};
}
function dot(c,x,y,r,fill,outline){
  c.beginPath();c.arc(x,y,r,0,2*Math.PI);c.fillStyle=fill;c.fill();
  if(outline){c.strokeStyle=outline;c.lineWidth=2;c.stroke()}
}
function drawMap(){
  const {c,w,h}=setup(plan), [px,py,pz]=path[step];
  const scale=mode===2?Math.min(w,h)/15:Math.min((w-62)/(east-west+3),(h-62)/(south-north+3));
  const cx=mode===2?px:(west+east)/2,cz=mode===2?pz:(north+south)/2;
  const X=x=>w/2+(x-cx)*scale,Z=z=>h/2+(z-cz)*scale;
  function paint(level,color){
    c.fillStyle=color;
    const a=planes[level]||[];
    for(let i=0;i<a.length;i+=3)c.fillRect(X(a[i]-.5),Z(a[i+1]-.5),a[i+2]*scale,scale+.2);
  }
  if(mode===0)paint(-1,'#d4ded3');
  else{paint(py-1,'#d4ded3');paint(py,'#92aa9e')}
  const interval=Math.max(1,Math.ceil(11/scale));
  c.strokeStyle='#3c625117';c.lineWidth=1;c.beginPath();
  for(let x=X(-.5)%(interval*scale);x<w;x+=interval*scale){c.moveTo(x,0);c.lineTo(x,h)}
  for(let z=Z(-.5)%(interval*scale);z<h;z+=interval*scale){c.moveTo(0,z);c.lineTo(w,z)}
  c.stroke();
  function trail(active,color,size){
    c.strokeStyle=color;c.lineWidth=size;c.beginPath();
    for(let i=1;i<path.length;i++){
      const a=path[i-1],b=path[i];
      if(active && a[1]!==py && b[1]!==py)continue;
      c.moveTo(X(a[0]),Z(a[2]));c.lineTo(X(b[0]),Z(b[2]));
    }
    c.stroke();
  }
  trail(false,'#fffef9',7);trail(false,mode?'#9eaea7':'#137764',4);
  if(mode)trail(true,'#137764',5);
  stops.forEach((n,i)=>{
    const p=path[n],x=X(p[0]),z=Z(p[2]);
    if(mode && p[1]!==py)return;
    dot(c,x,z,11,ink,'#fffef9');c.fillStyle='white';c.textAlign='center';c.fillText(route?stops.length-i:i+1,x,z+4);
  });
  const x=X(px),z=Z(pz);
  if(stops.includes(step)){c.beginPath();c.arc(x,z,15,0,2*Math.PI);c.strokeStyle=orange;c.lineWidth=3;c.stroke()}
  else dot(c,x,z,7,orange,'#fffef9');
  if(step<last){
    const p=path[step+1];
    c.save();c.translate(x,z);c.rotate(Math.atan2(p[2]-pz,p[0]-px));c.fillStyle=orange;
    c.beginPath();c.moveTo(23,0);c.lineTo(16,-5);c.lineTo(16,5);c.closePath();c.fill();c.restore();
  }
  c.fillStyle=ink;c.textAlign='right';c.fillText('北 ↑',w-12,22);
  c.textAlign='left';c.fillText('网格 '+interval+' 格',12,h-12);
  locate=(u,v)=>{
    let near=step,dist=Infinity;
    path.forEach(([x,y,z],i)=>{
      if(mode && y!==py)return;
      const d=Math.hypot(X(x)-u,Z(z)-v);
      if(d<dist || (d===dist && Math.abs(i-step)<Math.abs(near-step))){near=i;dist=d}
    });
    jump(near);
  };
}
function elevation(){
  const {c,w,h}=setup(profile);
  const X=i=>40+(w-52)*i/last,Y=y=>maxY===minY?h/2:h-16-(h-34)*(y-minY)/(maxY-minY);
  c.fillStyle=ink;
  for(const y of new Set([minY,maxY]))c.fillText('Y '+y,0,Y(y)+4);
  c.beginPath();path.forEach((p,i)=>c.lineTo(X(i),Y(p[1])));
  c.strokeStyle=ink;c.lineWidth=2.5;c.stroke();
  c.lineTo(X(last),h-5);c.lineTo(X(0),h-5);c.closePath();c.fillStyle='#dbe9de';c.fill();
  for(const n of stops)dot(c,X(n),Y(path[n][1]),4,ink);
  c.strokeStyle=orange;c.lineWidth=1;c.beginPath();c.moveTo(X(step),7);c.lineTo(X(step),h-5);c.stroke();
  dot(c,X(step),Y(path[step][1]),6,orange,'white');
}
function jump(n){
  step=clamp(n,0,last);seek.value=step;
  const [x,y,z]=path[step],next=path[step+1];
  by('progress').textContent=step+' / '+last+' 步';
  by('coords').textContent='('+[x,y,z].join(', ')+')';
  by('level').textContent='脚位 Y '+y;
  if(next){
    const dy=next[1]-y,dir=next[0]>x?'东':next[0]<x?'西':next[2]>z?'南':'北';
    by('direction').textContent='下一步向'+dir+' · '+(dy===0?'平走':(dy>0?'上升 ':'下降 ')+Math.abs(dy)+' 格');
  }else by('direction').textContent='已抵达终点';
  by('back').disabled=step===0;by('next').disabled=step===last;
  buttons.forEach((el,i)=>el.setAttribute('aria-current',String(step>=stops[i] && (i===stops.length-1||step<stops[i+1]))));
  by('ground').textContent=mode?'浅色脚下层 · 深色脚位层':'沿线方块投影';
  by('legend').textContent=mode?'同层与相邻步':'全程路线';
  drawMap();elevation();
}
by('back').onclick=()=>jump(step-1);by('next').onclick=()=>jump(step+1);
seek.oninput=()=>jump(Number(seek.value));
const tabs=document.querySelectorAll('#modes button');
tabs.forEach((el,i)=>el.onclick=()=>{mode=i;tabs.forEach(t=>t.setAttribute('aria-pressed',String(t===el)));jump(step)});
const options=document.querySelectorAll('#routes button');
function selectRoute(index){
  route=index;
  const trip=routes[index];
  ({path,stops,minY,maxY}=trip);
  last=path.length-1;seek.max=last;
  by('total').textContent=last+' 步';
  by('up').textContent=trip.up+' 格';
  by('down').textContent=trip.down+' 格';
  by('heading').textContent=(route?'返程':'去程')+' · 俯视路线';
  options.forEach((el,i)=>el.setAttribute('aria-pressed',String(index===i)));
  document.querySelectorAll('.stops').forEach((el,i)=>el.hidden=index!==i);
  buttons=by('stops'+index).querySelectorAll('.stop');
  buttons.forEach((el,i)=>el.onclick=()=>jump(stops[i]));
  jump(0);
}
options.forEach((el,i)=>el.onclick=()=>{if(route!==i)selectRoute(i)});
plan.onclick=e=>locate(e.offsetX,e.offsetY);
profile.onclick=e=>jump(Math.round((e.offsetX-40)/(profile.clientWidth-52)*last));
window.addEventListener('keydown',e=>{
  if(e.target!==seek && ['ArrowLeft','ArrowRight'].includes(e.key)){e.preventDefault();jump(step+(e.key==='ArrowRight'?1:-1))}
});
window.addEventListener('resize',()=>jump(step));selectRoute(0);
`;

function digest(content: string): string {
  return "'sha256-" + createHash('sha256').update(content).digest('base64') + "'";
}

function walk(grid: Grid, registry: BlockRegistry, points: readonly Point[], clearPassage: true | 'v6' | 'v7') {
  const path: Point[] = [],
    stops = [0];
  let up = 0,
    down = 0,
    minY = Infinity,
    maxY = -Infinity;
  const legs = measureRoute(
    grid,
    registry,
    points.map(([x, y, z]) => ({ x, y, z })),
    {
      builtOnly: true,
      clearPassage,
      onPath: (walk, leg) => {
        for (const [i, { x, y, z }] of walk.entries()) {
          if (i === 0 && leg > 0) continue;
          const dy = y - (path.at(-1)?.[1] ?? y);
          up += Math.max(0, dy);
          down += Math.max(0, -dy);
          minY = Math.min(minY, y);
          maxY = Math.max(maxY, y);
          path.push([x, y, z]);
        }
        stops.push(path.length - 1);
      },
    },
  );
  const index = legs.findIndex((leg) => leg.kind !== 'walk');
  if (index !== -1) {
    const reason = legs[index]?.kind === 'limit' ? '达到搜索上限，未能确认通行' : '未找到可通行路线';
    return { failure: { index, reason } };
  }
  if (stops.length !== points.length || path.length < 2) return { failure: { index: 0, reason: '路线记录不完整' } };
  return { path, stops, up, down, minY, maxY };
}

/** 返程按原路点倒序重新寻路。下落无法直接逆行，可能需要绕行，甚至无法返回。 */
export function studioRouteTour(
  grid: Grid,
  registry: BlockRegistry,
  points: readonly Point[],
  clearPassage: true | 'v6' | 'v7' = true,
): { html: string; returnPassed: boolean } | undefined {
  if (points.length < 2 || points.length > 8 || !Array.from(points).every(valid)) return;
  const outward = walk(grid, registry, points, clearPassage);
  if (outward.failure) return;
  const back = walk(grid, registry, [...points].reverse(), clearPassage);
  const routes = back.failure ? [outward] : [outward, back];
  const steps = String(outward.path.length - 1);
  const { up, down } = outward;
  let status: string;
  if (back.failure) {
    const from = points.length - back.failure.index;
    const mark = (id: number): string => {
      const p = points[id - 1];
      return p ? `<span>路点 ${String(id)}（${String(p[0])}, ${String(p[1])}, ${String(p[2])}）</span>` : '';
    };
    status = `<section class="trip warning"><b>返程未通过，请勿原路退回</b>${mark(from)} → ${mark(from - 1)}<span>${back.failure.reason}。</span></section>`;
  } else {
    status = `<section class="trip line"><div><b>去程与返程均通过</b>返程按相反的路点顺序重新寻路，走法可能不同。</div>
<nav id="routes" aria-label="行走方向"><button aria-pressed="true">去程 · ${steps} 步</button><button aria-pressed="false">返程 · ${String(back.path.length - 1)} 步</button></nav></section>`;
  }
  const stopsHtml = routes
    .map(({ path, stops }, route) => {
      const buttons = stops
        .map((step, i) => {
          const id = route === 0 ? i + 1 : stops.length - i;
          const label = i === 0 ? '起点' : i === stops.length - 1 ? '终点' : '路点 ' + String(id);
          return `<button class="stop"><i>${String(id)}</i><span><strong>${label} · 第 ${String(step)} 步</strong><small>(${path[step]?.join(', ') ?? ''})</small></span></button>`;
        })
        .join('');
      return `<section class="panel stops" id="stops${String(route)}"${route === 0 ? '' : ' hidden'}><h2>${route === 0 ? '去程' : '返程'}路点</h2>${buttons}</section>`;
    })
    .join('');
  const js =
    'const data=' +
    JSON.stringify({
      routes,
      ...projection(
        grid,
        routes.flatMap(({ path }) => path),
      ),
    }) +
    ';\n' +
    script;
  const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${digest(js)}; style-src ${digest(css)}; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>步行导览 · Puzzle Garden</title><style>${css}</style></head>
<body><main>
<header><div><p class="brand">PUZZLE GARDEN / 离线地图</p><h1>步行导览</h1></div>
<div class="stats"><span><b id="total">${steps} 步</b>全程</span><span><b id="up">${String(up)} 格</b>累计上升</span><span><b id="down">${String(down)} 格</b>累计下降</span></div></header>
${status}
<noscript>请启用 JavaScript 查看交互地图。路点与步数仍可在下方查阅。</noscript>
<div class="layout"><article class="panel">
<div class="line"><h2 id="heading">去程 · 俯视路线</h2><nav id="modes" aria-label="地图显示方式"><button aria-pressed="true">全程</button><button aria-pressed="false">当前层</button><button aria-pressed="false">放大跟随</button></nav></div>
<canvas id="plan" aria-label="上北下南，左西右东。点击路线跳至附近脚位"></canvas>
<div class="legend"><b id="ground">沿线方块投影</b><b id="legend">全程路线</b><b>当前位置</b><span id="level"></span></div>
<div class="profile"><div class="line"><h2>高度变化</h2><small>点击曲线定位到对应步数</small></div>
<canvas id="profile" aria-label="横向为步数，纵向为脚位高度"></canvas></div>
</article>
<aside><section class="current">
<div class="line"><span>脚位 X, Y, Z</span><b id="progress"></b></div>
<div aria-live="polite"><p id="coords"></p><p id="direction"></p></div>
<input id="seek" type="range" aria-label="定位步数" value="0" min="0" max="${steps}">
<div class="controls"><button id="back">← 上一步</button><button id="next">下一步 →</button></div>
</section>
${stopsHtml}
</aside></div>
<footer><b>怎么看图</b> 点击路线或路点跳转，用左右方向键逐步走。东为 X 增大，南为 Z 增大。遇到上下层重叠，点高度图再切换到“当前层”。背景深浅表示方块所在层，通行请看绿线。<br>
<b>核实范围</b> 按最终存档逐段取最短步数，脚下须有实际支承，避开花盆、蜡烛、灯笼等摆件。近似规则允许跳上 1 格、下落最多 3 格，忽略楼梯朝向和半砖上下半，不模拟梯子与藤蔓。未在游戏内实测。</footer>
</main><script>${js}</script></body></html>`;
  return { html, returnPassed: !back.failure };
}

export function studioRouteMap(
  grid: Grid,
  registry: BlockRegistry,
  points: readonly (readonly [number, number, number])[],
): string | undefined {
  return studioRouteTour(grid, registry, points)?.html;
}

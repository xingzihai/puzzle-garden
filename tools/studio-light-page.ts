import type { LightReport } from './studio-light.ts';

type Point = readonly [number, number, number];

/** 取景允许沿原路回望。同一站位经过两次时保留两个序号，不靠坐标猜是哪次施工。 */
export function cameraSteps(walk: LightReport['walk'], path: readonly Point[]): number[] {
  if (!walk) return [];
  const same = (p: Point | undefined, q: Point) => p?.[0] === q[0] && p[1] === q[1] && p[2] === q[2];
  const result: number[] = [];
  for (const [i, p] of path.entries()) {
    if (same(p, walk.at) && (same(path[i - 1], walk.next) || same(path[i + 1], walk.next))) result.push(i);
  }
  return result;
}

/** 自包含脚本，原图在相邻目录。只嵌入序列化数据，绝不执行导览或建筑代码。 */
export function lightPage(
  report: LightReport,
  slices: string,
  path: readonly (readonly [number, number, number])[],
): string {
  const data = JSON.stringify({ report, slices, path }).replaceAll('<', '\\u003c');
  return `<!doctype html><html lang="zh-CN">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self' file:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>建筑光环境 · 拼图花园</title>
<style>
:root{color-scheme:dark;--paper:#0d131c;--card:#151f2d;--line:#2d394b;--muted:#acbbcf;--ink:#eff4ff;--gold:#ffd38a;--teal:#80ddca}
*{box-sizing:border-box}body{background:var(--paper);color:var(--ink);font:15px/1.65 system-ui,'Microsoft Yahei',sans-serif;margin:0}main{max-width:1390px;margin:auto;padding:24px clamp(14px,3.5vw,64px) 56px}header,.strip,.row,.tools,.legend{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}header{border-bottom:1px solid var(--line);padding-bottom:18px}.brand{display:flex;align-items:center;gap:12px;font-weight:700;letter-spacing:.05em}.mark{display:inline-block;background:var(--gold);width:11px;height:11px;margin:0 8px 0 4px;box-shadow:0 -7px #966a3c,7px 0 #e5a455,0 7px #815329,-7px 0 #bc8449}.tiny,small,.legend{font-size:13px;color:var(--muted)}a{color:var(--teal);text-underline-offset:4px;display:inline-block}h1,h2,h3,p{margin:0}h1{font-size:clamp(26px,3vw,40px);letter-spacing:.035em;line-height:1.3}h2{font-size:21px;letter-spacing:.03em}h3{font-size:16px}.strip{padding:26px 0 22px}.strip p{color:var(--muted);margin-top:5px}.panel,.frame{border-radius:18px;background:var(--card);border:1px solid var(--line);min-width:0}.grid{display:grid;grid-template-columns:minmax(0,1.85fr) minmax(320px,1fr);gap:18px}.panel{padding:clamp(16px,1.7vw,28px)}.frame{overflow:hidden;display:flex;flex-direction:column}.frame .tools{padding:14px 18px}button{border:1px solid transparent;border-radius:9px;padding:9px 14px;cursor:pointer;color:var(--muted);background:none;font:inherit;font-weight:550;line-height:1.4}button:hover{color:white;border-color:#506075}button[aria-pressed=true]{color:#12202a;background:var(--gold)}button:focus-visible,input:focus-visible,a:focus-visible{outline:3px solid var(--teal);outline-offset:3px}nav{display:flex;flex-wrap:wrap;gap:4px}.modes{padding:5px;background:#1b2635;border:1px solid var(--line);border-radius:13px}.modes button{min-width:83px}.views button{font-size:14px;padding:7px 11px}.views button[aria-pressed=true]{color:var(--ink);background:#34465e}.scene{position:relative;aspect-ratio:4/3;background:#212e43;isolation:isolate;overflow:hidden;--split:31%;touch-action:pan-y}.scene img{position:absolute;width:100%;height:100%;display:block;user-select:none;pointer-events:none}.off{clip-path:inset(0 calc(100% - var(--split)) 0 0)}.divider{position:absolute;inset:0 auto 0 var(--split);border-left:2px solid white;pointer-events:none}.divider:after{content:'‹ ›';position:absolute;top:50%;left:0;transform:translate(-50%,-50%);background:white;color:#293341;display:grid;place-items:center;width:42px;height:42px;border-radius:50%;font:bold 18px/1 sans-serif;white-space:nowrap;box-shadow:0 2px 16px #0006}.handle{position:absolute;inset:0;width:100%;height:100%;opacity:0;cursor:ew-resize;margin:0;z-index:2}.scene:focus-within{outline:3px solid var(--gold);outline-offset:-3px}.tag{position:absolute;top:14px;left:14px;line-height:1;background:#101721df;color:white;font-size:12px;padding:9px 13px;border-radius:30px;pointer-events:none}.tag.right{left:auto;right:14px;color:var(--gold)}.frame .foot{margin:auto 0 0;padding:12px 18px;font-size:13px}.foot button{padding:4px 8px}.rule{border-top:1px solid var(--line);padding-top:17px;margin-top:18px}.stats{display:grid;grid-template-columns:1fr 1fr;gap:15px;margin-top:20px}.stat{font-size:13px;color:var(--muted)}.stat b{display:block;color:var(--ink);font-size:clamp(22px,2vw,30px);font-variant-numeric:tabular-nums;line-height:1.3}.stat:first-child b{color:var(--gold)}.chart{margin-top:12px}.bar{display:grid;align-items:center;grid-template-columns:4.5em 1fr 4em;gap:8px;margin:10px 0;font-size:14px}.bar i{display:block;border-radius:4px;height:7px;background:#314054;overflow:hidden}.bar em{display:block;height:100%;background:linear-gradient(90deg,#db9150,#ffe4a6);border-radius:4px}.bar strong{text-align:right;font-variant-numeric:tabular-nums}.note{padding:12px 15px;background:#101926;border-radius:12px;color:#d1dceb;margin-top:15px;font-size:14px}.muted{color:var(--muted);font-size:13px;margin-top:7px}.map-section{margin-top:18px}.map{background:#080e18;position:relative;display:grid;align-items:center;justify-items:center;border-radius:12px;margin:15px 0;overflow:hidden}canvas{max-width:100%;image-rendering:pixelated;display:block;cursor:crosshair}#plane{width:100%;max-height:500px;object-fit:contain}#trace{width:100%;height:95px;margin:12px 0;background:#0d1725;border-radius:8px}.scale{height:9px;flex:1;background:linear-gradient(90deg,#121c2c,#744d41,#f5a656,#fff1ad);border-radius:3px}.slider{width:100%;accent-color:var(--gold);cursor:pointer}.mint{color:var(--teal)}output,code{font:13px/1.6 ui-monospace,monospace;word-break:break-all;color:#d0dae8}details{border-top:1px solid var(--line);margin-top:22px;padding-top:16px;color:var(--muted)}summary{cursor:pointer;font-weight:bold;color:var(--ink)}details p{margin:12px 0}#reading{display:block;min-height:22px}.tools a{font-size:13px}
@media(max-width:960px){.grid{grid-template-columns:1fr}.stats{grid-template-columns:repeat(4,1fr)}}@media(max-width:570px){.stats{grid-template-columns:1fr 1fr}.modes{width:100%}.modes button{flex:1;min-width:56px}main{padding-top:18px}.frame .tools{padding:12px}.legend{gap:8px}.views button,button{padding:7px 9px}.strip{gap:16px}header .tiny{display:none}.frame .foot{padding:12px}.grid{gap:12px}.tag{top:9px;left:9px}.tag.right{right:9px}}
.frame .foot{margin:0}.frame .note{margin:0 16px 16px}.frame .note .muted{margin-top:4px}
.gains{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px;margin:10px 0}
.gains button{padding:5px 4px;min-width:0;font-size:13px;border-color:var(--line)}
.gains button[aria-pressed=true]{background:#322e29;color:var(--gold);border-color:var(--gold)}
.gains button:hover{border-color:var(--teal)}
.thirds{display:grid;grid-template-columns:repeat(3,1fr);gap:2px;margin:5px auto 0;max-width:156px;aspect-ratio:4/3}
.thirds span{display:grid;place-content:center;border-radius:3px;font-size:clamp(10px,1vw,12px);line-height:1.2;font-weight:650;font-variant-numeric:tabular-nums}
</style></head>
<body><main>
<header><div class="brand"><i class="mark"></i>拼图花园 <span class="tiny">STUDIO / LIGHT</span></div><a href="lighting.json">导出测量记录 ↗</a></header>
<div class="strip"><div><h1>建筑光环境</h1><p>拖动分隔线，查看同一机位下灯光对周围的影响。</p></div><nav class="modes" id="modes" aria-label="天空条件"></nav></div>
<div class="grid"><section class="frame"><div class="tools"><nav class="views" id="views" aria-label="机位"></nav><a id="open" target="_blank" rel="noopener">查看原图 ↗</a></div>
<div class="scene" id="scene"><img id="on" alt="建筑原有照明"><img class="off" id="off" alt="移除方块光贡献的对照"><span id="l" class="tag">关灯</span><span id="r" class="tag right">原照明</span><i class="divider"></i><input class="handle" type="range" min="0" max="100" value="31" id="split" aria-label="左侧关灯对照宽度"></div>
<div class="row foot"><div><button id="dark">关灯全图</button><button id="both">左右对照</button><button id="lit">开灯全图</button></div><a id="openOff" target="_blank" rel="noopener">关灯原图 ↗</a></div>
<div class="note"><p id="hint" aria-live="polite"></p><p id="explain" class="muted"></p></div></section>
<section class="panel"><div class="row"><h2 id="title">夜间影响</h2><small id="material"></small></div><div class="stats" id="stats"></div>
<div id="spread" class="rule" hidden><h3>灯光落在画面哪里</h3>
<div class="gains" id="gains" role="group" aria-label="按画面位置比较三种天光，点选切换"></div>
<p class="muted">点选九宫格切换天光。数字为各格占本图明显变亮像素总增量的比例。横线表示该图没有明显变亮的像素。</p></div>
<div class="rule"><h3>发光对各区域的贡献</h3><p class="muted">方块光占该区域中性表面总曝光的比例</p><div class="chart" id="bars"></div></div>
</section></div>
<div class="grid map-section"><section class="panel"><div class="row"><h2>分层光场</h2><nav class="views" id="layers" aria-label="数值通道"></nav></div>
<p class="muted">北向上，亮点为光源。指向格子可查看坐标与原始光级。</p>
<div class="map"><canvas id="plane" aria-label="二维光场切片"></canvas></div>
<div class="legend"><span>0</span><div class="scale"></div><span>15</span><span class="mint">● 同层去程</span></div>
<div class="row rule"><b id="y"></b><button id="entry">起点高度</button><button id="peak">光源最密层</button></div>
<input class="slider" type="range" id="level" aria-label="切片高度"><output id="reading">正在解压光场…</output>
</section>
<section class="panel"><h2>步行体验</h2><p class="muted" id="route"></p>
<div id="routePanel"><canvas id="trace" width="800" height="190" aria-label="去程脚点方块光折线"></canvas><input type="range" class="slider" id="step" min="0" value="0" aria-label="沿去程移动"><output id="where"></output><p class="note" id="dim"></p><button type="button" id="jump" hidden>定位最长低光段</button>
<button type="button" id="lowest" hidden>定位最低光脚点</button>
<p id="coverage" class="note" hidden></p><button type="button" id="camera" hidden>定位近景站位</button></div>
<div class="rule"><h3 id="comparison">同一路线，三种天光</h3><div id="compare"></div><p class="muted">相同的灯，在暗环境下贡献占比通常更高。亮度与美感需结合场景判断。</p></div>
<div class="rule"><h3>光溢出到哪里</h3><p class="muted" id="edge"></p></div>
</section></div>
<details><summary>测量方法与原稿依据</summary>
<p>用同一存档、镜头、材质和天空各拍两次。关灯时仅去掉方块自发光贡献，灯具仍在原位。画面变化统计全图中开灯后亮度增量至少为 4 的像素占比，按 8 位 RGB 加权，包含背景。曝光贡献用各采样点开灯与关灯的中性曝光总差除以开灯总和。两者口径不同，均非现实照度或游戏客户端截图。</p>
<p>四面取每条正交射线碰到的首个实体外侧一格，未去除地基和前景。外围取去程起点高度（无路线取基准层）、距存档水平包围框 1–14 格的曼哈顿环带，无路线时用存档底部附近。导览脚点按出现顺序采样。连续低光指方块光不超过 3 的连续去程脚点，未计天光。光场依据静态方块状态，外围按空气处理，未模拟游戏内水流、红石更新、天气或额外地形。透明材质和部分形状有近似。</p>
<p>日间、黄昏与夜间的天光系数依次为 1、0.46、0.24。中性曝光为 0.055 加天光系数乘归一化天光的 1.6 次方，再加归一化方块光的 2.2 次方。预览另含材质、阴影和曲线调整。</p>
<p>PGAR SHA-256 <code id="hash"></code></p></details>
</main><script>
const {report,slices,path}=${data};
const cameraIndices=${JSON.stringify(cameraSteps(report.walk, path))};
let dimRange;
const el=id=>document.getElementById(id),txt=(id,text)=>el(id).textContent=text;
const s=report.study, labels={'iso-se':'东南','iso-nw':'西北',interior:'沿途近景',day:'日间',dusk:'黄昏',night:'夜间',block:'方块光',sky:'天空光'};
const pct=v=>v===0?'0%':v<0.001?'<0.1%':(v*100).toFixed(1)+'%';
let sky='night',view=report.views[0],layer='block',bytes;
function buttons(id,keys,selected,act){
 const nav=el(id);
 if(!nav.children.length)for(const k of keys){const b=document.createElement('button');b.textContent=labels[k];b.dataset.key=k;b.onclick=()=>act(k);nav.append(b)}
 for(const b of nav.children)b.setAttribute('aria-pressed',b.dataset.key===selected?'true':'false')
}
function bars(id,items){const root=el(id);root.replaceChildren();for(const [name,v]of items){const line=document.createElement('div');line.className='bar';const n=document.createElement('span'),track=document.createElement('i'),fill=document.createElement('em'),val=document.createElement('strong');n.textContent=name;fill.style.width=(100*v)+'%';val.textContent=pct(v);track.append(fill);line.append(n,track,val);root.append(line)}}
function spread(){
 const maps=el('gains'),keys=['day','dusk','night'];
 const gains=keys.map(k=>report.pairs.find(p=>p.view===view&&p.sky===k)?.delta.gains);
 el('spread').hidden=gains.some(g=>!g||g.length!==9);
 if(el('spread').hidden)return;
 if(!maps.children.length)for(const key of keys){
  const button=document.createElement('button');
  button.onclick=()=>{sky=key;refresh()};
  maps.append(button);
 }
 const positions=['左上','上中','右上','左中','中央','右中','左下','下中','右下'];
 gains.forEach((g,i)=>{
  const button=maps.children[i],map=document.createElement('span'),name=labels[keys[i]],total=g.reduce((a,b)=>a+b,0),readings=[];
  map.className='thirds';
  g.forEach((value,j)=>{
   const part=total?value/total:0,cell=document.createElement('span');
   cell.title=positions[j]+' · '+(total?pct(part):'无明显增量');
   if(total)readings.push(cell.title);
   cell.textContent=!total?'—':part>0&&part<0.005?'<1':Math.round(100*part)+'';
   cell.style.background='rgba(255,199,114,'+Math.min(1,(part>=0.13?0.2:0)+1.1*Math.sqrt(part))+')';
   cell.style.color=part>=0.13?'#081224':'#fff';
   map.append(cell);
  });
  button.setAttribute('aria-label',name+' · '+(total?readings.join('，'):'无明显增量'));
  button.setAttribute('aria-pressed',keys[i]===sky?'true':'false');
  button.replaceChildren(name+' (%)',map);
 });
}
function refresh(){
 buttons('modes',['day','dusk','night'],sky,k=>{sky=k;refresh()});
 buttons('views',report.views,view,k=>{view=k;refresh()});
 spread();
 const p=report.pairs.find(a=>a.sky===sky&&a.view===view);
 el('on').src=el('open').href=p.on;el('off').src=el('openOff').href=p.off;
 txt('title',labels[sky]+'影响');
 const node=el('stats');node.replaceChildren();
 for(const [word,number] of [['画面明显变亮',pct(p.delta.fraction)],['发光方块',s.sources.toLocaleString()+' 格'],['起点方块光',s.entry?s.entry.block+' / 15':'未采样'],['最远外溢',s.spillReach+' 格']]){
  const box=document.createElement('div'),b=document.createElement('b');box.className='stat';b.textContent=number;box.append(b,word);node.append(box)
 }
 const sides=s.exterior, list=[['北面',sides.north],['东面',sides.east],['南面',sides.south],['西面',sides.west],['外围',s.perimeter]];
 if(path.length)list.unshift(['去程',s.route]);
 bars('bars',list.map(([n,z])=>[n,z.exposure[sky].fraction]));
 txt('hint',!s.sources?'原稿没有有效发光方块。切换天空可观察环境明暗，关灯前后应完全一致。':!p.delta.affected?'该机位没有达到变化阈值的像素。检查光源遮挡、距离或尝试另一方向。':labels[view]+' · '+labels[sky]+'有 '+p.delta.affected.toLocaleString()+' 个像素明显变亮。最高亮度增量 '+p.delta.peak.toFixed(1)+' / 255。');
 txt('explain','画面变化按整帧像素统计。四面和外围按静态光场采样，不随机位切换。');
}
function split(v){el('split').value=v;el('scene').style.setProperty('--split',v+'%');el('l').hidden=v<16;el('r').hidden=v>84;document.querySelector('.divider').hidden=v==0||v==100;}
el('split').oninput=e=>split(e.target.value);el('dark').onclick=()=>split(100);el('lit').onclick=()=>split(0);el('both').onclick=()=>split(50);
txt('hash',report.archive);txt('material',report.version.assets.source==='fallback'?'简化材质':'原版材质');
txt('edge','Y = '+s.y+'，外围 '+s.perimeter.count.toLocaleString()+' 格中有 '+s.perimeter.illuminated.toLocaleString()+' 格收到方块光，'+s.perimeter.histogram.slice(8).reduce((a,b)=>a+b,0).toLocaleString()+' 格达到 8 级以上。该层峰值 '+s.perimeter.peak+' / 15。');
el('routePanel').hidden=!path.length;
txt('route',path.length?'共 '+path.length+' 个脚点。拖动滑块联动高度与地图。':'未附导览。以下按外围采样，未推断室内路线。');
if(s.longestDim)txt('dim','最长连续低光段经过 '+s.longestDim.length+' 个脚点，从 ['+s.longestDim.start+'] 到 ['+s.longestDim.end+']。核对该处是否需要照明，保留有意的暗区。');
else txt('dim','本次去程没有方块光低于 4 的脚点。');
bars('compare',['day','dusk','night'].map(k=>[labels[k],(path.length?s.route:s.perimeter).exposure[k].fraction]));
refresh();
const {min,max}=report.bounds, x0=min[0]-14,z0=min[2]-14,y0=min[1],w=max[0]-x0+15,d=max[2]-z0+15,H=max[1]-y0+2;
const plane=el('plane'),level=el('level'),step=el('step'),trace=el('trace');
function idx(x,y,z){return 2*((y-y0)*w*d+(z-z0)*w+x-x0)}
function plot(){
 if(!bytes)return;
 const y=Number(level.value),c=plane.getContext('2d'),scale=Math.min(8,Math.max(1,Math.floor(900/Math.max(w,d))));
 const ratio=Math.min(scale,1600/w,1200/d),iw=Math.ceil(w*ratio),ih=Math.ceil(d*ratio);
 plane.width=iw;plane.height=ih;
 plane.style.width=Math.min(100,100*w/d)+'%';plane.style.aspectRatio=w+'/'+d;
 txt('y','Y = '+y);txt('reading','切片范围  X '+x0+'…'+(x0+w-1)+'   Z '+z0+'…'+(z0+d-1));
 buttons('layers',['block','sky'],layer,k=>{layer=k;plot()});
 const img=c.createImageData(iw,ih),a=img.data;
 for(let j=0;j<ih;j++)for(let i=0;i<iw;i++){
 const h=idx(x0+Math.floor(i*w/iw),y,z0+Math.floor(j*d/ih)),v=bytes[h],u=bytes[h+1],t=(layer==='sky'?v>>4:v&15)/15;
 const p=(j*iw+i)*4;
 a[p]=18+237*t+(u?29:0);a[p+1]=28+151*t*t+42*t+(u?25:0);a[p+2]=44+105*t*t*t+(u?38:0);a[p+3]=255;
 if(u>1){a[p]=255;a[p+1]=252;a[p+2]=226}
 }
 c.putImageData(img,0,0);
 const mark=(p,r,color)=>{if(p[1]!==y)return;c.beginPath();c.arc((p[0]-x0+.5)*iw/w,(p[2]-z0+.5)*ih/d,r,0,7);c.fillStyle=color;c.fill()};
 for(const p of path)mark(p,Math.max(1,iw/w*.18),'#64efdc');
 if(report.walk)mark(report.walk.at,Math.max(6,iw/w*.85),'#ff98cc');
 if(path.length){const p=path[+step.value];mark(p,Math.max(4,iw/w*.6),'#101a2d');mark(p,Math.max(2.5,iw/w*.4),'#fff')}
}
function here(){
 const n=Number(step.value),p=path[n];if(!p)return;
 level.value=p[1];const value=bytes[idx(...p)];
 const eye=p[1]+1<y0+H?bytes[idx(p[0],p[1]+1,p[2])]&15:'未采样';
 txt('where','第 '+(n+1)+' 点 ['+p+']  脚下 / 视高方块光 '+(value&15)+' / '+eye+'   脚下天空光 '+(value>>4));
 const c=trace.getContext('2d');c.clearRect(0,0,800,190);
 const pos=i=>i*796/Math.max(1,path.length-1);
 if(dimRange){
   c.fillStyle='rgba(116,170,245,.2)';
   c.fillRect(pos(dimRange[0]),0,pos(dimRange[1])-pos(dimRange[0])+4,190)
 }
 for(let j=0;j<800;j++){
  const sample=path[Math.round((path.length-1)*j/799)],b=bytes[idx(...sample)]&15;
  c.fillStyle=b<=3?'#7a9ab5':'#e8b675';c.fillRect(j,190,1,-(6+11*b))
 }
 c.fillStyle='#80ddca';c.fillRect(pos(n),0,4,190);
 c.fillStyle='#ff98cc';
 for(const i of cameraIndices)c.fillRect(Math.min(788,Math.max(0,pos(i)-4)),0,12,16);
 plot();
}
async function map(){
 const bin=atob(slices),packed=new Uint8Array(bin.length);
 for(let i=0;i<bin.length;i++)packed[i]=bin.charCodeAt(i);
 const stream=new Blob([packed]).stream().pipeThrough(new DecompressionStream('gzip'));
 bytes=new Uint8Array(await new Response(stream).arrayBuffer());
 if(bytes.length!==w*d*H*2)throw Error('invalid');
 level.min=y0;level.max=y0+H-1;level.value=s.y;step.max=Math.max(0,path.length-1);
 let peak=y0,count=-1;
 for(let y=y0;y<=+level.max;y++){let n=0;for(let i=idx(x0,y,z0)+1,end=i+w*d*2;i<end;i+=2)if(bytes[i]>1)n++;if(n>count){count=n;peak=y}}
 if(!path.length){txt('entry','基准高度');txt('comparison','同一外围，三种天光')}el('peak').disabled=!s.sources;el('peak').onclick=()=>{level.value=peak;plot()};el('entry').onclick=()=>{level.value=s.y;plot()};
 level.oninput=plot;step.oninput=here;
 if(s.longestDim){
  let run=0;
  for(const [i,p] of path.entries()){
   run=(bytes[idx(...p)]&15)<=3?run+1:0;
   if(run===s.longestDim.length){
    dimRange=[i-run+1,i];
    const b=el('jump');b.hidden=false;
    txt('dim','蓝底为最长连续低光段，第 '+(i-run+2)+' 至 '+(i+1)+' 点，共 '+run+' 点。低光指方块光 ≤ 3，可能是有意的暗区。');
    b.onclick=()=>{step.value=i-Math.floor((run-1)/2);layer='block';here();plane.scrollIntoView({block:'center'})};
    break;
   }
  }
 }
 if(path.length){
  const levelAt=i=>bytes[idx(...path[i])]&15;
  let low=0;
  for(let i=1;i<path.length;i++)if(levelAt(i)<levelAt(low))low=i;
  const jump=i=>{step.value=i;layer='block';here()};
  const min=el('lowest');min.hidden=false;min.textContent='最低光 '+levelAt(low)+' / 15 · 第 '+(low+1)+' 点';
  min.onclick=()=>jump(low);
  if(cameraIndices.length){
   const at=cameraIndices[0],b=el('camera');
   b.hidden=false;b.onclick=()=>{jump(at);view='interior';refresh()};
   const inside=dimRange&&cameraIndices.some(i=>i>=dimRange[0]&&i<=dimRange[1]);
   const delta=levelAt(at)-levelAt(low);
   const sameImage=report.pairs.some(p=>p.view==='interior'&&p.sky==='night'&&p.onHash===p.offHash);
   el('coverage').hidden=false;
   txt('coverage','粉色标出近景站位 ['+report.walk.at+']，朝向 ['+report.walk.next+']。'+
    (cameraIndices.length>1?'沿途重复经过，定位时取首处。':'')+
    '脚下方块光 '+levelAt(at)+' / 15，'+(delta?'高于沿途最低值 '+delta+' 级。':'与沿途最低值相同。')+
    (dimRange?(inside?'此处经过标出的低光段。':'此处不在标出的低光段内。'):'')+
    (sameImage?'本机位夜间开关灯两图完全一致。':'')+'站位读数只描述脚点，画面还取决于视线和遮挡。');
  }
 }
 trace.onclick=e=>{const r=trace.getBoundingClientRect();step.value=Math.round((path.length-1)*(e.clientX-r.left)/r.width);here()};
 plane.onpointermove=e=>{const r=plane.getBoundingClientRect(),ratio=Math.min(r.width/w,r.height/d),x=Math.floor((e.clientX-r.left-(r.width-w*ratio)/2)/ratio),z=Math.floor((e.clientY-r.top-(r.height-d*ratio)/2)/ratio);if(x<0||x>=w||z<0||z>=d)return;
 const k=idx(x+x0,+level.value,z+z0),v=bytes[k];txt('reading','['+(x+x0)+','+level.value+','+(z+z0)+']  方块光 '+(v&15)+'   天空光 '+(v>>4)+'   '+(bytes[k+1]?'实体 · 发光 '+(bytes[k+1]-1):'空气'))};
 plot();here();
}
map().catch(()=>txt('reading','当前浏览器无法解压切片。可下载 JSON 记录，或在新版浏览器中打开。'));
</script></body></html>`;
}

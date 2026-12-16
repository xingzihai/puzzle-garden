import { randomUUID } from 'node:crypto';

// This page travels with the anonymous images. Never embed the source manifest.
export function panelPage(ids: readonly string[]): string {
  if (
    !Array.isArray(ids) ||
    !ids.length ||
    new Set(ids).size !== ids.length ||
    !Array.from(ids).every((id) => typeof id === 'string' && /^J[0-9]{3}$/.test(id))
  ) {
    throw new Error('Expected distinct anonymous IDs (J000–J999)');
  }
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self' file:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>匿名评审 · 拼图花园</title>
<style>
*{box-sizing:border-box}
:root{font:15px/1.6 system-ui,sans-serif;color:#1c2d28;background:#f3f4ef;--ink:#115448;--line:#d3dad4}
body,h1,h2,p,figure{margin:0}
header,.bar,.actions,.row{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
header,.bar{justify-content:space-between}
header{background:#fff;padding:15px 4vw;border-bottom:1px solid var(--line)}
h1{font-size:18px;display:flex;align-items:center;gap:12px}
h1:before{content:"";width:12px;height:12px;box-shadow:0 0 0 4px #115448 inset,7px 7px 0 #e5ab54;margin:0 7px 6px 0}
small,.hint,figcaption{font-size:13px;color:#516960}
main{width:min(94%,1620px);margin:auto;padding-bottom:64px}
.bar{padding:20px 0 14px}
#step{font-weight:650;color:var(--ink)}
#count{font:14px monospace}
progress{display:block;width:100%;height:5px;accent-color:#1e7463;margin-bottom:20px}
.grid{display:grid;grid-template-columns:minmax(0,1.65fr) minmax(375px,1fr);gap:24px;align-items:start}
figure{position:sticky;top:12px;min-width:0}
figure .bar{padding:0 0 12px}
#zoom{background:#dde3df;border:none;width:100%;height:clamp(265px,calc(100dvh - 355px),840px);position:relative;overflow:hidden;padding:0;cursor:zoom-in}
#picture{display:block;width:100%;height:100%;object-fit:contain}
#zoom span{position:absolute;bottom:12px;right:12px;font-size:13px;color:white;background:#223a33df;padding:5px 12px;border-radius:6px}
#views{display:grid;grid-template-columns:repeat(4,1fr);gap:6px;margin:8px 0}
#views button{font-size:13px;padding:6px 0}
#views [data-seen=true]:before{content:"✓ "}
dialog{max-width:100vw;max-height:100dvh;width:100%;height:100%;padding:0;border:none;background:#19221f}
dialog button{position:fixed;right:16px;top:16px}
dialog img{display:block;margin:auto;width:100%;height:100%;object-fit:contain;cursor:zoom-in}
dialog img.full{width:auto;height:auto;min-width:100%;cursor:zoom-out}
article{border:1px solid var(--line);border-radius:15px;background:white;padding:clamp(14px,2vw,30px)}
h2{font-size:21px;letter-spacing:.02em}
label,legend,summary{font-weight:600}
label{display:block;margin:15px 0 5px}
input,select,button,textarea{font:inherit;color:inherit;background:white;padding:9px 11px;border:1px solid #bbc9c0;border-radius:8px}
button,select,summary{cursor:pointer}
button{font-weight:600}
button:not(:disabled):hover{border-color:var(--ink);background:#d9ece3;color:#113e32}
:focus-visible{outline:3px solid #cb8331;outline-offset:2px}
button:disabled{opacity:.48;cursor:default}
.primary,[aria-pressed=true]{background:var(--ink);border-color:var(--ink);color:white}
input,textarea,select{width:100%;min-width:0}
textarea{resize:vertical;display:block}
.row>*{flex:1;min-width:120px}
fieldset{min-width:0;border:0;border-top:1px solid var(--line);margin:24px 0 0;padding:8px 0}
legend{padding:0 10px 0 0;font-size:16px}
.scores{display:grid;grid-template-columns:repeat(5,1fr);gap:6px;margin:10px 0}
fieldset select{margin-bottom:6px}
.actions{margin-top:18px;justify-content:flex-end}
#notice,#error{color:#923d13;font-size:14px;font-weight:600;overflow-wrap:anywhere}
#notice:not(:empty),#error:not(:empty){background:#fff0df;padding:10px;border-radius:6px;margin-top:8px}
#summary{margin-top:16px;white-space:pre-line;overflow-wrap:anywhere;color:var(--ink)}
#form{overflow-wrap:anywhere}
.record{border-top:1px solid var(--line);margin-top:14px;padding-top:10px;white-space:pre-wrap}
@media(max-width:880px){
.grid{display:block}
figure{z-index:1;top:0;background:#f3f4ef;padding:7px 0 10px}
#zoom{height:clamp(125px,30dvh,340px)}
#views button{font-size:12px;padding:6px 1px}
figure .bar{padding:0 0 4px}
main{width:95%}
header{padding:10px}
header button{padding:7px 10px;font-size:13px}
figcaption{font-size:12px}
progress{margin-bottom:4px}
html{scroll-padding-top:calc(30dvh + 195px)}
}
@media(max-height:610px){figure{position:static}html{scroll-padding-top:0}}
</style>
</head>
<body>
<header><h1>拼图花园 <small>匿名评审</small></h1>
<div class="row"><button id="load">恢复记录</button><input id="file" type="file" hidden accept=".json,application/json"><button id="save">导出草稿</button></div></header>
<main>
<div class="bar"><span id="step"></span><span id="count"></span></div>
<progress id="progress"></progress>
<div class="grid">
<figure>
<div class="bar"><h2 id="item"></h2><span id="angle"></span></div>
<button id="zoom" aria-label="放大原图"><img id="picture" alt=""><span>放大 ↗</span></button>
<div id="error" role="alert"></div>
<div id="views"></div>
<figcaption>项目渲染图 · 非游戏实拍<span id="eye"></span></figcaption>
</figure>
<article>
<div id="form"></div>
<p id="notice" role="alert"></p>
<div class="actions"><button id="prev">上一件</button><button id="next" class="primary"></button></div>
<p id="summary"></p>
<p class="hint">仅在本页暂存。离开前请导出 JSON，恢复时使用同一份网页。请独立填写，整批封存后再核对题目。</p>
</article>
</div>
</main>
<dialog id="viewer" aria-label="原图"><img id="big" alt=""><button id="close">关闭 ×</button></dialog>
<script>
'use strict';
const ids=${JSON.stringify(ids)}, batch=${JSON.stringify(randomUUID())};
const views={'iso-se':'东南全景','iso-nw':'西北全景',north:'北面',east:'东面',south:'南面',west:'西面',top:'俯视',interior:'玩家视高'};
const angles=Object.keys(views);
const rubric=[
['轮廓与记忆点','轮廓看不出重点','主视角有记忆点，换方向就消失','两个以上方向都能说出这件作品独有的形态，缩小看仍清楚'],
['体量、比例与留白','堆叠冲突或靠重复填满','大小有别，局部比例或节奏生硬','远中近层次清楚，实与空、收与放共同引导视线'],
['材料与明暗','材质混浊或关键部位淹没','配色协调，局部交界或照明随意','明暗能读出进深，材质转折对应空间或构件，近看也耐看'],
['四面与接合','关键部位断开或明显漏做','有显著弱面，局部收边粗糙','最弱面仍有完整构图，背面、转角、顶底和交界处经得起看'],
['人的尺度与使用线索','找不到落脚处或用途线索','能辨入口与一处活动，近看缺少关联','入口引导清楚，至少两处相互呼应的使用细节，能由此推测人的活动']
];
const roles=['玩家','开发者','子代理'], modes=['独立盲评','署名复评'], certainty=['低','中','高'];
const $=id=>document.getElementById(id);
function el(parent,tag,text,style){
 const node=document.createElement(tag);
 if(text!==undefined)node.textContent=text;
 if(style)node.className=style;
 parent.append(node);
 return node;
}
function emptyRecord(id){
 return {id,purpose:'',entry:'',confidence:'',seen:[],scores:rubric.map(([criterion])=>({criterion,score:null,view:'',evidence:''})),best:'',weakest:'',pending:'',notes:''};
}
let state={version:1,batch,role:'',mode:'',reviewer:'',stage:1,index:0,records:ids.map(emptyRecord)};
let dirty=false;
const current=()=>state.records[state.index];
function changed(){dirty=true;$('notice').textContent=''}
function field(parent,label,obj,key,choices,placeholder='',multi=false){
 const caption=el(parent,'label',label);
 const input=el(parent,choices?'select':multi?'textarea':'input');
 input.id=parent.id+'-'+key;
 caption.htmlFor=input.id;
 if(choices){
  input.add(new Option('请选择',''));
  for(const value of choices)input.add(new Option(views[value]||value,value));
 }else{
  input.placeholder=placeholder;
  input.maxLength=600;
  if(multi)input.rows=2;
 }
 input.value=obj[key];
 input.oninput=()=>{obj[key]=input.value;changed()};
}
function selectAngle(view){
 const item=current(),img=$('picture');
 $('angle').textContent=views[view];
 $('eye').textContent=view==='interior'?' · 沿线眼高，朝向下一步':'';
 $('error').textContent='';
 $('zoom').disabled=true;
 const url=item.id+'/'+view+'.png';
 function update(){
  for(const btn of $('views').children){
   btn.setAttribute('aria-pressed',String(btn.value===view));
   btn.dataset.seen=String(item.seen.includes(btn.value));
  }
 }
 update();
 img.alt=item.id+' · '+views[view];
 img.onload=()=>{
  if(!item.seen.includes(view))item.seen.push(view);
  $('zoom').disabled=false;
  update();
 };
 img.onerror=()=>{$('error').textContent='缺图或无法读取 '+url+'，请补齐原图再继续。'};
 img.src=url;
}
function paint(){
 const item=current(), first=state.stage===1, done=state.stage===3;
 $('step').textContent=first?'01 / 02 首图印象':done?'已封存 · 请保存原表':'02 / 02 多角度评分';
 $('count').textContent=(state.index+1)+' / '+ids.length;
 $('progress').max=ids.length*2;
 $('progress').value=done?ids.length*2:state.index+(first?0:ids.length);
 $('item').textContent=item.id;
 $('notice').textContent='';
 $('views').replaceChildren();
 if(!first)for(const view of angles){
  const btn=el($('views'),'button',views[view]);btn.value=view;
  btn.onclick=()=>selectAngle(view);
 }
 selectAngle(angles[0]);
 const form=$('form');
 form.replaceChildren();
 if(first){
  el(form,'h2','第一眼看到了什么？');
  el(form,'p','全批首图记录锁定后才开放其余视角。没看清的地方请如实写明。','hint');
  if(!state.index){
   field(form,'评审身份',state,'role',roles);
   field(form,'评审方式',state,'mode',modes);
   field(form,'评审署名',state,'reviewer',null,'可用代号，见过题或参与出题者须署名复评');
  }
  field(form,'猜测的用途',item,'purpose',null,'这里可能发生什么活动？',true);
  field(form,'入口位置',item,'entry',null,'从哪里进入？有什么线索？',true);
  field(form,'确信程度',item,'confidence',certainty);
 }else if(done){
  el(form,'h2','整批评审已完成');
  el(form,'p','请导出并保留原表。揭题后的证据、改判和争议另行记录。');
  el(form,'p',[state.reviewer,state.role,state.mode].join(' · '),'hint');
  const firstLook=el(form,'section',undefined,'record');
  el(firstLook,'strong','首图印象 · 把握'+item.confidence);
  el(firstLook,'p','用途 · '+item.purpose);
  el(firstLook,'p','入口 · '+item.entry);
  for(const s of item.scores){
   const row=el(form,'section',undefined,'record');
   el(row,'strong',s.criterion+' · '+s.score+' / 4');
   el(row,'p',views[s.view]+' · '+s.evidence);
  }
  const note=el(form,'section',undefined,'record');
  el(note,'p','最强 · '+item.best);
  el(note,'p','最弱 · '+item.weakest);
  el(note,'p','待核 · '+item.pending);
  if(item.notes)el(note,'p','补充 · '+item.notes);
 }else{
  el(form,'h2','逐项观察');
  el(form,'p','请查看全部八张图，✓ 表示已打开。每项选一个主要视角并写下可见依据。1 和 3 取相邻描述之间的水平。体量、复杂度和装饰数量不直接加分。','hint');
  item.scores.forEach((s,i)=>{
   const box=el(form,'fieldset');box.id='c'+i;
   el(box,'legend',s.criterion);
   for(const j of [0,1,2])el(box,'p',j*2+' '+rubric[i][j+1],'hint');
   const row=el(box,'div',undefined,'scores');
   function highlight(){[...row.children].forEach((btn,k)=>btn.setAttribute('aria-pressed',String(s.score===k)))}
   for(let score=0;score<=4;score++){
    const btn=el(row,'button',score);
    btn.onclick=()=>{s.score=score;highlight();changed()};
   }
   highlight();
   field(box,'证据视角',s,'view',angles);
   field(box,'观察依据',s,'evidence',null,'指出具体部位和可见关系',true);
  });
  field(form,'最强视角与位置',item,'best');
  field(form,'最弱视角与位置',item,'weakest');
  field(form,'未看清或待核的地方',item,'pending',null,'没有请填“无”，其余情况暂不合计',true);
  field(form,'补充说明（可选）',item,'notes',null,'保留不同意见或补证',true);
 }
 $('prev').disabled=!state.index;
 $('next').textContent=state.index<ids.length-1?'下一件 →':first?'锁定首图记录，开始评分':done?'导出原表':'封存整批评分';
 $('save').textContent=done?'导出原表':'导出草稿';
 $('summary').textContent=done?state.records.map(r=>r.id+' '+(total(r)===null?'待核':total(r)+' / 20')).join('\\n'):'';
 window.scrollTo(0,0);
}
function firstIssue(data,r){
 if(!data.role||!data.mode||!data.reviewer.trim())return '请填写评审身份、方式与署名。';
 if(!r.seen.includes(angles[0]))return '首图尚未载入。';
 if(!r.purpose.trim()||!r.entry.trim()||!r.confidence)return '请填写用途、入口和确信程度。';
}
function scoreIssue(r){
 if(r.seen.length!==angles.length)return '请先打开全部八个视角。';
 const missing=r.scores.find(s=>s.score===null||!s.view||!s.evidence.trim());
 if(missing)return '请补齐「'+missing.criterion+'」的分数、视角和依据。';
 if(!r.best.trim()||!r.weakest.trim()||!r.pending.trim())return '请填写最强、最弱视角和待核项。';
}
function total(r){
 return r.pending.trim()==='无'&&!scoreIssue(r)?r.scores.reduce((n,s)=>n+s.score,0):null;
}
$('prev').onclick=()=>{if(state.index){state.index--;paint()}};
$('next').onclick=()=>{
 const first=state.stage===1;
 if(state.stage<3){
  const issue=first?firstIssue(state,current()):scoreIssue(current());
  if(issue){$('notice').textContent=issue;return}
 }
 if(state.index<ids.length-1)state.index++;
 else if(state.stage===3){save();return}
 else{
  if(!confirm(first?'锁定整批首图记录并开放其余视角？锁定后不可修改。':'确认封存整批记录？封存后不可修改。'))return;
  state.stage++;state.index=0;
 }
 changed();paint();
};
$('zoom').onclick=()=>{
 $('big').src=$('picture').src;$('big').alt=$('picture').alt;
 $('big').className='';$('viewer').showModal();
};
$('big').onclick=()=>$('big').classList.toggle('full');
$('close').onclick=()=>$('viewer').close();
function save(){
 const records=state.records.map(r=>({...r,total:state.stage===3?total(r):null}));
 const blob=new Blob([JSON.stringify({...state,records},null,2)],{type:'application/json'});
 const link=el(document.body,'a');
 link.download='panel-'+batch.slice(0,8)+(state.stage===3?'-sealed':'-draft')+'.json';
 link.href=URL.createObjectURL(blob);link.click();link.remove();
 setTimeout(()=>URL.revokeObjectURL(link.href),30000);dirty=false;
}
$('save').onclick=save;
// Whitelist each field and recompute totals. Never use imported paths or markup.
function restore(data){
 function check(ok){if(!ok)throw Error('invalid panel')}
 function choice(value,values){check(value===''||values.includes(value));return value}
 function copy(dest,src,keys){
  for(const key of keys){check(typeof src[key]==='string'&&src[key].length<=600);dest[key]=src[key]}
 }
 check(data.batch===batch&&data.version===1&&[1,2,3].includes(data.stage));
 check(Number.isInteger(data.index)&&data.index>=0&&data.index<ids.length);
 check(Array.isArray(data.records)&&data.records.length===ids.length);
 const clean={version:1,batch,stage:data.stage,index:data.index,role:choice(data.role,roles),mode:choice(data.mode,modes)};
 copy(clean,data,['reviewer']);
 clean.records=ids.map((id,i)=>{
  const src=data.records[i],r=emptyRecord(id);
  check(src.id===id&&Array.isArray(src.seen)&&new Set(src.seen).size===src.seen.length);
  check(src.seen.every(v=>angles.includes(v)&&(data.stage>1||v===angles[0])));
  r.seen=src.seen;
  copy(r,src,['purpose','entry','best','weakest','pending','notes']);
  r.confidence=choice(src.confidence,certainty);
  check(Array.isArray(src.scores)&&src.scores.length===rubric.length);
  r.scores.forEach((s,j)=>{
   const a=src.scores[j];
   check(a.criterion===s.criterion&&[null,0,1,2,3,4].includes(a.score));
   s.score=a.score;s.view=choice(a.view,angles);copy(s,a,['evidence']);
  });
  if(data.stage>1||i<data.index)check(!firstIssue(clean,r));
  if(data.stage===3||(data.stage===2&&i<data.index))check(!scoreIssue(r));
  return r;
 });
 return clean;
}
$('load').onclick=()=>$('file').click();
$('file').onchange=async()=>{
 const file=$('file').files[0];$('file').value='';
 if(!file)return;
 try{
  if(file.size>64000000)throw Error();
  const next=restore(JSON.parse(await file.text()));
  if(dirty&&!confirm('恢复将替换未导出的更改，继续吗？'))return;
  state=next;dirty=false;paint();
 }catch{
  $('notice').textContent='无法恢复。请选择本批网页导出的有效 JSON。';
  $('notice').scrollIntoView({block:'center'});
 }
};
window.addEventListener('beforeunload',e=>{if(dirty){e.preventDefault();e.returnValue=true}});
paint();
</script>
</body></html>`;
}

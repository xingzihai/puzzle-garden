/** 从本地运行证据发布只读画廊。衍生文件仅从核验原稿生成，不执行施工代码、重绘原图或导出原始会话。 */
import { createHash } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { measurePlacementRisks, placementHint } from '@pg/analysis/placement';
import { assemblyGapHint } from '@pg/analysis/assembly-gaps';
import { measureQualityFacts } from '@pg/analysis/quality-facts';
import { loadRegistry } from '@pg/blocks/load';
import { readArchive } from '@pg/core/archive';
import { hashGrid } from '@pg/core/hash';
import { parseEvent, type Ref, type StopReason } from '@pg/store/events';

import {
  analyzeAgentRuns,
  measuresAlignment,
  pendingVisualNotice,
  type AgentEvidence,
  type EvidenceReport,
} from './agent-evidence.ts';
import { studioPack } from './studio-pack.ts';
import { studioRouteTour } from './studio-route-map.ts';

const usage = '用法  node tools/studio-gallery.ts --out <新目录或空目录> <运行目录或父目录>...';
const reasons: Record<StopReason, string> = {
  'cost-budget': '余款不足以继续请求',
  'max-turns': '达到轮次上限',
  wall: '达到时间上限',
  'context-limit': '上下文达到上限',
  'image-budget': '图片预算用尽',
  'degenerate-loop': '重复调用',
  stuck: '连续尝试未取得进展',
  'no-tool': '未调用工具',
  'llm-error': '模型请求失败',
  'sandbox-unsupported': '沙箱不可用',
  'internal-error': '内部错误',
  cancelled: '已取消',
};
const angles = new Map(
  Object.entries({
    'iso-se': '东南轴测',
    'iso-nw': '西北轴测',
    'iso-ne': '东北轴测',
    'iso-sw': '西南轴测',
    south: '南立面',
    east: '东立面',
    north: '北立面',
    west: '西立面',
    top: '俯视',
    cutaway: '剖切',
    interior: '室内',
  }),
);
const docs = new Set(['building.pgar', 'building.ts', 'design.md', 'note.md']);
const registry = loadRegistry();
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const cspHash = (s: string) => "'sha256-" + createHash('sha256').update(s).digest('base64') + "'";
const money = (v: number) => '¥' + v.toFixed(4);
const credentials = /\bsk-[A-Za-z0-9_-]{16,}|\bBearer\s+[\w.=-]{16,}|-----BEGIN [A-Z ]*PRIVATE KEY-----/iu;
const publicText = (s: string) => (credentials.test(s) ? '已隐藏敏感标识' : s);
const escape = (s: string) =>
  s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
const requireValid = (ok: unknown): void => {
  if (!ok) throw new Error('证据不符');
};

interface Asset {
  path: string;
  label: string;
  picture: boolean;
  sha256: string;
  bytes: Buffer;
}
interface Publication {
  assets: Asset[];
  verified: boolean;
  version: number;
  shape: string;
  body: string;
  response: string;
  route: string;
  review: string;
  travel: string;
  pack?: Pick<ReturnType<typeof studioPack>, 'file' | 'command' | 'size' | 'origin' | 'count'>;
}

/** 源相对路径只允许白名单文件或内容散列。检查所有中间目录，拒绝通过符号链接出界。 */
function source(dir: string, path: string, ref?: Ref): Buffer {
  const file = join(dir, path);
  requireValid(realpathSync(file) === file && lstatSync(file).isFile());
  const data = readFileSync(file);
  if (ref) requireValid(data.length === ref.bytes && sha(data) === ref.sha256);
  return data;
}

function blob(run: AgentEvidence, ref: Ref): Buffer {
  requireValid(/^[a-f0-9]{64}$/u.test(ref.sha256));
  return source(run.dir, 'blobs/' + ref.sha256, ref);
}

/** 所有候选项通过校验后才返回字节。草稿仅允许导出模型收到、且有后续响应的图片。 */
function collect(run: AgentEvidence): Publication | undefined {
  const verified = run.verified && run.status === 'delivered' && run.submit?.confirmed === true;
  const draft = run.views.rounds.findLast((v) => v.checked && v.responded && v.sent.length > 0);
  const version = verified ? run.code.finalVersion : draft?.version;
  if (!version || (!verified && !['failed', 'interrupted'].includes(run.status))) return;
  const assets: Asset[] = [];
  const add = (path: string, label: string, data: Buffer, picture: boolean): void => {
    if (picture) {
      requireValid(
        data.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' &&
          data.subarray(-8).toString('hex') === '49454e44ae426082',
      );
    } else if (path !== 'building.pgar') {
      // 不把常见明文凭据作为可下载的代码或说明公开。原文不作替换。
      requireValid(!credentials.test(data.toString('utf8')));
    }
    assets.push({ path, label, bytes: data, picture, sha256: sha(data) });
  };
  if (verified) {
    for (const file of run.delivery?.files ?? []) {
      requireValid(file.verified);
      const angle = /^render\/([a-z-]+)\.png$/u.exec(file.path)?.[1];
      if (angle && angles.has(angle)) {
        add(angle + '.png', angles.get(angle) ?? angle, source(run.dir, 'delivery/' + file.path, file), true);
      } else {
        requireValid(docs.has(file.path));
        add(file.path, file.path, source(run.dir, 'delivery/' + file.path, file), false);
      }
    }
    if (run.delivery?.noteSha256) {
      const note = source(run.dir, 'delivery/note.md');
      requireValid(sha(note) === run.delivery.noteSha256);
      if (!assets.some((a) => a.path === 'note.md')) add('note.md', 'note.md', note, false);
    }
    requireValid(assets.some((a) => a.path === 'building.ts') && assets.some((a) => a.picture));
  }
  const published = assets.find((a) => a.path === 'building.pgar');
  const digest = verified ? published?.sha256 : draft?.archiveSha256;
  if (!digest || !/^[0-9a-f]{64}$/u.test(digest)) throw new Error('存档引用缺失');
  const data = published?.bytes ?? source(run.dir, 'blobs/' + digest);
  requireValid(sha(data) === digest);
  const { grid } = readArchive(registry.table, data);
  if (verified) requireValid(hashGrid(grid) === run.delivery?.hash);
  else
    requireValid(
      data.length === draft?.archiveBytes && grid.size === draft.archiveCells && hashGrid(grid) === draft.archiveHash,
    );
  const rounds = run.views.rounds.filter((r) => r.checked && r.archiveSha256 === digest && r.version === version);
  let iteration = 0;
  for (const round of rounds) {
    if (!verified && !round.responded) continue;
    for (const { view, png } of round.images) {
      if (!verified && !round.sent.includes(view)) continue;
      const label = angles.get(view);
      if (!label) continue;
      iteration++;
      add(
        'view-' + String(iteration) + '.png',
        (round.focus ? '局部' : '回看') + ' T' + String(round.turn) + ' · ' + label,
        blob(run, png),
        true,
      );
    }
  }
  requireValid(assets.some((a) => a.picture) && new Set(assets.map((a) => a.path)).size === assets.length);
  const bounds = grid.bounds();
  if (!bounds) throw new Error('空存档');
  const { body, lanternSupport, potSupport } = measureQualityFacts(grid, registry) ?? {};
  const doubts = [];
  const pending = verified ? pendingVisualNotice(run) : undefined;
  if (pending) doubts.push(pending);
  if (lanternSupport) doubts.push('灯笼承托 ' + String(lanternSupport.count) + ' 处');
  if (potSupport) doubts.push('花盆承托 ' + String(potSupport.count) + ' 处');
  const placement = measurePlacementRisks(grid);
  if (placement.length) doubts.push('空地试放风险。' + placementHint(placement));
  if (assemblyGapHint(grid)) doubts.push('上下构件有断层');
  const size = ([0, 1, 2] as const).map((k) => bounds.max[k] - bounds.min[k] + 1).join(' × ');
  const route = run.route.rounds.findLast(
    (r) => r.version === version && r.draftVersion === version && r.archiveSha256 === digest,
  );
  const responded = rounds.filter((v) => v.responded);
  let travel = '';
  if (verified && route?.builtPassed && run.route.finalBuiltPassed) {
    const tour = studioRouteTour(grid, registry, route.points, measuresAlignment(run.visual.protocol) ? 'v6' : true);
    if (tour) {
      travel = tour.returnPassed ? '往返复测通过' : '去程复测通过';
      if (!tour.returnPassed) doubts.push('返程未通过');
      add('route.html', '实体动线导览（存档复算）', Buffer.from(tour.html), false);
    } else {
      travel = '去程需复核';
      doubts.push('按当前净空规则未走通，已隐藏导览');
    }
  }
  let pack: Publication['pack'];
  if (verified) {
    // 原件与派生件的验收分离。无法映射的存档仍可下载，绝不替换成近似方块。
    try {
      const { file, bytes, command, count, origin, size: dimensions } = studioPack(grid, digest);
      pack = { file, command, count, origin, size: dimensions };
      assets.push({ path: file, bytes, picture: false, label: 'Java 1.20.1 数据包（由存档生成）', sha256: sha(bytes) });
    } catch {
      pack = undefined;
    }
    if (pack) {
      const quantities = new Map<string, number>();
      for (const { state } of grid.cells()) quantities.set(state.name, (quantities.get(state.name) ?? 0) + 1);
      const rows = [...quantities].sort(([a, m], [b, n]) => n - m || a.localeCompare(b, 'en'));
      const csv = ['方块,格数', ...rows.map(([key, n]) => 'minecraft:' + key + ',' + String(n)), ''].join('\r\n');
      add('materials.csv', '原稿方块统计（按格计）', Buffer.from('\uFEFF' + csv), false);
    }
  }
  return {
    verified,
    version,
    assets,
    travel,
    ...(pack ? { pack } : {}),
    review: doubts.length ? '待复核 · ' + doubts.join('、') : '',
    shape: size + ' · ' + grid.size.toLocaleString('zh-CN') + ' 格',
    body: body
      ? [body.spanX, body.heightCells, body.spanZ].join(' × ') +
        ' · ' +
        String(body.cells) +
        '/' +
        String(body.totalCells) +
        ' 格，' +
        String(body.connectedComponents) +
        ' 组'
      : '无地上非流体格',
    response:
      String(responded.length) + '/' + String(rounds.length) + (responded.some((r) => r.panorama) ? ' · 含双全景' : ''),
    route: route
      ? (route.builtPassed ? '实测通过 · 仅实体' : route.passed ? '默认地表实测通过 · 仅实体未通过' : '实测未通过') +
        ' · ' +
        String(route.points.length) +
        ' 个点'
      : run.route.required
        ? '要求实测，缺同版记录'
        : '无同版实测',
  };
}

interface Entry {
  run: AgentEvidence;
  topic: string;
  round: string;
}
/** 只展示首行显式标注的短标题，避免截取需求正文、路径、联系方式或凭据。 */
function heading(run: AgentEvidence): string | undefined {
  if (run.issues.length) return;
  try {
    const first = source(run.dir, 'events.jsonl');
    const end = first.indexOf(10);
    const event = parseEvent(JSON.parse(first.toString('utf8', 0, end < 0 ? first.length : end)));
    if (event.type !== 'run.start' || event.runId !== run.runId) return;
    const { fed, fedSha256 } = event.body.task;
    if (fed.sha256 !== fedSha256) return;
    const line = blob(run, fed).toString('utf8', 0, 512).split(/\r?\n/u)[0]?.trim();
    const title = /^(?:#{1,2}\s+|(?:题目|标题|作品名)[：:]\s*)([\p{Script=Han}A-Za-z0-9· 「」《》、，。—-]{1,34})$/u
      .exec(line ?? '')?.[1]
      ?.trim();
    if (
      !title ||
      credentials.test(title) ||
      /(?:\d{6}|[a-z\d_-]{20}|密钥|密码|隐私|内部|保密|私人|私密|token|secret|api.key|password)/iu.test(title)
    )
      return;
    return title;
  } catch {
    return;
  }
}

function priority(run: AgentEvidence): number {
  if (run.issues.length) return 5;
  if (run.verified) return run.route.finalBuiltPassed ? 0 : run.route.finalPassed ? 1 : 2;
  return run.views.rounds.some((v) => v.responded && v.checked) ? 3 : 4;
}
function entry(run: AgentEvidence, dirs: readonly string[]): Entry {
  const topic = /^\d{8}-\d{6}-(.+)-[\da-f]{6,}$/iu.exec(run.runId ?? '')?.[1] ?? run.runId ?? '未知题目';
  const sourceDir = dirname(run.dir);
  const index = dirs.findIndex((d) => run.dir === resolve(d) || run.dir.startsWith(resolve(d) + '/'));
  const number = /^r(\d+)$/iu.exec(basename(sourceDir))?.[1] ?? String(index + 1);
  const round = basename(sourceDir) === 'runs' ? '独立委托' : '第 ' + number + ' 轮';
  return { run, topic: heading(run) ?? publicText(topic), round };
}

function fact(name: string, value: string): string {
  return '<div><dt>' + escape(name) + '</dt><dd>' + escape(value) + '</dd></div>';
}

function frame(id: string, asset: Asset): string {
  return (
    '<a class="frame" target="_blank" rel="noopener" href="' +
    id +
    '/' +
    asset.path +
    '">' +
    escape(asset.label) +
    '</a>'
  );
}

function gameGuide(id: string, item: Publication): string {
  const pack = item.pack;
  if (!pack) return '<p class="reason">无法完整导出 Java 1.20.1 结构，仅提供原始存档。</p>';
  // 整件以水平中心为基准，传送到模型记录里的地点时可以直接平移脚部坐标。
  const [x, y, z] = pack.origin;
  const [w, h, d] = pack.size;
  const anchor = [x + Math.floor(w / 2), y, z + Math.floor(d / 2)].join(', ');
  return `<details class="pack"><summary>导入游戏</summary><div class="install">
    <b>Java 版 1.20.1 · ${String(pack.count)} 个结构分片</b>
    <p class="reason">仅在全新的单人测试世界试放。命令会覆盖方块，不能一键撤销。请先备份，远离已有建筑。</p>
    <a class="bundle" download href="${id}/${escape(pack.file)}">下载数据包 ZIP ↓</a> · <a download href="${id}/materials.csv">方块统计 CSV ↓</a>
    <ol>
      <li>开启创造模式与命令。将 ZIP 原样放进这个世界的 <kbd>datapacks</kbd> 目录，进入世界后运行 <kbd>/reload</kbd>。</li>
      <li>飞到空旷区域中央，等周围区块载入。脚下所在层为底层，向上留足 ${String(h)} 格，水平范围 ${String(w)} × ${String(d)} 格。</li>
      <li>核对位置后手动执行一次</li>
    </ol>
    <code>${escape(pack.command)}</code>
    <p>当前位置对应原稿坐标 (${anchor})。导览中的坐标以此点平移。数据包只放置原稿方块，空白处不清场。方块更新、物理、容器内容及实际通行需在游戏内复核。CSV 按占用格统计，双格物件等需自行换算。</p>
  </div></details>`;
}

function show(entry: Entry, id: string, tmp: string, sums: string[]) {
  const { topic, round, run } = entry;
  let result: Publication | undefined;
  const totals = run.issues.length ? null : run.totals;
  let invalid = run.issues.length > 0;
  if (!invalid) {
    try {
      result = collect(run);
      if (run.status === 'delivered' && !result?.verified) invalid = true;
    } catch {
      invalid = true;
    }
  }
  const state = invalid ? 'invalid' : result?.verified ? 'verified' : 'failed';
  const status = invalid ? '核验未通过' : result?.verified ? '已核验交付' : result ? '未交付 · 草稿' : '未交付';
  const reason = invalid
    ? '记录或文件无法核准，已隐藏全部素材。'
    : run.stopReason
      ? reasons[run.stopReason]
      : run.status === 'interrupted'
        ? '运行中断或未结束'
        : run.status === 'undelivered'
          ? '尚无交付记录'
          : '';
  const assets = result?.assets ?? [];
  if (assets.length) mkdirSync(join(tmp, id));
  const downloads = assets
    .map((a) => {
      const path = id + '/' + a.path;
      writeFileSync(join(tmp, path), a.bytes, { flag: 'wx' });
      sums.push(a.sha256 + '  ' + path);
      return '<li><a href="' + path + '" download>' + escape(a.label) + ' ↓</a><code>' + a.sha256 + '</code></li>';
    })
    .join('');
  const pictures = assets.filter((a) => a.picture);
  const first = pictures[0];
  const title = escape(topic);
  const factLine = invalid
    ? ''
    : result?.travel.length
      ? result.travel
      : run.verified && run.route.finalPassed
        ? '默认地表动线通过'
        : '';
  const picture = first
    ? `<a href="${id}/${first.path}" class="primary" aria-label="查看${title}，${round}，${status}" target="_blank" rel="noopener"><img loading="lazy" src="${id}/${first.path}" alt="${title} · ${escape(first.label)}"></a>`
    : '<div class="placeholder">没有可公开的图像</div>';
  const download = result?.verified
    ? `<a class="archive" href="${id}/building.pgar" download aria-label="下载${title}，${round}的 PGAR 存档">PGAR ↓</a>`
    : '';
  const note = assets.find((a) => a.path === 'note.md');
  const tour = assets.some((a) => a.path === 'route.html')
    ? `<a href="${id}/route.html" class="tour" target="_blank" rel="noopener" aria-label="查看${title}，${round}的步行导览">步行导览 ↗</a>`
    : '';
  const noteLabel =
    run.delivery?.noteSource === 'model'
      ? '模型自述'
      : run.delivery?.noteSource === 'conformance-evidence'
        ? '交付说明'
        : '随附说明';
  const description = note
    ? `<details class="note"><summary>${noteLabel}</summary><pre>${escape(note.bytes.toString('utf8'))}</pre></details>`
    : '';
  const evidence = invalid
    ? '无法核实'
    : run.submit?.confirmed
      ? '提交已接受'
      : run.submit
        ? '未确认'
        : '无已接受的提交';
  const version = result ? 'v' + String(result.version) + (result.verified ? ' · 交付版' : ' · 末次带图响应草稿') : '';
  const metrics = [
    fact('提交', evidence),
    fact(
      '结算',
      totals
        ? (totals.costCny === null ? '未计费' : money(totals.costCny)) + ' · ' + String(totals.turns) + ' 轮'
        : '无结算记录',
    ),
    ...(result
      ? [
          fact('全范围 X × Y × Z', result.shape),
          fact('地上主连通体', result.body),
          fact('同版带图响应', result.response),
          fact('原始动线回执', result.route),
          ...(result.travel ? [fact('当前净空规则', result.travel)] : []),
        ]
      : []),
    fact('全程成功检查', String(run.checks.successful) + '/' + String(run.checks.total)),
    fact('全程带图响应', String(run.views.responded) + '/' + String(run.views.rendered)),
    fact(
      '全程动线通过',
      run.route.rounds.length
        ? String(run.route.rounds.filter((r) => r.passed).length) + '/' + String(run.route.rounds.length)
        : '未实测',
    ),
  ].join('');
  const html = `<article id="${id}" data-topic="${escape(topic)}" data-round="${round}" data-state="${state}" aria-labelledby="title-${id}">
    ${picture}
    <div class="caption">
      <div class="byline"><small>${id} · ${round}</small><strong>${status}${factLine ? ' · ' + factLine : ''}</strong></div>
      <div class="headline"><h2 id="title-${id}">${title}</h2>${download}</div>
      ${reason ? '<p class="reason">' + escape(reason) + '</p>' : ''}
      ${result?.review ? '<p class="reason caution">' + escape(result.review) + '</p>' : ''}
      <span class="shape">${escape(result?.shape ?? '')}</span><span class="version">${escape(version)}</span>
      <div class="info">${tour}${result?.verified ? gameGuide(id, result) : ''}${description}<details class="proof"><summary>实测与下载</summary>
        <dl>${metrics}</dl>
        <p class="meta">${escape(publicText(run.runId ?? '无有效编号'))} · ${escape(publicText(run.model ?? '未知模型'))}</p>
        <nav aria-label="各视角原图">${pictures.map((a) => frame(id, a)).join('')}</nav>
        ${downloads ? '<details><summary>文件和 SHA-256</summary><ul>' + downloads + '</ul></details>' : ''}
      </details></div>
    </div></article>`;
  return {
    html,
    state,
    cost: totals?.costCny ?? undefined,
    rank: invalid ? 5 : priority(run) + (result?.review ? 0.5 : 0),
  };
}

const css = `
:root{font:15px/1.6 system-ui,"PingFang SC","Microsoft YaHei",sans-serif;background:#f8f7f3;color:#202d2b;--green:#145b4f;--sub:#5d6a66;--paper:#f3efe7;--line:#d5d9d3;--rust:#974817}
*{box-sizing:border-box}
[hidden]{display:none!important}
body,p,h1,h2,h3,figure,dl,dd,ul,pre{margin:0}
h1,h2,.work-title{font-family:ui-serif,"Songti SC","STSong",serif;line-height:1.2;overflow-wrap:anywhere}
main{max-width:1710px;margin:auto;padding:0 clamp(15px,3.3vw,64px)}
.mast,.bar,.byline,.headline,.controls,.viewer-top,.actions,.info,.works,.tabs,.guide{display:flex;align-items:center;justify-content:space-between;gap:12px}
.mast{padding:24px 0}
h1{font-size:clamp(22px,2vw,34px);letter-spacing:.06em}
h1 span{color:var(--green);margin-right:.5em}
.mast p,small,.shape,.version,.bar output,.base,.tips,.pager,.item-index,.meta{color:var(--sub);font-size:13px;font-variant-numeric:tabular-nums}
.mast p a{margin-left:22px}
a,button,select{font:inherit;color:var(--green);text-underline-offset:4px;cursor:pointer;touch-action:manipulation}
button,select{border:1px solid var(--line);background:#fff;border-radius:8px;padding:7px 11px;font-size:14px;min-height:38px}
button:hover,button[aria-pressed=true],.archive:hover{background:var(--green);color:#fff;border-color:var(--green)}
button:disabled{opacity:.45;cursor:default}
:focus-visible{outline:3px solid #de7d30;outline-offset:3px}
#viewer{display:grid;grid-template-columns:minmax(0,1fr) clamp(305px,24vw,390px);border:1px solid var(--line);border-radius:18px;overflow:hidden;background:white}
.visual{display:grid;min-width:0;grid-template-columns:minmax(0,1fr);background:var(--paper)}
.visual.split{grid-template-columns:repeat(2,minmax(0,1fr));background:#ced2c9;gap:2px}
figure{position:relative;min-height:0;min-width:0;background:var(--paper);display:grid;grid-template-rows:minmax(0,1fr) auto}
.visual figure{min-height:min(66vh,730px)}
.canvas,.primary,.placeholder{display:grid;place-items:center;position:relative;min-width:0;min-height:0;background:var(--paper)}
.canvas{cursor:zoom-in;color:inherit;text-decoration:none}
#secondary .canvas{cursor:default}
.visual img,.primary img{position:absolute;width:100%;height:100%;object-fit:contain;display:block;inset:0}
figcaption{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:9px 16px;font-size:13px;background:#fff9;overflow-wrap:anywhere}
figcaption select{max-width:100%;width:100%;background:white}
figcaption a{white-space:nowrap}
aside{display:flex;flex-direction:column;padding:clamp(17px,1.9vw,34px);gap:16px;min-width:0}
.works,.actions{justify-content:flex-start;flex-wrap:wrap;gap:8px}
.works button{font-size:14px;min-width:40px}
.item-index{margin-left:auto;font:14px ui-monospace,monospace;color:var(--sub)}
.work-title{font-size:clamp(29px,2.6vw,46px);margin:9px 0;letter-spacing:.03em}
strong,.status{font-size:13px;font-weight:600;color:var(--green)}
article:not([data-state=verified]) strong,.draft,.reason{color:var(--rust)}
.actions a,.actions button,.archive{display:inline-flex;align-items:center;justify-content:center;min-height:40px;text-decoration:none;font-size:14px;white-space:nowrap}
.actions a{padding:7px 13px;border-radius:8px;background:var(--green);color:white}
.actions a:hover{background:#073b32}
.tour{color:var(--green);font-weight:600;text-decoration:none;padding:10px 0}
.tour:hover{text-decoration:underline}
#frames{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:7px;max-height:265px;padding:3px;overflow:auto;scrollbar-width:thin}
#frames button{background:var(--paper);position:relative;padding:0;border:2px solid transparent;border-radius:7px;overflow:hidden;aspect-ratio:4/3;min-height:0}
#frames button[aria-pressed=true]{border-color:var(--green)}
#frames button:hover{border-color:#54786e}
#frames img{display:block;width:100%;height:100%;object-fit:contain}
.controls{font-size:14px}
.controls button{padding:3px 11px;min-width:36px}
#angle{font-weight:600;font-size:14px;overflow-wrap:anywhere}
.tips{margin-top:auto}
.guide{margin:32px 0 16px;flex-wrap:wrap}
.guide h2{font-size:24px}
.guide output{font-size:14px;color:var(--sub);margin-left:8px}
.bar,.tabs{flex-wrap:wrap;gap:8px}
#cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,340px),1fr));align-items:start;gap:22px;scroll-margin-top:15px}
article{min-width:0;background:white;border:1px solid var(--line);border-radius:13px;overflow:hidden}
article.current{border-color:var(--green);box-shadow:0 0 0 1px var(--green)}
.primary,.placeholder{aspect-ratio:4/3;cursor:pointer}
.primary:focus-visible{outline-offset:-4px}
.placeholder{cursor:default;color:var(--sub)}
.caption{padding:15px 18px 12px}
.headline{margin:8px 0}
.headline h2{font-size:24px}
.archive{padding:4px 9px;border:1px solid #b8cec6;border-radius:8px;min-height:35px}
.reason{font-size:14px}
.version{display:block}
.byline{gap:6px;flex-wrap:wrap}
.info{margin-top:12px;border-top:1px solid var(--line);align-items:start;justify-content:start;flex-wrap:wrap;gap:2px 20px}
details{font-size:14px;min-width:0}
details[open]{width:100%}
.install{line-height:1.65;overflow-wrap:anywhere;padding:12px;background:#f8f7f3;border-radius:8px}
.install p{margin:8px 0}
.install ol{padding-left:1.4em;margin:9px 0}
.install li{padding:3px 0}
.install code{font-size:14px;padding:9px;background:#e4ece7;color:#16473e;user-select:all}
summary{cursor:pointer;padding:10px 0 5px;font-weight:600;color:var(--green)}
pre{font:inherit;line-height:1.8;white-space:pre-wrap;overflow-wrap:anywhere;max-height:300px;overflow:auto;background:#f8f7f3;padding:12px}
dl{font-size:13px}
dl>div{display:flex;justify-content:space-between;gap:10px;border-bottom:1px solid var(--line);padding:6px 0}
dt{color:var(--sub);flex:none}
dd{text-align:right;font-variant-numeric:tabular-nums}
.meta{margin:12px 0;overflow-wrap:anywhere}
nav{display:flex;gap:4px 12px;flex-wrap:wrap}
.frame{font-size:13px}
ul{padding:0;list-style:none}li{padding-top:10px}code{display:block;word-break:break-all;font-size:12px}
.base{margin:38px 0 28px;border-top:1px solid var(--line);padding-top:14px;display:grid;gap:9px}
dialog{margin:auto;padding:0;border:none;max-width:none;max-height:none;width:100vw;height:100dvh;background:#172321;color:#fff;overflow:auto}
dialog::backdrop{background:#172321}
dialog #viewer{border-radius:0;min-height:100%;background:inherit;color:inherit;display:flex;flex-direction:column;border:0}
dialog aside{order:-1;flex-direction:row;align-items:center;flex-wrap:wrap;justify-content:space-between;gap:8px;padding:10px 18px}
dialog aside>.intro{order:-1}
dialog #frames,dialog .tips,dialog .shape,dialog .detailsLink,dialog .open{display:none}
dialog .work-title{font:600 20px/1.3 system-ui;margin:0}
dialog .status,dialog .item-index,dialog #angle{color:#e2efe7}
dialog .draft{color:#ffbc94}
dialog .visual{flex:1;color:#1d302e}
dialog .visual figure{min-height:55dvh}
dialog .canvas{cursor:zoom-out}
dialog #angle{max-width:170px}
body:has(dialog[open]){overflow:hidden}
@media(max-width:980px){
 .mast p{font-size:12px}.mast p a{margin-left:8px}
 #viewer{grid-template-columns:minmax(0,1fr) 274px}
 aside{gap:13px}
 .visual figure{min-height:min(56vh,550px)}
 .visual.split{grid-template-columns:minmax(0,1fr);grid-template-rows:repeat(2,minmax(0,1fr))}
 .visual.split figure{min-height:300px}
 .tips{display:none}
 .actions button,.actions a{padding:6px 10px}
}
@media(max-width:740px){
 .mast{padding:15px 0}.mast p{font-size:0}.mast p a{font-size:14px}
 .mast h1{font-size:21px}
 #viewer{display:flex;flex-direction:column;border-radius:12px;overflow:hidden}
 .visual figure,.visual.split figure{min-height:0}
 .visual .canvas{aspect-ratio:4/3}
 figcaption{padding:5px 10px;font-size:12px}
 aside{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:11px 6px;padding:14px}
 .intro{grid-column:1;grid-row:1}
 .works{grid-column:2;grid-row:1;align-self:center;gap:5px;max-width:94px}
 .works button{padding:4px 10px;font-size:15px}
 .works span:not(.item-index){display:none}
 .item-index{width:100%;text-align:center}
 .work-title{font-size:27px;margin:5px 0}
 .status,.shape{font-size:12px}
 .actions,.controls,#frames{grid-column:1/-1}
 #frames{display:flex;overflow:auto;min-height:57px}
 #frames button{flex:none;width:68px;height:51px}
 .controls{gap:6px}
 .actions{gap:6px}
 .actions button,.actions a{font-size:13px;min-height:38px;padding:6px 10px}
 .bar,.tabs{width:100%;gap:5px}
 .tabs{display:grid;grid-template-columns:repeat(3,minmax(0,1fr)) auto}
 .tabs>*{font-size:13px;padding:5px;min-width:0;min-height:36px}
 .guide{margin:24px 0 12px;gap:10px}
 #cards{gap:14px}
 dialog aside{display:flex;padding:10px}
 dialog .visual .canvas{aspect-ratio:auto}
 dialog .visual figure{min-height:50dvh}
 dialog .visual.split figure{min-height:28dvh}
 dialog .work-title{font-size:17px}
 dialog .works{flex-wrap:nowrap;max-width:none}
 dialog .item-index{display:none}
 dialog .actions{width:100%;justify-content:space-between}
}
`;

const script = `
const $=id=>document.getElementById(id);
const cards=[...document.querySelectorAll("article")];
const filters=[...document.querySelectorAll(".tabs select")];
const viewer=$("viewer"), dialog=$("fullscreen"), split=$("split"), frames=$("frames"), pair=$("pair");
let works=[],active=null,index=0,comparing=false,choices=[],lastFocus;
const links=card=>[...card.querySelectorAll(".frame")];
const text=(card,selector)=>card.querySelector(selector).textContent;
const identity=card=>text(card,"h2")+" · "+card.dataset.round+" · "+text(card,"strong");
const caption=(card,link)=>identity(card)+" · "+link.textContent;
const loop=(n,count)=>(n%count+count)%count;
function updatePair(){
 const option=choices[pair.selectedIndex];
 if(!option)return;
 const {card,link}=option;
 $("comparePhoto").src=link.href;
 $("comparePhoto").alt=caption(card,link);
 $("compareSource").href=link.href;
}
function compare(enabled){
 comparing=enabled && choices.length>0;
 $("secondary").hidden=!comparing;
 $("visual").classList.toggle("split",comparing);
 split.setAttribute("aria-pressed",String(comparing));
 split.textContent=comparing?"结束对照":"并排对照";
 if(comparing)updatePair();
}
function angle(i){
 const list=links(active);
 index=loop(i,list.length);
 const link=list[index];
 $("photo").src=link.href;
 $("photo").alt=caption(active,link);
 $("mainPhoto").href=link.href;
 $("original").href=link.href;
 $("angle").textContent=link.textContent;
 $("count").textContent=(index+1)+" / "+list.length;
 for(const [j,button] of [...frames.children].entries())button.setAttribute("aria-pressed",String(j===index));
 const target=frames.children[index];
 if(target && !dialog.open){
   if(frames.scrollWidth>frames.clientWidth)frames.scrollLeft=target.offsetLeft-frames.offsetLeft;
   else if(frames.scrollHeight>frames.clientHeight)frames.scrollTop=target.offsetTop-frames.offsetTop;
 }
}
function selectWork(card){
 if(!card)return;
 if(active)active.classList.remove("current");
 active=card;card.classList.add("current");
 const list=links(card);
 $("title").textContent=text(card,"h2");
 $("position").textContent=(works.indexOf(card)+1)+" / "+works.length;
 $("status").textContent=card.dataset.round+" · "+text(card,"strong");
 $("status").classList.toggle("draft",card.dataset.state!=="verified");
 $("shape").textContent=text(card,".shape");
 $("caution").textContent=card.querySelector(".caution")?.textContent || "";
 $("install").hidden=!card.querySelector(".pack");
 $("mainDownload").hidden=!card.querySelector(".archive");
 if(!$("mainDownload").hidden)$("mainDownload").href=card.querySelector(".archive").href;
 else $("mainDownload").removeAttribute("href");
 const map=card.querySelector(".tour");
 $("tourLink").hidden=!map;
 if(map)$("tourLink").href=map.href;
 else $("tourLink").removeAttribute("href");
 $("back").disabled=$("forward").disabled=works.length<2;
 $("prev").disabled=$("next").disabled=list.length<2;
 const restoreFocus=frames.contains(document.activeElement);
 frames.replaceChildren();
 for(const [i,link] of list.entries()){
   const button=document.createElement("button");
   const photo=new Image();
   photo.alt="";photo.loading="lazy";photo.src=link.href;
   button.title=link.textContent;button.setAttribute("aria-label",link.textContent);
   button.append(photo);button.onclick=()=>angle(i);frames.append(button);
 }
 angle(0);
 if(restoreFocus)frames.firstElementChild.focus({preventScroll:true});
 choices=[];pair.replaceChildren();
 for(const item of [card,...works.filter(w=>w!==card&&w.dataset.topic===card.dataset.topic)]){
   const group=document.createElement("optgroup");
   group.label=identity(item);
   for(const link of links(item)){
     const option=new Option(item.id+" · "+item.dataset.round+" · "+(item.dataset.state==="verified"?"交付":"草稿")+" · "+link.textContent,String(choices.length));
     group.append(option);choices.push({card:item,link});
   }
   pair.append(group);
 }
 const other=list.findIndex((a,i)=>i>0&&a.textContent.includes("西北轴测"));
 pair.selectedIndex=other>0?other:Math.min(1,choices.length-1);
 split.disabled=choices.length<2;
 compare(comparing&&!split.disabled);
}
function refresh(){
 let n=0;
 for(const card of cards){
   card.hidden=filters.some(f=>f.value&&f.value!==card.dataset[f.name]);
   if(!card.hidden)n++;
 }
 $("shown").textContent=n?"显示 "+n+" / "+cards.length:"没有符合筛选的记录";
 works=cards.filter(c=>!c.hidden&&c.querySelector(".primary"));
 viewer.hidden=!works.length;
 selectWork(works.includes(active)?active:works[0]);
}
function focusWork(card){
 selectWork(card);
 $("title").focus({preventScroll:true});
 $("home").scrollIntoView({block:"start"});
}
function move(delta){
 if(works.length<2)return;
 selectWork(works[loop(works.indexOf(active)+delta,works.length)]);
}
function expand(){
 if(dialog.open){dialog.close();return}
 if(!dialog.showModal){$("original").click();return}
 lastFocus=document.activeElement;
 dialog.append(viewer);
 $("close").hidden=false;
 dialog.showModal();
 $("close").focus();
}
dialog.onclose=()=>{
 $("home").append(viewer);$("close").hidden=true;
 if(lastFocus)lastFocus.focus({preventScroll:true});
};
$("expand").onclick=expand;
$("close").onclick=()=>dialog.close();
$("mainPhoto").onclick=e=>{if(!e.metaKey&&!e.ctrlKey&&!e.shiftKey){e.preventDefault();expand()}};
$("back").onclick=()=>move(-1);
$("forward").onclick=()=>move(1);
$("prev").onclick=()=>angle(index-1);
$("next").onclick=()=>angle(index+1);
$("install").onclick=()=>{
 const info=active.querySelector(".pack");
 if(info){info.open=true;info.querySelector("summary").focus();info.scrollIntoView({block:"start"})}
};
$("details").onclick=()=>{
 const info=active.querySelector(".note")||active.querySelector(".proof");
 info.open=true;info.querySelector("summary").focus();
};
split.onclick=()=>compare(!comparing);
pair.onchange=updatePair;
for(const card of cards){
 const open=card.querySelector(".primary");
 if(!open)continue;
 open.onclick=e=>{if(!e.metaKey&&!e.ctrlKey&&!e.shiftKey){e.preventDefault();focusWork(card)}};
}
document.addEventListener("keydown",e=>{
 if(e.altKey||e.ctrlKey||e.metaKey||e.shiftKey||e.defaultPrevented||e.target.closest("select,textarea,input,details")||viewer.hidden)return;
 const card=e.target.closest("article");
 const delta=e.key==="ArrowRight"||e.key==="ArrowDown"||e.key==="j"?1:-1;
 if(card){
  if(!["ArrowLeft","ArrowRight","ArrowDown","ArrowUp","j","k"].includes(e.key))return;
  e.preventDefault();
  const items=cards.filter(c=>!c.hidden);
  const target=items[loop(items.indexOf(card)+delta,items.length)];
  (target.querySelector(".primary")||target.querySelector("summary")).focus();
  if(target.querySelector(".primary"))selectWork(target);
  return;
 }
 if(!dialog.open && !e.target.closest("#viewer") && viewer.getBoundingClientRect().bottom<60)return;
 if(["ArrowRight","ArrowLeft"].includes(e.key))angle(index+delta);
 else if(["ArrowUp","ArrowDown","j","k"].includes(e.key))move(delta);
 else if(e.key==="f")expand();
 else return;
 e.preventDefault();
});
for(const field of filters)field.onchange=refresh;
$("reset").onclick=()=>{for(const field of filters)field.selectedIndex=0;if(active)active.classList.remove("current");active=null;refresh()};
refresh();
`;

function options(entries: Entry[], key: 'topic' | 'round'): string {
  return [...new Set(entries.map((e) => e[key]))]
    .sort(compare)
    .map((s) => '<option>' + escape(s) + '</option>')
    .join('');
}
function compare(a: string, b: string): number {
  return a.localeCompare(b, 'zh-CN', { numeric: true });
}
function page(entries: Entry[], cards: ReturnType<typeof show>[], lighting = false): string {
  const csp =
    "default-src 'none'; img-src 'self' file:; script-src " +
    cspHash(script) +
    '; style-src ' +
    cspHash(css) +
    "; base-uri 'none'; form-action 'none'";
  const costs = cards.flatMap((c) => (c.cost === undefined ? [] : [c.cost]));
  const verified = cards.filter((c) => c.state === 'verified').length;
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<title>建造实测画廊 · 拼图花园</title><style>${css}</style></head>
<body><main><header class="mast"><h1><span>拼图花园</span>建筑作品集</h1>
<p>核验交付 ${String(verified)} / ${String(cards.length)}${lighting ? '<a href="../lighting/index.html">光环境对照 ↗</a>' : ''}<a href="#collection">全部作品 ↓</a></p></header>
<div id="home"><section id="viewer" hidden aria-labelledby="title">
<div class="visual" id="visual">
<figure><a class="canvas" id="mainPhoto" target="_blank" rel="noopener" aria-label="切换大图"><img alt="" id="photo"></a>
<figcaption><span id="count"></span><a id="original" target="_blank" rel="noopener">打开原图 ↗</a></figcaption></figure>
<figure id="secondary" hidden><div class="canvas"><img alt="" id="comparePhoto"></div>
<figcaption><select id="pair" aria-label="选择同题作品和对照视角"></select><a id="compareSource" target="_blank" rel="noopener">原图 ↗</a></figcaption></figure>
</div>
<aside>
<div class="works"><button id="back" aria-label="上一件作品" aria-keyshortcuts="ArrowUp" title="上一件作品">←<span> 上一件</span></button><button id="forward" aria-label="下一件作品" aria-keyshortcuts="ArrowDown" title="下一件作品"><span>下一件 </span>→</button><span class="item-index" id="position"></span></div>
<div class="intro" aria-live="polite"><p class="status" id="status"></p><h2 class="work-title" id="title" tabindex="-1"></h2><p id="shape" class="shape"></p><p id="caution" class="reason"></p></div>
<div class="controls"><button id="prev" aria-label="上一视角" aria-keyshortcuts="ArrowLeft">‹</button><p id="angle" aria-live="polite"></p><button id="next" aria-label="下一视角" aria-keyshortcuts="ArrowRight">›</button></div>
<div id="frames" aria-label="全部视角" role="group"></div>
<div class="actions"><a id="mainDownload" download>PGAR ↓</a><button class="detailsLink" id="install" hidden>导入游戏</button><a id="tourLink" target="_blank" rel="noopener" hidden>步行导览 ↗</a><button id="split" aria-pressed="false">并排对照</button><button class="open" id="expand" aria-keyshortcuts="f">大图 ↗</button><button id="close" hidden>关闭</button><button class="detailsLink" id="details">查看说明</button></div>
<p class="tips">← → 切换视角 · ↑ ↓ 切换作品<br>F 放大查看 · Esc 关闭大图</p>
</aside></section></div>
<section id="collection" aria-label="全部作品">
<div class="guide"><div class="bar"><h2>全部作品</h2><output id="shown" aria-live="polite"></output></div>
<div class="tabs">
<select name="topic" aria-label="题目"><option value="">全部题目</option>${options(entries, 'topic')}</select>
<select name="round" aria-label="轮次"><option value="">全部轮次</option>${options(entries, 'round')}</select>
<select name="state" aria-label="交付状态"><option value="">全部状态</option><option value="verified">核验交付</option><option value="failed">未交付</option><option value="invalid">核验未通过</option></select>
<button id="reset">重置</button></div></div>
<div id="cards">${cards.map((c) => c.html).join('\n')}</div></section>
<footer class="base">
<p>全范围按 X 宽、Y 高、Z 深计，含地坪。主连通体取地上非流体格中六面相接的最大一组。带图响应列出收到后续回复的看图次数和总次数。</p>
<p>核验表示本地记录与原件一致。步行导览按存档复算最短路径，未核实游戏内通行。未交付草稿只展示可追溯的回看图。下载的施工代码请在沙箱中检查。</p>
<p>已结算 ${String(costs.length)} 次，共 ${costs.length ? money(costs.reduce((a, b) => a + b, 0)) : '—'} <a download href="SHA256SUMS">下载文件校验清单</a></p>
</footer></main>
<dialog id="fullscreen" aria-label="大图查看"></dialog><script>${script}</script></body></html>`;
}

/** 只接受空或不存在的输出目录。数据核验结束后在同级暂存并一次发布。 */
export function buildStudioGallery(
  dirs: readonly string[],
  out: string,
): { runs: number; verified: number; file: string } {
  return buildStudioExhibition(dirs, out).gallery;
}

/** 每条运行只还原一次模型请求。外部不能传入自报的验真结果，发布时仍检查所有原件字节。 */
export function buildStudioExhibition(
  dirs: readonly string[],
  out: string,
): {
  evidence: EvidenceReport;
  gallery: { runs: number; verified: number; file: string };
  linkLighting: () => void;
} {
  if (!dirs.length || !out.trim()) throw new Error(usage);
  const target = resolve(out);
  function assertEmpty(): void {
    const existing = lstatSync(target, { throwIfNoEntry: false });
    if (existing && (!existing.isDirectory() || readdirSync(target).length))
      throw new Error('输出位置必须是新目录或空目录。');
  }
  assertEmpty();
  const evidence = analyzeAgentRuns(dirs);
  const entries = evidence.runs
    .map((r) => entry(r, dirs))
    .sort(
      (a, b) =>
        priority(a.run) - priority(b.run) ||
        compare(b.round, a.round) ||
        compare(a.topic, b.topic) ||
        compare(a.run.runId ?? '', b.run.runId ?? ''),
    );
  mkdirSync(dirname(target), { recursive: true });
  const tmp = mkdtempSync(join(dirname(target), '.gallery-'));
  try {
    const sums: string[] = [];
    const cards = entries
      .map((e, i) => show(e, 'A' + String(i + 1).padStart(3, '0'), tmp, sums))
      .sort((a, b) => a.rank - b.rank);
    writeFileSync(join(tmp, 'SHA256SUMS'), sums.length ? sums.join('\n') + '\n' : '');
    writeFileSync(join(tmp, 'index.html'), page(entries, cards));
    assertEmpty();
    renameSync(tmp, target);
    return {
      evidence,
      linkLighting() {
        const changed = join(target, '.lighting-index.tmp');
        writeFileSync(changed, page(entries, cards, true), { flag: 'wx' });
        renameSync(changed, join(target, 'index.html'));
      },
      gallery: {
        runs: cards.length,
        verified: cards.filter((c) => c.state === 'verified').length,
        file: join(target, 'index.html'),
      },
    };
  } catch (error) {
    rmSync(tmp, { recursive: true, force: true });
    throw error;
  }
}

export function studioGalleryCli(args: readonly string[], print: (message: string) => void = console.log): number {
  let input;
  try {
    input = parseArgs({
      args: [...args],
      options: { out: { type: 'string', multiple: true }, help: { type: 'boolean', short: 'h' } },
      allowPositionals: true,
    });
  } catch {
    print(usage);
    return 2;
  }
  if (input.values.help) {
    print(usage);
    return 0;
  }
  const { out } = input.values;
  if (out?.length !== 1 || !out[0]?.trim() || !input.positionals.length || input.positionals.some((s) => !s.trim())) {
    print(usage);
    return 2;
  }
  try {
    const result = buildStudioGallery(input.positionals, out[0]);
    print('运行 ' + String(result.runs) + ' 次，核验交付 ' + String(result.verified) + ' 次。画廊 ' + result.file);
    return 0;
  } catch (error) {
    print('画廊生成失败。' + (error instanceof Error ? error.message : '请检查输入和输出目录。'));
    return 1;
  }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = studioGalleryCli(process.argv.slice(2));

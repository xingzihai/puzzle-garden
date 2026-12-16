/** 只核验评选记录能否追溯。题意、视觉强弱与空间逻辑由模型判断。 */
export interface ConceptStage {
  readonly turn: number;
  readonly proposals: string;
  readonly winner?: '甲' | '乙';
}

type Step =
  | { readonly ok: false; readonly message: string }
  | { readonly ok: true; readonly message: string; readonly stage: ConceptStage };

const PROPOSE =
  '每项单独一行，以【甲形】【甲用】【乙形】【乙用】分别起头。形写远处可辨的主形与空隙，用写人如何抵达并参与本题特有的活动。';

export const FOCUS_DESIGN_BRIEF =
  '首轮两席分开看形、用。形写斜看时最大两块的比例、错位和打开的空隙，换个方向还看得出什么？用写从必经站位面朝哪里，视野中两件有体积的实物以怎样不同的状态留下动作痕迹。只靠名字、人物或小于一格的道具才能读懂就换案。决选把可见关系分别写进远认、近读。';

const CHOOSE = `每项单独一行，以以下标记起头，每行约 60 字。
【淘汰】先写甲或乙，再写遮住题名、招牌和点缀后更像什么，哪个结构造成误读。
【保留】先写另一案的甲或乙，再写它凭何更易辨认，关键活动如何塑造主体。
【远认】从两条来向、缩成小图也认得的主体关系和位置。为它留出背景和视线。
【近读】从必经站位同时可见的两件实物，如何让人推断刚发生的动作和下一步操作。
【误认】保留案仍可能被认成什么，哪个形状抢眼，如何夺回视线。
随后约定完整外包尺寸、边饰与顶部余量、主要空间和停留点的脚部坐标。`;

export const STUDIO_CONCEPTS = `【竞案】第一轮只调用 write_design，自拟两种在体量组织和玩家体验上都截然不同的方案。控制在 250 字内。先不投票。\n${PROPOSE}

【决选】收到竞案回执后另起一轮只调用 write_design。站在陌生玩家的角度，比较哪个方案让人一眼猜中用途，走进去又能接着读懂。如果两案去掉附加物都能轻易换题，重提两案。否则只提交以下决选记录与胜案设计。\n${CHOOSE}`;

export const SCREENED_CONCEPTS = `【竞案】第一轮只调用 write_design，四行共约 300 字。独立评委将拿掉题名、标志和附加物复查主体，可能一次退回两案。甲乙在轮廓、空隙和人的使用方式上都要不同。每案给出两件在同一站位看得到、能说明前因后果的实物。主形的尺度足以在缩略图中读到，室内也能看到同一结构的另一面。
${PROPOSE}

【决选】收到评委意见后另起一轮只调用 write_design，依票决保留一案，双退则重提。评委缺席或返回无效时，自己按上述标准淘汰一案。不要把两案拼在一起。
${CHOOSE}

【先定视线】先把使用处的站位、面向、手边的物件与隔着一段距离的活动背景排出来，留够视距。再从两条来向看主体的轮廓、比例和穿透的光。最后用次要体量包围需要遮蔽的部分。别让连续大屋面或高墙把题目独有的空间完全盖住。先画出能一眼读懂的剪影再刻画材质，主动消除另一种更抢眼的读法。一个小符号即使被看错，作品本身仍要能说明用途。施工先实现这些关系，第一稿就要可走可用。全局尺寸、函数与关键坐标写清，留给改稿时局部调整。`;

export function conceptHint(stage?: ConceptStage): string {
  if (!stage) return '先用 write_design 提两案。' + PROPOSE;
  if (!stage.winner)
    return '另起一轮用 write_design 决选，逐行写【淘汰】【保留】【远认】【近读】【误认】。两案都弱可重提。';
  return stage.winner + '案入选。下一轮 write_code 施工，再 check_code。';
}

const FORMS = ['甲形', '甲用', '乙形', '乙用'];
const PREDICTIONS = ['远认', '近读', '误认'];
const PICK = ['淘汰', '保留', ...PREDICTIONS];
const normalize = (s: string): string =>
  s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '');

function reject(reason: string, choosing: boolean): Step {
  return { ok: false, message: reason + '请用 write_design 重写本步。' + (choosing ? CHOOSE : PROPOSE) };
}

/** 同一次响应的多次调用不能越过评选。再次竞案会清除上次胜案。 */
export function conceptStep(content: string, turn: number, previous?: ConceptStage): Step {
  if (previous && previous.turn >= turn) {
    return { ok: false, message: '本轮已记录，先读回执。' + conceptHint(previous) };
  }
  const fields = new Map<string, string>();
  for (const row of content.matchAll(/[^\n]+/gu)) {
    const line = row[0];
    const match = /^【([^】]+)】[:：*\s]*(.*)$/u.exec(line.trim().replace(/^[#* -]+/u, ''));
    if (!match) continue;
    const [, key = '', value = ''] = match;
    if (!FORMS.includes(key) && !PICK.includes(key)) continue;
    if (fields.has(key)) return reject('【' + key + '】重复。', PICK.includes(key) && !!previous);
    // visualPredictions 只读前 1800 个字符，每条至多带入 90 字。不要在后续回合丢掉半句承诺。
    if (
      previous &&
      PREDICTIONS.includes(key) &&
      (row.index + line.trimEnd().length > 1800 || Array.from(value).length > 90)
    ) {
      return reject('预测请放在决选开头，每条不超 90 字。', true);
    }
    fields.set(key, value);
  }
  const choosing = !!previous && !FORMS.some((key) => fields.has(key));
  if (!choosing && PICK.some((key) => fields.has(key))) return reject('竞案与决选要分两轮。', false);
  const unique = new Set<string>();
  for (const key of choosing ? PICK : FORMS) {
    let value = fields.get(key) ?? '';
    if (key === '淘汰' || key === '保留') {
      if (!/^[甲乙]/u.test(value)) return reject('【' + key + '】首字要指明甲或乙。', true);
      value = value.replace(/^[甲乙](?:方?案)?/u, '');
    }
    const text = normalize(value);
    if (!text) return reject('缺少【' + key + '】的内容。', choosing);
    if (unique.has(text)) return reject('【' + key + '】与其他项重复，需独立说明。', choosing);
    unique.add(text);
  }
  if (!choosing) {
    const stage = { proposals: content, turn };
    return { ok: true, stage, message: '两案已记录。' + conceptHint(stage) + '\n' + CHOOSE };
  }
  const winner = fields.get('保留')?.[0];
  if ((winner !== '甲' && winner !== '乙') || fields.get('淘汰')?.[0] === winner) {
    return reject('请淘汰一案，保留另一案。', true);
  }
  const stage: ConceptStage = { proposals: previous.proposals, turn, winner };
  return { ok: true, stage, message: conceptHint(stage) };
}

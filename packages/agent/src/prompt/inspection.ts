/** 对应已经送达本轮模型的实图。视角可核实，解读是否正确仍交给独立盲评。 */
export const INSPECTION_PROMPT = `走通后看同版全景与 interior，收到图再调用 write_design 复核。仅写四行，保留箭头，填亲眼看见的细节。两外景写实际不同视角名，至少一个 iso。
【复核】保留或返工（二选一）
【远认】iso-se 具体部位与形状→不读题会猜什么
【误认】iso-nw 最像别的用途的轮廓→能排除误认的可见差异或缺口
【近读】interior 位置和物件→相关的另一件实物→谁正做什么
看不见就写遮挡和缺口。主题被抢、活动看不明就选返工并改最弱处，改稿重走、重拍、重核。保留后才可提交。`;

type Inspection =
  | { ok: false; error: string }
  | { ok: true; decision: 'keep' | 'revise' | 'pending'; far: string; confusion: string; activity: string };

function invalid(error: string): Inspection {
  return { ok: false, error };
}

function key(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

function evidence(line: string | undefined): { view: string; line: string; text: string; steps: string[] } | undefined {
  if (!line) return;
  const match = /^([a-z-]+)[：:\s，,]*(.+)$/iu.exec(line);
  if (!match?.[1] || !match[2]) return;
  const text = match[2].trim();
  return { view: match[1].toLowerCase(), line, text, steps: text.split(/→|[-=]>/u).map(key) };
}

/**
 * views 仅包含这一稿在之前回合已收到的无裁切视角。interior 还须来自这稿实测的行走路线。
 * 不靠图名或自评分推断达标。每条观察必须把实物和解读分开，不能整行照搬计划。
 */
export function parseInspection(
  content: string,
  views: readonly string[],
  predictions = '',
  allowPending = false,
  alternativeDivider = false,
): Inspection {
  const fields = new Map<string, string>();
  for (const row of content.normalize('NFKC').split(/\r?\n/u)) {
    const line = row
      .trim()
      .replace(/^[#* -]+/u, '')
      .replace(/\*+/gu, '');
    if (!line) continue;
    const field = /^【(复核|远认|误认|近读)】[：:\s]*(.+)$/u.exec(line);
    if (!field?.[1] || !field[2] || fields.has(field[1])) {
      return invalid('复核只写【复核】【远认】【误认】【近读】各一行，勿重复。');
    }
    fields.set(field[1], field[2].trim());
  }
  const decision = fields.get('复核')?.replace(/[。.]$/u, '');
  if (decision !== '保留' && decision !== '返工' && !(allowPending && decision === '待核'))
    return invalid('【复核】后只填保留或返工，二选一。');
  const far = evidence(fields.get('远认'));
  const confusion = evidence(fields.get('误认'));
  const activity = evidence(fields.get('近读'));
  const outside = views.filter((v) => v !== 'cutaway' && v !== 'interior');
  if (
    !far ||
    !confusion ||
    !outside.includes(far.view) ||
    !outside.includes(confusion.view) ||
    far.view === confusion.view ||
    !(far.view.startsWith('iso-') || confusion.view.startsWith('iso-'))
  ) {
    return invalid('远认与误认各写一个本稿已经收到的不同外景名，至少一个 iso。可用 ' + outside.join('、'));
  }
  if (activity?.view !== 'interior' || !views.includes('interior')) {
    return invalid('【近读】须以 interior 开头，对照本稿实测路线拍到的室内画面。');
  }
  const prior = key(predictions);
  const observations = new Set<string>();
  for (const [label, item, count] of [
    ['远认', far, 2],
    ['误认', confusion, 2],
    ['近读', activity, 3],
  ] as const) {
    const { text } = item;
    // 两项外景有时用一个分号分隔实物和判断。仍需逐项核对，不放宽近景的三段独立证据。
    const clauses = alternativeDivider && count === 2 && item.steps.length === 1 ? text.split(';') : [];
    const steps = clauses.length === 2 && clauses.every((s) => key(s).length >= 4) ? clauses.map(key) : item.steps;
    if (steps.length < count || steps.some((s) => !s) || new Set(steps).size !== steps.length) {
      return invalid('【' + label + '】请用 → 分开不同的实物与解读。近读须写两件实物和活动。');
    }
    if (
      steps
        .slice(0, count - 1)
        .some((step) => /^(?:\d+分?|成功|符合|通过|达标|完美|清楚|清晰|很好|优秀|良好|无|保留|ok|pass)$/u.test(step))
    ) {
      return invalid('【' + label + '】箭头前写图中实物或遮挡，不能只填分数和评价。');
    }
    const normalized = key(text);
    if (observations.has(normalized) || prior.includes(normalized) || key(INSPECTION_PROMPT).includes(normalized)) {
      return invalid('【' + label + '】与计划、提示或另一条观察重复，请重读这一视角。');
    }
    observations.add(normalized);
  }
  return {
    ok: true,
    decision: decision === '保留' ? 'keep' : decision === '返工' ? 'revise' : 'pending',
    far: far.line,
    confusion: confusion.line,
    activity: activity.line,
  };
}

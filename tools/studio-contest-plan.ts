import { assertTaskPath, extractTaskBody } from '@pg/agent/task-body';
import { readFileSync, lstatSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';

/** 变化的是独立构思的切入点。每位建造者仍需要解决全部原始要求。 */
export const approaches = {
  A: '从人的活动顺序构思。把来时最先注意到的地方、经过的空间和最终停留处组织成能被看懂的整体；让外观读得出内部生活。落脚点、视线和真实可操作性要一起验证。',
  B: '从远处最有辨识度的形象和负空间构思。先在脑中绕到相反侧，两个方向应各自有完整构图。让有用途的空间支持这一形象，检查近处收口、隐蔽边和实际行走。',
  C: '从环境、工艺和使用者的经历构思。把有因果关系的使用痕迹连成视觉线索，让近景细节和整体比例相互呼应。主动核查薄弱一侧、接缝和材料在转角的延续。',
} as const;
export type Original = keyof typeof approaches;
export type EntryId = Original | 'R';
export function contestTask(path: string): string {
  const full = resolve(path);
  assertTaskPath(full);
  const stat = lstatSync(full);
  if (!stat.isFile() || realpathSync(full) !== full || stat.size > 512 * 1024 || !/\.(md|txt)$/iu.test(full))
    throw new Error('需要可读取的 Markdown 或纯文本需求文件。');
  const raw = readFileSync(full, 'utf8');
  const fed = /\.txt$/iu.test(full) ? raw.trim() : extractTaskBody(raw).text.trim();
  if (!fed || fed.length > 9000) throw new Error('多方案需求正文须为 1–9000 个字符，预留独立评审与精修意见空间。');
  return fed;
}

export function originalBrief(task: string, id: Original): string {
  return (
    task +
    '\n\n【独立创作】以下是构思方法，所有取舍服从上面的玩家需求。' +
    approaches[id] +
    '\n先想三种差异足够大的解法，舍去换个题名照样成立的平庸版本。写下最关键的两处识别线索，从两个不同方向核验它们。交稿前逐条核对玩家的硬性要求。主动找出一种看似通过自动门槛、实则违背体验的情况，借助现有工具验证；不以叙述代替实物。'
  );
}

export function contestBudget(
  cny: number,
  count: 2 | 3,
  blind = false,
): { candidate: number; critic: number; revision: number; total: number; look?: number } {
  const total = Math.round(cny * 100);
  const reserve = blind ? (count + 1) * 12 : 0;
  const cents = total - reserve;
  const basis = count * 185 + 165 + 40;
  if (
    !Number.isFinite(cny) ||
    Math.abs(cny * 100 - total) > 1e-7 ||
    cents < count * 110 + 120 + 30 ||
    cents > basis * 1.8
  )
    throw new Error(
      '总预算需精确到分，范围为 ¥' +
        String((count * 110 + 150 + reserve) / 100) +
        '–' +
        String((basis * 1.8 + reserve) / 100) +
        '。',
    );
  const critic = Math.max(15, Math.floor((cents * 20) / basis));
  const candidate = Math.floor(((cents - 2 * critic) * 185) / (basis - 40));
  return {
    candidate: candidate / 100,
    critic: critic / 100,
    revision: (cents - 2 * critic - candidate * count) / 100,
    total: total / 100,
    ...(blind ? { look: 0.12 } : {}),
  };
}

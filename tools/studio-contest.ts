/** 多方案 Studio。每个建造分支都通过同一个 agent CLI 执行，评审不持有施工工具。 */
import { copyFileSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { gatesSchema, type GateConfig } from '@pg/agent/gates';
import { loadConfigFromProcess } from '@pg/config';
import { PRICING } from '@pg/llm/pricing';
import { z } from 'zod';

import { angles, artifact, inspectEntry, save, sha, verifiedBytes, type Entry } from './studio-contest-evidence.ts';
import { improves, judge, revisionBrief, type Round } from './studio-contest-judge.ts';
import { contestPage, type ContestPageData } from './studio-contest-page.ts';
import { contestBudget, contestTask, originalBrief, type EntryId, type Original } from './studio-contest-plan.ts';
import { firstImpression } from './studio-impression.ts';
import { reserveStudioSlot, STUDIO_BUSY, type StudioSlot } from './studio-load-limit.ts';
import { createStudioProject, runAgent } from './studio.ts';

const help = `npm run studio:contest -- <任务.md 或 需求.txt> --max-cny <总预算> [--candidates 2|3] [--gates 文件] [--out 新目录] [--blind] [--serial]
两案建议 ¥5.75，三案建议 ¥7.60。每案独立建造，另含两次独立视觉评审和一次局部精修的预算。
--blind 对每份合格稿另开无题面八图评议，建议总额 ¥6.11 / ¥8.08。--serial 每次只用一个建造名额。
需要 PG_LIVE_CONFIRM=1 和官方 DeepSeek 配置。会发送任务、原稿回图与实测摘要。不会自动重试失败的评审。
默认使用本机渲染资源。结束后打开工程目录下的 index.html。仅供选稿，仍需人工复核和游戏验证。`;

interface Plan {
  serial: boolean;
  budget: ReturnType<typeof contestBudget>;
  task: string;
  gates: GateConfig | null;
  ids: Original[];
  out: string | undefined;
}
export function parseContest(args: readonly string[]): Plan {
  const {
    values: v,
    positionals,
    tokens,
  } = parseArgs({
    args: [...args],
    allowPositionals: true,
    tokens: true,
    options: {
      'max-cny': { type: 'string' },
      blind: { type: 'boolean' },
      serial: { type: 'boolean' },
      candidates: { type: 'string' },
      gates: { type: 'string' },
      out: { type: 'string' },
    },
  });
  const opts = tokens.filter((t) => t.kind === 'option');
  if (
    new Set(opts.map((t) => t.name)).size !== opts.length ||
    positionals.length !== 1 ||
    !positionals[0] ||
    v.out?.trim() === '' ||
    !['2', '3'].includes(v.candidates ?? '2')
  )
    throw new Error('需要一份题目和 2 或 3 个独立方案，各选项不可重复。');
  const count = v.candidates === '3' ? 3 : 2;
  if (!/^\d+(?:\.\d{1,2})?$/u.test(v['max-cny'] ?? '')) throw new Error('请明确提供以元为单位的总预算。');
  const budget = contestBudget(Number(v['max-cny']), count, v.blind);
  const task = contestTask(positionals[0]);
  let gates = null;
  if (v.gates !== undefined) {
    const path = resolve(v.gates);
    const stat = lstatSync(path);
    if (!stat.isFile() || realpathSync(path) !== path || stat.size > 512 * 1024) throw new Error('门槛文件无效。');
    gates = gatesSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
  }
  const ids: Original[] = count === 3 ? ['A', 'B', 'C'] : ['A', 'B'];
  return { serial: !!v.serial, budget, task, gates, ids, out: v.out };
}

type Session = Pick<Plan, 'task' | 'gates' | 'budget'> & {
  root: string;
  entries: Entry[];
  rounds: Round[];
  extraCny: number;
  fd?: number | undefined;
};
async function generate(s: Session, id: EntryId, brief: string, cap: number, parent: Entry | null, fd?: number) {
  const dir = join(s.root, id);
  const req = join(s.root, id + '.txt');
  const runs = join(dir, 'runs');
  mkdirSync(dir);
  mkdirSync(runs);
  writeFileSync(req, brief, { flag: 'wx' });
  const args = [
    req,
    '--live',
    '--prompt-variant',
    'studio',
    '--max-cny',
    String(cap),
    '--out',
    runs,
    '--require-built-route',
  ];
  if (s.gates !== null) args.push('--gates', join(s.root, 'gates.json'));
  if (parent) {
    const code = join(artifact(s.root, parent.id), 'building.ts');
    verifiedBytes(code, parent.codeHash);
    args.push('--seed-code', code);
  }
  const exit = await runAgent(args, fd).catch(() => 1);
  save(join(dir, 'process.json'), { exit, cap, taskSha256: sha(brief) });
  const entry = await inspectEntry(s.root, id, brief, s.gates, cap, parent);
  if (exit !== 0) {
    entry.eligible = false;
    entry.issues.push('建造进程未正常交付。');
  }
  if (entry.eligible && s.budget.look) {
    const out = join(dir, 'blind');
    const images = angles.map((view) => ({
      view,
      png: verifiedBytes(join(artifact(s.root, id), view + '.png'), entry.images[view] ?? null),
    }));
    mkdirSync(out, { mode: 0o700 });
    try {
      entry.impression = await firstImpression({ images, budgetCny: s.budget.look, out });
    } catch {
      s.extraCny += failureCost(out, s.budget.look);
      entry.issues.push('八图观察未取得有效结论，涉及本稿的对照不使用任何一方的第一印象。');
    }
  }
  save(join(dir, 'entry.json'), entry);
  return entry;
}

function failureCost(root: string, cap: number): number {
  try {
    return z
      .object({ costCny: z.number().nonnegative() })
      .parse(JSON.parse(readFileSync(join(root, 'result.json'), 'utf8'))).costCny;
  } catch {
    return cap;
  }
}
// 水流边界与跳跃提示需要结合题意检查，其余已定位的试放风险不进入最终选稿。
export function hasPlacementRisk(entry: Pick<Entry, 'risks'>): boolean {
  return Object.entries(entry.risks).some(([key, n]) => key !== 'flow' && key !== 'jump' && n > 0);
}

export function publish(s: Session, selected: Entry | null, reason: string): number {
  const costCny = Number(
    (
      s.extraCny +
      s.entries.reduce((sum, e) => sum + (e.impression?.costCny ?? 0), 0) +
      [...s.entries, ...s.rounds].reduce((total, item) => total + item.costCny, 0)
    ).toFixed(8),
  );
  if (selected && (costCny > s.budget.total || hasPlacementRisk(selected))) {
    reason =
      costCny > s.budget.total
        ? '费用记录超出分配，暂停采用。'
        : '拟选稿仍有定位明确的试放风险，暂不采用。请在原版游戏中复核。';
    selected = null;
  }
  if (selected) {
    if (!selected.eligible || !selected.hash || !s.entries.includes(selected)) throw new Error('拒绝采用未核实的原稿');
    const src = artifact(s.root, selected.id);
    const out = join(s.root, 'selected');
    const archive = verifiedBytes(join(src, 'building.pgar'), selected.hash);
    const code = verifiedBytes(join(src, 'building.ts'), selected.codeHash);
    mkdirSync(out);
    writeFileSync(join(out, 'building.pgar'), archive, { flag: 'wx' });
    writeFileSync(join(out, 'building.ts'), code, { flag: 'wx' });
    copyFileSync(join(src, 'route.html'), join(out, 'route.html'));
  }
  const data: ContestPageData = {
    task: s.task,
    entries: s.entries,
    selected: selected?.id ?? null,
    reason,
    costCny,
    extraCny: s.extraCny,
    budgetCny: s.budget.total,
    rounds: s.rounds,
  };
  save(join(s.root, 'contest.json'), { ...data, budget: s.budget });
  writeFileSync(join(s.root, 'index.html'), contestPage(data), { flag: 'wx' });
  console.log('评选报告 ' + join(s.root, 'index.html') + '。已记录费用及预留 ¥' + String(costCny) + '。' + reason);
  return selected ? 0 : 1;
}
async function review(s: Session, candidates: Entry[], index: 1 | 2) {
  try {
    const round = await judge(s.root, s.task, candidates, index, s.budget.critic);
    s.rounds.push(round);
    return round;
  } catch {
    s.extraCny += failureCost(join(s.root, 'round' + String(index)), s.budget.critic);
    return null;
  }
}
export async function compare(s: Session, leader: Entry, revision: Entry): Promise<number> {
  s.entries.push(revision);
  if (!revision.eligible) return publish(s, leader, '精修未通过原稿继承、动线、风险或交付检查，保留首轮原稿。');
  const second = await review(s, [leader, revision], 2);
  if (!second) return publish(s, leader, '复评未取得有效结论，保留首轮原稿。');
  const adopt = improves(second, leader.id);
  const repaired = hasPlacementRisk(leader) && !hasPlacementRisk(revision) && improves(second, leader.id, true);
  if (!adopt && repaired)
    return publish(s, revision, '修复了已定位的试放风险，复评五项均未倒退。按稳定性采用，不计作审美提升。');
  return publish(
    s,
    adopt ? revision : leader,
    adopt
      ? '精修在同轮对照中胜出，五项均未下降且总分提升。'
      : '精修未同时满足复评胜出、五项无退步和总分提升，保留原稿。',
  );
}
async function compete(s: Session) {
  const candidates = s.entries.filter((e) => e.eligible);
  if (candidates.length < 2) return publish(s, null, '不足两份可比较的独立原稿，未发起评审或精修。');
  const first = await review(s, candidates, 1);
  const leader = candidates.find((e) => e.id === first?.winner);
  const opinion = first?.reviews.find((r) => r.id === leader?.id);
  if (!leader || !opinion) return publish(s, null, '没有取得可核实的首轮评审结论，未进行精修。');
  const brief = revisionBrief(s.task, leader, opinion);
  const revision = await generate(s, 'R', brief, s.budget.revision, leader, s.fd);
  return compare(s, leader, revision);
}

export async function contestCli(args: readonly string[]): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(help);
    return 0;
  }
  const slots: StudioSlot[] = [];
  let root: string | undefined;
  try {
    const plan = parseContest(args);
    const { llm, liveConfirm, maxRunCostCny } = loadConfigFromProcess();
    if (
      !liveConfirm ||
      !llm.apiKey ||
      llm.model !== PRICING.model ||
      !/^https:\/\/api\.deepseek\.com(?:\/v1)?$/u.test(llm.baseUrl) ||
      (maxRunCostCny && Math.max(plan.budget.candidate, plan.budget.revision) > maxRunCostCny)
    ) {
      console.error('需要官方 DeepSeek 配置、PG_LIVE_CONFIRM=1 和足够的单次预算。未开始生成。');
      return 2;
    }
    if (process.platform === 'linux') {
      while (slots.length < (plan.serial ? 1 : plan.ids.length)) {
        const slot = reserveStudioSlot();
        if (!slot) break;
        slots.push(slot);
      }
      if (!slots.length) {
        console.error('Studio 繁忙，没有可用并发名额。');
        return STUDIO_BUSY;
      }
    }
    root = createStudioProject(plan.out);
    const { task, gates, budget } = plan;
    const s: Session = { task, gates, budget, root, entries: [], rounds: [], extraCny: 0, fd: slots[0]?.fd };
    console.log('本地工程 ' + root + '。总预算 ¥' + String(budget.total) + '。');
    writeFileSync(join(root, 'task.txt'), task, { flag: 'wx' });
    if (gates !== null) save(join(root, 'gates.json'), gates);
    save(join(root, 'plan.json'), { ids: plan.ids, budget, taskSha256: sha(task), workers: Math.max(slots.length, 1) });
    mkdirSync(join(root, 'artifacts'));
    const queue = plan.ids.slice();
    const worker = async (fd?: number) => {
      for (let id = queue.shift(); id; id = queue.shift()) {
        s.entries.push(await generate(s, id, originalBrief(task, id), budget.candidate, null, fd));
      }
    };
    const workers = await Promise.allSettled(slots.length ? slots.map((slot) => worker(slot.fd)) : [worker()]);
    for (const slot of slots.splice(1)) slot.release();
    if (workers.some((r) => r.status === 'rejected')) throw new Error('工作进程异常');
    s.entries.sort((a, b) => a.id.localeCompare(b.id));
    return await compete(s);
  } catch {
    if (root) {
      console.error('评选中止，已保留工程 ' + root + '，请检查各阶段记录，请勿自动重新付费。');
      return 1;
    }
    console.error('未启动生成。请核对题面、选项、门槛、空闲目录和模型配置。\n' + help);
    return 2;
  } finally {
    for (const slot of slots) slot.release();
  }
}
if (import.meta.main) process.exitCode = await contestCli(process.argv.slice(2));

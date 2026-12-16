import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import { loadRegistry } from '@pg/blocks/load';
import { parseState } from '@pg/core/block-state';
import { createGrid } from '@pg/core/grid';

import { artifact, delta, localChange, sha, type Entry } from './studio-contest-evidence.ts';
import { improves, judge, revisionBrief, type Round } from './studio-contest-judge.ts';
import { contestBudget, originalBrief } from './studio-contest-plan.ts';
import { compare, hasPlacementRisk, parseContest, publish } from './studio-contest.ts';

function temp(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'pg-contest-'));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}
const budget = contestBudget(5.75, 2);
const mock = (id: 'A' | 'R' = 'A'): Entry => ({
  id,
  parent: id === 'R' ? 'A' : null,
  version: 2,
  costCny: 0.5,
  eligible: true,
  issues: [],
  hash: sha('archive'),
  observations: [],
  runId: null,
  codeHash: sha('source'),
  risks: {},
  images: {},
  change: null,
});
function setup(t: TestContext) {
  const root = temp(t),
    leader = mock();
  const folder = artifact(root, leader.id);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'building.ts'), 'source');
  writeFileSync(join(folder, 'building.pgar'), 'archive');
  writeFileSync(join(folder, 'route.html'), 'test');
  return { leader, folder, s: { root, task: '测试', entries: [leader], budget, gates: null, extraCny: 0, rounds: [] } };
}
function round(winner: string, scores: number[]): Round {
  const row = { strength: '长处', weakness: '弱点', requirements: '目标', fix: '复查', scores: [2, 2, 2, 2, 2] };
  return {
    winner,
    costCny: 0.01,
    why: '离线测试',
    reviews: [
      { ...row, id: 'A' },
      { ...row, id: 'R', scores },
    ],
  };
}
test('命令只接受冻结题目、有效门槛、唯一的总预算和候选数量', (t) => {
  const root = temp(t),
    task = join(root, 'task.txt'),
    gates = join(root, 'gates.json');
  writeFileSync(task, '  任务甲 \n');
  writeFileSync(gates, '{"maxBlocks":600}');
  const args = [task, '--max-cny', '5.75', '--gates', gates];
  const plan = parseContest(args);
  assert.deepEqual(plan.ids, ['A', 'B']);
  assert.deepEqual(plan.gates, { maxBlocks: 600 });
  assert.equal(plan.task, '任务甲');
  assert.equal(new Set(plan.ids.map((id) => originalBrief(plan.task, id))).size, 2);
  assert.deepEqual(parseContest([...args, '--candidates', '3']).ids, ['A', 'B', 'C']);
  for (const bad of [
    [task],
    [...args, '--max-cny', '1'],
    [...args, '--candidates', '4'],
    [...args, '--no-route'],
    [task, '--max-cny', '1e1'],
    [task, '--max-cny', '5.101'],
  ])
    assert.throws(() => parseContest(bad));
  writeFileSync(gates, '{"fake":true}');
  assert.throws(() => parseContest(args));
  const link = join(root, 'other.txt');
  symlinkSync(task, link);
  assert.throws(() => parseContest([link, '--max-cny', '5.75']));
  assert.throws(() => parseContest([join(root, 'sealed', 'x.txt'), '--max-cny', '5.75']), /sealed/u);
  writeFileSync(task, '测'.repeat(9001));
  assert.throws(() => parseContest([task, '--max-cny', '5.75']));
});
test('按分穷举两案、三案预算，不透支总额或单次上限', () => {
  assert.deepEqual(budget, { candidate: 1.85, critic: 0.2, revision: 1.65, total: 5.75 });
  for (const n of [2, 3] as const) {
    const low = n * 110 + 150,
      high = (n * 185 + 205) * 1.8;
    for (let c = low; c <= high; c++) {
      const b = contestBudget(c / 100, n);
      assert.equal(Math.round((b.candidate * n + 2 * b.critic + b.revision) * 100), c);
      assert.ok(b.candidate <= 3.5 && b.revision <= 3.5 && b.critic >= 0.15);
    }
    for (const value of [NaN, Infinity, (low - 1) / 100, (high + 1) / 100, 5.777])
      assert.throws(() => contestBudget(value, n));
  }
});
test('保留率按两稿较大的格数，空稿、无变化、异位及超量新增不通过', () => {
  const table = loadRegistry().table;
  function grid(states: string[], dx = 0) {
    const g = createGrid(table);
    states.forEach((s, x) => {
      g.set(x + dx, 0, 0, parseState(table, s), 0, 0);
    });
    return g;
  }
  const base = grid(['stone', 'glass', 'stone']);
  assert.equal(localChange(delta(base, base)), false);
  assert.equal(localChange(delta(base, grid([]))), false);
  assert.equal(localChange(delta(base, grid(['stone', 'stone', 'stone']))), true);
  assert.equal(localChange(delta(base, grid(['stone', 'glass', 'stone'], 10))), false);
  assert.equal(localChange(delta(base, grid(['stone', 'glass', 'stone', 'stone', 'stone']))), true);
  assert.equal(localChange(delta(base, grid(['stone', 'glass', 'stone', 'stone', 'stone', 'stone']))), false);
});
test('复评只在同轮胜出且各项无退步、总分增加时视为审美提升', () => {
  assert.equal(improves(round('R', [3, 2, 2, 2, 2]), 'A'), true);
  assert.equal(improves(round('R', [4, 1, 2, 2, 2]), 'A'), false);
  assert.equal(improves(round('A', [4, 3, 2, 2, 2]), 'A'), false);
  assert.equal(improves(round('R', [2, 2, 2, 2, 2]), 'A'), false);
  assert.equal(improves(round('A', [2, 2, 2, 2, 2]), 'A', true), true);
  assert.equal(improves(round('R', [4, 1, 2, 2, 2]), 'A', true), false);
  const review = round('A', [2, 2, 2, 2, 2]).reviews[0];
  assert.ok(review);
  const task = '题'.repeat(9000);
  const brief = revisionBrief(
    task,
    { ...mock(), observations: ['图'.repeat(5000)] },
    {
      ...review,
      fix: '修'.repeat(500),
      requirements: '核'.repeat(500),
      strength: '强'.repeat(500),
      weakness: '弱'.repeat(500),
    },
  );
  assert.ok(brief.startsWith(task) && brief.length <= 12000);
});
test('证据不全或候选重复时禁止付费，保留原稿，不覆盖已有交付', async (t) => {
  const { s, leader } = setup(t);
  await assert.rejects(judge(s.root, s.task, [leader, leader], 1, 0.2));
  await assert.rejects(judge(s.root, s.task, [leader, { ...mock('R'), eligible: false }], 1, 0.2));
  assert.equal(existsSync(join(s.root, 'round1')), false);
  assert.equal(await compare(s, leader, { ...mock('R'), eligible: false }), 0);
  assert.equal(readFileSync(join(s.root, 'selected', 'building.pgar'), 'utf8'), 'archive');
  assert.throws(() => publish(s, leader, '重复'));
});
test('阻止篡改、残留的确定性试放异常、预算溢出，不回写原稿', (t) => {
  const { s, leader, folder } = setup(t);
  writeFileSync(join(folder, 'building.ts'), 'changed');
  assert.throws(() => publish(s, leader, '替换文件'));
  assert.equal(existsSync(join(s.root, 'selected')), false);
  assert.equal(hasPlacementRisk({ risks: { jump: 1, flow: 2, lantern: 0 } }), false);
  for (const key of ['coral', 'lid', 'pair', 'gravity']) {
    const ctx = setup(t);
    ctx.leader.risks[key] = 1;
    assert.equal(publish(ctx.s, ctx.leader, '风险'), 1);
    assert.equal(existsSync(join(ctx.s.root, 'selected')), false);
  }
  const ctx = setup(t);
  ctx.s.extraCny = ctx.s.budget.total;
  assert.equal(publish(ctx.s, ctx.leader, '溢出'), 1);
});
test('单名额评选逐稿预留八图预算，含无题面精修观察，不降低推荐建造额度', (t) => {
  const dir = temp(t),
    task = join(dir, 'sample.txt');
  writeFileSync(task, '需求');
  for (const count of [2, 3] as const) {
    const base = count === 2 ? 5.75 : 7.6;
    const total = count === 2 ? 6.11 : 8.08;
    const args = [task, '--candidates', String(count), '--max-cny', String(total)];
    assert.equal(parseContest(args).serial, false);
    const plan = parseContest([...args, '--serial', '--blind']);
    assert.equal(plan.serial, true);
    assert.deepEqual(plan.budget, { ...contestBudget(base, count), total, look: 0.12 });
    assert.throws(() => parseContest([...args, '--blind', '--blind']));
    const min = count === 2 ? 406 : 528;
    const max = count === 2 ? 1071 : 1416;
    for (const cents of [min - 1, max + 1]) assert.throws(() => contestBudget(cents / 100, count, true));
    for (let cents = min; cents <= max; cents++) {
      const b = contestBudget(cents / 100, count, true);
      assert.equal(
        Math.round((b.candidate * count + b.revision + 2 * b.critic + (count + 1) * (b.look ?? 0)) * 100),
        cents,
      );
    }
  }
});
test('第一印象不泄漏费用、留足测量与原需求空间，成功与中断费用分别只记一次', (t) => {
  const { s, leader } = setup(t);
  const row = round('A', [2, 2, 2, 2, 2]).reviews[0];
  assert.ok(row);
  leader.impression = {
    identity: '侧影'.repeat(100),
    entrance: '入口'.repeat(100),
    inhabitant: '使用者'.repeat(66),
    story: '内部'.repeat(100),
    weakness: '易误读'.repeat(66),
    confidence: 0,
    costCny: 0.012345,
  };
  leader.observations = ['量'.repeat(5000), '末段测量'];
  const task = '题'.repeat(9000);
  const long = '字'.repeat(500);
  const brief = revisionBrief(task, leader, { ...row, fix: long, weakness: long, strength: long, requirements: long });
  assert.ok(brief.startsWith(task) && brief.length <= 12000 && brief.endsWith('末段测量'));
  assert.match(brief, /无题面.*侧影.*入口.*使用者.*内部.*易误读/u);
  assert.doesNotMatch(brief, /0\.012345/u);
  s.extraCny = 0.12;
  assert.equal(publish(s, leader, '测试'), 0);
  const data = JSON.parse(readFileSync(join(s.root, 'contest.json'), 'utf8')) as { costCny: number; extraCny: number };
  assert.equal(data.costCny, 0.632345);
  assert.equal(data.extraCny, 0.12);
});

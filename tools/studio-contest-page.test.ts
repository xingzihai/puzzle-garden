import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { Script } from 'node:vm';

import { contestPage, type ContestPageData } from './studio-contest-page.ts';

// 只测报告。所有字段均为界面夹具，未调用 API，也没有任何生成成果。
function submission(id: string, parent: string | null = null) {
  return { id, parent, version: 2, eligible: true, issues: [], costCny: 0.035, hash: 'fixture-hash-' + id };
}

function review(id: string) {
  return {
    id,
    scores: [0, 1, 2, 3, 4],
    strength: '优势样本',
    weakness: '不足样本',
    requirements: '用途样本',
    fix: '改进样本',
  };
}

function impression() {
  return {
    identity: 'iso-se 外形联想样本',
    entrance: '入口判断样本',
    inhabitant: '活动判断样本',
    story: 'interior 只看到入口',
    weakness: '误读样本',
    confidence: 0,
    costCny: 0.0012,
  };
}

function report(): ContestPageData {
  return {
    task: '任务全文',
    selected: 'B',
    reason: '保留初稿',
    costCny: 0.115,
    budgetCny: 0.4,
    entries: [submission('A'), submission('B'), submission('R', 'B')],
    rounds: [
      { winner: 'B', why: '首轮依据', costCny: 0.005, reviews: [review('A'), review('B')] },
      { winner: 'R', why: '次轮依据', costCny: 0.005, reviews: [review('B'), review('R')] },
    ],
  };
}

test('最终采用与各轮推荐分开，精修稿落选仍然可对照并下载', () => {
  const html = contestPage(report());
  assert.doesNotMatch(html, /八图第一印象/);
  assert.match(html, /<h1>采用原稿 B<\/h1>/);
  assert.match(html, /保留初稿[\s\S]*?artifacts\/B\/gallery\/index.html/);
  assert.match(html, /匿名对照[\s\S]*首轮依据[\s\S]*精修复评[\s\S]*推荐精修稿 R[\s\S]*次轮依据/);
  assert.match(html, /对照评委知道原题，评语来自模型[^<]*真人试玩与游戏内验证/);
  assert.match(html, /data-original="B" data-revision="R"/);
  assert.deepEqual(
    [...html.matchAll(/<option value="(.)" selected>/g)].map((m) => m[1]),
    ['B', 'R'],
  );
  assert.deepEqual(
    [...html.matchAll(/data-view="([a-z-]+)"/g)].map((m) => m[1]),
    ['iso-se', 'iso-nw', 'north', 'east', 'south', 'west', 'top', 'interior'],
  );
  for (const id of ['A', 'B', 'R']) {
    for (const asset of ['gallery/index.html', 'building.pgar', 'route.html', 'iso-se.png']) {
      assert.ok(html.includes('href="artifacts/' + id + '/' + asset + '"'));
    }
    assert.ok(html.includes('fixture-hash-' + id));
  }
  assert.match(html, /从原稿 B 精修/);
  assert.match(html, /已记录费用 <b>¥0.1150<\/b> ／ 预算 ¥0.4000/);
  assert.doesNotMatch(html, /费用可能不完整|明细与合计未能对齐/);
});

test('逐稿保留未给题目的第一印象和零信心，漏失稿不补评，成功与中断费用分别计一次', () => {
  const data = {
    ...report(),
    entries: [
      { ...submission('A'), impression: impression() },
      { ...submission('B'), issues: ['第一印象调用中断'] },
      { ...submission('R', 'B'), impression: { ...impression(), confidence: 4, costCny: 0.0023 } },
    ],
    extraCny: 0.001,
    costCny: 0.1195,
  };
  const html = contestPage(data);
  assert.match(html, /八图第一印象<\/h2>[^]*同一 DeepSeek 模型.*新会话.*未提供原题.*非独立玩家盲评/);
  assert.match(html, /辨认信心 0 \/ 4/);
  assert.match(html, /辨认信心 4 \/ 4/);
  for (const value of Object.values(impression())) {
    if (typeof value === 'string') assert.equal(html.split(value).length, 3);
  }
  assert.match(html, /未记录八图第一印象。<a href="#entry-B">/);
  assert.match(html, /第一印象调用中断/);
  assert.match(html, /原稿 A · 八图第一印象<\/dt><dd>¥0.0012/);
  assert.match(html, /精修稿 R · 八图第一印象<\/dt><dd>¥0.0023/);
  assert.doesNotMatch(html, /原稿 B · 八图第一印象|明细与合计未能对齐/);
  assert.match(html, /中断请求费用或预留<\/dt><dd>¥0.0010/);
  assert.match(contestPage({ ...data, costCny: 0.1183 }), /明细与合计未能对齐/);
});

test('五项顺序与问卷一致，非法分数不统计或用零填充', () => {
  const html = contestPage({
    ...report(),
    rounds: [
      {
        winner: 'A',
        why: '依据',
        costCny: 0.005,
        reviews: [review('A'), { ...review('B'), scores: [4, 5, 3, 2, 1] }, { ...review('R'), scores: [] }],
      },
    ],
  });
  assert.deepEqual(
    [...html.matchAll(/<div class="axis"><span>([^<]+)<\/span>.*?<b>(\d)<\/b>/g)].map((m) => [m[1], m[2]]),
    [
      ['轮廓', '0'],
      ['比例', '1'],
      ['材料', '2'],
      ['接合', '3'],
      ['使用', '4'],
    ],
  );
  assert.match(html, /10<small> \/ 20<\/small>/);
  assert.equal(html.match(/评分不完整/g)?.length, 2);
  assert.match(html, /用途样本.*优势样本.*不足样本.*改进样本/);
});

test('缺少存档或资格时不假定采用，不生成悬空下载链接', () => {
  const html = contestPage({
    ...report(),
    selected: 'A',
    entries: [
      { ...submission('A'), eligible: false, issues: ['未通过核验'] },
      { ...submission('B'), hash: null, version: null, issues: ['模型调用中断'] },
    ],
    rounds: [],
    budgetCny: 0.1,
  });
  assert.match(html, /<h1>未选出方案<\/h1>/);
  assert.match(html, /未通过核验/);
  assert.match(html, /未提交[\s\S]*模型调用中断/);
  assert.match(html, /artifacts\/A\/building.pgar/);
  assert.doesNotMatch(html, /artifacts\/B\/|id="other"|id="before"|id="swap"/);
  assert.equal(html.match(/<figure>/g)?.length, 1);
  assert.match(html, /明细与合计未能对齐/);
  assert.match(html, /已记录费用超过预算。费用可能不完整/);
  const empty = contestPage({ ...report(), selected: null, entries: [], rounds: [], costCny: NaN });
  assert.match(empty, /没有可对照的图片/);
  assert.match(empty, /暂无有效评审记录/);
  assert.match(empty, /暂无提交记录/);
  assert.doesNotMatch(empty, /<figure>|<img |NaN/);
});

test('不可信输入只进入文本节点，页面脚本和样式均固定并通过 CSP 哈希校验', () => {
  const injection = '</script><script>alert(1)</script><img src=x onerror="alert(2)"> &';
  const html = contestPage({
    ...report(),
    task: injection,
    reason: injection,
    entries: [
      {
        ...submission('A'),
        issues: [injection],
        hash: injection,
        impression: {
          ...impression(),
          identity: injection,
          entrance: injection,
          inhabitant: injection,
          story: injection,
          weakness: 'sk-' + 'X'.repeat(30),
          confidence: NaN,
        },
      },
    ],
    rounds: [
      {
        winner: injection,
        why: injection,
        costCny: 0,
        reviews: [
          {
            ...review(injection),
            strength: injection,
            weakness: injection,
            fix: injection,
            requirements: 'sk-' + 'X'.repeat(30),
          },
        ],
      },
    ],
  });
  assert.doesNotMatch(html, /alert\(1\)<|<img src=x|sk-XXXXX|unsafe-inline|unsafe-eval/);
  assert.match(html, /&lt;\/script&gt;&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /已隐藏敏感标识/);
  assert.match(html, /辨认信心 未记录/);
  assert.match(html, /default-src 'none'/);
  assert.equal(html.match(/<script>/g)?.length, 1);
  const baseline = contestPage(report());
  for (const tag of ['script', 'style']) {
    const body = html.split('<' + tag + '>')[1]?.split('</' + tag + '>')[0];
    assert.ok(body && baseline.includes(body));
    const digest = createHash('sha256').update(body).digest('base64');
    assert.ok(html.includes(tag + "-src 'sha256-" + digest + "'"));
    if (tag === 'script') new Script(body);
  }
});

test('拒绝无效目录、重复编号或不安全的精修来源', () => {
  for (const entries of [
    [submission('../A')],
    [submission('R', '" onmouseover=alert(1)')],
    [submission('A'), submission('A')],
  ]) {
    assert.throws(() => contestPage({ ...report(), entries }), /非法或重复/);
  }
});

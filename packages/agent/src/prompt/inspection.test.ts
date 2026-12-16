import assert from 'node:assert/strict';
import { it } from 'node:test';

import { INSPECTION_PROMPT, parseInspection } from './inspection.ts';

// 协议夹具只标记画面关系，不能用来评价实际建筑。
const views = ['iso-se', 'iso-nw', 'interior'];
const review = [
  '【复核】保留',
  '【远认】iso-se 左上连续折线→第一猜测',
  '【误认】iso-nw 下缘近似平带→缺口露出另一层',
  '【近读】interior 右侧物件甲→后方物件乙→两人交接',
].join('\n');

it('复核分别返回观察和去留，兼容工具中的换行、冒号和箭头', () => {
  assert.deepEqual(parseInspection(review, views), {
    ok: true,
    decision: 'keep',
    far: 'iso-se 左上连续折线→第一猜测',
    confusion: 'iso-nw 下缘近似平带→缺口露出另一层',
    activity: 'interior 右侧物件甲→后方物件乙→两人交接',
  });
  const revised = review
    .replace('保留', '返工。')
    .replace('后方物件乙→两人交接', '前景挡住后方→看不清动作')
    .replaceAll('\n', '\r\n')
    .replaceAll('】', '】：')
    .replaceAll('→', ' -> ');
  const result = parseInspection(revised, views);
  assert.ok(result.ok);
  assert.equal(result.decision, 'revise');
  assert.match(result.activity, /挡住/u);
});

it('只能指认本稿实测过的内景和两幅不同外景，至少一幅是斜视', () => {
  for (const v of views) {
    assert.equal(
      parseInspection(
        review,
        views.filter((item) => item !== v),
      ).ok,
      false,
    );
  }
  const varied = [...views, 'cutaway', 'north', 'west'];
  assert.ok(parseInspection(review.replace('iso-se', 'north'), varied).ok);
  for (const changed of [
    review.replace('iso-nw', 'iso-se'),
    review.replace('iso-se', 'north').replace('iso-nw', 'west'),
    review.replace('iso-se', 'cutaway'),
    review.replace('iso-se', 'interior'),
    review.replace('interior', 'cutaway'),
  ]) {
    assert.equal(parseInspection(changed, varied).ok, false);
  }
});

it('不接受模糊决定、缺字段、空证据、重复观察、原样计划与自我打分', () => {
  for (const changed of [
    review.replace('保留', '保留或返工'),
    review + '\n【复核】返工',
    review.replace(/【近读】.*/u, ''),
    review.replace('左上连续折线', ''),
    review.replace('后方物件乙→', ''),
    review.replace('后方物件乙', '右侧物件甲'),
    review.replace('下缘近似平带→缺口露出另一层', '左上连续折线 → 第一猜测'),
    review.replace('左上连续折线', '5分'),
    review.replace('右侧物件甲', '通过'),
    INSPECTION_PROMPT.split('\n')
      .slice(1, 5)
      .join('\n')
      .replace(/【复核】.*/u, '【复核】保留'),
  ]) {
    assert.equal(parseInspection(changed, views).ok, false);
  }
  const predictions = JSON.stringify(['【远认】左上连续折线，第一猜测。']);
  assert.equal(parseInspection(review, views, predictions).ok, false);
});

it('v17 允许外景用单个分号隔开两段具体观察，保留旧回放和近读约束', () => {
  const divided = review.replace('平带→缺口', '平带；缺口');
  assert.equal(parseInspection(divided, views).ok, false);
  assert.equal(parseInspection(divided, views, '', false, true).ok, true);
  for (const t of [
    divided.replace('下缘近似平带', '达标'),
    divided.replace('平带；缺口', '平带；厚墙；缺口'),
    divided.replace('缺口露出另一层', '下缘近似平带'),
    review.replace('物件甲→后方物件乙→', '物件甲；后方物件乙；'),
  ]) {
    assert.equal(parseInspection(t, views, '', false, true).ok, false);
  }
});

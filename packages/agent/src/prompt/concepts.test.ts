import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { conceptHint, conceptStep, STUDIO_CONCEPTS } from './concepts.ts';
import { visualPredictions } from './studio.ts';

const proposals = '【甲形】FORM-A\n【甲用】Flow A\n【乙形】FORM-B\n【乙用】Flow B';
const decision = '【淘汰】乙案，原因一\n【保留】甲，原因二\n【远认】远景关系\n【近读】连续动作\n【误认】混淆风险';
const first = { turn: 2, proposals };

describe('Studio 两轮竞案', () => {
  it('返回决选约定，记录提案原文和胜案，三项预测可无损进入施工', () => {
    assert.match(conceptHint(), /甲形/u);
    assert.match(STUDIO_CONCEPTS, /两案/u);
    const draft = conceptStep(proposals, 2);
    assert.ok(draft.ok);
    assert.deepEqual(draft.stage, first);
    assert.match(draft.message, /淘汰/u);
    const content = decision.replaceAll('\n', '\r\n- ').replace('【远认】', '**【远认】**： ') + '\n尺寸另列';
    const selected = conceptStep(content, 4, draft.stage);
    assert.ok(selected.ok);
    assert.deepEqual(selected.stage, { turn: 4, proposals, winner: '甲' });
    assert.match(selected.message, /write_code/u);
    assert.equal(
      visualPredictions(content),
      JSON.stringify(['【远认】远景关系', '【近读】连续动作', '【误认】混淆风险']),
    );
  });

  it('必须在收到两案回执后另轮决选，拒绝合并步骤和同轮连调', () => {
    assert.equal(conceptStep(decision, 1).ok, false);
    assert.equal(conceptStep(proposals + '\n' + decision, 2).ok, false);
    assert.equal(conceptStep(decision, 2, first).ok, false);
    assert.equal(conceptStep(decision, 1, first).ok, false);
  });

  it('重新竞案清除上次入选者，第二次可以改选', () => {
    const next = proposals.replaceAll('A', 'C');
    const repeated = conceptStep(next, 5, { ...first, winner: '甲' });
    assert.ok(repeated.ok);
    assert.deepEqual(repeated.stage, { turn: 5, proposals: next });
    const changed = conceptStep(decision.replace('甲', '乙').replace('乙', '甲'), 6, repeated.stage);
    assert.ok(changed.ok);
    assert.deepEqual(changed.stage, { turn: 6, proposals: next, winner: '乙' });
  });

  it('拒绝缺项、重复标题、仅靠标点大小写和全半角区分的重复条目', () => {
    for (const content of [
      proposals.replace('【乙用】', ''),
      proposals + '\n【乙形】另写',
      proposals.replace('Flow B', '***，。'),
      proposals.replace('FORM-B', 'ｆｏｒｍ Ａ。'),
      proposals.replace('Flow B', 'Flow-A'),
    ]) {
      const result = conceptStep(content, 1);
      assert.ok(!result.ok);
      assert.match(result.message, /甲形/u);
    }
  });

  it('拒绝矛盾或缺乏理由的选择，三项承诺也必须完整、各自独立', () => {
    for (const content of [
      decision.replace('甲', '乙'),
      decision.replace('乙案，原因一', '乙案。'),
      decision.replace('甲', '丙'),
      decision.replace('连续动作', ''),
      decision.replace('混淆风险', '连续动作'),
      decision + '\n【误认】歧义',
      decision.replace('远景关系', '甲'.repeat(91)),
      '空'.repeat(1796) + '\n' + decision,
    ]) {
      const result = conceptStep(content, 3, first);
      assert.ok(!result.ok);
      assert.match(result.message, /淘汰/u);
    }
    assert.deepEqual(first, { turn: 2, proposals });
  });
});

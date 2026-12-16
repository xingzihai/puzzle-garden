import assert from 'node:assert/strict';
import { test } from 'node:test';

import { designConflictsFromWarnings } from '@pg/interaction/schema';
import { exampleRequirements, exampleScheme } from '@pg/interaction/example';
import { compileBuildBrief } from '@pg/interaction/brief';
import { createSession } from '@pg/interaction/session';

import { briefStats, sectionSummary } from './interaction-server-summary.ts';

test('sectionSummary 附带设计自检事实（最多 4 行）并统计未决冲突', () => {
  const base = {
    ...createSession('ses-summary'),
    requirements: exampleRequirements(),
    designConflicts: [],
  };
  const summary = sectionSummary(base, exampleScheme());
  assert.ok(typeof summary.selfCheck === 'string');
  const lines = (summary.selfCheck ?? '').split('\n');
  assert.ok(lines.length <= 4);
  assert.match(summary.selfCheck ?? '', /体量：占地 12×10m，1 层，层高 4m，墙高 4m/);
  assert.match(summary.selfCheck ?? '', /屋面：gable 30°/);
  assert.match(summary.selfCheck ?? '', /室内：记录 3，家具 10 件，空房\/无家具 0/);
  assert.match(summary.selfCheck ?? '', /未决：open 0，冲突 0/);

  const conflicts = designConflictsFromWarnings([{ code: 'furniture-dropped', message: '测试冲突' }]);
  const withConflict = { ...base, designConflicts: conflicts };
  const conflictSummary = sectionSummary(withConflict, exampleScheme());
  assert.match(conflictSummary.selfCheck ?? '', /未决：open 0，冲突 1/);
});

test('旧会话 state（缺 designConflicts / datumConflict / requirements）安全生成自检', () => {
  const legacy = createSession('ses-summary-legacy');
  const summary = sectionSummary(legacy, exampleScheme());
  assert.match(summary.selfCheck ?? '', /未决：open 0，冲突 0/);
  assert.deepEqual(summary.rooms, ['喝茶区', '入口玄关', '柜台与储物']);
  assert.deepEqual(summary.musts, []);
});

test('briefStats 统计 design / task 字符与门槛行', () => {
  const brief = compileBuildBrief(exampleScheme(), exampleRequirements());
  const stats = briefStats(brief);
  assert.ok(stats.designChars > 0);
  assert.ok(stats.taskChars > 0);
  assert.ok(Array.isArray(stats.gates));
  assert.ok(stats.gates.length >= 1);
});

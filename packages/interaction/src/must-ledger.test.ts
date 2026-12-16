import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { compileBuildSpec } from './brief.ts';
import { exampleRequirements, exampleScheme } from './example.ts';
import {
  buildDetailMustEntries,
  buildForbiddenMustEntries,
  buildMustIdForConstraint,
  buildMustLedger,
  buildRequirementMustEntries,
  extractMustTargets,
  MustLedger,
} from './must-ledger.ts';
import { RequirementGraph } from './requirements.ts';
import { DesignScheme } from './scheme.ts';

const RUN7 = RequirementGraph.parse(
  JSON.parse(readFileSync(new URL('../fixtures/run7-requirements.json', import.meta.url), 'utf8')),
);

function normalized(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

test('MustLedger：run-7 为 31 条 req must + 10 条硬约束，共 41 条', () => {
  const ledger = buildMustLedger(RUN7);
  assert.equal(ledger.requirementsGraphId, RUN7.id);
  assert.equal(ledger.requirementsRevision, RUN7.revision);
  assert.equal(ledger.counts.requirements, 31);
  assert.equal(ledger.counts.constraints, 10);
  assert.equal(ledger.counts.total, 41);
  assert.equal(ledger.counts.unverified, 41);
  assert.equal(new Set(ledger.entries.map((entry) => entry.id)).size, 41);
});

test('MustLedger 的 id / text 与 BuildSpec.musts 完全一致，不新增或改写 id', () => {
  const ledger = buildMustLedger(RUN7);
  const scheme = DesignScheme.parse({ ...exampleScheme(), details: [] });
  const spec = compileBuildSpec(scheme, RUN7);

  assert.deepEqual(
    spec.musts.map((must) => [must.id, must.text]),
    ledger.entries.map((entry) => [entry.id, entry.text]),
  );
  assert.equal(spec.musts.length, 41);
  assert.deepEqual(
    spec.musts.map((must) => must.id),
    buildRequirementMustEntries(RUN7).map((entry) => entry.id),
  );

  const wallConstraint = ledger.entries.find((entry) => entry.sourceId === 'con-wall-1m');
  assert.ok(wallConstraint);
  assert.equal(wallConstraint.id, buildMustIdForConstraint('con-wall-1m'));
  assert.equal(wallConstraint.id, 'constraint-con-wall-1m');
  assert.equal(wallConstraint.source, 'constraint');
});

test('MustLedger 保留全部 must 全文，家具要求 16–21 不被截断', () => {
  const ledger = buildMustLedger(RUN7);
  for (const entry of ledger.entries) {
    assert.ok(entry.text.length > 0, `empty text: ${entry.id}`);
  }

  const allText = ledger.entries.map((entry) => normalized(entry.text)).join('\n');
  assert.ok(allText.includes('4m 长、2m 宽'), '缺长桌 4m×2m 全文');
  assert.ok(allText.includes('4m 长、1m 宽'), '缺长凳 4m×1m 全文');
  assert.ok(allText.includes('各 5 座'), '缺 5+5 座位全文');
  assert.ok(allText.includes('西墙中段'), '缺柜台西墙中段全文');

  const furnitureIds = ledger.entries.filter((entry) => entry.check === 'furniture').map((entry) => entry.sourceId);
  for (const id of [
    'req-long-table',
    'req-bench-north',
    'req-bench-south',
    'req-seats-10',
    'req-counter',
    'req-counter-no-service',
  ]) {
    assert.ok(furnitureIds.includes(id), `家具 must 未归入 furniture 组：${id}`);
  }

  const table = ledger.entries.find((entry) => entry.sourceId === 'req-long-table');
  assert.ok(table);
  assert.ok(table.targets.includes('4m'));
  assert.ok(table.targets.includes('2m'));
  assert.equal(table.status, 'unverified');
  assert.deepEqual(table.evidence, []);

  const budget = ledger.entries.find((entry) => entry.sourceId === 'req-block-budget');
  assert.ok(budget);
  assert.deepEqual(budget.targets, ['20000 方块']);
});

test('extractMustTargets 只抽取原文数字短语，不补造目标', () => {
  assert.deepEqual(extractMustTargets('主厅东侧设一张 4m 长、2m 宽的长桌。'), ['4m', '2m']);
  assert.deepEqual(extractMustTargets('就座共 10 座，南北各 5 座（5+5）。'), ['10 座', '5 座', '5+5']);
  assert.deepEqual(extractMustTargets('方块总量不超过 20000 方块。'), ['20000 方块']);
  assert.deepEqual(extractMustTargets('没有数字的审美要求。'), []);
});

test('MustLedger.forbidden：禁项独立子集可追踪，不改变 entries / counts.total', () => {
  const ledger = buildMustLedger(RUN7);
  assert.deepEqual(
    ledger.forbidden.map((entry) => entry.id),
    [
      'constraint-con-no-partition',
      'constraint-con-no-outdoor-zone',
      'constraint-con-no-sign-ticket-frame',
      'constraint-con-counter-no-service',
    ],
  );
  assert.equal(
    ledger.forbidden.every(
      (entry) => entry.check === 'forbidden' && entry.source === 'constraint' && entry.status === 'unverified',
    ),
    true,
  );
  assert.equal(
    ledger.entries.some((entry) => entry.check === 'forbidden'),
    false,
  );
  assert.equal(ledger.entries.length, 41);
  assert.equal(ledger.counts.total, 41);
  assert.deepEqual(
    buildForbiddenMustEntries(RUN7).map((entry) => entry.id),
    ledger.forbidden.map((entry) => entry.id),
  );
});

test('MustLedger detail-*：提供 scheme 时与 BuildSpec.musts 同序同 id，旧账本仍兼容', () => {
  const scheme = exampleScheme();
  const requirements = exampleRequirements();
  const spec = compileBuildSpec(scheme, requirements);
  const ledger = buildMustLedger(requirements, scheme);
  assert.deepEqual(
    ledger.entries.map((entry) => [entry.id, entry.text]),
    spec.musts.map((must) => [must.id, must.text]),
  );
  assert.equal(ledger.counts.detail, 2);
  assert.equal(ledger.counts.total, spec.musts.length);
  assert.deepEqual(
    buildDetailMustEntries(scheme).map((entry) => entry.sourceId),
    ['d-eave', 'd-threshold'],
  );
  assert.ok(ledger.entries.some((entry) => entry.id === 'detail-d-eave' && entry.source === 'detail'));

  // 旧序列化账本没有 forbidden / counts.detail 字段，仍可解析并按空 / 0 处理。
  const legacy = MustLedger.parse({
    version: 1,
    requirementsGraphId: 'req-legacy',
    requirementsRevision: 1,
    entries: ledger.entries.slice(0, 1),
    counts: { requirements: 1, constraints: 0, total: 1, met: 0, notMet: 0, unverified: 1, waived: 0 },
  });
  assert.deepEqual(legacy.forbidden, []);
  assert.equal(legacy.counts.detail, 0);
});

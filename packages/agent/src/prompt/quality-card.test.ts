import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import { CRAFT_SMALL_HINTS } from './craft-small.ts';
import {
  BUILDING_QUALITY_ANTI_PATTERNS,
  BUILDING_QUALITY_FACADE,
  BUILDING_QUALITY_INTERIOR,
  BUILDING_QUALITY_MASSING,
  DESIGN_QUALITY_CARD,
} from './quality-card.ts';

test('共享质量卡覆盖尺度、体量、立面、室内与反模式，且沿用 craft-small 具体数值', () => {
  const shared = [
    ...BUILDING_QUALITY_MASSING,
    ...BUILDING_QUALITY_INTERIOR,
    ...BUILDING_QUALITY_FACADE,
    ...BUILDING_QUALITY_ANTI_PATTERNS,
  ].join('\n');
  for (const text of [
    '层高 3.2–4.0m',
    '门洞 2.1–2.4m',
    '窗台离室内地面 0.8–1.0m',
    '檐口外挑 0.6–2.0m，小建筑取 0.6–1.2m',
    '主立面 3–5 个开间',
    '开间 2.5–4.5m',
    '明度至少 3–4 档',
    '外挑不超过墙高的 1/4',
    '每层至少一个可停留的主要空间',
    '进深超过 6m',
    '主要通道净宽 ≥1m',
    '柜台 1–1.1m',
    '缩小版哥特',
    '单色盒子',
    '室内空壳',
  ]) {
    assert.ok(shared.includes(text), `共享质量卡缺少：${text}`);
  }
  assert.equal(BUILDING_QUALITY_MASSING.length, 6);
  assert.equal(BUILDING_QUALITY_INTERIOR.length, 7);
  assert.equal(BUILDING_QUALITY_FACADE.length, 6);
  assert.equal(BUILDING_QUALITY_ANTI_PATTERNS.length, 9);
});

test('设计精简版保留核心数值与反模式，不照搬施工细节且长度受控', () => {
  assert.ok(DESIGN_QUALITY_CARD.length <= 900, `设计质量卡 ${String(DESIGN_QUALITY_CARD.length)} 字符过长`);
  for (const text of [
    '1–3 层、占地 8–30m',
    '层高 3.2–4.0m',
    '门洞 2.1–2.4m',
    '窗台离地 0.8–1.0m',
    '主立面 3–5 个开间',
    '开间 2.5–4.5m',
    '明度至少 3–4 档',
    '外挑 0.6–1.2m',
    '不超过墙高 1/4',
    '进深超过 6m',
    '主要通道净宽 ≥1m',
    '桌面约 1m',
    '家具不挡门洞/楼梯口/窗台',
    '窗下家具不高于窗台',
    '室内空壳',
  ]) {
    assert.ok(DESIGN_QUALITY_CARD.includes(text), `设计质量卡缺少：${text}`);
  }
  assert.equal(DESIGN_QUALITY_CARD.includes('且不高于窗台'), false, '设计质量卡不应把高度限制扩大到所有家具');
  for (const detail of [
    'stairs：facing',
    'trapdoor',
    'fence_gate',
    '范例代码',
    'BLOCK_USAGE',
    '完整室内',
    '提交前自查',
  ]) {
    assert.equal(DESIGN_QUALITY_CARD.includes(detail), false, `设计质量卡不应照搬施工细节：${detail}`);
  }
});

test('共享质量卡与施工提示同口径：窗下家具不高于窗台', () => {
  assert.ok(BUILDING_QUALITY_INTERIOR.some((item) => item.includes('窗下家具不高于窗台')));
  assert.ok(BUILDING_QUALITY_INTERIOR.some((item) => item.includes('家具不挡门洞、楼梯口、窗台')));
  assert.ok(DESIGN_QUALITY_CARD.includes('窗下家具不高于窗台'));
  assert.equal(DESIGN_QUALITY_CARD.includes('且不高于窗台'), false);
});

test('craft-small 插值共享条目后 CRAFT_SMALL_HINTS 逐字节不变', () => {
  assert.equal(
    createHash('sha256').update(CRAFT_SMALL_HINTS).digest('hex'),
    '4db05c9e8c369889d8c80b9862c464040143c894f89cc61e01b9031c057ec305',
  );
  for (const items of [
    BUILDING_QUALITY_MASSING,
    BUILDING_QUALITY_INTERIOR,
    BUILDING_QUALITY_FACADE,
    BUILDING_QUALITY_ANTI_PATTERNS,
  ]) {
    for (const item of items) assert.ok(CRAFT_SMALL_HINTS.includes(`- ${item}`), `craft-small 缺少共享条目：${item}`);
  }
});

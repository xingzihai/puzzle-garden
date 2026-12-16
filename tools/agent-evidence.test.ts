/** 体素运行原稿、回图和动线核验的离线回归。 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { agentEvidenceCli, analyzeAgentRun, analyzeAgentRuns, matchesLightingReceipt } from './agent-evidence.ts';
import { fixture } from './fixtures/agent-evidence.ts';

test('从模型调用回放原稿，核对所有文件与同版本回图', (t) => {
  const result = analyzeAgentRun(fixture(t, { note: 'mock note' }).dir);
  assert.deepEqual(result.issues, []);
  assert.ok(result.autonomous);
  assert.equal(result.views.followed, 1);
  assert.ok(result.views.finalResponse);
  assert.equal(result.delivery?.files.length, 9);
  assert.equal(result.design.source, 'model');
  assert.equal(result.delivery.noteSha256, createHash('sha256').update('mock note').digest('hex'));
  assert.equal(result.requests, 2);
  const view = result.views.rounds[0];
  assert.ok(view?.checked);
  assert.equal(view.archiveHash, result.delivery.hash);
  assert.equal(view.archiveCells, 2);
  assert.equal(view.archiveBytes, result.delivery.files.find((f) => f.path === 'building.pgar')?.bytes);
});

test('同轮提交、未传图、后续再次编辑都不算末版有看图回复', (t) => {
  for (const options of [{ sameTurn: true }, { noImage: true }, { changed: true }]) {
    const result = analyzeAgentRun(fixture(t, options).dir);
    assert.deepEqual(result.issues, []);
    assert.ok(result.autonomous);
    assert.equal(result.views.followed, options.changed ? 1 : 0);
    assert.equal(result.views.finalResponse, false);
  }
});

test('预置四类输入、模拟、脚本和回放均不计入自主交付', (t) => {
  const dirs = (['code', 'design', 'sheet', 'image'] as const).map((preset) => fixture(t, { preset }).dir);
  dirs.push(fixture(t, { mode: 'script' }).dir, fixture(t, { mode: 'replay' }).dir, fixture(t, { mock: true }).dir);
  const result = analyzeAgentRuns(dirs);
  assert.equal(result.summary.verified, dirs.length);
  assert.equal(result.summary.autonomous, 0);
  assert.equal(result.runs.filter((r) => r.assisted).length, 4);
});

test('篡改交付代码、PGAR、设计、渲染或清单，逐项拒绝通过', (t) => {
  for (const file of ['building.ts', 'building.pgar', 'render/top.png', 'design.md', 'delivery.json']) {
    const { dir } = fixture(t);
    const path = join(dir, 'delivery', file);
    const data = readFileSync(path);
    data[0] = 0;
    writeFileSync(path, data);
    const result = analyzeAgentRun(dir);
    assert.ok(result.issues.length > 0, file);
    assert.equal(result.verified, false);
    assert.equal(result.autonomous, false);
  }
});

test('拒绝不对应的请求、代码、检查、提交和渲染证据', (t) => {
  for (const type of ['llm.request', 'code.version', 'check.result', 'submit', 'render.result']) {
    const { dir, events, save } = fixture(t);
    const event = events.findLast((e) => e.type === type);
    assert.ok(event);
    if (event.type === 'llm.request') event.body.requestSha = '0'.repeat(64);
    if (event.type === 'code.version') event.body.code.bytes++;
    if (event.type === 'check.result') event.body.codeSha = '0'.repeat(64);
    if (event.type === 'submit') event.body.codeVersion++;
    if (event.type === 'render.result') event.body.images.pop();
    save();
    const result = analyzeAgentRun(dir);
    assert.equal(result.verified, false, type);
    assert.ok(result.issues.length > 0);
  }
});

test('失败、中断与半行事件分别报告，批量核对不把缺失路径当成功', (t) => {
  const { dir, events, save } = fixture(t, { failed: true, secondView: 'iso-nw' });
  const failed = analyzeAgentRun(dir);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.code.finalVersion, null);
  assert.equal(failed.code.latestVersion, 1);
  assert.equal(failed.views.responded, 1);
  assert.equal(failed.views.finalPanorama, false);
  assert.equal(failed.views.finalResponse, false);
  assert.equal(failed.stopReason, 'cost-budget');
  assert.deepEqual(failed.issues, []);
  events.pop();
  save();
  assert.equal(analyzeAgentRun(dir).status, 'interrupted');
  appendFileSync(join(dir, 'events.jsonl'), '{"v":');
  const batch = analyzeAgentRuns([dir, dir, join(dir, 'absent')]);
  assert.equal(batch.summary.runs, 2);
  assert.equal(batch.summary.verified, 0);
  assert.ok(batch.runs.every((r) => r.issues.length > 0));
});

test('命令行输出 JSON，严格模式拒绝非自主样本', (t) => {
  const { dir } = fixture(t, { mode: 'replay' });
  let output = '';
  const status = agentEvidenceCli(['--json', '--require-autonomous', dir], (text) => {
    output += text;
  });
  assert.equal(status, 1);
  const report = JSON.parse(output) as { summary: { autonomous: number; verified: number } };
  assert.equal(report.summary.verified, 1);
  assert.equal(report.summary.autonomous, 0);
});

test('全景必须无 focus，外景视角和实传图片都足量，且在提交之前得到响应', (t) => {
  const pair = analyzeAgentRun(fixture(t, { studio: true, secondView: 'iso-nw' }).dir);
  assert.deepEqual(pair.issues, []);
  assert.ok(pair.views.finalDiagonalPair);
  assert.ok(pair.views.finalPanorama);
  const reverse = analyzeAgentRun(fixture(t, { studio: true, firstView: 'iso-sw', secondView: 'iso-ne' }).dir);
  assert.ok(reverse.views.finalPanorama && reverse.views.finalDiagonalPair);
  const top = analyzeAgentRun(fixture(t, { studio: true, secondView: 'top' }).dir);
  assert.ok(top.views.finalPanorama);
  assert.equal(top.views.finalDiagonalPair, false);
  for (const options of [
    { focus: true },
    { partial: true },
    { secondView: 'interior' as const },
    { changed: true },
    { sameTurn: true },
  ]) {
    const report = analyzeAgentRun(fixture(t, { studio: true, secondView: 'iso-nw', ...options }).dir);
    assert.equal(report.views.finalPanorama, false);
    assert.equal(report.autonomous, false);
    assert.ok(report.issues.includes('提交版缺少双全景带图续轮'));
  }
});

test('未送盲读的施工图也须按顺序核对昼夜图注与实发 PNG，不能用哈希集合冒充', () => {
  const day = { view: 'iso-se', png: { sha256: 'a'.repeat(64) } };
  const night = { view: 'iso-nw', png: { sha256: 'b'.repeat(64) } };
  const a = { hash: day.png.sha256, caption: 'iso-se（日景，东南斜上 30°，正交）' };
  const b = { hash: night.png.sha256, caption: 'iso-nw（夜景，西北斜上 30°，正交）' };
  const views = [day, night];
  assert.ok(matchesLightingReceipt(views, [a, b]));
  assert.ok(
    !matchesLightingReceipt(
      [
        { ...day, png: night.png },
        { ...night, png: day.png },
      ],
      [a, b],
    ),
  );
  for (const sent of [
    [b, a],
    [a],
    [a, b, b],
    [a, { ...b, caption: '' }],
    [a, { ...b, caption: 'iso-nw（日景，西北斜上 30°，正交）' }],
    [a, { ...b, caption: 'iso-ne（夜景，东北斜上 30°，正交）' }],
  ])
    assert.ok(!matchesLightingReceipt(views, sent));
  // 即使两视角完全同色，也必须分别附上正确的昼夜说明。
  const identical = [day, { ...night, png: day.png }];
  assert.ok(matchesLightingReceipt(identical, [a, { ...b, hash: a.hash }]));
  assert.ok(!matchesLightingReceipt(identical, [a, a]));
});

test('按各自净空规则核实新旧回执，双向回执同样需要字节吻合', (t) => {
  for (const clearPassage of [true, 'v4', 'v3', 'v2', false] as const) {
    const options = { studio: true, secondView: 'iso-nw' as const, requireRoute: 'built' as const, clearPassage };
    const proof = analyzeAgentRun(fixture(t, { ...options, route: 'passed' }).dir);
    assert.ok(proof.verified && proof.route.finalBuiltPassed);
    const detail = proof.route.rounds[0]?.detail;
    assert.ok(detail);
    assert.equal(detail.includes('返程按反向路点'), Boolean(clearPassage));
    if (clearPassage) assert.ok(detail.includes('净空复核 ' + (clearPassage === true ? 'v5' : clearPassage)));
    assert.equal(analyzeAgentRun(fixture(t, { ...options, route: 'tampered' }).dir).verified, false);
  }
});

test('按 probe.route 的存档与模型坐标实测，失败、篡改与旧版动线不计入末版', (t) => {
  const { dir } = fixture(t, { route: 'passed', requireRoute: true });
  const valid = analyzeAgentRun(dir);
  assert.deepEqual(valid.issues, []);
  assert.ok(valid.route.required && valid.route.finalPassed && valid.autonomous);
  assert.equal(valid.route.rounds[0]?.version, valid.code.finalVersion);
  assert.match(valid.route.rounds[0].detail, /可达，最短 1 步/u);
  assert.equal(
    agentEvidenceCli(['--require-route', dir], () => undefined),
    0,
  );
  for (const options of [
    { route: 'invalid' as const },
    { route: 'tampered' as const },
    { changed: true },
    { failed: true },
  ]) {
    const report = analyzeAgentRun(fixture(t, { route: 'passed', requireRoute: true, ...options }).dir);
    assert.equal(report.route.finalPassed, false);
    assert.equal(report.autonomous, false);
  }
  const none = fixture(t);
  assert.equal(
    agentEvidenceCli(['--require-route', none.dir], () => undefined),
    1,
  );
});

test('仅实体动线能回放到同版 PGAR 并用命令行严格验收', (t) => {
  const { dir } = fixture(t, { route: 'passed', requireRoute: 'built' });
  const report = analyzeAgentRun(dir);
  assert.deepEqual(report.issues, []);
  assert.ok(report.route.required && report.route.builtOnly && report.route.finalBuiltPassed);
  assert.equal(
    agentEvidenceCli(['--require-built-route', dir], () => undefined),
    0,
  );
  assert.equal(
    agentEvidenceCli(['--require-built-route', fixture(t, {}).dir], () => undefined),
    1,
  );
});

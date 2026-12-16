/**
 * agent-loop-study 的解析 / 统计 / fixture 端到端单测（不联网、不调用模型）。
 */
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { loadRegistry } from '@pg/blocks/load';

import {
  analyzeArchiveFile,
  correlate,
  deriveCheckStatus,
  describe as describeStats,
  parseCliArgs,
  parseFactsText,
  parseJsonlText,
  parseMeasuresSummary,
  parseV04Run,
  phaseBinIndex,
  quantile,
  relativeTurn,
  spearman,
  summarizeQualityFacts,
  toCsv,
  toolGroupOf,
} from './agent-loop-study.ts';
import type { RunSource } from './agent-loop-study.ts';

const FIXTURE_ROOT = fileURLToPath(new URL('./fixtures/design-conformance-run9', import.meta.url));
const RUN9_DIR = join(FIXTURE_ROOT, '20261020-112925-build-task-c9736e');

describe('agent-loop-study 纯函数', () => {
  it('parseJsonlText 跳过空行并统计坏行', () => {
    const parsed = parseJsonlText('{"type":"a"}\n\nnot-json\n{"type":"b"}\n');
    assert.equal(parsed.events.length, 2);
    assert.equal(parsed.events[0]?.['type'], 'a');
    assert.equal(parsed.events[1]?.['type'], 'b');
    assert.equal(parsed.badLines, 1);
  });

  it('parseFactsText 解析轮次、检查/看图版本、plan/must 与窗口', () => {
    const text = [
      '[第 161 轮｜已花 ¥4.55 / 上限 ¥100000.00｜墙钟 22 分 / 120 分]',
      '当前稿第 v86 版；最近检查第 v86 版：执行成功（hash 7a85…）。最近看图：第 v84 版。',
      '提交窗口：剩余 2 轮。',
      'plan self-check 11/12; musts 9 verified/1 failed; conflicts 2',
    ].join('\n');
    const p = parseFactsText(text);
    assert.equal(p.round, 161);
    assert.equal(p.totalRounds, null);
    assert.equal(p.spentCny, 4.55);
    assert.equal(p.costLimitCny, 100000);
    assert.equal(p.elapsedMin, 22);
    assert.equal(p.wallLimitMin, 120);
    assert.equal(p.draftVersion, 86);
    assert.equal(p.lastCheckVersion, 86);
    assert.equal(p.lastCheckOutcome, '执行成功');
    assert.equal(p.lastCheckHash, '7a85…');
    assert.equal(p.lastViewVersion, 84);
    assert.equal(p.windowRemaining, 2);
    assert.equal(p.planPhase, 'self-check');
    assert.equal(p.planDone, 11);
    assert.equal(p.planTotal, 12);
    assert.equal(p.mustVerified, 9);
    assert.equal(p.mustFailed, 1);
    assert.equal(p.conflicts, 2);
    assert.equal(p.submitReady, false);
  });

  it('parseFactsText 识别共 N 轮与 submit 就绪', () => {
    const p = parseFactsText(
      '[第 199 轮 / 共 200 轮｜已花 ¥1.85 / 上限 ¥100.00｜墙钟 13 分 / 120 分]\nsubmit 就绪：当前稿 v77 已检查通过。',
    );
    assert.equal(p.round, 199);
    assert.equal(p.totalRounds, 200);
    assert.equal(p.submitReady, true);
    assert.equal(p.planPhase, null);
  });

  it('deriveCheckStatus 兼容有无 status 的旧/新 check.result', () => {
    assert.equal(deriveCheckStatus({ status: 'gates-error' }), 'gates-error');
    assert.equal(deriveCheckStatus({ precheck: { kind: 'ok' }, run: { kind: 'ok' } }), 'ok');
    assert.equal(deriveCheckStatus({ precheck: { kind: 'failed' }, run: null }), 'precheck-failed');
    assert.equal(deriveCheckStatus({ precheck: { kind: 'ok' }, run: { kind: 'build-error' } }), 'build-error');
    assert.equal(deriveCheckStatus({ precheck: { kind: 'ok' }, run: { kind: 'timeout' } }), 'run-timeout');
    assert.equal(deriveCheckStatus({ precheck: { kind: 'ok' }, run: { kind: 'crashed' } }), 'run-crashed');
    assert.equal(deriveCheckStatus({ precheck: { kind: 'ok' }, run: null }), 'unknown');
  });

  it('summarizeQualityFacts / parseMeasuresSummary 压平质量与轨迹指标', () => {
    const rawQuality = {
      facts: {
        totalCells: 100,
        luminance: {
          totalCells: 100,
          bands: [
            { band: 'dark', cells: 10, ratio: 0.1 },
            { band: 'mid', cells: 20, ratio: 0.2 },
            { band: 'light', cells: 30, ratio: 0.3 },
            { band: 'bright', cells: 40, ratio: 0.4 },
          ],
          unclassifiedCells: 0,
        },
        walls: { top: [{ material: 'stone', axis: 'x', cells: 30, widthCells: 6, heightCells: 5 }] },
        openings: {
          count: 2,
          windowCount: 1,
          doorCount: 1,
          otherCount: 0,
          windows: { sillAligned: true, headAligned: false },
        },
        roofs: { items: [{ form: 'pitched' }, { form: 'flat' }, { form: 'unknown' }] },
        massing: {
          spanX: 10,
          spanZ: 8,
          heightCells: 9,
          footprintColumns: 80,
          connectedComponents: 2,
          gridParts: 1,
        },
      },
    };
    const q = summarizeQualityFacts(rawQuality);
    assert.equal(q.totalCells, 100);
    assert.equal(q.darkRatio, 0.1);
    assert.equal(q.brightRatio, 0.4);
    assert.equal(q.flatWallMaxCells, 30);
    assert.equal(q.flatWallMaxWidth, 6);
    assert.equal(q.flatWallMaxHeight, 5);
    assert.equal(q.openingsCount, 2);
    assert.equal(q.windowsCount, 1);
    assert.equal(q.doorsCount, 1);
    assert.equal(q.openingSillAligned, true);
    assert.equal(q.openingHeadAligned, false);
    assert.equal(q.roofsCount, 3);
    assert.equal(q.roofsPitchedCount, 1);
    assert.equal(q.roofsFlatCount, 1);
    assert.equal(q.roofsUnknownCount, 1);
    assert.equal(q.massingConnectedComponents, 2);

    const m = parseMeasuresSummary({
      calls: [{ id: 1 }],
      floating: { cells: 5, edgeOnly: 2, groups: [{}, {}] },
      seams: { cells: 7, groups: [{}] },
      reach: { standable: 200, reached: 50, maxReachedY: 3, maxStandableY: 10 },
      symmetry: {
        axes: [
          { axis: 'z', at: 0, cells: 100, matched: 98, glass: 10, glassMatched: 8 },
          { axis: 'x', at: 1, cells: 100, matched: 81, glass: 0, glassMatched: 0 },
        ],
      },
      belowGround: { cells: 12 },
      roofs: [{ profile: { form: 'pitched' } }],
      quality: rawQuality,
    });
    assert.equal(m.floatingCells, 5);
    assert.equal(m.floatingEdgeOnly, 2);
    assert.equal(m.floatingGroups, 2);
    assert.equal(m.seamCells, 7);
    assert.equal(m.reachRatio, 0.25);
    assert.equal(m.symmetryZRatio, 0.98);
    assert.equal(m.symmetryXRatio, 0.81);
    assert.equal(m.symmetryGlassZRatio, 0.8);
    assert.equal(m.symmetryMaxRatio, 0.98);
    assert.equal(m.belowGroundCells, 12);
    assert.equal(m.roofsPitchedCount, 1);
    assert.equal(m.quality?.flatWallMaxCells, 30);
    assert.equal(m.measuresCallsCount, 1);
  });

  it('describe / quantile 用线性插值分位数', () => {
    assert.equal(quantile([4, 1, 3, 2], 0.5), 2.5);
    assert.equal(quantile([], 0.5), null);
    const d = describeStats([1, 2, 3, 4]);
    assert.equal(d.n, 4);
    assert.equal(d.min, 1);
    assert.equal(d.max, 4);
    assert.equal(d.median, 2.5);
    assert.equal(d.mean, 2.5);
    assert.equal(d.p25, 1.75);
    assert.equal(d.p75, 3.25);
  });

  it('spearman / correlate 处理完美单调、并列与确定性 CI', () => {
    assert.equal(spearman([1, 2, 3, 4], [10, 20, 30, 40]), 1);
    assert.equal(spearman([1, 2, 3, 4], [4, 3, 2, 1]), -1);
    assert.equal(spearman([1, 1, 2, 2], [2, 2, 1, 1]), -1);
    const c = correlate([1, 2, 3, 4, 5, 6], [1, 2, 3, 4, 5, 6], 200, 7);
    assert.equal(c.n, 6);
    assert.equal(c.spearman, 1);
    assert.equal(c.pearson, 1);
    assert.ok(c.ciLow !== null && c.ciHigh !== null && c.ciLow <= c.ciHigh);
    const small = correlate([1, 2], [3, 4]);
    assert.equal(small.n, 2);
    assert.equal(small.ciLow, null);
  });

  it('轮次相对进度/分箱/工具分组与 CSV 转义', () => {
    assert.equal(relativeTurn(1, 1), 0);
    assert.equal(relativeTurn(1, 101), 0);
    assert.equal(relativeTurn(101, 101), 1);
    assert.equal(phaseBinIndex(0), 0);
    assert.equal(phaseBinIndex(0.26), 2);
    assert.equal(phaseBinIndex(1), 5);
    assert.equal(toolGroupOf('edit_code'), 'edit/write');
    assert.equal(toolGroupOf('view_building'), 'view');
    assert.equal(toolGroupOf('reference'), 'plan/read/ref/design');
    assert.equal(toolGroupOf('massing'), 'other');
    const csv = toCsv(
      ['a', 'b'],
      [
        { a: 'x,y', b: 'q"uote' },
        { a: null, b: 3 },
      ],
    );
    assert.equal(csv, 'a,b\n"x,y","q""uote"\n,3\n');
  });

  it('parseCliArgs 解析输出目录/过滤/开关并拒绝未知参数', () => {
    const opts = parseCliArgs(
      [
        '--out',
        '/tmp/study',
        '--filter',
        'v5',
        '--filter',
        'run9',
        '--skip-archives',
        '--quality-trajectory',
        '--no-cache',
      ],
      '/repo',
    );
    assert.equal(opts.root, resolve('/repo'));
    assert.equal(opts.outDir, resolve('/repo', '/tmp/study'));
    assert.deepEqual(opts.filters, ['v5', 'run9']);
    assert.equal(opts.skipArchives, true);
    assert.equal(opts.qualityTrajectory, true);
    assert.equal(opts.noCache, true);
    assert.throws(() => parseCliArgs(['--bogus'], '/repo'), /未知参数/);
  });
});

describe('agent-loop-study fixture 端到端', () => {
  it('parseV04Run 读取 design-conformance-run9 全事件流（无 blobs 诚实记缺失）', () => {
    const source: RunSource = {
      key: 'fixture/design-conformance-run9',
      dataset: 'fixture-v04-full',
      sourceKind: 'fixture-v04',
      versionLabel: 'run9-craft-small',
      runLabel: 'design-conformance-run9',
      description: 'test',
      eventsPath: join(RUN9_DIR, 'events.jsonl'),
      tracePath: null,
      archivePath: join(RUN9_DIR, 'delivery/building.pgar'),
    };
    const parsed = parseV04Run(source, resolve(FIXTURE_ROOT, '../../..'));
    assert.ok(parsed !== null);
    assert.equal(parsed.meta.totals.turns, 81);
    assert.equal(parsed.turns.length, 81);
    assert.equal(parsed.meta.checksTotal, 19);
    assert.equal(parsed.meta.checksOk, 18);
    assert.equal(parsed.meta.checksExplicit, 19);
    assert.equal(parsed.meta.checksAuto, 0);
    assert.equal(parsed.meta.delivered, true);
    assert.equal(parsed.meta.outcome, 'delivered');
    assert.equal(parsed.meta.promptVariant, 'craft-small');
    assert.equal(parsed.meta.factsFormat, 8);
    assert.equal(parsed.meta.totals.costCny, 0.90698792);
    assert.equal(parsed.meta.milestones['firstOkCheckTurn'], 3);
    assert.equal(parsed.meta.missingBlobs, 98);
    assert.equal(parsed.checks.filter((c) => c.metricsAttached).length, 0);
    assert.equal(parsed.checks.find((c) => c.runKind === 'ok')?.cells, 376);
  });

  it('analyzeArchiveFile 用当前 @pg/analysis 重算 run-9 存档并匹配冻结证据指标', () => {
    const { metrics } = analyzeArchiveFile(join(RUN9_DIR, 'delivery/building.pgar'), loadRegistry());
    assert.equal(metrics.sha256, '80d71115bf65ce5e991d2a65082798ba5f29039e0e74f1c66ed04c34df1954d3');
    assert.equal(metrics.cells, 835);
    assert.equal(metrics.partsCount, 0);
    assert.equal(metrics.floating.cells, 0);
    assert.equal(metrics.seams.cells, 0);
    assert.equal(metrics.reach.ratio, 0.6166);
    assert.equal(metrics.reach.standable, 313);
    assert.equal(metrics.reach.reached, 193);
    assert.equal(metrics.symmetry.maxRatio, 0.9892);
    assert.equal(metrics.openings.count, null);
    assert.equal(metrics.walls.maxCells, 27);
    assert.equal(metrics.massing.connectedComponents, 1);
    assert.equal(metrics.massing.heightCells, 11);
    assert.equal(metrics.luminance.darkRatio, 0.47664670658682634);
    assert.equal(metrics.luminance.brightRatio, 0.019161676646706587);
  });
});

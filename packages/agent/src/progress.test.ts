import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  createProgressState,
  PROGRESS_WARN_CHECKS,
  PROGRESS_WARN_TURNS,
  progressNotice,
  recordProgress,
  snapshotOf,
} from './progress.ts';
import type { ProgressMeasures, ProgressObservation } from './progress.ts';

const measures = (over: Partial<ProgressMeasures> = {}): ProgressMeasures => ({
  floating: { cells: 100 },
  seams: { cells: 20 },
  reach: { standable: 100, reached: 50 },
  symmetry: { axes: [{ cells: 10, matched: 9 }] },
  ...over,
});

const obs = (
  version: number,
  turn: number,
  over: {
    readonly cells?: number;
    readonly floating?: number;
    readonly seams?: number;
    readonly standable?: number;
    readonly reached?: number;
    readonly symmetry?: ProgressMeasures['symmetry'];
  } = {},
): ProgressObservation => ({
  turn,
  version,
  cells: over.cells ?? 10_000,
  measures: measures({
    ...(over.floating === undefined ? {} : { floating: { cells: over.floating } }),
    ...(over.seams === undefined ? {} : { seams: { cells: over.seams } }),
    ...(over.standable === undefined && over.reached === undefined
      ? {}
      : { reach: { standable: over.standable ?? 100, reached: over.reached ?? 50 } }),
    ...(over.symmetry === undefined ? {} : { symmetry: over.symmetry }),
  }),
});

describe('progress tracking', () => {
  it('没有可测指标或首次基线不提示', () => {
    const empty = createProgressState();
    assert.equal(progressNotice(empty, 30), null);
    const base = recordProgress(empty, obs(1, 2));
    assert.equal(progressNotice(base, 30), null, '只有基线、没有后续未改善检查不提示');
    assert.deepEqual(base.best, base.latest);
    assert.equal(base.lastProgressVersion, 1);
    assert.equal(base.checksSinceProgress, 0);
  });

  it('同版本重复检查不重置也不重复计未改善次数', () => {
    const first = recordProgress(createProgressState(), obs(1, 2));
    const repeat = recordProgress(first, obs(1, 10));
    assert.equal(repeat, first);
  });

  it('多次新版本检查无改善且轮数达阈值后给出包含当前/最好状态与建议的提示', () => {
    let state = recordProgress(createProgressState(), obs(1, 2));
    state = recordProgress(state, obs(2, 4, { floating: 120, cells: 10_100 }));
    state = recordProgress(state, obs(3, 6, { floating: 110, cells: 10_200 }));
    assert.equal(state.checksSinceProgress, 2);
    assert.equal(progressNotice(state, 11), null, '距上次进展不满 10 轮时不提示');
    const notice = progressNotice(state, 22);
    assert.ok(notice !== null);
    assert.match(notice, /已 20 轮无可测改善/);
    assert.match(notice, /上次第 2 轮 v1/);
    assert.match(notice, new RegExp(`${String(PROGRESS_WARN_CHECKS)} 次新版本检查未改善`));
    assert.match(notice, /当前 v3 悬空 110、夹层 20、体素 10200/);
    assert.match(notice, /运行期最好悬空 100、夹层 20/);
    assert.match(notice, /建议聚焦最高杠杆修复，或核对当前版本后考虑提交/);
    // 纯函数、确定性：重复调用逐字相同。
    assert.equal(progressNotice(state, 22), notice);
    assert.equal(PROGRESS_WARN_TURNS, 10);
  });

  it('改善重置计数并更新最好值：悬空/夹层下降、可达/对称/显著体素增长', () => {
    const base = recordProgress(createProgressState(), obs(1, 2));
    const improvedFloating = recordProgress(base, obs(2, 4, { floating: 80 }));
    assert.equal(improvedFloating.checksSinceProgress, 0);
    assert.equal(improvedFloating.lastProgressVersion, 2);
    assert.ok(improvedFloating.best !== null);
    assert.equal(improvedFloating.best.floating, 80);
    assert.equal(improvedFloating.best.seams, 20);

    const improvedReach = recordProgress(improvedFloating, obs(3, 5, { floating: 80, reached: 60 }));
    assert.equal(improvedReach.lastProgressVersion, 3);
    assert.equal(improvedReach.checksSinceProgress, 0);
    assert.ok(improvedReach.best !== null);
    assert.equal(improvedReach.best.reachRatio, 0.6);

    const improvedSymmetry = recordProgress(
      improvedReach,
      obs(4, 6, {
        floating: 80,
        reached: 60,
        symmetry: { axes: [{ cells: 10, matched: 10 }] },
      }),
    );
    assert.equal(improvedSymmetry.lastProgressVersion, 4);
    assert.ok(improvedSymmetry.best !== null);
    assert.equal(improvedSymmetry.best.symmetryMax, 1);
  });

  it('劣化或微小波动不视为进展；最好值保留历史最佳', () => {
    let state = recordProgress(createProgressState(), obs(1, 2));
    state = recordProgress(state, obs(2, 4, { floating: 150, seams: 30, reached: 40, cells: 9_000 }));
    assert.equal(state.checksSinceProgress, 1);
    assert.ok(state.best !== null);
    assert.equal(state.best.floating, 100);
    assert.equal(state.best.seams, 20);
    assert.equal(state.best.reachRatio, 0.5);
    assert.ok(state.latest !== null);
    assert.equal(state.latest.floating, 150);

    // 体素增长不到 2%（10000 -> 10100）不视为可测进展。
    state = recordProgress(state, obs(3, 6, { floating: 150, seams: 30, reached: 40, cells: 10_100 }));
    assert.equal(state.checksSinceProgress, 2);
    assert.equal(state.lastProgressVersion, 1);

    // 达到 2% 增长（>10200）才重置。
    state = recordProgress(state, obs(4, 8, { floating: 150, seams: 30, reached: 40, cells: 10_300 }));
    assert.equal(state.checksSinceProgress, 0);
    assert.equal(state.lastProgressVersion, 4);
    assert.ok(state.best !== null);
    assert.equal(state.best.cells, 10_300);
  });

  it('可达比例阈值与对称最大值：小抖动不重置，超阈值才改善', () => {
    let state = recordProgress(createProgressState(), obs(1, 2, { standable: 1000, reached: 500 }));
    // 可达比例 +0.004 小于阈值 0.005，不视为进展。
    state = recordProgress(state, obs(2, 4, { standable: 1000, reached: 504 }));
    assert.equal(state.checksSinceProgress, 1);
    state = recordProgress(state, obs(3, 6, { standable: 1000, reached: 504 }));
    assert.equal(state.checksSinceProgress, 2);
    const betterSym = recordProgress(
      state,
      obs(4, 8, { standable: 1000, reached: 504, symmetry: { axes: [{ cells: 10, matched: 10 }] } }),
    );
    assert.equal(betterSym.checksSinceProgress, 0);
    assert.ok(betterSym.best !== null);
    assert.equal(betterSym.best.symmetryMax, 1);
  });

  it('snapshotOf：无站立点与无对称轴时保守为 null', () => {
    const snap = snapshotOf({
      turn: 1,
      version: 1,
      cells: 0,
      measures: measures({ reach: { standable: 0, reached: 0 }, symmetry: { axes: [] } }),
    });
    assert.equal(snap.reachRatio, null);
    assert.equal(snap.symmetryMax, null);
  });
});

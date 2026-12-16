/**
 * 确定性进度状态（只产软提示，不参与护栏 / 停止 / 预算 / submit）。
 *
 * 记录最近一次成功检查的可测指标，以及相对运行期最好值的改善情况：
 * - 只有执行成功且带回测量指标（悬空 / 夹层 / 可达 / 对称 / 体素）时才更新，不做无依据猜测；
 * - 首次有指标的成功检查作为基线；后续新版本检查出现可测改善才重置“未见改善”计数；
 * - 快照与提示文本完全由检查结果、版本号与轮次决定，便于回放与测试。
 *
 * 纯数据与纯函数；不读 I/O、不持有全局可变状态。
 */

export interface ProgressMeasures {
  readonly floating: { readonly cells: number };
  readonly seams: { readonly cells: number };
  readonly reach: { readonly standable: number; readonly reached: number };
  readonly symmetry: {
    readonly axes: readonly { readonly cells: number; readonly matched: number }[];
  };
}

export interface ProgressObservation {
  /** 本次成功检查所在的轮次（从 1 起）。 */
  readonly turn: number;
  /** 本次成功检查的代码版本（从 1 起）。 */
  readonly version: number;
  /** 存档实体格数。 */
  readonly cells: number;
  readonly measures: ProgressMeasures;
}

export interface ProgressSnapshot {
  readonly turn: number;
  readonly version: number;
  readonly cells: number;
  readonly floating: number;
  readonly seams: number;
  /** 可达比例（reached / standable）；没有站立点时为 null。 */
  readonly reachRatio: number | null;
  /** 各对称轴 matched / cells 的最大值；没有轴时为 null。 */
  readonly symmetryMax: number | null;
}

export interface ProgressState {
  /** 运行期各指标最好值（分项取最好：悬空 / 夹层越小越好，可达 / 对称 / 体素越大越好）。 */
  readonly best: ProgressSnapshot | null;
  /** 最近一次有指标的成功检查。 */
  readonly latest: ProgressSnapshot | null;
  readonly lastProgressTurn: number | null;
  readonly lastProgressVersion: number | null;
  /** 自上次可测进展后，新版本成功检查仍未改善的次数（同版本重复检查不计）。 */
  readonly checksSinceProgress: number;
}

/** 距上次可测进展至少这么多轮才提示。 */
export const PROGRESS_WARN_TURNS = 10;
/** 至少有这么多次新版本成功检查未改善才提示，避免刚进入长任务就打扰。 */
export const PROGRESS_WARN_CHECKS = 2;
/** 可达 / 对称比例的改善阈值，过滤舍入噪声。 */
export const PROGRESS_RATIO_GAIN = 0.005;
/** 体素数的改善阈值：至少 2%，且小体量至少多 10 格，避免装饰微调被当成进展。 */
const CELLS_GAIN_RATIO = 0.02;
const CELLS_GAIN_MIN = 10;

export function createProgressState(): ProgressState {
  return {
    best: null,
    latest: null,
    lastProgressTurn: null,
    lastProgressVersion: null,
    checksSinceProgress: 0,
  };
}

function reachRatioOf(measures: ProgressMeasures): number | null {
  const { standable, reached } = measures.reach;
  return standable > 0 ? reached / standable : null;
}

function symmetryMaxOf(measures: ProgressMeasures): number | null {
  let max: number | null = null;
  for (const axis of measures.symmetry.axes) {
    if (axis.cells <= 0) continue;
    const ratio = axis.matched / axis.cells;
    if (max === null || ratio > max) max = ratio;
  }
  return max;
}

export function snapshotOf(obs: ProgressObservation): ProgressSnapshot {
  return {
    turn: obs.turn,
    version: obs.version,
    cells: obs.cells,
    floating: obs.measures.floating.cells,
    seams: obs.measures.seams.cells,
    reachRatio: reachRatioOf(obs.measures),
    symmetryMax: symmetryMaxOf(obs.measures),
  };
}

function maxNullable(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.max(a, b);
}

function isImprovement(best: ProgressSnapshot, next: ProgressSnapshot): boolean {
  if (next.floating < best.floating) return true;
  if (next.seams < best.seams) return true;
  if (next.reachRatio !== null && (best.reachRatio === null || next.reachRatio > best.reachRatio + PROGRESS_RATIO_GAIN))
    return true;
  if (
    next.symmetryMax !== null &&
    (best.symmetryMax === null || next.symmetryMax > best.symmetryMax + PROGRESS_RATIO_GAIN)
  )
    return true;
  const cellsGain = Math.max(CELLS_GAIN_MIN, Math.floor(best.cells * CELLS_GAIN_RATIO));
  return next.cells > best.cells + cellsGain;
}

/** 记录一次成功检查（仅在调用方确认 status ok 且有测量指标时调用）。纯函数，返回新状态。 */
export function recordProgress(state: ProgressState, obs: ProgressObservation): ProgressState {
  const snap = snapshotOf(obs);
  if (
    state.best === null ||
    state.latest === null ||
    state.lastProgressTurn === null ||
    state.lastProgressVersion === null
  ) {
    return {
      best: snap,
      latest: snap,
      lastProgressTurn: obs.turn,
      lastProgressVersion: obs.version,
      checksSinceProgress: 0,
    };
  }
  // 同一版本重复 check 不构成进展，也不重复计未改善次数（避免重复检查被误报为多轮停滞）。
  if (state.latest.version === obs.version) return state;
  if (!isImprovement(state.best, snap)) {
    return { ...state, latest: snap, checksSinceProgress: state.checksSinceProgress + 1 };
  }
  const best: ProgressSnapshot = {
    turn: obs.turn,
    version: obs.version,
    cells: Math.max(state.best.cells, snap.cells),
    floating: Math.min(state.best.floating, snap.floating),
    seams: Math.min(state.best.seams, snap.seams),
    reachRatio: maxNullable(state.best.reachRatio, snap.reachRatio),
    symmetryMax: maxNullable(state.best.symmetryMax, snap.symmetryMax),
  };
  return {
    best,
    latest: snap,
    lastProgressTurn: obs.turn,
    lastProgressVersion: obs.version,
    checksSinceProgress: 0,
  };
}

/**
 * 生成下一轮事实行里的进度软提示；没有可测指标、未达阈值时返回 null。
 * `currentTurn` 是刚结束的这一轮（runner 事实行传入 nextTurn - 1）。
 */
export function progressNotice(state: ProgressState, currentTurn: number): string | null {
  const { latest, best, lastProgressTurn, lastProgressVersion } = state;
  if (
    latest === null ||
    best === null ||
    lastProgressTurn === null ||
    lastProgressVersion === null ||
    state.checksSinceProgress < PROGRESS_WARN_CHECKS
  )
    return null;
  const stalledTurns = currentTurn - lastProgressTurn;
  if (stalledTurns < PROGRESS_WARN_TURNS) return null;
  return (
    `进度提示：已 ${String(stalledTurns)} 轮无可测改善（上次第 ${String(lastProgressTurn)} 轮 v${String(lastProgressVersion)}，` +
    `${String(state.checksSinceProgress)} 次新版本检查未改善）；当前 v${String(latest.version)} 悬空 ${String(latest.floating)}、` +
    `夹层 ${String(latest.seams)}、体素 ${String(latest.cells)}；运行期最好悬空 ${String(best.floating)}、夹层 ${String(best.seams)}。` +
    '建议聚焦最高杠杆修复，或核对当前版本后考虑提交。'
  );
}

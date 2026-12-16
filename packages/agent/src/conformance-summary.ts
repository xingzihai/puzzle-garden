/**
 * `check_code` 的逐对象一致性摘要（WS1）：把 `@pg/analysis/object-diff` 的 `DiffReport` 压成
 * 模型可见的 compact 文本。只报告，不参与 submit 判定；本文件无 I/O、无工具依赖。
 */

import type { DiffItem, DiffReport, DiffStatus } from '@pg/analysis/object-diff';

type Snapshot = Readonly<Record<string, unknown>>;

const STATUS_LABEL: Readonly<Record<DiffStatus, string>> = {
  pass: 'PASS',
  fail: 'FAIL',
  missing: 'MISSING',
  unverified: 'UNVERIFIED',
  extra: 'EXTRA',
};

const TRUNCATED = '…（已截断）';
/** pass 项超过该数时只展开前 limit-1 项的完整行，其余压成一行 id 列表，把篇幅留给失败对象。 */
const PASS_DETAIL_LIMIT = 6;
const PASS_ID_LIMIT = 20;

function isRecord(value: unknown): value is Snapshot {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isBoundsTuple(value: unknown): value is readonly [number, number, number, number, number, number] {
  return (
    Array.isArray(value) &&
    value.length === 6 &&
    value.every((entry: unknown) => typeof entry === 'number' && Number.isFinite(entry))
  );
}

function isVector3(value: unknown): value is readonly [number, number, number] {
  return (
    Array.isArray(value) &&
    value.length === 3 &&
    value.every((entry: unknown) => typeof entry === 'number' && Number.isFinite(entry))
  );
}

function formatScalar(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'number' || typeof value === 'string' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return '?';
  }
}

function formatNumber(value: number): string {
  return String(value);
}

function tupleText(value: readonly [number, number, number, number, number, number]): string {
  return `[${value.slice(0, 3).map(formatNumber).join(',')}]..[${value.slice(3, 6).map(formatNumber).join(',')}]`;
}

function flatTupleText(value: readonly [number, number, number, number, number, number]): string {
  return `[${value.map(formatNumber).join(',')}]`;
}

function boundsText(snapshot: Snapshot | null): string {
  if (snapshot === null) return '无';
  const bounds = snapshot['bounds'];
  if (isBoundsTuple(bounds)) return tupleText(bounds);
  if (isRecord(bounds)) {
    const min = bounds['min'];
    const max = bounds['max'];
    if (isVector3(min) && isVector3(max)) {
      return `[${min.map(formatNumber).join(',')}]..[${max.map(formatNumber).join(',')}]`;
    }
  }
  return '无法读取';
}

function displayId(item: DiffItem): string {
  const raw = item.expectedId ?? item.actualId ?? item.id;
  return raw === item.kind || raw.startsWith(`${item.kind}:`) ? raw : `${item.kind}:${raw}`;
}

function roofFacts(snapshot: Snapshot | null): string | null {
  if (snapshot === null) return null;
  const nested = snapshot['roof'];
  const source = isRecord(nested) ? nested : snapshot;
  const form = source['form'] ?? source['formHint'];
  const pitch = source['pitchDegrees'];
  const eave = source['eaveY'];
  const ridge = source['ridgeY'];
  if (form === undefined && pitch === undefined && eave === undefined && ridge === undefined) return null;
  return `form=${formatScalar(form)} pitch=${formatScalar(pitch)} eave=${formatScalar(eave)} ridge=${formatScalar(ridge)}`;
}

function openingFacts(snapshot: Snapshot | null): string | null {
  if (snapshot === null) return null;
  const nested = snapshot['opening'];
  const source = isRecord(nested) ? nested : snapshot;
  const width = source['width'];
  const height = source['height'];
  const sill = source['sillY'];
  const head = source['headY'];
  if (width === undefined && height === undefined && sill === undefined && head === undefined) return null;
  return `width=${formatScalar(width)} height=${formatScalar(height)} sillY=${formatScalar(sill)} headY=${formatScalar(head)}`;
}

function factsFor(item: DiffItem, snapshot: Snapshot | null): string | null {
  if (item.kind === 'roof') return roofFacts(snapshot);
  if (item.kind === 'opening') return openingFacts(snapshot);
  return null;
}

/** 存档逐格检查给出测量与带位置的中文诊断，不提供对象图包围盒。门洞 top 是闭上界。 */
function measuredOpening(snapshot: Snapshot | null): string | null {
  const checks = snapshot?.['checks'];
  if (!Array.isArray(checks)) return null;
  const measurement = snapshot?.['measurement'];
  const actual = isRecord(measurement) ? measurement['actual'] : null;
  const parts: string[] = [];
  if (isRecord(actual)) {
    const axis = actual['planeAxis'];
    const plane = actual['plane'];
    if ((axis === 'x' || axis === 'z') && typeof plane === 'number') parts.push(`${axis}=${String(plane)}`);
    const glass = actual['glass'];
    const aperture = actual['aperture'];
    let facts = isRecord(glass) ? openingFacts(glass) : null;
    if (isRecord(aperture)) {
      const top = aperture['top'];
      facts = openingFacts({ ...aperture, sillY: aperture['bottom'], headY: typeof top === 'number' ? top + 1 : null });
    }
    if (facts !== null) parts.push(facts);
  }
  if (parts.length === 0) parts.push('未取得洞口实测');
  // 遮挡/净空的 delta 可能包含整组方块状态。保留前两条问题定位，硬性检查优先。
  const issues = checks
    .filter(isRecord)
    .filter((c) => c['status'] === 'fail' || c['status'] === 'unverified')
    .sort((a, b) => Number(b['severity'] === 'hard') - Number(a['severity'] === 'hard'));
  for (const issue of issues.slice(0, 2)) {
    const detail = issue['detail'];
    if (typeof detail === 'string') parts.push(truncate(detail.replace(/\s+/g, ' ').trim(), 160));
  }
  if (issues.length > 2) parts.push(`另 ${String(issues.length - 2)} 项未展开`);
  return parts.join(' ');
}

function deltaText(item: DiffItem, numericOnly = false): string {
  const keys = Object.keys(item.delta).sort();
  const parts: string[] = [];
  for (const key of keys) {
    const entry = item.delta[key];
    if (entry === undefined || (numericOnly && typeof entry.delta !== 'number')) continue;
    if (key === 'bounds' && isBoundsTuple(entry.delta)) {
      parts.push(`Δ ${flatTupleText(entry.delta)}（bounds）`);
    } else if (typeof entry.delta === 'number') {
      const sign = entry.delta > 0 ? '+' : '';
      parts.push(`Δ ${sign}${formatNumber(entry.delta)}（${key}）`);
    } else if (entry.delta === null || typeof entry.delta === 'string' || typeof entry.delta === 'boolean') {
      parts.push(`Δ ${formatScalar(entry.expected)}→${formatScalar(entry.actual)}（${key}）`);
    } else {
      parts.push(`Δ ${formatScalar(entry.delta)}（${key}）`);
    }
  }
  return parts.join(' ');
}

function itemLine(item: DiffItem): string {
  const parts = [`- ${STATUS_LABEL[item.status]} ${displayId(item)}`, `期望 ${boundsText(item.expected)}`];
  const expectedFacts = factsFor(item, item.expected);
  if (expectedFacts !== null) parts.push(expectedFacts);
  const measured = item.kind === 'opening' ? measuredOpening(item.actual) : null;
  parts.push(`实际 ${measured ?? boundsText(item.actual)}`);
  const actualFacts = measured === null ? factsFor(item, item.actual) : null;
  if (actualFacts !== null) parts.push(actualFacts);
  const delta = deltaText(item, measured !== null);
  if (delta.length > 0) parts.push(delta);
  if (item.status === 'unverified' && item.severity === 'hard') {
    parts[parts.length - 1] = `${parts[parts.length - 1] ?? ''}（blocking）`;
  }
  return parts.join(' ');
}

function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 0) return '';
  if (maxChars <= TRUNCATED.length) return TRUNCATED.slice(0, maxChars);
  const budget = maxChars - TRUNCATED.length;
  let head = text.slice(0, budget);
  const lastNewline = head.lastIndexOf('\n');
  if (lastNewline > 0) head = head.slice(0, lastNewline);
  const lastCode = head.charCodeAt(head.length - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) head = head.slice(0, -1);
  return lastNewline > 0 ? `${head}\n${TRUNCATED}` : `${head}${TRUNCATED}`;
}

/**
 * 生成 compact 的逐对象一致性文本。非 pass 项在前，pass 项在后；超过 `maxChars` 时安全截断。
 */
export function formatConformanceSummary(report: DiffReport, maxChars = 2500): string {
  const expectedCount = report.items.filter((item) => item.expectedId !== null).length;
  const header =
    `一致性（仅报告，不拦截）：blocking ${String(report.summary.blockingCount)} / expected ${String(expectedCount)}` +
    `｜pass ${String(report.summary.pass)}、fail ${String(report.summary.fail)}、` +
    `unverified ${String(report.summary.unverified)}、missing ${String(report.summary.missing)}、` +
    `extra ${String(report.summary.extra)}`;
  const ordered = report.items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => Number(a.item.status === 'pass') - Number(b.item.status === 'pass') || a.index - b.index)
    .map(({ item }) => item);
  const failures = ordered.filter((item) => item.status !== 'pass');
  const passes = ordered.filter((item) => item.status === 'pass');
  const lines = [header, ...failures.map(itemLine)];
  if (passes.length <= PASS_DETAIL_LIMIT) {
    lines.push(...passes.map(itemLine));
  } else {
    const detailed = passes.slice(0, PASS_DETAIL_LIMIT - 1);
    const rest = passes.slice(PASS_DETAIL_LIMIT - 1);
    lines.push(...detailed.map(itemLine));
    const ids = rest.slice(0, PASS_ID_LIMIT).map(displayId);
    const tail = rest.length > PASS_ID_LIMIT ? `…另 ${String(rest.length - PASS_ID_LIMIT)} 项` : '';
    lines.push(`- PASS 其余 ${String(rest.length)} 项（未展开）：${ids.join('、')}${tail}`);
  }
  return truncate(lines.join('\n'), maxChars);
}

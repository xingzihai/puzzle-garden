/**
 * 卡死护栏（AGENT-SPEC §6.2）：
 * 1) 连续 5 次同名同参数工具调用且结果文本相同 → 第 3 次提醒、第 5 次停止；
 * 2) 连续多次同类工具错误（工具名 + status/有效错误行归一化模板，忽略坐标、行号与版本号数字）→
 *    第 2 次提醒、第 6 次停止 `stuck`。模型反复换参数硬试同一个错误时也能被提醒或阻止。
 *
 * 错误行不是机械取结果首行：check_code 的预检失败首行是泛化标题，真实诊断在后续行；
 * edit_code 自动检查失败的首行仍是编辑成功文案。签名从与 status 对应的有效错误行提取，
 * 缺 status 的旧/手工摘要按与真实 status 一致的口径推断，让新旧摘要能继续合并计数。
 *
 * 比较的键是（工具名、参数原文、结果文本）或归一化错误签名；runner 把本轮之前的调用放进
 * state.callsBefore（保留足够历史），本护栏只读不改。纯函数。
 */

import type { Guard, GuardAction, GuardState, ToolCallSummary, TurnSummary } from '@pg/agent/guards/types';

/** 同名同参数同结果：第 3 次在事实行提醒。 */
export const STUCK_WARN_AT = 3;
/** 同名同参数同结果：第 5 次停止。 */
export const STUCK_STOP_AT = 5;
/** 同类错误签名：第 2 次在下一轮事实行提醒。 */
export const SAME_ERROR_WARN_AT = 2;
/** 同类错误签名：第 6 次停止（高于同参阈值，给模型自愈机会）。 */
export const SAME_ERROR_STOP_AT = 6;
/** runner 的 callsBefore 至少要保留的条数：覆盖两种停止阈值并少 1 条（当前轮另算）。 */
export const STUCK_HISTORY_CALLS = Math.max(STUCK_STOP_AT, SAME_ERROR_STOP_AT) - 1;

/** 这些 status 不算“错误重复”（成功、已提交跳过、被后续调用取代或取消类终态）。 */
const NON_ERROR_STATUSES: ReadonlySet<string> = new Set([
  'ok',
  'accepted',
  'superseded',
  'skipped-submitted',
  'stopped',
  'cancelled',
  'aborted',
]);

/** status 缺失（旧调用方 / 外部摘要）时识别错误的文本线索（中文 + 英文 / TS 诊断）。 */
const ERROR_TEXT_HINT =
  /错误|出错|报错|失败|不合法|未生效|没有执行|未执行|未找到|不能|无法|超出|超过|越界|缺少|还没有|异常|未通过|没通过|请先|超时|崩溃|内存不足|内存超限/i;
const ENGLISH_ERROR_HINT =
  /TS\d{4}|(?:Type|Syntax|Range|Reference|Eval|URI)?Error\s*:|\b(?:error|failed|failure|exception|invalid|unsupported|timeout|timed out|not found|missing|denied|exceeded?|crash(?:ed)?|cannot|abort(?:ed)?)\b/i;

const EDIT_AUTO_CHECK_MARKER = /\r?\n自动检查（edit_code 后）：\r?\n/;
const PRECHECK_FAILED_HEADER = /^第\s*v\d+\s*版：类型预检未通过（/;
const DIAGNOSTIC_LINE = /^\S+:\d+:\d+\s+(\S+)\s+(.+)$/;
const NOT_EXECUTED_STOPPED = /^本轮已停止（[^）]*），未执行。?$/;
const NOT_EXECUTED_CANCELLED = /^本轮已取消（cancelled），未执行。?$/;
const ABORTED_CANCELLED =
  /^(?:工具执行被中止（cancelled），结果未计入。|执行被中止（cancelled）。|看图被中止（cancelled）。)$/;

function same(a: ToolCallSummary, b: ToolCallSummary): boolean {
  return a.name === b.name && a.arguments === b.arguments && a.result === b.result;
}

/** 末尾连续同名同参数同结果的条数。 */
export function stuckStreak(calls: readonly ToolCallSummary[]): number {
  const last = calls[calls.length - 1];
  if (last === undefined) return 0;
  let streak = 0;
  for (let i = calls.length - 1; i >= 0; i -= 1) {
    const call = calls[i];
    if (call === undefined || !same(call, last)) break;
    streak += 1;
  }
  return streak;
}

function firstNonEmptyLine(text: string): string {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed !== '') return trimmed;
  }
  return '';
}

function autoCheckText(result: string): string | null {
  const match = EDIT_AUTO_CHECK_MARKER.exec(result);
  if (match !== null) return result.slice(match.index + match[0].length);
  if (result.startsWith('自动检查（edit_code 后）：\n')) return result.slice('自动检查（edit_code 后）：\n'.length);
  return null;
}

/** 从 check_code / edit_code 自动检查文本里取有效错误行（预检取首条诊断的 code + message）。 */
function extractCheckErrorText(text: string): string | null {
  const lines = text.split(/\r?\n/);
  let fallback: string | null = null;
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i] ?? '';
    const line = raw.trim();
    if (line === '') continue;
    if (PRECHECK_FAILED_HEADER.test(line)) {
      for (let j = i + 1; j < lines.length; j += 1) {
        const nextRaw = lines[j] ?? '';
        const next = nextRaw.trim();
        if (next === '') continue;
        if (/^\s/.test(nextRaw)) continue; // 诊断附带的源码行
        const diag = DIAGNOSTIC_LINE.exec(next);
        if (diag !== null) return `${diag[1] ?? ''} ${diag[2] ?? ''}`.trim();
        return next;
      }
      fallback ??= line;
      continue;
    }
    // 测量 / 门槛在“执行成功”之后才报错：优先于普通成功头与门禁明细。
    if (/测量\/分析不可用|门槛判定不可用/.test(line)) return line;
    if (
      /执行出错|执行超时|执行内存不足|存档或报告超过大小上限|本次执行结果无法返回|执行进程异常退出|类型预检(?:未通过|超过|用尽|内部错误)|沙箱内部错误|指定接口配置无效|超过上限.*没有执行|工具执行异常/.test(
        line,
      )
    ) {
      return line;
    }
    if (
      /^已改为第 v\d+ 版/.test(line) ||
      /^第 v\d+ 版：执行成功/.test(line) ||
      /^自动检查（edit_code 后）：?$/.test(line) ||
      /^编辑已生效.*自动检查（edit_code 后）因取消未完成/.test(line)
    ) {
      continue;
    }
    fallback ??= line;
  }
  return fallback;
}

function isJsonObjectStart(line: string): boolean {
  return line.startsWith('{') || line.startsWith('[');
}

/** 结果本身是 JSON 时取错误消息，避免所有 JSON 错误只比较首个 `{`。 */
function extractJsonErrorText(result: string): string | null {
  const trimmed = result.trim();
  if (!isJsonObjectStart(trimmed)) return null;
  try {
    const value: unknown = JSON.parse(trimmed);
    if (typeof value !== 'object' || value === null) return null;
    const record = value as Record<string, unknown>;
    const parts: string[] = [];
    const push = (v: unknown): void => {
      if (typeof v === 'string' && v.trim() !== '') parts.push(v.trim());
      else if (typeof v === 'number' || typeof v === 'boolean') parts.push(String(v));
    };
    push(record['code']);
    push(record['error']);
    push(record['message']);
    push(record['detail']);
    push(record['stderr']);
    const nested = record['error'];
    if (typeof nested === 'object' && nested !== null) {
      const inner = nested as Record<string, unknown>;
      push(inner['code']);
      push(inner['message']);
      push(inner['detail']);
    }
    return parts.length === 0 ? null : parts.join(' ');
  } catch {
    return null;
  }
}

/** 与 status 对应的有效错误行（普通工具取首个有信息量行；JSON 取错误消息；check/edit 自动检查取真实诊断）。 */
function extractErrorText(name: string, result: string): string {
  if (name === 'edit_code') {
    const auto = autoCheckText(result);
    if (auto !== null) return extractCheckErrorText(auto) ?? firstNonEmptyLine(auto);
  }
  if (name === 'check_code' || name === 'run_model') {
    const check = extractCheckErrorText(result);
    if (check !== null) return check;
  }
  const json = extractJsonErrorText(result);
  if (json !== null) return json;
  const head = firstNonEmptyLine(result);
  // status 指示的是错误，但首行只是泛化包装时继续找有效行（保留兜底）。
  if (
    /^自动检查（edit_code 后）：?$/.test(head) ||
    /^已改为第 v\d+ 版/.test(head) ||
    /^第 v\d+ 版：类型预检未通过/.test(head) ||
    /^第 v\d+ 版：执行成功/.test(head)
  ) {
    const check = extractCheckErrorText(result);
    if (check !== null) return check;
  }
  return head;
}

interface ClassifiedError {
  readonly status: string;
  /** 用于签名归一化的模板（保留错误码与关键文本）。 */
  readonly template: string;
}

/** 缺 status 时从结果文本推断与真实 status 一致的分类；非错误/未执行返回 null。 */
function inferMissingStatus(call: ToolCallSummary): { readonly status: string; readonly error: boolean } | null {
  const trimmed = call.result.trim();
  if (trimmed === '已提交，未执行') return { status: 'skipped-submitted', error: false };
  if (NOT_EXECUTED_STOPPED.test(trimmed)) return { status: 'stopped', error: false };
  if (NOT_EXECUTED_CANCELLED.test(trimmed)) return { status: 'cancelled', error: false };
  if (/^本轮已有看图请求，以最后一次为准。$/.test(trimmed)) return { status: 'superseded', error: false };
  if (ABORTED_CANCELLED.test(trimmed)) return { status: 'cancelled', error: false };

  if (call.name === 'edit_code') {
    const auto = autoCheckText(call.result);
    if (auto !== null) return inferCheckStatus('check_code', auto);
    if (trimmed.startsWith('已写入第 v') || trimmed.startsWith('已改为第 v')) return { status: 'ok', error: false };
    if (trimmed.startsWith('编辑未生效（')) {
      if (/按空白归一后出现|出现 \d+ 次，必须恰好 1 次/.test(trimmed)) return { status: 'edit-ambiguous', error: true };
      if (trimmed.includes('出现 0 次')) return { status: 'edit-not-found', error: true };
      return { status: 'edit-invalid', error: true };
    }
    if (/^代码 \d+ 字节，超过上限 \d+ 字节：没有写入/.test(trimmed)) return { status: 'too-large', error: true };
  }
  if (call.name === 'write_code') {
    if (trimmed.startsWith('已写入第 v')) return { status: 'ok', error: false };
    if (/没有写入|超过上限/.test(trimmed)) return { status: 'too-large', error: true };
  }
  if (call.name === 'check_code') return inferCheckStatus('check_code', call.result);
  if (call.name === 'run_model') return inferCheckStatus('run_model', call.result);

  if (trimmed.startsWith('参数不是合法 JSON')) return { status: 'invalid-json', error: true };
  if (trimmed.startsWith('参数不合法，没有执行')) return { status: 'invalid-args', error: true };
  if (trimmed.startsWith('没有名为 ') && trimmed.includes('的工具，没有执行'))
    return { status: 'unknown-tool', error: true };
  if (trimmed.startsWith('提交窗口内不可用')) return { status: 'window-blocked', error: true };
  if (trimmed.startsWith('当前稿还没有代码')) return { status: 'no-code', error: true };

  if (isJsonObjectStart(trimmed) && extractJsonErrorText(call.result) !== null) {
    return { status: 'error', error: true };
  }
  const head = firstNonEmptyLine(call.result);
  if (head === '') return { status: 'ok', error: false };
  if (ERROR_TEXT_HINT.test(head) || ENGLISH_ERROR_HINT.test(head)) return { status: 'error', error: true };
  return { status: 'ok', error: false };
}

function inferCheckStatus(
  name: 'check_code' | 'run_model',
  text: string,
): { readonly status: string; readonly error: boolean } {
  const model = name === 'run_model';
  const first = firstNonEmptyLine(text);
  if (first === '') return { status: 'ok', error: false };
  if (first.includes('类型预检未通过')) return { status: model ? 'precheck-error' : 'precheck-failed', error: true };
  if (first.includes('类型预检超过')) return { status: 'precheck-timeout', error: true };
  if (first.includes('类型预检用尽')) return { status: 'precheck-out-of-memory', error: true };
  if (first.includes('执行出错')) return { status: 'build-error', error: true };
  if (first.includes('执行超时')) return { status: model ? 'timeout' : 'run-timeout', error: true };
  if (first.includes('执行内存不足') || first.includes('执行内存超限'))
    return { status: model ? 'out-of-memory' : 'run-out-of-memory', error: true };
  if (first.includes('存档或报告超过大小上限')) return { status: 'run-output-too-large', error: true };
  if (first.includes('建模输出过大')) return { status: 'output-too-large', error: true };
  if (first.includes('本次执行结果无法返回') || first.includes('执行进程异常退出'))
    return { status: model ? 'crashed' : 'run-crashed', error: true };
  if (first.includes('超过上限') && first.includes('没有执行')) {
    if (first.includes('草模文档')) return { status: 'run-assets-too-large', error: true };
    return { status: 'too-large', error: true };
  }
  if (first.includes('代码过大')) return { status: 'too-large', error: true };
  if (first.includes('本机没有可用的 bwrap') || first.includes('本机没有 bwrap')) {
    return { status: model ? 'unsupported' : 'sandbox-unsupported', error: true };
  }
  if (
    first.includes('类型预检内部错误') ||
    first.includes('沙箱内部错误') ||
    first.includes('指定接口配置无效') ||
    first.includes('工具执行异常（internal-error）')
  )
    return { status: 'internal-error', error: true };
  if (/^第\s*v\d+\s*版：执行成功/.test(first) || /^执行成功[:：]/.test(first)) {
    if (text.includes('测量/分析不可用')) return { status: 'measurement-error', error: true };
    if (text.includes('门槛判定不可用')) return { status: 'gates-error', error: true };
    return { status: 'ok', error: false };
  }
  if (first.includes('测量/分析不可用')) return { status: 'measurement-error', error: true };
  if (first.includes('门槛判定不可用')) return { status: 'gates-error', error: true };
  if (first.includes('执行被中止')) return { status: 'aborted', error: false };
  if (first.includes('当前稿还没有代码')) return { status: 'no-code', error: true };
  if (ERROR_TEXT_HINT.test(first) || ENGLISH_ERROR_HINT.test(first) || /^\[error\]/i.test(first)) {
    return { status: 'error', error: true };
  }
  return { status: 'ok', error: false };
}

/** 把预检/运行两套 too-large 状态归一到同一签名口径，避免旧摘要推断与新 status 断档。 */
function canonicalStatus(status: string): string {
  if (status === 'precheck-too-large' || status === 'run-too-large') return 'too-large';
  return status;
}

function classifyError(call: ToolCallSummary): ClassifiedError | null {
  let status: string;
  if (call.status !== undefined) {
    if (NON_ERROR_STATUSES.has(call.status)) return null;
    status = canonicalStatus(call.status);
  } else {
    const inferred = inferMissingStatus(call);
    if (!inferred?.error) return null;
    status = canonicalStatus(inferred.status);
  }
  const source = extractErrorText(call.name, call.result);
  const template = normalizeErrorTemplate(source === '' ? firstNonEmptyLine(call.result) : source);
  return { status, template };
}

/**
 * 错误模板归一化：保留错误码（如 TS2820 / ERR_X），其余数字（坐标、行号、版本号、计数）统一为 #，
 * 折叠空白；让“不同参数触发同一错误”得到相同签名，同时不把不同错误合并。
 */
export function normalizeErrorTemplate(line: string): string {
  const codes: string[] = [];
  let text = line.replace(/\b(?:TS\d+|E\d+|ERR_[A-Z0-9_]+|[A-Z]{2,}\d+)\b/g, (code) => {
    if (codes.length >= 6000) return code;
    codes.push(code);
    return String.fromCharCode(0xe000 + codes.length - 1);
  });
  text = text.replace(/\s+/g, ' ').trim();
  text = text.replace(/-?\d+(?:\.\d+)?/g, '#');
  text = text.replace(/[\uE000-\uF8FF]/g, (ch) => codes[ch.charCodeAt(0) - 0xe000] ?? ch);
  return text.slice(0, 160);
}

/** 工具错误签名；成功 / 非错误调用返回 null。 */
export function errorSignatureOf(call: ToolCallSummary): string | null {
  const classified = classifyError(call);
  if (classified === null) return null;
  return `${call.name}\u0001${classified.status}\u0001${classified.template}`;
}

export interface RepeatedErrorInfo {
  readonly signature: string;
  readonly count: number;
  readonly tool: string;
  readonly status: string;
  readonly template: string;
}

/**
 * 末尾连续同类错误的条数与签名；遇到成功调用、非错误调用、或另一签名即中断。
 * 不同工具或不同错误不会合并。纯函数。
 */
export function repeatedErrorStreak(calls: readonly ToolCallSummary[]): RepeatedErrorInfo | null {
  let base: ToolCallSummary | null = null;
  let baseError: ClassifiedError | null = null;
  let signature = '';
  let count = 0;
  for (let i = calls.length - 1; i >= 0; i -= 1) {
    const call = calls[i];
    if (call === undefined) break;
    const classified = classifyError(call);
    if (classified === null) break;
    const sig = `${call.name}\u0001${classified.status}\u0001${classified.template}`;
    if (base === null) {
      base = call;
      baseError = classified;
      signature = sig;
    } else if (sig !== signature) {
      break;
    }
    count += 1;
  }
  if (base === null || baseError === null) return null;
  return {
    signature,
    count,
    tool: base.name,
    status: baseError.status,
    template: baseError.template,
  };
}

function errorWarning(info: RepeatedErrorInfo): string {
  const template = info.template === '' ? '' : `：${info.template.slice(0, 80)}`;
  const status = info.status === 'error' ? '' : ` ${info.status}`;
  return (
    `连续 ${String(info.count)} 次同类错误（${info.tool}${status}${template}）；` +
    '先读错误与相关代码/调整策略，不要继续微调参数硬试。'
  );
}

function afterTurn(state: GuardState, turn: TurnSummary): GuardAction {
  const all = [...state.callsBefore, ...turn.calls];
  const streak = stuckStreak(all);
  if (streak >= STUCK_STOP_AT) return { stop: 'stuck' };
  const error = repeatedErrorStreak(all);
  if (error !== null && error.count >= SAME_ERROR_STOP_AT) return { stop: 'stuck' };
  if (streak >= STUCK_WARN_AT) {
    return { warn: `同一工具已连续 ${String(streak)} 次同名同参数且结果相同：换一种做法，或先 read_code。` };
  }
  if (error !== null && error.count >= SAME_ERROR_WARN_AT) return { warn: errorWarning(error) };
  return 'continue';
}

export const stuckGuard: Guard = {
  name: 'stuck',
  beforeRequest: () => 'continue',
  afterTurn,
};

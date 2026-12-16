/**
 * 工具调用分发前的结构校验与修复（SSE 侧校验之外的防御层）：
 * id 缺失/非法/重复、name 缺失/不合 ToolCall 规则、type/arguments 不是合法类型时，
 * 生成可回传的合法 ToolCall 并记录可读错误；调用方据此返回错误结果而不执行、不写坏事件。
 *
 * 负责：为消息历史与事件生成 schema 合法的安全 id/name，并按原下标报告结构问题。
 * 不负责：JSON 参数解析、工具白名单与参数 schema（turn-tools / modeling-tools/session）。
 */
import type { ToolCall } from '@pg/llm/schema';

/** 替换非法 name 的安全占位符：符合 ToolCall 的 name 正则，且不是任何已知工具名。 */
export const INVALID_TOOL_NAME = '__invalid_tool_call';

const TOOL_NAME_RE = /^[a-z_]{1,64}$/;

export interface PreparedToolCalls {
  readonly calls: readonly ToolCall[];
  /** 下标 → 可读结构错误；有错误的调用不执行，但仍以安全 id/name 写 tool.call/result 与 tool 消息。 */
  readonly errors: ReadonlyMap<number, string>;
}

function asRecord(value: unknown): Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : {};
}

/**
 * 校验并修复一轮里的所有 tool_call。合法调用原样重建为 ToolCall（顺带剥离未知字段，
 * 避免下一请求 strictObject 拒绝）；问题按原下标记录，调用顺序不变。
 */
export function normalizeToolCalls(rawCalls: readonly ToolCall[]): PreparedToolCalls {
  const reservedIds = new Set<string>();
  for (const call of rawCalls as readonly unknown[]) {
    const id = asRecord(call)['id'];
    if (typeof id === 'string' && id !== '') reservedIds.add(id);
  }
  const usedIds = new Set<string>();
  const calls: ToolCall[] = [];
  const errors = new Map<number, string>();

  const safeId = (index: number): string => {
    let candidate = `invalid_call_${String(index)}`;
    let suffix = 1;
    while (reservedIds.has(candidate) || usedIds.has(candidate)) {
      candidate = `invalid_call_${String(index)}_${String(suffix)}`;
      suffix += 1;
    }
    return candidate;
  };

  for (const [index, raw] of (rawCalls as readonly unknown[]).entries()) {
    const record = asRecord(raw);
    const fn = asRecord(record['function']);
    const rawId = typeof record['id'] === 'string' ? record['id'] : '';
    const rawName = typeof fn['name'] === 'string' ? fn['name'] : '';
    const rawArguments = typeof fn['arguments'] === 'string' ? fn['arguments'] : '';
    const issues: string[] = [];

    let id = rawId;
    if (typeof record['id'] !== 'string' || rawId === '') {
      issues.push('id 缺失或为空');
      id = safeId(index);
    } else if (usedIds.has(rawId)) {
      issues.push(`id 重复（${JSON.stringify(rawId)}）`);
      id = safeId(index);
    }
    usedIds.add(id);

    let name = rawName;
    if (typeof fn['name'] !== 'string' || !TOOL_NAME_RE.test(rawName)) {
      issues.push(rawName === '' ? 'name 缺失或为空' : `name 不合法（${JSON.stringify(rawName.slice(0, 80))}）`);
      name = INVALID_TOOL_NAME;
    }
    if (record['type'] !== 'function') issues.push('type 不是 function');
    if (typeof fn['arguments'] !== 'string') issues.push('arguments 不是字符串');

    calls.push({ id, type: 'function', function: { name, arguments: rawArguments } });
    if (issues.length > 0) {
      errors.set(index, `工具调用格式非法（${issues.join('；')}），没有执行。`);
    }
  }

  return { calls, errors };
}

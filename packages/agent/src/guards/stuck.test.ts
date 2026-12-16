import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  errorSignatureOf,
  normalizeErrorTemplate,
  repeatedErrorStreak,
  SAME_ERROR_STOP_AT,
  SAME_ERROR_WARN_AT,
  STUCK_STOP_AT,
  STUCK_WARN_AT,
  stuckGuard,
  stuckStreak,
} from './stuck.ts';
import { checkCode } from '../tools/check.ts';
import type { CheckDeps } from '../tools/check.ts';
import { editCode } from '../tools/code-edit.ts';
import type { PrecheckResult } from '@pg/sandbox/precheck';
import type { RunResult } from '@pg/sandbox/run';
import type { GuardState, ToolCallSummary } from './types.ts';

const call = (over: Partial<ToolCallSummary> = {}): ToolCallSummary => ({
  name: 'check_code',
  arguments: '{}',
  result: '错误',
  ...over,
});

const state = (over: Partial<GuardState> = {}): GuardState => ({
  elapsedMs: 0,
  wallMs: 1000,
  limitCny: 0,
  spentCny: 0,
  plannedMaxTokens: null,
  nextTurn: 1,
  maxTurns: 60,
  submitWindow: 3,
  inWindow: false,
  recentCostsCny: [],
  lastPromptTokens: null,
  imageBytes: 0,
  imageBytesSoft: 32,
  imageBytesHard: 40,
  consecutiveAbortedDegenerate: 0,
  consecutiveNoTool: 0,
  callsBefore: [],
  ...over,
});

describe('stuckStreak', () => {
  it('只数末尾连续的同名同参数同结果', () => {
    assert.equal(stuckStreak([]), 0);
    assert.equal(stuckStreak([call(), call(), call()]), 3);
    assert.equal(stuckStreak([call(), call({ result: '别的' }), call()]), 1);
  });
});

describe('stuckGuard', () => {
  it('第 3 次提醒、第 5 次停止', () => {
    const before = [call(), call()];
    assert.ok(
      typeof stuckGuard.afterTurn(state({ callsBefore: before }), { calls: [call()], abortedDegenerate: false }) ===
        'object',
    );
    const warn = stuckGuard.afterTurn(state({ callsBefore: before }), { calls: [call()], abortedDegenerate: false });
    assert.ok(typeof warn === 'object' && 'warn' in warn);
    const stop = stuckGuard.afterTurn(state({ callsBefore: [call(), call(), call(), call()] }), {
      calls: [call()],
      abortedDegenerate: false,
    });
    assert.deepEqual(stop, { stop: 'stuck' });
    assert.equal(STUCK_WARN_AT, 3);
    assert.equal(STUCK_STOP_AT, 5);
  });

  it('不触发：结果或参数不同、没有调用', () => {
    assert.equal(
      stuckGuard.afterTurn(state({ callsBefore: [call(), call()] }), {
        calls: [call({ result: 'x' })],
        abortedDegenerate: false,
      }),
      'continue',
    );
    assert.equal(stuckGuard.afterTurn(state(), { calls: [], abortedDegenerate: false }), 'continue');
  });

  it('beforeRequest 不做事', () => {
    assert.equal(stuckGuard.beforeRequest(state()), 'continue');
  });
});

const editError = (find: string, line = 1, version = 1): ToolCallSummary => ({
  name: 'edit_code',
  arguments: JSON.stringify({ edits: [{ find, replace: 'x' }] }),
  status: 'edit-not-found',
  result:
    `编辑未生效（第 1 条，共 1 条；全部未应用）：find 在第 v${String(version)} 版中出现 0 次（按空白归一后也没有唯一匹配）。\n` +
    `最接近的一行（第 ${String(line)} 行）：${find}\n先用 read_code 看准原文再改。`,
});

describe('同错重复签名与反馈（R3）', () => {
  it('签名按工具名 + 归一化首行/状态；忽略坐标、行号与版本号差异', () => {
    const a: ToolCallSummary = {
      name: 'check_code',
      arguments: '{}',
      status: 'build-error',
      result: '第 v1 版执行出错 building.ts:3:4 Error：占地最小坐标 (1, 2, 3) 无效',
    };
    const b: ToolCallSummary = {
      name: 'check_code',
      arguments: '{"other":true}',
      status: 'build-error',
      result: '第 v7 版执行出错 building.ts:19:88 Error：占地最小坐标 (40, -5, 12) 无效',
    };
    assert.notEqual(errorSignatureOf(a), null);
    assert.equal(errorSignatureOf(a), errorSignatureOf(b));
    assert.match(normalizeErrorTemplate(a.result), /#/);
    assert.equal(errorSignatureOf(editError('甲', 1, 1)), errorSignatureOf(editError('乙', 42, 9)));
    // 保留关键错误码，不同错误码不合并。
    const ts1 = { ...a, result: '第 v1 版类型预检未通过：building.ts:1:2 TS2820 类型不对' };
    const ts2 = { ...a, result: '第 v2 版类型预检未通过：building.ts:9:9 TS2322 类型不对' };
    assert.notEqual(errorSignatureOf(ts1), errorSignatureOf(ts2));
    assert.match(errorSignatureOf(ts1) ?? '', /TS2820/);
  });

  it('不同错误、不同工具、成功调用都使同错连续计数中断', () => {
    const base = [editError('甲'), editError('乙'), editError('丙')];
    assert.equal(repeatedErrorStreak(base)?.count, 3);
    const otherError = {
      ...editError('丁'),
      status: 'edit-ambiguous',
      result: '编辑未生效：find 在第 v1 版中出现 2 次，必须恰好 1 次。',
    };
    assert.equal(repeatedErrorStreak([...base, otherError])?.count, 1);
    assert.equal(repeatedErrorStreak([...base, { ...editError('戊'), name: 'check_code' }])?.count, 1);
    assert.equal(
      repeatedErrorStreak([
        ...base,
        { name: 'read_code', arguments: '{}', status: 'ok', result: 'export default ...' },
      ]),
      null,
    );
    // 无 status 的旧摘要 / 手工测试：按首行错误关键词推断；成功文本不误判。
    assert.equal(repeatedErrorStreak([{ name: 'x', arguments: '{}', result: '执行出错：坐标 (1,2,3)' }])?.count, 1);
    assert.equal(repeatedErrorStreak([{ name: 'x', arguments: '{}', result: '执行成功，共 10 格' }]), null);
    // 有 ok 状态时即使正文含“错误”也不误判为错误。
    const okWithWord = { name: 'read_code', arguments: '{}', status: 'ok', result: '错误处理函数' };
    assert.equal(errorSignatureOf(okWithWord), null);
  });

  it('连续 2 次同类错误提醒；连续 6 次停止 stuck；与同参卡死兼容', () => {
    assert.equal(SAME_ERROR_WARN_AT, 2);
    assert.equal(SAME_ERROR_STOP_AT, 6);
    const one = stuckGuard.afterTurn(state(), { calls: [editError('甲')], abortedDegenerate: false });
    assert.equal(one, 'continue');
    const warn = stuckGuard.afterTurn(state({ callsBefore: [editError('甲')] }), {
      calls: [editError('乙')],
      abortedDegenerate: false,
    });
    assert.ok(typeof warn === 'object' && 'warn' in warn);
    assert.match(warn.warn, /连续 2 次同类错误/);
    assert.match(warn.warn, /先读错误与相关代码\/调整策略/);
    assert.match(warn.warn, /不要继续微调参数硬试/);
    assert.doesNotMatch(warn.warn, /甲|乙|第 1 条/);

    const five = [editError('a'), editError('b'), editError('c'), editError('d'), editError('e')];
    assert.ok(
      typeof stuckGuard.afterTurn(state({ callsBefore: five }), { calls: [], abortedDegenerate: false }) === 'object',
    );
    const stop = stuckGuard.afterTurn(state({ callsBefore: five }), {
      calls: [editError('f')],
      abortedDegenerate: false,
    });
    assert.deepEqual(stop, { stop: 'stuck' });

    // 同参同结果仍然保留第 3 次提醒、第 5 次停止。
    const sameParam = stuckGuard.afterTurn(state({ callsBefore: [call(), call(), call(), call()] }), {
      calls: [call()],
      abortedDegenerate: false,
    });
    assert.deepEqual(sameParam, { stop: 'stuck' });
  });

  it('真实 check_code 预检失败：取首条诊断 code+message，忽略位置/版本/源码差异；不同诊断不合并', async () => {
    const failed = (line: number, column: number, code: string, message: string, source: string): PrecheckResult => ({
      kind: 'failed',
      total: 2,
      diagnostics: [
        { line, column, code, message, source },
        { line: line + 1, column: 1, code: 'PG001', message: 'other', source: 'other' },
      ],
    });
    const depsFor = (precheck: PrecheckResult): CheckDeps => ({
      prechecker: { check: () => Promise.resolve(precheck) },
      runCode: () => Promise.reject(new Error('预检未过不应执行')),
      registry: null as unknown as CheckDeps['registry'],
      clock: () => 0,
    });
    const first = await checkCode(
      { code: 'x', version: 1, seed: 0 },
      depsFor(
        failed(9, 81, 'TS2820', `Type '"stone_brikcs"' is not assignable.`, `w.plinth({ material: 'stone_brikcs' })`),
      ),
    );
    const sameRoot = await checkCode(
      { code: 'y', version: 4, seed: 0 },
      depsFor(
        failed(28, 3, 'TS2820', `Type '"stone_brikcs"' is not assignable.`, `w.plinth({ material: 'stone_brikcs' })`),
      ),
    );
    const otherRoot = await checkCode(
      { code: 'x', version: 1, seed: 0 },
      depsFor(failed(9, 81, 'TS2322', `Type 'string' is not assignable to type 'number'.`, 'const n: number = "x"')),
    );
    assert.equal(first.status, 'precheck-failed');
    assert.match(first.text, /^第 v1 版：类型预检未通过（2 处，显示前 2 处）：\n/);
    const a: ToolCallSummary = { name: 'check_code', arguments: '{"a":1}', status: first.status, result: first.text };
    const b: ToolCallSummary = {
      name: 'check_code',
      arguments: '{"a":2}',
      status: sameRoot.status,
      result: sameRoot.text,
    };
    const c: ToolCallSummary = {
      name: 'check_code',
      arguments: '{}',
      status: otherRoot.status,
      result: otherRoot.text,
    };
    assert.equal(errorSignatureOf(a), errorSignatureOf(b));
    assert.notEqual(errorSignatureOf(a), errorSignatureOf(c));
    assert.match(errorSignatureOf(a) ?? '', /TS2820/);
    assert.match(errorSignatureOf(a) ?? '', /stone_brikcs/);
    assert.doesNotMatch(errorSignatureOf(a) ?? '', /类型预检未通过/);
    assert.match(errorSignatureOf(c) ?? '', /TS2322/);
    // 旧摘要缺 status 与带 status 的新摘要同签名、连续计数。
    const legacy: ToolCallSummary = { name: 'check_code', arguments: '{}', result: first.text };
    assert.equal(errorSignatureOf(legacy), errorSignatureOf(b));
    assert.equal(repeatedErrorStreak([legacy, b])?.count, 2);
  });

  it('真实 edit_code 自动检查失败：跳过成功头与自动检查前缀，不同自动检查错误不合并', async () => {
    const draft = { code: 'const a = 1;\nconst b = 2;\n', version: 1 };
    const apply = (find: string, replace: string) => {
      const r = editCode(draft, [{ find, replace }]);
      if (r.kind !== 'ok') throw new Error('unreachable');
      return r;
    };
    const buildError = (message: string, line: number): RunResult => ({
      kind: 'build-error',
      report: {
        status: 'build-error',
        error: { name: 'Error', message, line, column: 2 },
        hash: '',
        calls: 0,
        overlaps: [],
        console: [],
        consoleTruncated: 0,
      },
      wallMs: 1,
    });
    const checkedFor = (version: number, run: RunResult) =>
      checkCode(
        { code: 'x', version, seed: 0 },
        {
          prechecker: { check: () => Promise.resolve({ kind: 'ok' }) },
          runCode: () => Promise.resolve(run),
          registry: null as unknown as CheckDeps['registry'],
          clock: () => 0,
        },
      );
    const firstRun = apply('const a = 1;', 'const a = 3;');
    const firstChecked = await checkedFor(2, buildError('const 未初始化', 4));
    const sameRun = apply('const b = 2;', 'const b = 9;');
    const sameChecked = await checkedFor(2, buildError('const 未初始化', 17));
    const otherRun = apply('const a = 1;', 'const a = 5;');
    const otherChecked = await checkedFor(2, buildError('undefined is not a function', 4));
    const summary = (
      r: typeof firstRun,
      checked: Awaited<ReturnType<typeof checkedFor>>,
      args: string,
    ): ToolCallSummary => ({
      name: 'edit_code',
      arguments: args,
      status: checked.status,
      result: `${r.text}\n自动检查（edit_code 后）：\n${checked.text}`,
    });
    assert.equal(firstChecked.status, 'build-error');
    assert.match(summary(firstRun, firstChecked, '{}').result, /^已改为第 v2 版/);
    assert.match(summary(firstRun, firstChecked, '{}').result, /自动检查（edit_code 后）：\n第 v2 版：执行出错/);
    const a = summary(firstRun, firstChecked, '{"edits":[{"find":"a"}]}');
    const b = summary(sameRun, sameChecked, '{"edits":[{"find":"b"}]}');
    const c = summary(otherRun, otherChecked, '{"edits":[{"find":"c"}]}');
    assert.equal(errorSignatureOf(a), errorSignatureOf(b));
    assert.notEqual(errorSignatureOf(a), errorSignatureOf(c));
    assert.match(errorSignatureOf(a) ?? '', /未初始化/);
    assert.doesNotMatch(errorSignatureOf(a) ?? '', /已改为第/);
    assert.doesNotMatch(errorSignatureOf(a) ?? '', /自动检查/);
    // 旧摘要缺 status 时也能从自动检查段推断 build-error 并保持同签名。
    const legacyAuto: ToolCallSummary = {
      name: 'edit_code',
      arguments: a.arguments,
      result: a.result,
    };
    assert.equal(errorSignatureOf(legacyAuto), errorSignatureOf(a));
    assert.equal(repeatedErrorStreak([legacyAuto, b])?.count, 2);
  });

  it('缺 status：未执行/跳过非错误不算失败；英文/TS 错误能识别；新旧摘要混合计数不断档', () => {
    assert.equal(errorSignatureOf({ name: 'read_code', arguments: '{}', result: '已提交，未执行' }), null);
    assert.equal(
      errorSignatureOf({ name: 'read_code', arguments: '{}', result: '本轮已停止（cancelled），未执行。' }),
      null,
    );
    assert.equal(
      errorSignatureOf({ name: 'read_code', arguments: '{}', result: '本轮已取消（cancelled），未执行。' }),
      null,
    );
    const tsError: ToolCallSummary = {
      name: 'check_code',
      arguments: '{}',
      result: `error TS2322: Type 'string' is not assignable to type 'number'.`,
    };
    assert.match(errorSignatureOf(tsError) ?? '', /TS2322/);
    assert.equal(repeatedErrorStreak([tsError])?.count, 1);
    const typeError: ToolCallSummary = {
      name: 'check_code',
      arguments: '{}',
      result: 'TypeError: Cannot read properties of undefined (reading x)',
    };
    assert.notEqual(errorSignatureOf(typeError), null);

    // 真实 editCode not-found 文本：旧摘要缺 status 与新摘要带 status 混用仍连续计数。
    const missing = editCode({ code: 'const a = 1;\nconst b = 2;\n', version: 1 }, [
      { find: 'missing-a', replace: 'x' },
    ]);
    const missingOther = editCode({ code: 'const a = 1;\nconst b = 2;\nconst c = 3;\n', version: 7 }, [
      { find: 'missing-b', replace: 'y' },
    ]);
    if (missing.kind !== 'error' || missingOther.kind !== 'error') throw new Error('unreachable');
    assert.equal(missing.status, 'edit-not-found');
    const oldSummary: ToolCallSummary = { name: 'edit_code', arguments: '{"edits":[1]}', result: missing.text };
    const newSummary: ToolCallSummary = {
      name: 'edit_code',
      arguments: '{"edits":[2]}',
      status: 'edit-not-found',
      result: missingOther.text,
    };
    assert.equal(errorSignatureOf(oldSummary), errorSignatureOf(newSummary));
    assert.equal(repeatedErrorStreak([oldSummary, newSummary])?.count, 2);

    // 多行 JSON 错误按 payload 区分，不只比较首个 `{`；沙箱错误行也能识别。
    const jsonA: ToolCallSummary = {
      name: 'probe',
      arguments: '{}',
      result: JSON.stringify({ error: { code: 'E_BAD', message: '存档损坏' } }, null, 2),
    };
    const jsonB: ToolCallSummary = {
      name: 'probe',
      arguments: '{}',
      result: JSON.stringify({ error: { code: 'E_BAD', message: '坐标越界' } }, null, 2),
    };
    assert.match(errorSignatureOf(jsonA) ?? '', /存档损坏/);
    assert.notEqual(errorSignatureOf(jsonA), errorSignatureOf(jsonB));
    const sandbox: ToolCallSummary = {
      name: 'check_code',
      arguments: '{}',
      result: '第 v3 版：执行出错 building.ts:12:5 Error：占地最小坐标 (1, 2, 3) 无效\n（出错时不合成，没有测量。）',
    };
    assert.match(errorSignatureOf(sandbox) ?? '', /占地最小坐标/);
  });
});

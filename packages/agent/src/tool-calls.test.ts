/** tool_call 结构防御：合法调用原样重建；id/name 缺失、重复、非法时安全替换并记录错误。 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { ToolCall } from '@pg/llm/schema';

import { INVALID_TOOL_NAME, normalizeToolCalls } from './tool-calls.ts';

function call(id: string, name: string, args = '{}'): ToolCall {
  return { id, type: 'function', function: { name, arguments: args } };
}

describe('normalizeToolCalls', () => {
  it('合法调用保持原顺序与字段，不产生错误', () => {
    const raw = [call('c1', 'read_code'), call('c2', 'write_code', '{"code":"x"}')];
    const prepared = normalizeToolCalls(raw);
    assert.deepEqual(prepared.calls, raw);
    assert.equal(prepared.errors.size, 0);
  });

  it('id 缺失/为空分配不冲突的安全 id，并记录错误', () => {
    const calls = [
      { type: 'function', function: { name: 'read_code', arguments: '{}' } } as unknown as ToolCall,
      call('', 'read_code'),
      call('invalid_call_0', 'read_code'),
    ];
    const prepared = normalizeToolCalls(calls);
    assert.equal(prepared.errors.size, 2);
    assert.match(prepared.errors.get(0) ?? '', /id 缺失或为空/);
    assert.match(prepared.errors.get(1) ?? '', /id 缺失或为空/);
    assert.notEqual(prepared.calls[0]?.id, 'invalid_call_0');
    assert.equal(new Set(prepared.calls.map((c) => c.id)).size, 3);
    assert.equal(prepared.calls[2]?.id, 'invalid_call_0');
  });

  it('重复 id 的后续调用分配新 id 并记录重复错误；首个保持原 id', () => {
    const prepared = normalizeToolCalls([call('dup', 'read_code'), call('dup', 'read_code')]);
    assert.equal(prepared.calls[0]?.id, 'dup');
    assert.notEqual(prepared.calls[1]?.id, 'dup');
    assert.match(prepared.errors.get(1) ?? '', /id 重复/);
    assert.equal(prepared.errors.has(0), false);
  });

  it('name 缺失/非法替换为安全占位名并记录错误', () => {
    const prepared = normalizeToolCalls([call('a', ''), call('b', 'Bad-Name'), call('c', 'x'.repeat(65))]);
    for (const index of [0, 1, 2]) {
      assert.equal(prepared.calls[index]?.function.name, INVALID_TOOL_NAME);
      assert.match(prepared.errors.get(index) ?? '', /name /);
    }
  });

  it('非对象、type 错、arguments 非字符串防御性处理不抛错', () => {
    const prepared = normalizeToolCalls([
      null as unknown as ToolCall,
      { id: 'x', type: 'other', function: { name: 'read_code', arguments: 1 } } as unknown as ToolCall,
    ]);
    assert.equal(prepared.errors.size, 2);
    assert.match(prepared.errors.get(0) ?? '', /id 缺失或为空/);
    assert.match(prepared.errors.get(1) ?? '', /type 不是 function/);
    assert.match(prepared.errors.get(1) ?? '', /arguments 不是字符串/);
    for (const item of prepared.calls) {
      assert.equal(item.type, 'function');
      assert.equal(item.id.length > 0, true);
      assert.equal(item.function.arguments, '');
    }
  });
});

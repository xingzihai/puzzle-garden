/**
 * json-narrow.ts 的单元测试：对象 / 字符串 / 数组 / 枚举窄化的好 / 坏样本与可读错误。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { oneOf, requireArray, requireRecord, requireString } from './json-narrow.ts';

test('requireRecord 只接受普通对象', () => {
  assert.deepEqual(requireRecord({ a: 1 }, '根'), { a: 1 });
  for (const bad of [null, undefined, [], 'x', 3]) {
    assert.throws(() => requireRecord(bad, '根'), /根 必须是对象/);
  }
});

test('requireString 只接受非空字符串', () => {
  assert.equal(requireString('abc', '字段'), 'abc');
  for (const bad of ['', null, undefined, 3, {}]) {
    assert.throws(() => requireString(bad, '字段'), /字段 必须是非空字符串/);
  }
});

test('requireArray 只接受数组并原样返回元素', () => {
  assert.deepEqual(requireArray([1, 'a'], '列表'), [1, 'a']);
  for (const bad of [null, undefined, {}, 'ab']) {
    assert.throws(() => requireArray(bad, '列表'), /列表 必须是数组/);
  }
});

test('oneOf 命中返回成员，否则列出允许值', () => {
  const allowed = ['x', 'y'] as const;
  assert.equal(oneOf('y', allowed, '轴'), 'y');
  assert.throws(() => oneOf('z', allowed, '轴'), /轴 取值非法：z；允许 x、y/);
  assert.throws(() => oneOf(1, allowed, '轴'), /轴 取值非法：1；允许 x、y/);
});

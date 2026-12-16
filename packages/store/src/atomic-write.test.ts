/** 原子写入：完整覆盖、不留下临时文件、rename 失败时清理临时文件并保留旧目标。 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import { atomicWriteFileSync } from './atomic-write.ts';

const root = mkdtempSync(join(tmpdir(), 'pg-store-atomic-'));
after(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('atomicWriteFileSync', () => {
  it('写入并覆盖目标内容，目录里不留下临时文件', () => {
    const dir = join(root, 'ok');
    mkdirSync(dir, { recursive: true });
    const target = join(dir, 'file.bin');
    atomicWriteFileSync(target, Uint8Array.from([1, 2, 3]));
    assert.deepEqual([...readFileSync(target)], [1, 2, 3]);
    atomicWriteFileSync(target, Uint8Array.from([4, 5]));
    assert.deepEqual([...readFileSync(target)], [4, 5]);
    assert.deepEqual(readdirSync(dir), ['file.bin']);
  });

  it('rename 失败时清理临时文件并抛出原错误，已有文件保持不变', () => {
    const dir = join(root, 'fail');
    mkdirSync(dir, { recursive: true });
    const target = join(dir, 'target');
    atomicWriteFileSync(target, Uint8Array.from([7]));
    // 目标换成非空目录，rename 无法覆盖目录。
    rmSync(target);
    mkdirSync(join(target, 'child'), { recursive: true });
    assert.throws(() => {
      atomicWriteFileSync(target, Uint8Array.from([8]));
    });
    assert.deepEqual(readdirSync(dir), ['target']);
    assert.deepEqual(readdirSync(target), ['child']);
  });
});

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import { reserveStudioSlot, STUDIO_SLOTS } from './studio-load-limit.ts';

function testRoot(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'pg-slots-'));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

test(
  '工作台锁可传给独立进程，父进程关 fd 后仍生效，子进程被终止后不遗留锁',
  { skip: process.platform !== 'linux' },
  async (t) => {
    const work = testRoot(t);
    const slots = Array.from({ length: STUDIO_SLOTS }, () => reserveStudioSlot(work));
    const first = slots[0];
    assert.ok(first);
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], {
      stdio: ['ignore', 'ignore', 'ignore', first.fd],
    });
    const exited = once(child, 'close');
    try {
      await once(child, 'spawn');
      first.release();
      assert.equal(reserveStudioSlot(work), null);
    } finally {
      child.kill('SIGKILL');
      await exited;
      for (const slot of slots) slot?.release();
    }
    const after = Array.from({ length: STUDIO_SLOTS }, () => reserveStudioSlot(work));
    try {
      assert.ok(after.every(Boolean));
      assert.equal(reserveStudioSlot(work), null);
    } finally {
      for (const slot of after) slot?.release();
    }
  },
);

test(
  '工作目录、并发目录及具体名额拒绝跟随符号链接，不复用其他账户可写的目录',
  { skip: process.platform !== 'linux' },
  (t) => {
    const root = testRoot(t);
    const target = join(root, 'target');
    mkdirSync(target, { mode: 0o700 });
    const link = join(root, 'link');
    symlinkSync(target, link);
    assert.throws(() => reserveStudioSlot(link));
    const slots = join(root, '.studio-slots');
    mkdirSync(slots, { mode: 0o700 });
    chmodSync(slots, 0o770);
    assert.throws(() => reserveStudioSlot(root));
    chmodSync(slots, 0o700);
    symlinkSync(target, join(slots, '0'));
    assert.throws(() => reserveStudioSlot(root));
    assert.deepEqual(readdirSync(target), []);
  },
);

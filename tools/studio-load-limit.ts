/** Studio 的本地并发上限。只限制同一检出目录内的工作台，不给其他命令加锁。 */
import { spawnSync } from 'node:child_process';
import { closeSync, constants, fstatSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const STUDIO_SLOTS = 3;
export const STUDIO_BUSY = 75;

export interface StudioSlot {
  readonly fd: number;
  release(): void;
}

/** O_NOFOLLOW 逐级打开，后续操作基于已打开的目录。永不删锁目录，避免换 inode 后重复占位。 */
function directory(path: string, privateOnly: boolean): number {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
  }
  const fd = openSync(path, constants.O_DIRECTORY | constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (privateOnly) {
      const stat = fstatSync(fd);
      if (stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) throw new Error('并发目录须由当前用户独占。');
    }
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/** Linux 的 flock 随最后一份共享文件描述符关闭而释放。父进程异常退出时，仍在运行的 agent 保留名额。 */
export function reserveStudioSlot(work = fileURLToPath(new URL('../.work', import.meta.url))): StudioSlot | null {
  const root = directory(work, false);
  let slots: number;
  try {
    slots = directory(join('/proc/self/fd', String(root), '.studio-slots'), true);
  } finally {
    closeSync(root);
  }
  try {
    for (let index = 0; index < STUDIO_SLOTS; index++) {
      const fd = directory(join('/proc/self/fd', String(slots), String(index)), true);
      let held = false;
      try {
        const result = spawnSync('/usr/bin/flock', ['-n', '-E', String(STUDIO_BUSY), '3'], {
          stdio: ['ignore', 'ignore', 'ignore', fd],
        });
        if (result.status === STUDIO_BUSY) continue;
        if (result.status !== 0) throw new Error('flock 不可用。');
        held = true;
        return {
          fd,
          release() {
            if (held) closeSync(fd);
            held = false;
          },
        };
      } finally {
        if (!held) closeSync(fd);
      }
    }
    return null;
  } finally {
    closeSync(slots);
  }
}

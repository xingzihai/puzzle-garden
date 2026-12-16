/**
 * 原子文件写入：同目录临时文件 + rename。
 *
 * 负责：把字节完整写入目标路径，读方只会看到旧内容或新内容，不会看到半截文件；失败时清理临时文件并抛出原错误。
 * 不负责：创建父目录、权限与 fsync（调用方保证父目录存在）。
 */

import { randomBytes } from 'node:crypto';
import { renameSync, unlinkSync, writeFileSync } from 'node:fs';

/** 同目录唯一临时名：pid + 随机后缀，避免并发写同一目标时互相覆盖临时文件。 */
function tempPathOf(path: string): string {
  return `${path}.${String(process.pid)}.${randomBytes(6).toString('hex')}.tmp`;
}

export function atomicWriteFileSync(path: string, bytes: Uint8Array): void {
  const tmp = tempPathOf(path);
  try {
    writeFileSync(tmp, bytes, { flag: 'wx' });
    renameSync(tmp, path);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // 临时文件可能尚未创建或已 rename；清理失败不能覆盖原始错误。
    }
    throw error;
  }
}

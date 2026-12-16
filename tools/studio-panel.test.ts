import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { panelSources } from './studio-panel.ts';

test('脱敏补拍核对清单、路径、原稿哈希，拒绝重复、篡改与链接', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pg-panel-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const card = join(dir, 'A001');
  mkdirSync(card);
  const a = 'archive';
  const r = '<script>const data={"routes":[{"path":[[1,2,0],[0,2,0]]}]};\nthrow Error("must never run")</script>';
  function write(name: string, data: string) {
    writeFileSync(join(card, name), data);
    return createHash('sha256').update(data).digest('hex') + '  A001/' + name + '\n';
  }
  const one = write('building.pgar', a);
  const manifest = one + write('route.html', r);
  const sums = join(dir, 'SHA256SUMS');
  writeFileSync(sums, manifest);
  const [row] = panelSources(dir);
  assert.deepEqual(row?.walk, { at: [1, 2, 0], next: [0, 2, 0] });
  assert.equal(row.loadArchive().toString(), a);
  write('building.pgar', 'changed');
  assert.throws(() => row.loadArchive(), /与画廊清单不符/u);
  writeFileSync(sums, manifest + one);
  assert.throws(() => panelSources(dir), /重复/u);
  writeFileSync(sums, manifest);
  write('route.html', r + 'extra');
  assert.throws(() => panelSources(dir), /不符/u);
  rmSync(join(card, 'route.html'));
  symlinkSync(sums, join(card, 'route.html'));
  assert.throws(() => panelSources(dir), /普通文件/u);
  mkdirSync(join(dir, 'A002'));
  assert.throws(() => panelSources(dir), /不完整/u);
});

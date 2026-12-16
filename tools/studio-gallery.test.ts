import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import { deriveTrace } from '@pg/store/derive';

import { fixture } from './fixtures/agent-evidence.ts';
import { buildStudioGallery, studioGalleryCli } from './studio-gallery.ts';

function temporary(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'pg-studio-gallery-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}
function nameRun(sample: ReturnType<typeof fixture>, runId: string): void {
  for (const event of sample.events) Object.assign(event, { runId });
  sample.save();
  writeFileSync(join(sample.dir, 'trace.json'), JSON.stringify(deriveTrace(sample.events)));
}

test('离线画廊按题目和轮次分组，交付版只发布核准的原件、同版视角与 SHA-256', (t) => {
  const valid = fixture(t, {
    studio: true,
    secondView: 'iso-nw',
    requireRoute: true,
    route: 'passed',
    note: '测试说明',
  });
  const edited = fixture(t, { changed: true });
  nameRun(valid, '20261215-121314-green-tower-abc123');
  nameRun(edited, '20261215-141516-green-tower-112233');
  writeFileSync(join(valid.dir, 'delivery', 'unknown.txt'), 'private-extra');
  const out = temporary(t);
  const result = buildStudioGallery([valid.dir, edited.dir], out);
  assert.equal(result.verified, 2);
  const html = readFileSync(result.file, 'utf8');
  assert.equal(html.match(/<option>green-tower<\/option>/g)?.length, 1);
  assert.match(html, /第 1 轮/);
  assert.match(html, /第 2 轮/);
  assert.match(html, /同版带图响应.*1\/1/);
  assert.match(html, /实测通过/);
  assert.match(html, /v2 · 交付版/);
  assert.match(html, /¥0\./);
  assert.match(html, /Content-Security-Policy/);
  assert.match(html, /<details class="note"><summary>模型自述<\/summary><pre>测试说明<\/pre>/);
  assert.doesNotMatch(html, /private-extra|events\.jsonl|prompt\.system|任务原文|https?:\/\//);
  for (const f of ['building.pgar', 'building.ts', 'note.md', 'design.md', 'iso-se.png']) {
    const original = join(valid.dir, 'delivery', f.endsWith('.png') ? 'render' : '', f);
    assert.deepEqual(readFileSync(join(out, 'A001', f)), readFileSync(original));
  }
  assert.equal(readdirSync(join(out, 'A001')).length, 15);
  const hash = createHash('sha256')
    .update(readFileSync(join(out, 'A001', 'building.pgar')))
    .digest('hex');
  const pack = 'pg_' + hash.slice(0, 12);
  assert.ok(html.includes('A001/' + pack + '.zip'));
  assert.ok(html.includes('/function ' + pack + ':place'));
  assert.match(html, /覆盖方块/);
  assert.match(readFileSync(join(out, 'A001', 'materials.csv'), 'utf8'), /^\uFEFF方块,格数\r\nminecraft:/u);
  assert.ok(html.includes('A001/route.html'));
  assert.ok(!html.includes('A002/route.html'));
  assert.match(readFileSync(join(out, 'A001', 'route.html'), 'utf8'), /Content-Security-Policy/);
  assert.ok(!readdirSync(join(out, 'A002')).some((f) => f.startsWith('view-')));
  for (const line of readFileSync(join(out, 'SHA256SUMS'), 'utf8').trim().split('\n')) {
    const [hash, path] = line.split('  ');
    assert.ok(path && hash);
    assert.match(path, /^A\d+\/[a-z0-9_.-]+$/);
    assert.equal(
      createHash('sha256')
        .update(readFileSync(join(out, path)))
        .digest('hex'),
      hash,
    );
    assert.ok(html.includes(hash));
  }
  assert.throws(() => buildStudioGallery([valid.dir], out), /空目录/);
  assert.equal(readFileSync(result.file, 'utf8'), html);
});

test('优先展示已核验且动线通过的作品，仅显式题名进入页面，模型说明按纯文本折叠', (t) => {
  const a = fixture(t, { failed: true, secondView: 'iso-nw' });
  const b = fixture(t, {
    secondView: 'iso-nw',
    route: 'passed',
    requireRoute: true,
    note: '<img src=x onerror=alert(123)> 示例',
  });
  const c = fixture(t, { changed: true });
  const inputs = [a, b, c];
  for (const [i, item] of inputs.entries()) {
    const first = item.events[0];
    assert.ok(first?.type === 'run.start');
    const task = Buffer.from(
      (i === 0 ? '私密内容不应当做标题' : i === 1 ? '# 望月楼' : '# 私人密钥 abcdefg') + '\n仅供内部的建造要求',
    );
    const sha256 = createHash('sha256').update(task).digest('hex');
    writeFileSync(join(item.dir, 'blobs', sha256), task);
    Object.assign(first.body.task, { sha256, fedSha256: sha256, fed: { sha256, bytes: task.length } });
    nameRun(item, '20261215-121314-case-' + String(i) + 'aa123');
  }
  const result = buildStudioGallery(
    inputs.map((x) => x.dir),
    temporary(t),
  );
  const html = readFileSync(result.file, 'utf8');
  assert.equal(result.verified, 2);
  assert.match(html, /<article id="A001" data-topic="望月楼".*data-state="verified"/);
  assert.match(html, /<article id="A003".*data-state="failed"/);
  assert.ok(html.includes('&lt;img src=x onerror=alert(123)&gt;'));
  assert.doesNotMatch(html, /仅供内部|私人密钥|私密内容|<img src=x/);
  assert.match(html, /id="pair" aria-label="选择同题作品和对照视角"/);
  assert.match(html, /id="mainDownload" download/);
  assert.match(html, /aria-label="下一件作品"/);
  assert.match(html, /aria-label="上一视角"/);
});

test('未交付运行最多展示实际带图响应的草稿，缺回执或失败无图时保留卡片', (t) => {
  const a = fixture(t, { failed: true, secondView: 'iso-nw' });
  const b = fixture(t, { failed: true });
  nameRun(a, '20261215-121314-case-aaa123');
  nameRun(b, '20261215-141516-case-bbb456');
  const out = join(temporary(t), 'gallery');
  const result = buildStudioGallery([a.dir, b.dir], out);
  assert.equal(result.verified, 0);
  assert.equal(result.runs, 2);
  const html = readFileSync(result.file, 'utf8');
  assert.match(html, /未交付 · 草稿/);
  assert.match(html, /v1 · 末次带图响应草稿/);
  assert.match(html, /余款不足以继续请求/);
  assert.match(html, /没有可公开的图像/);
  assert.doesNotMatch(html, /已核验交付|building\.(?:pgar|ts)|design\.md/);
  assert.deepEqual(readdirSync(join(out, 'A001')).sort(), ['view-1.png', 'view-2.png']);
  assert.equal(existsSync(join(out, 'A002')), false);
});

test('拒绝外链目录和篡改的说明或凭据，将不可信的 runId 作为文本而非路径或脚本', (t) => {
  const a = fixture(t, { note: '记录' });
  const b = fixture(t, { note: '含明文 sk-12345678901234567890' });
  const c = fixture(t, {});
  const d = fixture(t, {});
  nameRun(d, '20261215-121314-../../<script>alert("x")</script>-abcd12');
  writeFileSync(join(a.dir, 'delivery', 'note.md'), '被修改');
  const render = join(c.dir, 'delivery', 'render');
  renameSync(render, render + '-other');
  symlinkSync(render + '-other', render, 'dir');
  const out = temporary(t);
  const result = buildStudioGallery([a.dir, b.dir, c.dir, d.dir], out);
  const html = readFileSync(result.file, 'utf8');
  assert.equal(result.verified, 1);
  assert.doesNotMatch(html, /<script>alert|sk-123456|被修改/);
  assert.match(html, /核验未通过/);
  assert.ok(readdirSync(out).every((f) => /^(?:A\d+|index\.html|SHA256SUMS)$/.test(f)));
  assert.match(html, /&lt;script&gt;/);
  const link = join(temporary(t), 'gallery');
  symlinkSync(temporary(t), link, 'dir');
  assert.throws(() => buildStudioGallery([a.dir], link), /空目录/);
});

test('CLI 参数冲突不触发导出', (t) => {
  const out = temporary(t);
  const ignore = (): void => undefined;
  for (const args of [[], ['--out', out], ['--out', out, '--out', out, 'run'], ['--out', out, '--unsafe', 'run']])
    assert.equal(studioGalleryCli(args, ignore), 2);
  assert.equal(studioGalleryCli(['--help'], ignore), 0);
  assert.deepEqual(readdirSync(out), []);
});

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFile, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { runDesignAgent } from './design-agent.ts';
import { inspectDesign, parseInspection, runInspection } from './design-inspect.ts';
import { inspectionHtml } from './inspection-html.ts';

const ignore = (): void => undefined;
const io = { stdout: ignore, stderr: ignore };

test('核对入口拒绝歧义、缺值和相互冲突的选项，帮助信息不需要会话', async () => {
  for (const args of [
    [],
    ['--session', ' '],
    ['--session', 'ses-x', '--session-dir', 'here'],
    ['--session-dir', 'a', '--out', 'b'],
    ['--session', 'ses-x', '--no-render', '--chrome', 'c'],
    ['--session', 'ses-x', '--archive'],
    ['--session', 'ses-x', '--code', 'a.ts', '--archive', 'b.pgar'],
    ['--session', 'ses-x', '--live'],
  ]) {
    assert.equal(await runInspection(args, ignore, ignore), 2, JSON.stringify(args));
  }
  assert.equal(await runInspection(['--help'], ignore, ignore), 0);
});

test('重测真实存档时使用同一份证据，严格模式保留每次报告且不会改变会话', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pg-inspection-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const id = 'ses-example-tea';
  const dir = join(root, id);
  assert.equal(await runDesignAgent(['--example', '--out', root], { io }), 0);
  const fixture = 'tools/fixtures/conformance-run9-v2';
  const archive = join(fixture, 'building.pgar');
  await copyFile(join(fixture, 'build-spec.json'), join(dir, 'build-spec.json'));
  const session = await readFile(join(dir, 'session.json'));
  const args = ['--session', id, '--out', root, '--archive', archive, '--no-render'];
  const result = await inspectDesign(parseInspection(args));
  const { detail } = result;
  assert.equal(detail.source, 'archive');
  assert.equal(detail.confirmed, false);
  assert.equal(
    detail.report.archive.sha256,
    createHash('sha256')
      .update(await readFile(archive))
      .digest('hex'),
  );
  assert.equal(detail.report.summary.fail, 4);
  assert.equal(detail.report.summary.blockingCount, 4);
  for (const [file, data] of [
    ['conformance-diff.json', detail.report],
    ['conformance-evidence.json', detail.evidence],
  ] as const) {
    assert.equal(await readFile(join(result.dir, file), 'utf8'), JSON.stringify(data, null, 2) + '\n');
  }
  const html = await readFile(join(result.dir, 'index.html'), 'utf8');
  assert.match(html, /4 项阻断差异/);
  assert.match(html, /本次未生成渲染图/);
  assert.doesNotMatch(html, /<img|<script/);
  const dangerous = '<img src="evil">&';
  const rendered = inspectionHtml({ ...detail, title: dangerous, quality: [dangerous] }, [
    { view: 'north', png: new Uint8Array([1, 2, 3]) },
    { view: 'iso-nw', png: new Uint8Array([4, 5, 6]) },
    { view: 'cutaway', png: new Uint8Array([7, 8, 9]) },
    { view: 'interior', png: new Uint8Array([10, 11, 12]) },
  ]);
  assert.match(rendered, /&lt;img src=&quot;evil&quot;&gt;&amp;/);
  assert.doesNotMatch(rendered, /<script|src="evil"/);
  assert.match(rendered, /default-src 'none'/);
  assert.match(rendered, /data:image\/png;base64,AQID/);
  assert.equal(rendered.match(/ checked>/g)?.length, 1);
  for (const [i, title] of ['北立面', '西北轴测', '剖切轴测', '室内平视'].entries()) {
    const id = `v${String(i)}`;
    assert.ok(rendered.includes(`id="${id}" aria-describedby="${id}-note"`));
    assert.ok(rendered.includes(`<label for="${id}">${title}</label>`));
    assert.ok(rendered.includes(`<span id="${id}-note">`));
    assert.ok(rendered.includes(`alt="${title}"`));
  }
  assert.equal(await runInspection(args, ignore, ignore), 0);
  assert.equal(await runInspection([...args, '--strict'], ignore, ignore), 1);
  const bad = join(root, 'broken.pgar');
  await writeFile(bad, 'invalid');
  assert.equal(await runInspection(['--session-dir', dir, '--archive', bad, '--no-render'], ignore, ignore), 1);
  const snapshots = await readdir(join(dir, 'inspection'));
  assert.equal(snapshots.length, 3);
  assert.ok(snapshots.every((s) => s.startsWith('archive-')));
  assert.deepEqual(await readFile(join(dir, 'session.json')), session);
});

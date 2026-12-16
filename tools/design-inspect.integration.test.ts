import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { DEFAULT_REQUESTS } from '@pg/render/render';
import { detectSandbox } from '@pg/sandbox/run';
import { DEFAULT_CHROME_PATH } from '@pg/web/model-render';

import { runDesignAgent } from './design-agent.ts';
import { inspectDesign, parseInspection, runInspection } from './design-inspect.ts';

const support = detectSandbox();
const skip = !support.ok ? support.reason : !existsSync(DEFAULT_CHROME_PATH) && '需要本机 Chrome';

test('施工核对端到端：离线方案 → 预检和沙箱 → 九视角渲染 → 同一 PGAR 重测', { skip }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pg-inspection-e2e-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const io = { stdout: (): void => undefined, stderr: (): void => undefined };
  assert.equal(await runDesignAgent(['--example', '--out', root], { io }), 0);
  const dir = join(root, 'ses-example-tea');
  const args = ['--session-dir', dir];
  const seed = await inspectDesign(parseInspection(args));
  assert.equal(seed.detail.source, 'seed');
  assert.equal(seed.detail.floating, 0);
  assert.ok(seed.detail.gates.passed);
  assert.equal(seed.detail.report.summary.pass, 6);
  assert.equal(seed.detail.routes.length, 2);
  for (const route of seed.detail.routes) {
    assert.equal(route.blocked, 0);
    assert.equal(route.uncertainSegments, 0);
  }
  assert.ok(seed.detail.plan?.rows.some((row) => row.includes('o')));
  assert.equal(seed.detail.report.summary.blocking, false);
  assert.ok(seed.detail.evidence.musts.some((m) => m.status === 'unverified'));
  const html = await readFile(join(seed.dir, 'index.html'), 'utf8');
  assert.deepEqual(DEFAULT_REQUESTS.deliver.views, ['iso-se', 'south', 'east', 'north', 'west', 'top']);
  const metrics = JSON.parse(await readFile(join(seed.dir, 'inspection.json'), 'utf8')) as { views: string[] };
  assert.deepEqual(metrics.views, [...DEFAULT_REQUESTS.deliver.views, 'iso-nw', 'cutaway', 'interior']);
  const images = html.match(/src="data:image\/png;base64,iVBOR[^"]+"/g) ?? [];
  assert.equal(images.length, 9);
  assert.equal(new Set(images).size, 9, '茶亭九张视图应各不相同');
  assert.equal(html.match(/type="radio"/g)?.length, 9);
  assert.match(html, /alt="西北轴测"/);
  assert.match(html, /alt="剖切轴测"/);
  assert.match(html, /alt="室内平视"/);
  assert.match(html, /简化模型和程序纹理|已加载本地材质包/);
  const archive = join(seed.dir, 'draft.pgar');
  const rebuilt = await inspectDesign(parseInspection([...args, '--code', join(seed.dir, 'draft.ts'), '--no-render']));
  assert.equal(rebuilt.detail.source, 'code');
  assert.deepEqual(await readFile(join(rebuilt.dir, 'draft.pgar')), await readFile(archive));
  const replay = await inspectDesign(parseInspection([...args, '--archive', archive, '--no-render']));
  assert.deepEqual(replay.detail, { ...seed.detail, source: 'archive' });
  assert.equal((await readdir(replay.dir)).includes('draft.pgar'), false);
  await assert.rejects(
    inspectDesign(parseInspection([...args, '--archive', archive, '--chrome', join(root, 'missing')])),
  );
  assert.equal((await readdir(join(dir, 'inspection'))).length, 3);
});

test(
  '结构通过时，严格核对仍拒绝被草皮盖住的指定平台，其他石材仅提示',
  { skip: !support.ok && support.reason },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'pg-inspection-paving-'));
    t.after(() => rm(root, { force: true, recursive: true }));
    const io = { stdout: (): void => undefined, stderr: (): void => undefined };
    assert.equal(await runDesignAgent(['--example', '--out', root], { io }), 0);
    const dir = join(root, 'ses-example-tea');
    const args = ['--session-dir', dir, '--no-render'];
    const seed = await inspectDesign(parseInspection(args));
    const draft = await readFile(join(seed.dir, 'draft.ts'), 'utf8');
    for (const [block, status] of [
      ['grass_block', 1],
      ['polished_andesite', 0],
    ] as const) {
      const code = join(root, block + '.ts');
      await writeFile(code, draft.replace(/}\s*$/, `  w.box([4,0,4], [15,0,17], '${block}', 'decoration');\n}\n`));
      const lines: string[] = [];
      const collect = (line: string) => lines.push(line);
      assert.equal(
        await runInspection([...args, '--code', code, '--strict'], collect, collect),
        status,
        lines.join('\n'),
      );
      assert.match(lines.join('\n'), /骨架门槛通过，结构阻断 0 项/);
      assert.match(lines.join('\n'), /平台.*stone_bricks 实测 0\/48 格/);
      assert.doesNotMatch(lines.join('\n'), /铺装.*首层地面/);
      const file = lines.at(-1)?.match(/离线核对报告\s+(.+)$/)?.[1];
      assert.ok(file);
      const expected = status === 1 ? /铺装阻断.*grass_block 48 格/ : /铺装复核.*polished_andesite 48 格/;
      assert.match(await readFile(file, 'utf8'), expected);
      assert.match(await readFile(join(file, '..', 'inspection.json'), 'utf8'), expected);
      if (status === 1) {
        const archive = ['--archive', join(file, '..', 'draft.pgar')];
        assert.equal(await runInspection([...args, ...archive], collect, collect), 0);
        assert.equal(await runInspection([...args, ...archive, '--strict'], collect, collect), 1);
      }
    }
  },
);

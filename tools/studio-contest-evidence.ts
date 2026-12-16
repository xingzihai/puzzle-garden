/** 参赛所需的来源、尺寸与动线复核。只读存档，不执行模型代码。 */
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalJson } from '@pg/store/canonical-json';

import { interactionHints, joineryHints } from '@pg/analysis/joinery';
import { loadRegistry } from '@pg/blocks/load';
import { readArchive } from '@pg/core/archive';
import { formatState } from '@pg/core/block-state';
import type { Grid } from '@pg/core/grid';

import { summarizeStudioAcceptance } from './studio-acceptance.ts';
import type { ContestPageData } from './studio-contest-page.ts';
import type { EntryId } from './studio-contest-plan.ts';
import { buildStudioExhibition } from './studio-gallery.ts';
import { renderPanel } from './studio-panel.ts';

export const angles = ['iso-se', 'iso-nw', 'north', 'east', 'south', 'west', 'top', 'interior'] as const;
export function sha(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}
export function save(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
}
interface Delta {
  original: number;
  revised: number;
  identical: number;
  similarity: number;
}
export function delta(base: Grid, revised: Grid): Delta {
  let identical = 0;
  for (const { x, y, z, state } of base.cells()) {
    const current = revised.get(x, y, z);
    if (current && formatState(state) === formatState(current.state)) identical++;
  }
  return {
    original: base.size,
    revised: revised.size,
    identical,
    similarity: identical / Math.max(1, base.size, revised.size),
  };
}
type PageEntry = ContestPageData['entries'][number];
export interface Entry extends PageEntry {
  id: EntryId;
  issues: string[];
  observations: string[];
  runId: string | null;
  codeHash: string | null;
  risks: Record<string, number>;
  change: ReturnType<typeof delta> | null;
  images: Record<string, string>;
}
export function artifact(root: string, id: EntryId): string {
  return join(root, 'artifacts', id);
}
export function verifiedBytes(file: string, digest: string | null): Buffer {
  const data = readFileSync(file);
  if (sha(data) !== digest) throw new Error('文件与核验记录不符');
  return data;
}
export function localChange(change: ReturnType<typeof delta>): boolean {
  return change.similarity >= 0.6 && change.similarity < 1;
}
export async function inspectEntry(
  root: string,
  id: EntryId,
  brief: string,
  gates: unknown,
  cap: number,
  parent: Entry | null,
  assets?: string,
): Promise<Entry> {
  const dir = artifact(root, id);
  mkdirSync(dir);
  const gallery = join(dir, 'gallery');
  const entry: Entry = {
    id,
    parent: parent?.id ?? null,
    version: null,
    costCny: cap,
    eligible: false,
    issues: [],
    hash: null,
    observations: [],
    runId: null,
    codeHash: null,
    risks: {},
    images: {},
    change: null,
  };
  let stage = '核验交付';
  try {
    const { evidence } = buildStudioExhibition([join(root, id, 'runs')], gallery);
    const acceptance = summarizeStudioAcceptance(evidence);
    save(join(root, id, 'verification.json'), acceptance);
    const run = evidence.runs[0],
      row = acceptance.rows[0];
    if (!run || evidence.runs.length !== 1 || !row) throw new Error('需要一份完整记录');
    entry.runId = row.runId;
    entry.version = row.version;
    if (typeof run.totals?.costCny === 'number') entry.costCny = run.totals.costCny;
    else entry.issues.push('账单不完整，按该阶段预算上限预留。');
    if (!run.verified || !run.recordedDeepSeek || !run.delivery || !run.submit?.confirmed || !row.structure) {
      entry.issues.push(...row.blockers);
      if (row.stopReason) entry.issues.push('停止原因 ' + row.stopReason);
      return entry;
    }
    const inputs = run.inputs;
    if (
      run.taskSha256 !== sha(brief.trim()) ||
      (run.gates?.sha256 ?? null) !== (gates === null ? null : sha(canonicalJson(gates))) ||
      run.variant !== 'studio' ||
      !run.route.builtOnly ||
      entry.costCny > cap
    )
      entry.issues.push('题面、运行方式、费用或验收门槛不符。');
    if (parent) {
      if (
        !run.assisted ||
        inputs.code?.sha256 !== parent.codeHash ||
        inputs.design ||
        inputs.buildSheet ||
        inputs.images.length ||
        inputs.unexpectedImages ||
        inputs.subruns ||
        run.hasParent ||
        inputs.designAuthority === 'fixed' ||
        run.code.writes ||
        !run.code.edits
      )
        entry.issues.push('精修须只继承原稿源文件并使用局部编辑。');
    } else if (!run.autonomous) entry.issues.push('未证实是独立原稿。');
    if (!run.views.finalPanorama || !row.route?.passed || !run.route.finalBuiltPassed || !row.route.returnPassed)
      entry.issues.push('同版全景、实体正程或返程未通过。');
    stage = '复核原稿及实测数据';
    const original = join(gallery, 'A001');
    const file = (name: string) => run.delivery?.files.find((f) => f.path === name)?.sha256 ?? null;
    const archive = file('building.pgar');
    const bytes = verifiedBytes(join(original, 'building.pgar'), archive);
    entry.codeHash = file('building.ts');
    verifiedBytes(join(original, 'building.ts'), entry.codeHash);
    const registry = loadRegistry();
    const grid = readArchive(registry.table, bytes).grid;
    if (parent) {
      const previous = verifiedBytes(join(artifact(root, parent.id), 'building.pgar'), parent.hash);
      entry.change = delta(readArchive(registry.table, previous).grid, grid);
      if (!localChange(entry.change)) entry.issues.push('方块没有变化，或同位置同状态的实体不足两稿较大格数的 60%。');
    }
    const { structure, route } = row;
    entry.observations = [
      '原稿实体 ' + String(structure.cells) + ' 格，包围盒 ' + JSON.stringify(structure.bounds) + '。',
      ...row.observations,
      ...structure.placement.map(
        (r) => r.kind + ' 风险 ' + String(r.count) + ' 处 ' + r.examples.slice(0, 3).join('，'),
      ),
      ...interactionHints(grid, registry),
      ...joineryHints(grid),
      ...(route?.risks ?? []),
    ];
    if (route)
      entry.observations.push(
        '实体动线路点 ' +
          JSON.stringify(route.points) +
          '。往返模拟均通过 ' +
          String(route.passed && route.returnPassed) +
          '。路点用途须另核。',
      );
    entry.risks = {
      lantern: structure.lanterns.count,
      pot: structure.pots.count,
      ...Object.fromEntries(structure.placement.map((r) => [r.kind, r.count])),
    };
    if (parent && Object.entries(entry.risks).some(([k, n]) => n > (parent.risks[k] ?? 0)))
      entry.issues.push('较原稿新增或加重了空地试放风险。');
    stage = '补拍统一的八个视角';
    const panel = join(root, 'panel-' + id);
    await renderPanel([gallery], panel, assets, 'inside');
    for (const view of angles) {
      const name = view + '.png';
      const png = readFileSync(join(panel, 'jury', 'J001', name));
      entry.images[view] = sha(png);
      writeFileSync(join(dir, name), png, { flag: 'wx' });
    }
    for (const name of ['building.pgar', 'building.ts', 'route.html'])
      copyFileSync(join(original, name), join(dir, name));
    entry.hash = archive;
    entry.eligible = !entry.issues.length;
  } catch {
    entry.issues.push(stage + '未完成，保留运行记录。');
  }
  return entry;
}

/** Compare the static optical model with both stock 1.20.1 worlds, without rerendering or running building code. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadRegistry } from '@pg/blocks/load';
import { buildLightField, type LightField } from '@pg/blocks/optics';
import { readArchive } from '@pg/core/archive';
import { z } from 'zod';

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const count = z.int().nonnegative();
const level = count.max(15);
const sample = z.strictObject({
  kind: z.enum(['edge1', 'edge6', 'edge14', 'source', 'adjacent', 'near', 'feet0', 'feet1', 'eyes0', 'eyes1']),
  index: count,
  tick: count,
  at: z.tuple([z.int(), z.int(), z.int()]),
  state: z.string(),
  block: level,
  sky: level,
  emission: level,
  beforeBlock: level.optional(),
  beforeSky: level.optional(),
});
type Sample = z.infer<typeof sample>;
const receipt = z.object({
  logSha256: digest,
  result: z.object({
    id: z.string(),
    pack: z.string(),
    sha256: digest,
    source: z.object({ manifestSha256: digest, clientSha1: z.literal('0c3ec587af28e5a785c0b4a7b8a30f9a8f78f838') }),
    ground: z.union([z.literal(false), z.object({ surface: z.int() })]),
    roundTrip: z.boolean(),
    review: z.boolean(),
    lighting: z.strictObject({
      schema: z.literal(2),
      baseline: z.literal(140),
      tick: count.min(240).max(1040),
      points: count.positive(),
      sources: count,
      changed: count,
      history: z.array(z.strictObject({ tick: count, changed: count, dim: count })).min(5),
      misses: z.array(z.strictObject({ dir: count, step: count, tick: count })),
      samples: z.array(sample).nonempty(),
    }),
  }),
});
const manifest = z.object({
  inputs: z.record(
    z.string().regex(/^A[0-9]+$/u),
    z.object({ sha256: z.record(z.string().regex(/^(?:building\.pgar|route\.html|pg_[a-f0-9]{12}\.zip)$/u), digest) }),
  ),
  tools: z.record(z.string(), digest),
});
const modes = ['ground', 'lifted'] as const;
const channels = ['block', 'sky', 'emission'] as const;
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const hashFile = (file: string) => sha(readFileSync(file));
const read = (file: string): unknown => JSON.parse(readFileSync(file, 'utf8'));
const metric = () => ({ exact: 0, withinOne: 0, abs: 0, max: 0, darker: 0, brighter: 0 });
const record = () => ({
  n: 0,
  lit: 0,
  litMatched: 0,
  missedLit: 0,
  falseLit: 0,
  block: metric(),
  sky: metric(),
  emission: metric(),
});
type Stats = ReturnType<typeof record>;
type Prediction = Record<(typeof channels)[number], number>;

function add(s: Stats, sample: Sample, predicted: Prediction) {
  s.n++;
  if (sample.block > 0) {
    s.lit++;
    if (predicted.block === sample.block) s.litMatched++;
    if (!predicted.block) s.missedLit++;
  } else if (predicted.block > 0) s.falseLit++;
  for (const c of channels) {
    const error = predicted[c] - sample[c],
      abs = Math.abs(error),
      m = s[c];
    if (!error) m.exact++;
    if (abs <= 1) m.withinOne++;
    m.abs += abs;
    m.max = Math.max(m.max, abs);
    if (error > 0) m.brighter++;
    if (error < 0) m.darker++;
  }
}
function report(stats: Stats) {
  const describe = (m: Stats['block']) => ({
    ...m,
    accuracy: stats.n ? m.exact / stats.n : null,
    mae: stats.n ? m.abs / stats.n : null,
  });
  return { ...stats, block: describe(stats.block), sky: describe(stats.sky), emission: describe(stats.emission) };
}

function raw(s: Sample, ns: string) {
  return [
    'LIGHT',
    ns,
    s.kind,
    s.index,
    s.tick,
    s.at.join(','),
    s.block,
    s.sky,
    s.emission,
    s.state,
    s.beforeBlock ?? '-',
    s.beforeSky ?? '-',
  ].join(' ');
}

/** Compare all measurements. Keep one residual record per divergent sample. */
export function compareLightSamples(
  field: Pick<LightField, 'block' | 'sky' | 'emission'>,
  samples: readonly Sample[],
  aggregate = record(),
  walking = record(),
): {
  summary: ReturnType<typeof report>;
  byKind: Record<string, ReturnType<typeof report>>;
  differences: (Sample & { predicted: Prediction })[];
} {
  const all = record(),
    group = new Map<string, Stats>();
  const differences = [];
  for (const s of samples) {
    const predicted = { block: field.block(...s.at), sky: field.sky(...s.at), emission: field.emission(...s.at) };
    const bucket = group.get(s.kind) ?? record();
    group.set(s.kind, bucket);
    add(all, s, predicted);
    add(aggregate, s, predicted);
    add(bucket, s, predicted);
    if (s.kind.startsWith('feet') || s.kind.startsWith('eyes')) add(walking, s, predicted);
    if (channels.some((c) => predicted[c] !== s[c])) differences.push({ ...s, predicted });
  }
  return {
    summary: report(all),
    byKind: Object.fromEntries([...group.entries()].map(([key, value]) => [key, report(value)])),
    differences,
  };
}

/** Rebind sample rows to the actual native log, including duplicate/missing lines and history. */
function validateLog(lines: readonly string[], data: z.infer<typeof receipt>['result']) {
  const ns = data.pack.slice(0, -4),
    l = data.lighting;
  assert(lines.includes(['INPUT', data.id, data.pack, data.sha256].join(' ')));
  assert(
    lines.includes(
      ['SOURCE', ns, 'manifestSha256=' + data.source.manifestSha256, 'clientSha1=' + data.source.clientSha1].join(' '),
    ),
  );
  assert.equal(
    lines.some((s) => s.startsWith('GROUND ' + ns + ' ')),
    !!data.ground,
  );
  assert.equal(l.history.length, (l.tick - l.baseline) / 20);
  const steps = l.history.map((step, i) => {
    assert.equal(step.tick, 160 + 20 * i);
    if (i >= l.history.length - 3) assert.equal(step.changed + step.dim, 0);
    return [
      'LIGHT_STEP',
      ns,
      'tick=' + String(step.tick),
      'changed=' + String(step.changed),
      'dim=' + String(step.dim),
    ].join(' ');
  });
  const matching = (tag: string) => lines.filter((line) => line.startsWith(tag + ' ' + ns + ' '));
  assert.deepEqual(matching('LIGHT_STEP'), steps);
  assert.deepEqual(matching('LIGHTS'), [
    [
      'LIGHTS',
      ns,
      'schema=2',
      'baseline=140',
      'tick=' + String(l.tick),
      'points=' + String(l.points),
      'sources=' + String(l.sources),
    ].join(' '),
  ]);
  assert.deepEqual(
    matching('LIGHT_MISS'),
    l.misses.map((m) =>
      ['LIGHT_MISS', ns, 'dir=' + String(m.dir), 'step=' + String(m.step), 'tick=' + String(m.tick)].join(' '),
    ),
  );
  assert.deepEqual(
    matching('LIGHT'),
    l.samples.map((s) => raw(s, ns)),
  );
  const staticSamples = l.samples.slice(0, l.points);
  assert.equal(staticSamples.length, l.points);
  assert(
    staticSamples.every(
      (s, i) => s.tick === l.tick && s.index === i && s.beforeBlock !== undefined && s.beforeSky !== undefined,
    ),
  );
  assert.equal(l.changed, staticSamples.filter((s) => s.beforeBlock !== s.block || s.beforeSky !== s.sky).length);
}

function compareBatch(root: string) {
  const source = join(root, 'inputs.json');
  const inputs = manifest.parse(read(source));
  const logs = modes.map((mode) => {
    const bytes = readFileSync(join(root, mode + '.log'));
    const lines = bytes.toString('utf8').split('\n');
    assert(lines.includes('FINISHED ' + String(Object.keys(inputs.inputs).length)));
    assert(lines.some((s) => s.includes('Game test server shutting down')));
    return { mode, sha: sha(bytes), lines };
  });
  const registry = loadRegistry();
  const overall = record(),
    walking = record(),
    cases = [];
  const seen = new Set<string>();
  let missedSteps = 0;
  for (const [id, entry] of Object.entries(inputs.inputs)) {
    const dir = join(root, 'input', id);
    const archive = entry.sha256['building.pgar'];
    assert(archive && !seen.has(archive), 'missing or duplicate archive');
    seen.add(archive);
    const pack = 'pg_' + archive.slice(0, 12) + '.zip';
    for (const [file, hash] of Object.entries(entry.sha256)) assert.equal(hashFile(join(dir, file)), hash);
    const { grid } = readArchive(registry.table, readFileSync(join(dir, 'building.pgar')));
    const field = buildLightField(grid, registry);
    assert.equal(field.status, 'ok', id + ' has no optical result');
    const path = join(root, 'cases', id + '.json');
    const paired = z.strictObject({ ground: receipt, lifted: receipt }).parse(read(path));
    assert.deepEqual(paired.ground.result.source, paired.lifted.result.source);
    const archiveState = (at: Sample['at']) => {
      const state = grid.get(...at)?.state;
      if (!state) return 'minecraft:air';
      const def = registry.table.blocks.get(state.name);
      assert(def);
      const props = [...def.props].map(([key, prop]) => key + '=' + (state.props[key] ?? prop.default)).sort();
      return 'minecraft:' + state.name + (props.length ? '[' + props.join(',') + ']' : '');
    };
    const worlds = logs.map((log) => {
      const { result, logSha256 } = paired[log.mode];
      assert.equal(logSha256, log.sha);
      assert.equal(result.id, id);
      assert.equal(result.pack, pack);
      assert.equal(result.sha256, entry.sha256[pack]);
      assert.equal(!!result.ground, log.mode === 'ground');
      validateLog(log.lines, result);
      const l = result.lighting;
      missedSteps += l.misses.length;
      const measured = compareLightSamples(field, l.samples, overall, walking);
      return {
        mode: log.mode,
        logSha256,
        roundTrip: result.roundTrip,
        review: result.review,
        sourceCells: l.sources,
        settledTick: l.tick,
        changedFromBaseline: l.changed,
        misses: l.misses,
        positions: new Set(l.samples.map((s) => s.at.join(','))).size,
        ...measured,
        differences: measured.differences.map((s) => ({ ...s, archiveState: archiveState(s.at) })),
      };
    });
    cases.push({
      id,
      archive,
      pack,
      receiptSha256: hashFile(path),
      reference: paired.ground.result.source,
      modelSources: field.sources,
      worlds,
    });
  }
  assert(cases.length > 0);
  return {
    protocol: 'native-light-2',
    scope:
      'Java 1.20.1 raw block and sky channels, no exposure or time-of-day transform. Repeated steps and placements are observations of the same submissions. No model execution.',
    inputSha256: hashFile(source),
    nativeTools: inputs.tools,
    comparatorSha256: hashFile(fileURLToPath(import.meta.url)),
    opticsSha256: hashFile(fileURLToPath(import.meta.resolve('@pg/blocks/optics'))),
    submissions: cases.length,
    missedSteps,
    overall: report(overall),
    walking: report(walking),
    cases,
  };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [dir, file] = process.argv.slice(2);
  if (!dir || !file || process.argv.length !== 4)
    throw new Error('Usage: node tools/field/game/light-compare.ts <batch> <output.json>');
  const result = compareBatch(dir);
  writeFileSync(file, JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify({ submissions: result.submissions, overall: result.overall, walking: result.walking }));
}

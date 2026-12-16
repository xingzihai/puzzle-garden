/**
 * check_code 的逐对象一致性集成测试（WS1）：真 registry + 真存档，验证 check_code 追加
 * `expected / actual / delta` 摘要、只报告不拦截，以及未传期望对象时文本不变。
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { extractAsBuiltObjects } from '@pg/analysis/as-built';
import { diffFurnitureObjects, diffObjects } from '@pg/analysis/object-diff';
import type { ExpectedFurniture, ExpectedObject } from '@pg/analysis/object-diff';
import { loadRegistry } from '@pg/blocks/load';
import { writeArchive } from '@pg/core/archive';
import { hashGrid } from '@pg/core/hash';
import { API_VERSION, createWorld, rect } from '@pg/geometry';
import type { Grid } from '@pg/core/grid';
import type { RunResult } from '@pg/sandbox/run';

import { checkCode } from './check.ts';
import type { CheckDeps } from './check.ts';

const registry = loadRegistry();

interface Built {
  readonly archive: Uint8Array;
  readonly grid: Grid;
  readonly hash: string;
}

/** 实心四面墙 + 台基：没有洞口 / 屋面，as-built 聚合后 wall / slab 都是完整包络。 */
function builtSolid(): Built {
  const host = createWorld(registry.table);
  const w = host.world;
  const base = w.plinth({ footprint: rect(-4, -3, 4, 3), height: 1, material: 'stone_bricks' });
  w.walls({ on: base, height: 4, material: 'stone_bricks' });
  const { grid } = host.compose();
  return { archive: writeArchive(grid, API_VERSION), grid, hash: hashGrid(grid) };
}

function okRun(build: Built): RunResult {
  return {
    kind: 'ok',
    grid: build.grid,
    archive: build.archive,
    hash: build.hash,
    report: {
      status: 'ok',
      hash: build.hash,
      calls: build.grid.calls().length,
      overlaps: [],
      console: [],
      consoleTruncated: 0,
    },
    wallMs: 1,
  };
}

/** 期望对象手工取自该固定小样：wall [-4,2,-3]..[5,5,4]、slab [-4,1,-3]..[5,2,4]。 */
function expectedObjects(wallMaxY = 5): readonly ExpectedObject[] {
  return [
    {
      id: 'wall:f1',
      kind: 'wall',
      bounds: { min: [-4, 2, -3], max: [5, wallMaxY, 4] },
      unverifiedReason: null,
    },
    {
      id: 'slab:f1',
      kind: 'slab',
      bounds: { min: [-4, 1, -3], max: [5, 2, 4] },
      unverifiedReason: null,
    },
  ];
}

function depsOf(build: Built, expected?: readonly ExpectedObject[]): CheckDeps {
  let now = 0;
  return {
    prechecker: { check: () => Promise.resolve({ kind: 'ok' }) },
    runCode: () => Promise.resolve(okRun(build)),
    registry,
    ...(expected === undefined ? {} : { expectedObjects: expected }),
    clock: () => {
      now += 3;
      return now;
    },
  };
}

function bench(id: string): ExpectedFurniture {
  return {
    kind: 'furniture',
    id: `furniture:${id}`,
    furnitureKind: 'bench',
    materialBlock: 'oak_planks',
    seatCapacity: 2,
    bounds: { min: [0, 2, 0], max: [2, 3, 1] },
    unverifiedReason: null,
  };
}

describe('checkCode 逐对象一致性（仅报告）', () => {
  it('先用本次存档回调的报告与家具明细，不重复展示对象图推断结果，不把报告变成提交门槛', async () => {
    const build = builtSolid();
    const actual = extractAsBuiltObjects(build.grid, registry);
    const report = diffObjects(expectedObjects(6), actual);
    const furnitureItems = diffFurnitureObjects([bench('entry')], actual);
    const archives: Uint8Array[] = [];
    const result = await checkCode(
      { code: 'x', version: 4, seed: 0 },
      {
        ...depsOf(build, expectedObjects()),
        expectedFurniture: [bench('fallback')],
        gates: { forbidApis: ['set'] },
        onCheckArchive: (archive) => {
          archives.push(archive);
          return { report, furnitureItems };
        },
      },
    );
    assert.deepEqual(archives, [build.archive]);
    assert.equal(result.status, 'ok');
    assert.equal(result.gates?.passed, true);
    assert.equal(result.conformance, report);
    assert.match(result.text, /- FAIL wall:f1/);
    assert.match(result.text, /- MISSING furniture entry/);
    assert.doesNotMatch(result.text, /- PASS wall:f1|furniture fallback/);
  });

  it('显式报告优先，仍执行存档回调一次，未单独传期望时也能展示宿主家具明细', async () => {
    const build = builtSolid();
    const report = diffObjects(expectedObjects(), extractAsBuiltObjects(build.grid, registry));
    let calls = 0;
    const result = await checkCode(
      { code: 'x', version: 4, seed: 0 },
      {
        ...depsOf(build),
        conformanceReport: report,
        onCheckArchive: () => {
          calls += 1;
          return { report: diffObjects([], []), furnitureItems: diffFurnitureObjects([bench('entry')], []) };
        },
      },
    );
    assert.equal(calls, 1);
    assert.equal(result.conformance, report);
    assert.match(result.text, /- PASS wall:f1/);
    assert.match(result.text, /- MISSING furniture entry/);
  });

  it('空报告、旧版无返回值回调或回调失败时保留对象与家具回退，不沿用上一版结果', async () => {
    const build = builtSolid();
    const deps = { ...depsOf(build, expectedObjects()), expectedFurniture: [bench('fallback')] };
    const input = { code: 'x', version: 4, seed: 0 };
    const fallback = await checkCode(input, deps);
    assert.match(fallback.text, /- MISSING furniture fallback/);
    for (const onCheckArchive of [
      () => ({ report: null }),
      () => undefined,
      () => {
        throw new Error('存档核对失败');
      },
    ]) {
      const result = await checkCode(input, { ...deps, onCheckArchive });
      assert.equal(result.status, 'ok');
      assert.equal(result.text, fallback.text);
      assert.deepEqual(result.conformance, fallback.conformance);
    }
  });

  it('匹配存档：blocking 0、wall/slab PASS，摘要位于首行与测量之间', async () => {
    const build = builtSolid();
    const result = await checkCode({ code: 'x', version: 4, seed: 0 }, depsOf(build, expectedObjects()));
    assert.equal(result.status, 'ok');
    assert.ok(result.conformance !== undefined);
    assert.equal(result.conformance.summary.blockingCount, 0);
    assert.equal(result.conformance.summary.pass, 2);
    assert.match(
      result.text,
      /一致性（仅报告，不拦截）：blocking 0 \/ expected 2｜pass 2、fail 0、unverified 0、missing 0、extra 1/,
    );
    assert.match(result.text, /- PASS wall:f1 期望 \[-4,2,-3\]\.\.\[5,5,4\] 实际 \[-4,2,-3\]\.\.\[5,5,4\]/);
    assert.match(result.text, /- PASS slab:f1 期望 \[-4,1,-3\]\.\.\[5,2,4\] 实际 \[-4,1,-3\]\.\.\[5,2,4\]/);
    assert.ok(result.text.indexOf('一致性（仅报告') > result.text.indexOf('执行成功'));
    assert.ok(result.text.indexOf('一致性（仅报告') < result.text.indexOf('测量（事实，不判合格）'));
    assert.doesNotMatch(result.text, /一致性检查不可用/);
  });

  it('期望上界被改高：报告 FAIL + bounds delta，blocking 计入但 submit 行为不变', async () => {
    const build = builtSolid();
    const result = await checkCode({ code: 'x', version: 5, seed: 0 }, depsOf(build, expectedObjects(6)));
    assert.equal(result.status, 'ok');
    assert.ok(result.conformance !== undefined);
    assert.equal(result.conformance.summary.blocking, true);
    assert.equal(result.conformance.summary.fail, 1);
    assert.match(
      result.text,
      /一致性（仅报告，不拦截）：blocking 1 \/ expected 2｜pass 1、fail 1、unverified 0、missing 0、extra 1/,
    );
    assert.match(
      result.text,
      /- FAIL wall:f1 期望 \[-4,2,-3\]\.\.\[5,6,4\] 实际 \[-4,2,-3\]\.\.\[5,5,4\] Δ \[0,0,0,0,-1,0\]（bounds）/,
    );
    assert.ok(result.text.indexOf('- FAIL wall:f1') < result.text.indexOf('- PASS slab:f1'));
  });

  it('一致性计算抛错：只追加"不可用"一行，check_code 仍成功且没有 conformance 字段', async () => {
    const build = builtSolid();
    const malformed = [
      { id: 'wall:bad', kind: 'wall', bounds: null, unverifiedReason: null },
    ] as unknown as readonly ExpectedObject[];
    const result = await checkCode({ code: 'x', version: 7, seed: 0 }, depsOf(build, malformed));
    assert.equal(result.status, 'ok');
    assert.equal('conformance' in result, false);
    assert.match(result.text, /一致性检查不可用：/);
    assert.match(result.text, /测量（事实，不判合格）：/);
  });

  it('未传或传空期望对象：不追加摘要，文本与现状逐字相同', async () => {
    const build = builtSolid();
    const plain = await checkCode({ code: 'x', version: 6, seed: 0 }, depsOf(build));
    const empty = await checkCode({ code: 'x', version: 6, seed: 0 }, depsOf(build, []));
    assert.equal(plain.text, empty.text);
    assert.equal('conformance' in plain, false);
    assert.equal('conformance' in empty, false);
    assert.doesNotMatch(plain.text, /一致性/);
  });
});

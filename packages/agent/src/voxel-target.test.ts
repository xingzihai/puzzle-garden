/**
 * 适配选择错误必须在请求前显式拒绝；体素执行回归由 runner.test.ts 全套覆盖。
 * 决策 #112：massing / read_massing 只在草模 host 接线（`deps.massing` 存在）时暴露，
 * host 缺省时工具表 9 个、system 也不出现这两个工具名。
 */
import assert from 'node:assert/strict';
import { it } from 'node:test';

import { loadRegistry } from '@pg/blocks/load';

import type { MassingHostDeps } from './massing/host.ts';
import type { RunnerDeps, RunnerInput, TargetRunnerDeps } from './runner.ts';
import { TOOL_NAMES } from './tools/schemas.ts';
import { resolveTarget } from './voxel-target.ts';

const INPUT: RunnerInput = {
  task: { raw: '', fed: '', source: null },
  seed: 0,
  mode: 'script',
  variant: 'base',
  config: null,
  limits: { maxTurns: 4, maxCostCny: 1, wallMs: 60000, submitWindow: 1 },
};

const VERSIONS = {
  git: { commit: 'test', dirty: false, diff: null },
  node: '24',
  precheck: 'p',
  sandbox: 's',
  worldApi: 7,
  worldDts: 'd',
  archiveFormat: 1,
  analysis: 'a',
} as const;

/** 体素目标的 RunnerDeps；只用于 resolveTarget，check / render / store 都不会被读取。 */
function voxelDeps(massing?: MassingHostDeps): RunnerDeps {
  return {
    client: {
      complete: () => {
        throw new Error('不应请求');
      },
    },
    // 此测试只检查选择，check / render 不会被调用。
    check: {
      prechecker: {
        check: () => {
          throw new Error('不应预检');
        },
      },
      runCode: () => {
        throw new Error('不应执行');
      },
      registry: loadRegistry(),
    },
    render: () => {
      throw new Error('不应渲染');
    },
    store: {
      runId: 'unused',
      dir: 'unused',
      append: () => {
        throw new Error('不应写事件');
      },
      putBlob: () => {
        throw new Error('不应写 blob');
      },
      writeDelivery: () => {
        throw new Error('不应交付');
      },
      close: () => {
        throw new Error('不应关闭');
      },
    },
    clock: () => 0,
    countTokens: () => 0,
    versions: VERSIONS,
    worldDts: 'declare const x: 1;',
    ...(massing === undefined ? {} : { massing }),
  };
}

it('目标与版本不一致时拒绝，不执行 create', () => {
  const deps: TargetRunnerDeps = {
    client: {
      complete: () => {
        throw new Error('不应请求');
      },
    },
    // 此测试只检查选择，store 不会被读取。
    store: {
      runId: 'unused',
      dir: 'unused',
      append: () => {
        throw new Error('不应写事件');
      },
      putBlob: () => {
        throw new Error('不应写 blob');
      },
      writeDelivery: () => {
        throw new Error('不应交付');
      },
      close: () => {
        throw new Error('不应关闭');
      },
    },
    clock: () => 0,
    countTokens: () => 0,
    versions: VERSIONS,
    target: {
      kind: 'modeling',
      factsFormat: 1,
      tools: [],
      system: () => '',
      create: () => {
        throw new Error('不应创建');
      },
    },
  };
  assert.throws(() => resolveTarget(INPUT, deps), /target 与 versions.target 不一致/);
});

it('host 未接线：只暴露 10 个工具，system 不含 massing / read_massing（决策 #112）', () => {
  const target = resolveTarget(INPUT, voxelDeps());
  assert.equal(target.tools.length, 10);
  const names = target.tools.map((t) => t.function.name);
  assert.ok(!names.includes('massing'));
  assert.ok(!names.includes('read_massing'));
  const system = target.system(INPUT, INPUT.limits);
  assert.ok(!system.includes('massing'));
  assert.ok(!system.includes('read_massing'));
});

it('host 接线：12 个工具、system 含 massing 与 read_massing（A 组行为不回退）', () => {
  const target = resolveTarget(INPUT, voxelDeps({}));
  assert.equal(target.tools.length, 12);
  assert.deepEqual(
    target.tools.map((t) => t.function.name),
    [...TOOL_NAMES],
  );
  const system = target.system(INPUT, INPUT.limits);
  assert.ok(system.includes('massing'));
  assert.ok(system.includes('read_massing'));
});

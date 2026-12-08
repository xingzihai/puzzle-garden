import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { SandboxError } from './errors.ts';
import type { PrecheckResult } from './protocol.ts';
import { createPrecheckRuntime } from './worker-core.ts';

const declaration = readFileSync(fileURLToPath(import.meta.resolve('@pg/geometry/world.d.ts')), 'utf8');
const fixturesDir = fileURLToPath(new URL('../../geometry/fixtures/', import.meta.url));
const runtime = createPrecheckRuntime(declaration);

function stripImports(code: string): string {
  return code
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('import '))
    .join('\n');
}

function codes(result: PrecheckResult): string[] {
  return result.kind === 'failed' ? result.diagnostics.map((d) => d.code) : [];
}

function entry(body: string): string {
  return `export default function build(w: World): void {\n${body}\n}\n`;
}

describe('worker-core', () => {
  test('3 份代表夹具删去 import 后对模型可见 world.d.ts 全部 ok', () => {
    const files = ['f1-pav.A.ts', 'f4-chu.B.ts', 'f5-tow.B.ts'];
    for (const file of files) {
      const result = runtime.check(stripImports(readFileSync(`${fixturesDir}/${file}`, 'utf8')));
      assert.deepEqual(result, { kind: 'ok' }, file);
    }
  });

  test('坏样本命中对应的 TS / PG 码', () => {
    const cases: readonly (readonly [string, string, string])[] = [
      [
        'TS2561',
        entry(`w.plinth({ footprint: rect(-7, -7, 7, 7), height: 1, projetc: 1, material: 'stone_bricks' });`),
        'TS2561',
      ],
      [
        'TS2820 方块名',
        entry(`w.plinth({ footprint: rect(-7, -7, 7, 7), height: 1, material: 'stone_brikcs' });`),
        'TS2820',
      ],
      ['TS2339 方法', entry('w.rial({});'), 'TS2339'],
      [
        'TS2820 枚举',
        entry(`w.roof({ footprint: rect(0, 0, 1, 1), y: 1, kind: 'pyramyd', peakY: 3, material: 'oak_planks' });`),
        'TS2820',
      ],
      ['TS1294 enum', `enum Color { Red }\n${entry('void Color.Red;')}`, 'TS1294'],
      ['PG001 import', `import fs from 'node:fs';\n${entry('void fs;')}`, 'PG001'],
      ['PG002 async', `export default async function build(w: World): void { void w; }`, 'PG002'],
      ['PG003 eval', entry(`eval('1');`), 'PG003'],
      ['PG003 Intl', entry('void Intl;'), 'PG003'],
      ['PG003 localeCompare', entry(`void 'a'.localeCompare('b');`), 'PG003'],
      ['PG004 prototype', entry('Array.prototype.push = () => {};'), 'PG004'],
      ['PG004 stackTraceLimit', entry('Error.stackTraceLimit = 0;'), 'PG004'],
      ['PG005 declare', `declare const performance: { now(): number };\n${entry('void performance;')}`, 'PG005'],
    ];
    for (const [name, code, expected] of cases) {
      const result = runtime.check(code);
      assert.equal(result.kind, 'failed', name);
      assert.ok(codes(result).includes(expected), `${name} 期望 ${expected}，实际 ${codes(result).join(',')}`);
    }
  });

  test('锚点类型错命中 TS2322', () => {
    const result = runtime.check(
      entry(
        `const base = w.plinth({ footprint: rect(-7, -7, 7, 7), height: 1, material: 'stone_bricks' });\nw.walls({ on: base.edge('north'), height: 4, material: 'oak_planks' });`,
      ),
    );
    assert.ok(codes(result).includes('TS2322'));
  });

  test('6 万层嵌套括号返回 PG000', () => {
    const code = `export default function build(w: World): void { void ${'('.repeat(60000)}1${')'.repeat(60000)}; }`;
    const result = runtime.check(code);
    assert.equal(result.kind, 'failed');
    assert.deepEqual(codes(result), ['PG000']);
  });

  test('声明无效时抛 SandboxError(invalid-declaration)', () => {
    assert.throws(
      () => createPrecheckRuntime('declare const x: number;\nexport { x };'),
      (error: unknown) => error instanceof SandboxError && error.code === 'invalid-declaration',
    );
    assert.throws(
      () => createPrecheckRuntime(''),
      (error: unknown) => error instanceof SandboxError && error.code === 'invalid-declaration',
    );
  });
});

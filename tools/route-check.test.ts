import assert from 'node:assert/strict';
import { test } from 'node:test';

import { loadRegistry } from '@pg/blocks/load';
import { parseState } from '@pg/core/block-state';
import { Grid } from '@pg/core/grid';
import { compileBuildSpec } from '@pg/interaction/brief';
import { exampleScheme } from '@pg/interaction/example';
import type { BuildSpec } from '@pg/interaction/schema';

import { auditRoutes, routeWarning } from './route-check.ts';

const registry = loadRegistry();
const spec = compileBuildSpec(exampleScheme());

function withPoints(points: BuildSpec['routes'][number]['points']): BuildSpec {
  const route = spec.routes[0];
  assert.ok(route);
  return { ...spec, routes: [{ ...route, points }] };
}

test('入口两端均可站立时仍能找出中间的挡路格和头顶遮挡，图表标出坐标', () => {
  const grid = new Grid(registry.table);
  const block = parseState(registry.table, 'stone');
  grid.set(6, 2, 5, block, 0, 0);
  grid.set(4, 1, 5, block, 0, 0);
  grid.set(8, 0, 5, block, 0, 0);
  const input = withPoints([
    [7, 1, 5],
    [3, 1, 5],
  ]);
  const result = auditRoutes(input, grid, registry, true);
  const route = result.routes[0];
  assert.ok(route);
  assert.equal(route.checked, 5);
  assert.equal(route.blocked, 2);
  assert.deepEqual(route.firstBlocked, [6, 1, 5]);
  assert.equal(route.uncertainSegments, 0);
  assert.match(routeWarning(route) ?? '', /6, 1, 5/);
  assert.match(routeWarning(route) ?? '', /头顶 \[6, 2, 5\]被 stone 阻挡/);
  assert.doesNotMatch(routeWarning(route) ?? '', /调用 #0|第 0 行/);
  assert.equal(result.plan?.rows[5]?.slice(3, 9), 'o!o!o+');
  const clear = auditRoutes(input, new Grid(registry.table), registry).routes[0];
  assert.ok(clear);
  assert.equal(routeWarning(clear), null);
});

test('跨层、斜向与超长区段不臆造路线，始终检查端点并限制图和采样规模', () => {
  const grid = new Grid(registry.table);
  grid.set(5, 1, 5, parseState(registry.table, 'stone'), 0, 0);
  const input = withPoints([
    [5, 2, 5],
    [5, 1, 6],
    [6, 1, 7],
    [9000, 1, 7],
    [9000, 0, 7],
  ]);
  const { routes, plan } = auditRoutes(
    { ...input, siteBounds: { min: [0, 0, 0], max: [9001, 12, 20] } },
    grid,
    registry,
    true,
  );
  assert.equal(plan, null);
  const route = routes[0];
  assert.ok(route);
  assert.equal(route.checked, 5);
  assert.equal(route.uncertainSegments, 4);
  assert.equal(route.blocked, 1);
  assert.deepEqual(route.firstBlocked, [9000, 0, 7]);
  assert.match(routeWarning(route) ?? '', /低于默认地表/);
  assert.deepEqual(auditRoutes({ ...spec, routes: [] }, grid, registry), { routes: [], plan: null });
});

test('茶亭北侧石条挡门时指出实际调用、行号及完整范围，拆分避开门宽后恢复', () => {
  const grid = new Grid(registry.table);
  const from = [3, 1, 3];
  const to = [16, 1, 3];
  const block = 'stone_bricks';
  const call = grid.defineCall('box', 111, { from, to, block, writeLayer: 'decoration' });
  for (let x = 3; x <= 16; x++) grid.set(x, 1, 3, parseState(registry.table, block), 0, call);
  const result = auditRoutes(spec, grid, registry);
  for (const route of result.routes) {
    assert.deepEqual(route.firstBlocked, [10, 1, 3]);
    const warning = routeWarning(route) ?? '';
    assert.match(warning, /脚部被 stone_bricks 阻挡/);
    assert.match(warning, /调用 #1 第 111 行 w\.box\(\[3, 1, 3\], \[16, 1, 3\]/);
    assert.match(warning, /拆分.*门外 x=9\.\.10.*勿改标高或加宽门洞/);
  }
  for (const x of [9, 10]) grid.set(x, 1, 3, parseState(registry.table, 'air'), 0, 0);
  for (const route of auditRoutes(spec, grid, registry).routes) assert.equal(routeWarning(route), null);
});

test('只依据保留下来的最后一次写入归因，截断和不匹配的参数不回显', () => {
  const grid = new Grid(registry.table);
  const first = grid.defineCall('box', 5, { from: [5, 1, 3], to: [10, 1, 3] });
  grid.set(8, 1, 3, parseState(registry.table, 'stone'), 0, first);
  const input = withPoints([[8, 1, 3]]);
  for (const args of [
    { block: 'x'.repeat(250), from: [1, 1, 3], to: [10, 1, 3] },
    { from: [5, 1, 3], to: [7, 1, 3] },
    { from: ['x', 1, 3], to: [9, 1, 3] },
  ]) {
    const last = grid.defineCall('box', 0, args);
    grid.set(8, 1, 3, parseState(registry.table, 'dark_oak_planks'), 0, last);
    const route = auditRoutes(input, grid, registry).routes[0]!;
    const warning = routeWarning(route) ?? '';
    assert.ok(warning.includes(`dark_oak_planks 阻挡，来自调用 #${String(last)} w.box`));
    assert.doesNotMatch(warning, /第 0 行|第 5 行|w\.box\(|拆分|门外|xxxx/);
  }
});

test('高障碍从下方侵入净空时定位栅栏本身，空中缺楼板时单独指出脚下坐标', () => {
  const grid = new Grid(registry.table);
  const call = grid.defineCall('set', 30, {});
  grid.set(5, 0, 4, parseState(registry.table, 'oak_fence'), 0, call);
  const fence = auditRoutes(withPoints([[5, 1, 4]]), grid, registry).routes[0]!;
  assert.match(routeWarning(fence) ?? '', /脚下高障碍 \[5, 0, 4\]被 oak_fence 阻挡.*第 30 行 w\.set/);
  const unsupported = auditRoutes(withPoints([[5, 5, 4]]), grid, registry).routes[0]!;
  assert.match(routeWarning(unsupported) ?? '', /脚下 \[5, 4, 4\] 缺少有效支承/);
  assert.doesNotMatch(routeWarning(unsupported) ?? '', /调用|挡路|拆分/);
});

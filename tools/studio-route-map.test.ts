import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import { loadRegistry } from '@pg/blocks/load';
import { parseState } from '@pg/core/block-state';
import { createGrid } from '@pg/core/grid';

import { studioRouteMap, studioRouteTour } from './studio-route-map.ts';

const registry = loadRegistry();
type Point = readonly [number, number, number];
function cells(points: readonly Point[]) {
  const grid = createGrid(registry.table);
  const call = grid.defineCall('set', 1, { name: '</script>private-source' });
  for (const [x, y, z] of points) grid.set(x, y, z, parseState(registry.table, 'stone'), 0, call);
  return grid;
}

test('导览按有向路点逐段实走，合并接点，保留单向落差与脚位高度', () => {
  const grid = cells([
    [-1, 5, 0],
    [0, 5, 0],
    [0, 2, 1],
    [0, 3, 2],
  ]);
  const points: Point[] = [
    [-1, 6, 0],
    [0, 6, 0],
    [0, 4, 2],
  ];
  const html = studioRouteMap(grid, registry, points);
  assert.ok(html);
  assert.ok(html.includes('"path":[[-1,6,0],[0,6,0],[0,3,1],[0,4,2]]'));
  assert.ok(html.includes('"stops":[0,1,3]'));
  assert.match(html, /3 步<\/b>全程/);
  assert.match(html, /1 格<\/b>累计上升/);
  assert.match(html, /3 格<\/b>累计下降/);
  assert.match(html, /终点 · 第 3 步/);
  assert.match(html, /未在游戏内实测/);
  assert.deepEqual(studioRouteTour(grid, registry, points), { html, returnPassed: false });
  assert.match(html, /返程未通过，请勿原路退回/);
  assert.match(html, /路点 3（0, 4, 2）.*→.*路点 2（0, 6, 0）/);
  assert.doesNotMatch(html, /id="routes"|id="stops1"/);
  assert.equal(studioRouteMap(grid, registry, [...points].reverse()), undefined);
});

test('返程保留路点编号，独立绕行爬高，含完整路径、分段步数和沿途投影', () => {
  const grid = cells([
    [0, 2, 0],
    [1, 0, 0],
    [2, 0, 0],
    [1, 0, 1],
    [0, 1, 1],
  ]);
  const points = [
    [0, 3, 0],
    [1, 1, 0],
    [2, 1, 0],
  ] as const;
  const tour = studioRouteTour(grid, registry, points);
  assert.ok(tour?.returnPassed);
  const { html } = tour;
  assert.equal(studioRouteMap(grid, registry, points), html);
  assert.match(html, /去程与返程均通过/);
  assert.match(html, /去程 · 2 步.*返程 · 4 步/);
  assert.match(html, /id="stops1" hidden>.*<i>3<\/i>.*起点 · 第 0 步.*<i>1<\/i>.*终点 · 第 4 步/);
  const encoded = /const data=(.+);\n/.exec(html)?.[1];
  assert.ok(encoded);
  const data = JSON.parse(encoded) as {
    routes: { path: Point[]; stops: number[]; up: number; down: number }[];
    south: number;
  };
  assert.deepEqual(data.routes[0]?.path, points);
  assert.deepEqual(data.routes[1]?.path, [
    [2, 1, 0],
    [1, 1, 0],
    [1, 1, 1],
    [0, 2, 1],
    [0, 3, 0],
  ]);
  assert.deepEqual(data.routes[1].stops, [0, 1, 4]);
  assert.equal(data.routes[1].up, 2);
  assert.equal(data.routes[1].down, 0);
  assert.equal(data.south, 1);
});

test('返程第二段失败时，标出正程路点号，不发布局部返程', () => {
  const grid = cells([
    [0, 2, 0],
    [1, 0, 0],
    [2, 0, 0],
  ]);
  const tour = studioRouteTour(grid, registry, [
    [0, 3, 0],
    [1, 1, 0],
    [2, 1, 0],
  ]);
  assert.equal(tour?.returnPassed, false);
  assert.ok(tour);
  assert.match(tour.html, /路点 2（1, 1, 0）.*→.*路点 1（0, 3, 0）/);
  assert.doesNotMatch(tour.html, /id="routes"|id="stops1"/);
});

test('去程不能穿过、踩上或头部碰到小型摆件，若旁边有支承则走绕行路径', () => {
  const points = [
    [0, 1, 0],
    [2, 1, 0],
  ] as const;
  const floor = [
    [0, 0, 0],
    [1, 0, 0],
    [2, 0, 0],
  ] as const;
  for (const name of ['flower_pot', 'candle', 'lantern']) {
    const state = parseState(registry.table, name);
    for (const y of [1, 2]) {
      const grid = cells(floor);
      grid.set(1, y, 0, state, 0, grid.defineCall('set', 2, {}));
      assert.equal(studioRouteTour(grid, registry, points), undefined, name);
      assert.equal(studioRouteMap(grid, registry, points), undefined, name);
    }
    const grid = cells([...floor, [0, 0, 1], [1, 0, 1], [2, 0, 1]]);
    grid.set(1, 1, 0, state, 0, grid.defineCall('set', 2, {}));
    const tour = studioRouteTour(grid, registry, points);
    assert.ok(tour?.returnPassed, name);
    assert.match(tour.html, /去程 · 4 步.*返程 · 4 步/);
  }
});

test('断口不能借隐含地表穿过，失败段、非法坐标与全程原地均不出图', () => {
  const grid = cells([
    [0, 0, 0],
    [1, 0, 0],
    [3, 0, 0],
  ]);
  const a = [0, 1, 0] as const,
    b = [1, 1, 0] as const;
  for (const route of [
    [],
    [a],
    [a, a],
    [a, b, [3, 1, 0]],
    [a, [1, 2, 0]],
    [a, [1, 1.1, 0]],
    [a, [Infinity, 1, 0]],
    [a, [2 ** 25, 1, 0]],
    Array<Point>(9).fill(a),
  ] as const) {
    assert.equal(studioRouteMap(grid, registry, route), undefined);
  }
});

test('导览只带数字投影，CSP 哈希分别匹配脚本和样式，不含外部请求或原文', () => {
  const grid = cells([
    [0, 0, 0],
    [1, 0, 0],
    [4, 0, 0],
    [1, 7, 1],
  ]);
  const points: Point[] = [
    [0, 1, 0],
    [1, 1, 0],
  ];
  const html = studioRouteMap(grid, registry, points);
  assert.ok(html);
  assert.equal(studioRouteMap(grid, registry, points), html);
  assert.doesNotMatch(html, /private-source|unsafe-inline|unsafe-eval|\b(?:src|href)=|https?:|innerHTML|\bfetch\(/);
  assert.match(html, /default-src 'none'/);
  for (const tag of ['style', 'script']) {
    const code = new RegExp('<' + tag + '>([\\s\\S]+?)</' + tag + '>').exec(html)?.[1];
    assert.ok(code);
    const hash = createHash('sha256').update(code).digest('base64');
    assert.ok(html.includes(tag + "-src 'sha256-" + hash + "'"));
  }
});

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { pathsOf } from './manifest.ts';

const html = (routes: unknown): string => '<script>const data=' + JSON.stringify({ routes }) + ';\n</script>';

test('原版验证工具只提取动线坐标，保留正返程差异和允许的单向下落', () => {
  const route = {
    path: [
      [1, 6, 3],
      [1, 3, 2],
      [2, 4, 2],
    ],
  };
  const reverse = {
    path: [
      [2, 4, 2],
      [2, 5, 3],
      [1, 6, 3],
    ],
  };
  assert.deepEqual(pathsOf(html([route, reverse])), [route.path, reverse.path]);
  assert.deepEqual(pathsOf(html([route])), [route.path]);
});

test('原版验证工具拒绝注入文本、跨格、越级和浮点坐标', () => {
  for (const data of [
    null,
    [],
    [null],
    [
      {
        path: [
          [0, 1, 2],
          ['1', 1, 2],
        ],
      },
    ],
    [
      {
        path: [
          [0, 1, 1],
          [0, 3, 0],
        ],
      },
    ],
    [
      {
        path: [
          [0, 1, 2],
          [2, 1, 2],
        ],
      },
    ],
    [
      {
        path: [
          [0, 1.1, 1],
          [1, 1, 1],
        ],
      },
    ],
  ]) {
    assert.throws(() => pathsOf(html(data)));
  }
  assert.throws(() => pathsOf('const data=alert();\n'));
});

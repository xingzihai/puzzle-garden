import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DARK_FLOOR, LIGHTING_MODES, lightExposure } from './exposure.ts';

test('参考曝光按昼暮夜衰减，关灯前后天光保持一致', () => {
  for (const sky of [0, 7, 15]) {
    const night = lightExposure('night', sky, 0);
    assert.equal(night, lightExposure('blackout', sky, 15));
    assert.ok(night <= lightExposure('dusk', sky, 0));
    assert.ok(lightExposure('dusk', sky, 0) <= lightExposure('day', sky, 0));
    assert.equal(lightExposure('night', sky, 15), night + 1);
  }
  for (const mode of LIGHTING_MODES) {
    assert.equal(lightExposure(mode, -1, Number.NaN), DARK_FLOOR);
    assert.equal(lightExposure(mode, 64, 31), lightExposure(mode, 15, 15));
  }
});

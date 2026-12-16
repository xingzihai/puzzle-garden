import assert from 'node:assert/strict';
import { it } from 'node:test';
import { decodeFramePng, decodePng } from './png.ts';

it('同一图像的工具入口与渲染帧入口逐像素相同，后者拒绝损坏校验', () => {
  const raw = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAkAAAAJCAYAAADgkQYQAAAAIklEQVR4nGP4TwRgoI0iHh6e/5KSkv+jo6PpoYgoN1GkCABNASxnkd1y9gAAAABJRU5ErkJggg==',
    'base64',
  );
  const frame = decodeFramePng(raw);
  assert.equal(frame.width, 9);
  assert.equal(frame.rgba[4 * (4 * 9 + 3)], 12);
  assert.deepEqual(frame, decodePng(raw));
  assert.throws(() => decodeFramePng(raw.subarray(0, -12)), /IEND/u);
  raw[raw.length - 1] = 0;
  assert.throws(() => decodeFramePng(raw), /校验/u);
});
it('拒绝过大尺寸及超出声明的解压数据', () => {
  assert.throws(
    () =>
      decodeFramePng(
        Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAEAAAAAgACAYAAACmkva+AAAAG0lEQVR4nGP4TwRgoI0iRkZGOKaDIqLcRJEiAHoNKAKbUO2KAAAAAElFTkSuQmCC',
          'base64',
        ),
      ),
    /尺寸超限/u,
  );
  assert.throws(
    () =>
      decodePng(
        Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAG0lEQVR4nGP4TwRgoI0iRkZGOKaDIqLcRJEiAHoNKAKbUO2KAAAAAElFTkSuQmCC',
          'base64',
        ),
      ),
    { code: 'ERR_BUFFER_TOO_LARGE' },
  );
});

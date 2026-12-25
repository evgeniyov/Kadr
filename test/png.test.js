'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { ffmpegPath } = require('../src/main/ffmpeg');
const { encodePng } = require('../src/main/png');

const WIDTH = 1201; // odd, and above the size that gets a worker
const HEIGHT = 903;

function image(paint, { width = WIDTH, height = HEIGHT } = {}) {
  const bgra = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) bgra.set(paint(i % width, Math.floor(i / width)), i * 4);
  return { bgra, getSize: () => ({ width, height }), toBitmap: () => bgra, toPNG: () => Buffer.from('toPNG') };
}

const gradient = (x, y) => [x & 255, (y * 3) & 255, (x + y) & 255, 255];
const text = (x, y) => ((x * 7 + (y >> 3) * 13) % 11 < 3 ? [40, 30, 20, 255] : [255, 255, 255, 255]);

for (const [name, paint] of [['gradient', gradient], ['text', text]]) {
  test(`a large opaque image keeps every pixel: ${name}`, async () => {
    const img = image(paint);
    const png = await encodePng(img);
    const decoded = spawnSync(ffmpegPath(), ['-hide_banner', '-loglevel', 'error', '-xerror', '-err_detect', 'crccheck+explode', '-f', 'png_pipe', '-i', 'pipe:0', '-f', 'rawvideo', '-pix_fmt', 'bgra', 'pipe:1'],
      { input: png, maxBuffer: 2 ** 26, timeout: 20000 });
    assert.equal(decoded.status, 0, decoded.stderr.toString());
    assert(decoded.stdout.equals(img.bgra));
  });
}

test('images with transparency and small images use toPNG', async () => {
  const oneClearPixel = image((x, y) => (x === WIDTH - 1 && y === HEIGHT - 1 ? [0, 0, 0, 0] : [9, 9, 9, 255]));
  assert.equal(String(await encodePng(oneClearPixel)), 'toPNG');
  assert.equal(String(await encodePng(image(gradient, { width: 100, height: 80 }))), 'toPNG');
});

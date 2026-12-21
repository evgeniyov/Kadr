'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { recordingResolution, recordingSize } = require('../src/renderer/recorder/shared/encoding.mjs');

test('recording accepts only the original size and the fixed resolution presets', () => {
  for (const p of [360, 480, 720, 1080, 1440, 2160]) {
    assert.equal(recordingResolution(p), p);
    assert.equal(recordingResolution(String(p)), p);
  }
  for (const p of [undefined, null, 'original', 'half', 'custom', '1080p', -1, 960, [720]]) {
    assert.equal(recordingResolution(p), 'original');
  }
});

test('recording scales the short side of the actual picture, retaining orientation and even dimensions', () => {
  assert.deepEqual(recordingSize(2880, 1800, 1080, 30), { width: 1728, height: 1080 });
  assert.deepEqual(recordingSize(1800, 2880, 1080, 30), { width: 1080, height: 1728 });
  assert.deepEqual(recordingSize(3024, 1964, 1080, 30), { width: 1662, height: 1080 });
  assert.deepEqual(recordingSize(1920, 1080, 720, 60), { width: 1280, height: 720 });
});

test('recording keeps small sources and original dimensions within the encoder limits', () => {
  assert.deepEqual(recordingSize(2880, 1800, 'original', 30), { width: 2880, height: 1800 });
  assert.deepEqual(recordingSize(638, 354, 1080, 30), { width: 638, height: 354 });
  assert.deepEqual(recordingSize(8192, 2048, 1440, 30), { width: 4096, height: 1024 });
});

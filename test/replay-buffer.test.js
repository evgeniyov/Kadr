'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ReplayBuffer } = require('../src/renderer/recorder/shared/replay-buffer.mjs');

function push(buffer, timestamp, key, size = 1) {
  buffer.push({ timestamp, key, data: new Uint8Array(size) });
}

test('replay chooses the preceding key frame and leaves the ring available for the next save', () => {
  const ring = new ReplayBuffer();
  for (let time = 0; time <= 34_500; time += 500) push(ring, time, time % 1000 === 0);
  const first = ring.snapshot(34_550);
  assert.equal(first.samples[0].timestamp, 4000);
  assert.equal(first.samples[0].key, true);
  assert.equal(first.end, 34_550);
  for (let time = 35_000; time <= 36_000; time += 500) push(ring, time, time % 1000 === 0);
  const second = ring.snapshot(36_070);
  assert.equal(second.samples[0].timestamp, 6000);
  assert.equal(second.samples[0].key, true);
  assert.equal(first.samples.at(-1).timestamp, 34_500);
  assert.equal(second.samples.at(-1).timestamp, 36_000);
});

test('burst size limits evict complete GOPs and wait for a new key after oversized frames', () => {
  const ring = new ReplayBuffer({ maxBytes: 10 });
  push(ring, 0, true, 6);
  push(ring, 500, false, 2);
  push(ring, 1000, true, 4);
  assert.equal(ring.bytes, 4);
  assert.equal(ring.snapshot(1100).samples[0].timestamp, 1000);
  push(ring, 1500, false, 7);
  push(ring, 1700, false, 1);
  assert.equal(ring.bytes, 0);
  assert.equal(ring.snapshot(1800), null);
  push(ring, 2000, true, 10);
  assert.equal(ring.snapshot(2020).samples[0].timestamp, 2000);
});

test('an hour of changing bitrates never holds more than 31 seconds or the size limit', () => {
  const ring = new ReplayBuffer({ maxBytes: 4000 });
  let longest = 0;
  for (let i = 0; i < 3600 * 30; i++) {
    const timestamp = Math.round(i * 1000 / 30);
    push(ring, timestamp, i % 30 === 0, i % 9000 < 4500 ? 1 : 7);
    longest = Math.max(longest, timestamp - ring.groups[0].timestamp);
    assert(ring.bytes <= 4000);
  }
  assert(longest <= 31_000, String(longest));
  assert.equal(ring.bytes, ring.groups.flatMap((g) => g.samples).reduce((sum, s) => sum + s.data.byteLength, 0));
});

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { RpcClient } = require('../src/main/native/rpc');
const { RING_MS, fitRect, clickPoint, clickRings, blendPatch } = require('../src/renderer/recorder/shared/clicks.mjs');

const display = { x: 0, y: 0, width: 1440, height: 900 };
const second = { x: -1920, y: -200, width: 1920, height: 1080 };
const all = (width, height) => ({ x: 0, y: 0, width, height });

for (const [name, click, area, frame, source, output, expected] of [
  ['a Retina screen', [400, 300], display, all(2880, 1800), all(2880, 1800), [2880, 1800], [800, 600]],
  ['a screen captured at a lower resolution', [720, 450], display, all(768, 480), all(768, 480), [768, 480], [384, 240]],
  ['a display left of and above the main one', [-960, 340], second, all(1920, 1080), all(1920, 1080), [1920, 1080], [960, 540]],
  ['a click on another display', [100, 100], second, all(1920, 1080), all(1920, 1080), [1920, 1080], null],
  ['the first point of the next display', [1440, 100], display, all(1440, 900), all(1440, 900), [1440, 900], null],
  ['a region', [300, 200], display, all(2880, 1800), { x: 400, y: 200, width: 1280, height: 800 }, [1280, 800], [200, 200]],
  ['a region at a lower resolution', [300, 200], display, all(2880, 1800), { x: 400, y: 200, width: 1280, height: 800 }, [640, 400], [100, 100]],
  ['a click beside the region', [199, 200], display, all(2880, 1800), { x: 400, y: 200, width: 1280, height: 800 }, [1280, 800], null],
  ['a window that moved', [600, 500], { x: 500, y: 400, width: 800, height: 600 }, all(1600, 1200), all(1600, 1200), [1600, 1200], [200, 200]],
  ['a window that became wider and is letterboxed', [400, 100], { x: 0, y: 0, width: 800, height: 200 }, all(1600, 400), all(1600, 400), [800, 600], [400, 300]],
  ['a window without known bounds', [10, 10], undefined, all(800, 600), all(800, 600), [800, 600], null],
]) {
  test(`click position: ${name}`, () => {
    const dest = fitRect(source.width, source.height, ...output);
    const point = clickPoint({ x: click[0], y: click[1] }, { area, frame, source, dest });
    assert.deepEqual(point && [point.x, point.y], expected);
  });
}

test('a one-pixel rounding gap is filled, a changed aspect ratio is letterboxed', () => {
  assert.deepEqual(fitRect(1372, 721, 1370, 720), { x: 0, y: 0, width: 1370, height: 720 });
  assert.deepEqual(fitRect(1600, 400, 800, 600), { x: 0, y: 200, width: 800, height: 200 });
});

function ringHarness(t, fps = 30) {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let clock = 0;
  let open = 0;
  const shown = [];
  const show = (frame, timestamp) => {
    assert.equal(frame.closed, false);
    shown.push(rings.at(timestamp));
  };
  const rings = clickRings({ fps, redraw: show, now: () => clock });
  return {
    rings,
    shown,
    openFrames: () => open,
    source() {
      open++;
      // Capture timestamps have their own origin.
      const frame = { timestamp: 5e6 + clock * 1000, closed: false, close() { this.closed = true; open--; } };
      rings.hold(frame);
      show(frame, frame.timestamp);
    },
    advance(ms, eachMs = () => {}) {
      for (let i = 0; i < ms; i++) { clock++; t.mock.timers.tick(1); eachMs(clock); }
    },
  };
}

const increasing = (list) => list.every((f, i) => !i || f.timestamp > list[i - 1].timestamp);

test('on a static screen the last frame is shown again until the ring has faded', (t) => {
  const h = ringHarness(t);
  h.source();
  h.advance(1000);
  assert.equal(h.shown.length, 1, 'nothing is redrawn without a ring');
  h.rings.add({ x: 10, y: 20 });
  h.advance(2000);
  const redrawn = h.shown.slice(1, 1 - 30);
  assert(redrawn.length >= 18 && redrawn.length <= 21, `${redrawn.length} frames in ${RING_MS} ms at 30 fps`);
  assert(increasing(h.shown));
  assert.equal(redrawn[0].timestamp, 6e6, 'the ring starts at the time of the click');
  const progress = redrawn.slice(0, -1).map((f) => f.rings[0].progress);
  assert(progress[0] === 0 && progress.at(-1) > 0.9 && progress.every((p, i) => !i || p > progress[i - 1]));
  assert(h.shown.slice(-30).every((f) => !f.rings.length), 'enough clean frames for the encoder to remove the ring');
  const total = h.shown.length;
  h.advance(2000);
  assert.equal(h.shown.length, total, 'and then nothing is redrawn');
  assert.equal(h.openFrames(), 1);
  h.rings.stop();
  assert.equal(h.openFrames(), 0);
});

test('a moving source carries the rings itself and never leaves two frames open', (t) => {
  const h = ringHarness(t);
  h.source();
  let frames = 1;
  const play = (now) => { if (now % 33 === 0) { h.source(); frames++; assert.equal(h.openFrames(), 1); } };
  h.advance(100, play);
  h.rings.add({ x: 1, y: 1 });
  h.advance(200, play);
  h.rings.add({ x: 2, y: 2 });
  h.advance(1000, play);
  assert.equal(h.shown.length, frames, 'no frame is added');
  assert.equal(Math.max(...h.shown.map((f) => f.rings.length)), 2);
  assert.deepEqual(h.shown.at(-1).rings, []);
  assert(increasing(h.shown));
});

test('a source frame older than the last redrawn one still moves the video forward', (t) => {
  const h = ringHarness(t);
  h.source();
  h.advance(500);
  h.rings.add({ x: 1, y: 1 });
  const { timestamp } = h.rings.at(5e6 + 499000);
  assert(timestamp > h.shown.at(-1).timestamp);
});

for (const format of ['NV12', 'I420']) {
  test(`rings keep the ${format} pixels and colour range of the capture`, () => {
    const width = 8;
    const height = 8;
    const data = new Uint8Array(width * height * 1.5).fill(128, 64);
    const layout = format === 'NV12' ? [{ offset: 0, stride: 8 }, { offset: 64, stride: 8 }] : [{ offset: 0, stride: 8 }, { offset: 64, stride: 4 }, { offset: 80, stride: 4 }];
    const red = { width: 4, data: new Uint8ClampedArray(64).map((_, i) => (i % 4 === 0 || i % 4 === 3 ? 255 : 0)) };
    // Two of its columns are left of the picture, two of its rows are below it.
    blendPatch({ data, layout, width, height, colorSpace: { matrix: 'smpte170m', fullRange: false } }, red, -2, 6);
    const lit = [...data.subarray(0, 64)].flatMap((v, i) => (v ? [[i, v]] : []));
    assert.deepEqual(lit, [[48, 81], [49, 81], [56, 81], [57, 81]]);
    const [u, v] = format === 'NV12' ? [64 + 24, 64 + 25] : [64 + 12, 80 + 12];
    assert.deepEqual([data[u], data[v]], [90, 240]);
    assert.equal(data.subarray(64).filter((c) => c !== 128).length, 2);
  });
}

// The native module with a scripted helper process behind the real RPC client.
function nativeHarness() {
  const sent = [];
  let proc = null;
  const spawn = () => {
    let message = () => {};
    let exit = () => {};
    const p = {
      send({ id, cmd, args }) {
        if (cmd !== 'hello') sent.push([cmd, { ...args }]);
        queueMicrotask(() => message({ id, ok: true, result: cmd === 'hello' ? { capabilities: { mouseClicks: true } } : {} }));
      },
      onMessage: (cb) => (message = cb),
      onExit: (cb) => (exit = cb),
      kill: () => exit(null, 'SIGKILL'),
      close: () => exit(0, null),
      click: (event) => message({ event: 'click', ...event }),
    };
    proc = p;
    return p;
  };
  const hooks = {};
  const backend = {
    staticCapabilities: () => ({ mouseClicks: true }),
    toClick: ({ x, y }) => ({ x, y }),
    createClient(o) {
      Object.assign(hooks, o);
      return new RpcClient({ name: 'fake', spawn, ...o });
    },
  };
  const file = path.resolve(__dirname, '../src/main/native/index.js');
  const module = { exports: {} };
  const localRequire = createRequire(file);
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
    require: (id) => (id === './mac' ? backend : localRequire(id)),
    module, console, setTimeout, process: { platform: 'darwin', env: {} },
  }, { filename: file });
  return { native: module.exports, sent, hooks, helper: () => proc };
}

test('the helper is neither recycled nor idled while it reports clicks', async () => {
  const h = nativeHarness();
  const clicks = [];
  await h.native.mouseClicks.start({ windowId: 7 }, (c) => clicks.push(c));
  assert.deepEqual(h.sent, [['clicksStart', { windowId: 7 }]]);
  h.helper().click({ x: 1, y: 2 });
  assert.deepEqual([clicks[0].x, clicks[0].y], [1, 2]);
  assert.equal(h.hooks.canRecycle(), false);
  assert.equal(h.hooks.canIdle(), false);
  await h.native.mouseClicks.stop();
  assert.equal(h.sent.at(-1)[0], 'clicksStop');
  h.helper().click({ x: 3, y: 4 });
  assert.equal(clicks.length, 1);
  assert.equal(h.hooks.canRecycle(), true);
  h.native.shutdown();
});

test('a helper crash ends the clicks and nothing else', async () => {
  const h = nativeHarness();
  await h.native.mouseClicks.start({}, () => {});
  h.helper().kill();
  assert.equal(h.hooks.canRecycle(), true);
  const sent = h.sent.length;
  await h.native.mouseClicks.stop();
  assert.equal(h.sent.length, sent, 'a restarted helper is not asked to stop');
  h.native.shutdown();
});

test('stored click positions use the final picture and exclude time spent paused', () => {
  const { clickClock, recordedClick } = require('../src/renderer/recorder/shared/clicks.mjs');
  let ms = 100;
  const clock = clickClock(() => ms);
  clock.resume();
  ms = 600;
  assert.equal(clock.time(), 0.5);
  clock.pause();
  ms = 5600;
  assert.equal(clock.time(), 0.5);
  clock.resume();
  ms = 5900;
  const output = { width: 800, height: 600 };
  assert.deepEqual(recordedClick(clock.time(), { x: 400, y: 300 }, output), { time: 0.8, x: 0.5, y: 0.5 });
});

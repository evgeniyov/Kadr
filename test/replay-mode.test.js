'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { EventEmitter } = require('node:events');

// Loads the mode with fake timers, displays and workers.
function harness({ replay = false } = {}) {
  const h = { now: 0, displays: [1, 2], cursor: 2, busy: false, asleep: false, starts: [], ends: [], notices: [], saved: [], states: [], timers: [], workers: [] };
  const settings = Object.assign(new EventEmitter(), {
    data: { replay },
    get: () => settings.data.replay,
    set: ({ recording }) => { Object.assign(settings.data, recording); settings.emit('change', settings.data, { recording }); },
  });
  const app = Object.assign(new EventEmitter(), { quit: () => { h.quit = true; } });
  const screen = Object.assign(new EventEmitter(), {
    getAllDisplays: () => h.displays.map((id) => ({ id, size: { width: 1280, height: 720 }, scaleFactor: 2 })),
  });
  const power = new EventEmitter();
  let serial = 0;
  const mocks = {
    electron: { app, powerMonitor: power, screen, systemPreferences: { getMediaAccessStatus: () => 'granted' } },
    '../context': { settings, t: (key) => key, newId: () => `id${++serial}`, notify: (_title, body) => h.notices.push(body) },
    '../native/util': { macosMajor: () => 15 },
    './window-capture': {
      available: () => true,
      displayAsleep: () => h.asleep,
      start: (_wc, options, onEnd) => { h.starts.push(options.displayId); h.ends.push(onEnd); return () => {}; },
    },
    './windows': {
      cursorDisplay: () => ({ id: h.cursor }),
      createWorker: (params) => {
        const sender = Object.assign(new EventEmitter(), { send: (_channel, message) => { h.request = message.requestId; } });
        const win = Object.assign(new EventEmitter(), { webContents: sender, params });
        h.workers.push(win);
        return win;
      },
      closeWindow: (win) => { win.gone = true; },
    },
  };
  const file = path.resolve(__dirname, '../src/main/recording/replay.js');
  const module = { exports: {} };
  const localRequire = createRequire(file);
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
    require: (id) => (Object.hasOwn(mocks, id) ? mocks[id] : localRequire(id)),
    module, process: { platform: 'darwin' }, console: { warn() {} }, Uint8Array, Date: { now: () => h.now },
    setTimeout: (fn, ms) => { const timer = { fn, at: h.now + ms }; h.timers.push(timer); return timer; },
    clearTimeout: (timer) => { h.timers = h.timers.filter((other) => other !== timer); },
  }, { filename: file });
  const mode = module.exports.createReplay({
    busy: () => h.busy,
    changed: () => h.states.push(mode.state()),
    saveVideo: async (data) => { h.saved.push(data); return data; },
  });
  mode.register();
  const event = (type, data) => {
    const win = h.workers.at(-1);
    mode.onWorkerEvent(win.webContents, { type, sessionId: win.params.sessionId, ...data });
  };
  return Object.assign(h, {
    mode, settings, app, screen, power, event,
    ready() { event('replay-source'); event('replay-ready'); },
    tick(ms) {
      const end = h.now + ms;
      for (;;) {
        const next = h.timers.filter((timer) => timer.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        h.timers = h.timers.filter((timer) => timer !== next);
        h.now = next.at;
        next.fn();
      }
      h.now = end;
    },
  });
}

test('the buffer is off after a restart and takes the display under the pointer when it is turned on', () => {
  const h = harness({ replay: true });
  assert.equal(h.settings.get(), false);
  assert.equal(h.workers.length, 0);
  h.mode.toggle();
  h.cursor = 1;
  h.ready();
  assert.equal(h.mode.state(), 'buffering');
  assert.deepEqual(h.starts, [2]);
  h.mode.toggle();
  assert.equal(h.mode.state(), 'off');
  assert(h.workers[0].gone);
});

test('a recording and a locked screen pause the buffer, and it returns to the same display', () => {
  const h = harness();
  h.mode.toggle();
  h.ready();
  h.cursor = 1;
  h.busy = true;
  h.mode.sync();
  assert.equal(h.mode.state(), 'paused');
  assert(h.workers[0].gone, 'nothing is captured while paused');
  h.power.emit('lock-screen');
  h.busy = false;
  h.mode.sync();
  assert.equal(h.mode.state(), 'paused', 'still locked');
  h.power.emit('unlock-screen');
  h.ready();
  assert.deepEqual(h.starts, [2, 2]);
  assert.deepEqual(h.notices, []);
});

test('the buffer waits for as long as the display sleeps', () => {
  const h = harness();
  h.mode.toggle();
  h.ready();
  h.asleep = true;
  h.ends[0]('display went to sleep');
  h.tick(3600_000);
  assert.equal(h.workers.length, 1);
  assert.equal(h.mode.state(), 'paused');
  h.asleep = false;
  h.tick(2000);
  h.ready();
  assert.equal(h.mode.state(), 'buffering');
  assert.deepEqual(h.notices, []);
});

test('a capture that fails once restarts, and one that keeps failing turns the mode off with a notice', () => {
  const h = harness();
  h.mode.toggle();
  for (let round = 0; round < 10; round++) { // rare failures never add up
    h.ready();
    h.tick(60_000);
    h.ends.at(-1)('stream stopped');
    assert.equal(h.mode.state(), 'paused');
    h.tick(2000);
  }
  assert.deepEqual(h.notices, []);
  const before = h.workers.length - 1; // the running one is the first retry
  for (let round = 0; round < 20 && h.mode.state() !== 'off'; round++) {
    h.ready();
    h.ends.at(-1)('stream stopped');
    h.tick(2000);
  }
  assert.equal(h.workers.length - before, 5);
  assert.equal(h.settings.get(), false);
  assert.deepEqual(h.notices, ['recorder.replay.interrupted']);
  assert.equal(h.timers.length, 0);
});

test('a display that comes back continues, and one that stays away turns the mode off with a notice', () => {
  const h = harness();
  h.mode.toggle();
  h.ready();
  h.displays = [1];
  h.screen.emit('display-removed', {}, { id: 2 });
  assert.equal(h.mode.state(), 'paused');
  h.displays = [1, 2];
  h.tick(2000);
  h.ready();
  assert.equal(h.mode.state(), 'buffering');
  h.tick(20_000);
  h.displays = [1];
  h.screen.emit('display-removed', {}, { id: 2 });
  h.tick(20_000);
  assert.equal(h.mode.state(), 'off');
  assert.deepEqual(h.notices, ['recorder.replay.displayGone']);
  assert.deepEqual(h.starts, [2, 2], 'never another display');
});

test('a new resolution restarts the capture, and a Mac without a hardware encoder turns the mode off at once', () => {
  const h = harness();
  h.mode.toggle();
  h.ready();
  h.screen.emit('display-metrics-changed', {}, { id: 2 }, ['workArea']);
  assert.equal(h.workers.length, 1);
  h.screen.emit('display-metrics-changed', {}, { id: 2 }, ['bounds']);
  assert.equal(h.workers.length, 2);
  h.event('replay-error', { message: 'none', unsupported: true });
  assert.equal(h.mode.state(), 'off');
  assert.deepEqual(h.notices, ['recorder.replay.unsupported']);
});

test('two quick saves both arrive, the buffer goes on, and quitting waits for them', async () => {
  const h = harness();
  assert.equal(await h.mode.save(), null);
  assert.deepEqual(h.notices, ['recorder.replay.enableFirst']);
  h.mode.toggle();
  h.ready();
  const saves = [h.mode.save(), h.mode.save()];
  let prevented = false;
  h.app.emit('before-quit', { preventDefault: () => { prevented = true; } });
  assert(prevented);
  for (const value of [1, 2]) {
    await new Promise(setImmediate);
    h.event('replay-file', { requestId: h.request, data: new Uint8Array([value]) });
  }
  assert.deepEqual((await Promise.all(saves)).map((data) => data[0]), [1, 2]);
  await new Promise(setImmediate);
  assert(h.quit);
  assert.equal(h.workers.length, 1);
  assert.equal(h.mode.state(), 'buffering');
});

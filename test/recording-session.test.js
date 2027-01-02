'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { EventEmitter } = require('node:events');

function load(relative, mocks) {
  const file = path.resolve(__dirname, '..', relative), module = { exports: {} };
  const localRequire = createRequire(file);
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
    require: (id) => Object.hasOwn(mocks, id) ? mocks[id] : localRequire(id),
    module, process, console, Buffer, AbortController, clearTimeout, setInterval, clearInterval,
    setTimeout: (fn, ms) => ms === 4000 ? 0 : setTimeout(fn, ms),
  }, { filename: file });
  return module.exports;
}

const display = (id) => ({ id, bounds: { x: 0, y: 0, width: 160, height: 90 }, scaleFactor: 1 });
const source = (id) => ({ id: `screen:${id}:0`, display_id: String(id) });

test('recorder never substitutes the remaining screen for a disconnected display', async () => {
  let displays = [display(1), display(2)], sources = [source(1)];
  const api = load('src/main/recording/sources.js', {
    electron: { screen: { getAllDisplays: () => displays }, desktopCapturer: { getSources: async () => sources } },
    '../context': {},
  });
  assert.equal(await api.screenSourceId(2), null, 'known IDs must not fall back to the sole source');
  displays = [display(1)];
  assert.equal(await api.screenSourceId(2), null, 'a removed display must not fall back either');
  assert.equal(await api.screenSourceId(1), 'screen:1:0');
  displays = [display(1), display(2)]; sources = [{ id: 'anonymous-screen', display_id: '' }];
  assert.equal(await api.screenSourceId(1), null, 'incomplete anonymous lists cannot be matched by index');
  sources = [{ id: 'first', display_id: '' }, { id: 'second', display_id: '' }];
  assert.equal(await api.screenSourceId(2), 'second', 'retain fallback for complete legacy lists');
});

function deferred() {
  let resolve, reject;
  const promise = new Promise((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}

function sessionHarness(stage, { isMac = true, screenOf = display(1), windows = [], highlightClicks = false, windowCapture = false } = {}) {
  const captures = [];
  const clicks = { starts: [], stops: 0, listener: null };
  const workerParams = [];
  const entered = deferred(), release = deferred(), handlers = {}, sinks = [], notices = [], commands = [];
  const pointer = { overControls: false };
  const audio = { starts: 0, stops: 0, active: false };
  let serial = 0;
  const makeWindow = () => {
    const win = new EventEmitter(), wc = new EventEmitter();
    let destroyed = false;
    Object.assign(wc, { id: ++serial, send: (channel, message) => {
      if (message?.cmd === 'click') clicks.drawn = [...(clicks.drawn || []), message.click];
      commands.push(message?.cmd);
      if (stage === 'send-reject' && message?.cmd === 'start') throw new Error('synthetic disposed frame');
      if (message?.cmd === 'start') queueMicrotask(() => handlers['recorder:worker-event']({ sender: wc }, {
        type: 'started', sessionId: api._dev.session().id,
      }));
    } });
    Object.assign(win, { webContents: wc, isDestroyed: () => destroyed,
      close: () => { destroyed = true; win.emit('closed'); } });
    return win;
  };
  const ctx = {
    displayById: () => screenOf,
    isMac, isWin: !isMac, paths: { recordings: '/synthetic' }, newId: () => `session${++serial}`,
    t: (key) => key, notify: (...args) => notices.push(args), handle: (key, fn) => { handlers[key] = fn; },
    settings: { get: (key) => key === 'recording' ? { countdown: 0, systemAudio: stage.startsWith('audio'), mic: stage === 'permission', highlightClicks, indicator: 'none' } : null, set() {} },
    modules: { native: {
      listWindows: async () => windows,
      capabilities: () => ({ systemAudio: true, mouseClicks: stage !== 'clicks-unsupported' }),
      mouseClicks: {
        start: async (target, listener) => {
          clicks.starts.push(target.windowId);
          if (stage === 'clicks-reject') throw new Error('synthetic helper failure');
          if (stage === 'clicks-pending') { entered.resolve(); await release.promise; }
          clicks.listener = listener;
        },
        stop: async () => { clicks.stops++; clicks.listener = null; },
      },
      systemAudio: {
        start: async () => {
          audio.starts++;
          if (stage === 'audio-reject') throw new Error('synthetic audio start failure');
          if (stage === 'audio') { entered.resolve(); await release.promise; }
          audio.active = true;
        },
        stop: async () => { audio.stops++; audio.active = false; return {}; },
        pause: async () => {}, resume: async () => {},
      },
    } },
  };
  class Sink {
    constructor(file) { this.file = file; this.opened = false; sinks.push(this); }
    async open() {
      if ((stage === 'raw' && sinks.length === 1) || (stage === 'stem' && sinks.length === 2)) {
        entered.resolve(); await release.promise;
      }
      this.opened = true;
    }
    async close() { this.opened = false; }
  }
  const api = load('src/main/recording.js', {
    fs: { promises: { unlink: async () => {} } },
    electron: { app: new EventEmitter(), screen: { getPrimaryDisplay: () => screenOf, getAllDisplays: () => [screenOf], getDisplayMatching: () => screenOf },
      systemPreferences: {
        getMediaAccessStatus: (kind) => stage === 'permission' && kind === 'microphone' ? 'not-determined' : 'granted',
        askForMediaAccess: async () => { entered.resolve(); await release.promise; return true; },
      }, powerSaveBlocker: { start: () => 1, stop: () => {} }, globalShortcut: {}, shell: {} },
    '../renderer/recorder/shared/encoding.mjs': require('../src/renderer/recorder/shared/encoding.mjs'),
    './context': ctx, './basics': {}, './recording/post': {}, './recording/dev-fakes': {},
    './recording/sources': { screenSourceId: async () => {
      if (stage === 'target') { entered.resolve(); await release.promise; }
      return 'screen:1:0';
    }, windowSourceExists: async () => true },
    './recording/window-capture': {
      available: () => windowCapture,
      start: (wc, options, onEnd) => {
        const capture = { options, onEnd, stopped: false };
        captures.push(capture);
        return () => { capture.stopped = true; };
      },
    },
    './recording/replay': { createReplay: () => ({ register() {}, sync() {}, state: () => 'off', onWorkerEvent() {} }) },
    './recording/sink': { ChunkSink: Sink }, './recording/editor': { register() {} },
    './recording/windows': {
      cursorDisplay: () => screenOf,
      createWorker: (params) => {
        workerParams.push(params);
        const win = makeWindow();
        queueMicrotask(() => handlers['recorder:worker-event']({ sender: win.webContents }, {
          sessionId: api._dev.session().id, type: 'ready', ext: 'mp4', stems: stage === 'stem' ? ['mic', 'system'] : [],
        }));
        return win;
      },
      overControls: () => pointer.overControls,
      closeWindow: (win) => { if (win && !win.isDestroyed()) win.close(); },
    },
  });
  api.register();
  return { api, entered: entered.promise, release, sinks, audio, clicks, notices, commands, workerParams, captures, handlers, pointer,
    start: (input = { mode: 'screen' }) => handlers['recorder:start']({}, input) };
}

for (const stage of ['target', 'permission']) {
  test(`cancel during ${stage} lookup prevents a late recording start`, async () => {
    const h = sessionHarness(stage), starting = h.start();
    await h.entered;
    await h.api.cancel();
    h.release.resolve();
    assert.equal((await starting).error, 'cancelled');
    assert.equal(h.api._dev.session(), null);
    assert.equal(h.sinks.length, 0);
    assert.equal(h.audio.starts, 0);
  });
}

for (const stage of ['raw', 'stem', 'audio']) {
  test(`cancel during ${stage} preparation waits for cleanup and leaves no active resource`, async () => {
    const h = sessionHarness(stage), starting = h.start();
    await h.entered;
    const session = h.api._dev.session();
    const cancelling = h.api.cancel();
    h.release.resolve();
    await Promise.all([starting, cancelling]);
    // Allow launch()'s continuation to run, too.
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(h.api._dev.session(), null);
    assert.equal(h.sinks.some((sink) => sink.opened), false, 'late-opened files must be closed');
    assert.equal(h.audio.active, false, 'late-started native audio must be stopped');
    assert.equal(session.waiters.size, 0, 'cancellation must not create another worker timeout');
    assert(!h.commands.includes('start'), 'cancelled sessions never start video');
    assert.equal(h.notices.length, 0, 'cancellation is not a recording failure');
    if (stage === 'audio') assert.equal(h.audio.stops, 1);
  });
}

for (const stage of ['normal', 'audio-success', 'audio-reject']) {
  test(`${stage}: recording still starts, pauses, resumes and cancels cleanly`, async () => {
    const h = sessionHarness(stage), recording = deferred();
    h.api.events.on('state', (state) => { if (state.status === 'recording') recording.resolve(); });
    assert.equal((await h.start()).ok, true);
    await recording.promise;
    assert.equal(h.api._dev.session().phase, 'recording');
    h.api.pause();
    assert.equal(h.api._dev.session().phase, 'paused');
    h.api.resume();
    assert.equal(h.api._dev.session().phase, 'recording');
    await h.api.cancel();
    assert.equal(h.api._dev.session(), null);
    assert.equal(h.audio.active, false);
    assert.equal(h.sinks.some((sink) => sink.opened), false);
    assert.deepEqual(h.commands, ['start', 'pause', 'resume']);
    assert.equal(h.notices.length, stage === 'audio-reject' ? 1 : 0);
  });
}

test('a disposed worker during start reports failure without leaving an unhandled waiter', async () => {
  const h = sessionHarness('send-reject'), idle = deferred();
  let session;
  h.api.events.on('state', (state) => {
    if (state.status === 'countdown') session = h.api._dev.session();
    if (state.status === 'idle') idle.resolve();
  });
  await h.start();
  await idle.promise;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.api._dev.session(), null);
  assert.equal(session.waiters.size, 0);
  assert.equal(h.sinks.some((sink) => sink.opened), false);
  assert.equal(h.notices.length, 1);
});

const retina = { id: 1, bounds: { x: 0, y: 0, width: 2560, height: 1440 }, scaleFactor: 2 };
const wide = { id: 1, bounds: { x: 0, y: 0, width: 1710, height: 1112 }, scaleFactor: 2 };
const gameWindow = { id: 7, bounds: { x: 0, y: 30, width: 2560, height: 1344 } };

for (const [name, setup, input, expected] of [
  ['a window', { screenOf: retina, windows: [gameWindow] }, { mode: 'window', sourceId: 'window:7:0', resolution: 720 }, { maxWidth: 1372, maxHeight: 721 }],
  ['a window at its original size', { screenOf: { ...retina, scaleFactor: 1 }, windows: [gameWindow] }, { mode: 'window', sourceId: 'window:7:0', resolution: 'original' }, { maxWidth: 2560, maxHeight: 1344 }],
  ['a window that is no longer listed', { screenOf: { ...retina, scaleFactor: 1 } }, { mode: 'window', sourceId: 'window:7:0', resolution: 720 }, { maxWidth: 2560, maxHeight: 1440 }],
  ['a display with a rounded aspect ratio', { screenOf: wide }, { mode: 'screen', resolution: 720 }, { maxWidth: 1108, maxHeight: 721 }],
  ['the display of a region, at full size for exact edges,', { screenOf: retina }, { mode: 'region', region: { displayId: 1, x: 10, y: 10, width: 1280, height: 720 }, resolution: 720 }, { maxWidth: 5120, maxHeight: 2880 }],
  ['a Windows window, scaled by the worker', { isMac: false, screenOf: { ...retina, scaleFactor: 1 }, windows: [gameWindow] }, { mode: 'window', sourceId: 'window:7:0', resolution: 720 }, { maxWidth: 2560, maxHeight: 1440 }],
]) {
  test(`recording capture limits: ${name}`, async () => {
    const h = sessionHarness('normal', setup);
    const started = await h.start(input);
    await h.api.cancel();
    assert.equal(started.ok, true, JSON.stringify(started));
    assert.deepEqual({ ...h.workerParams[0].capture }, expected);
  });
}

test('macOS window frames start on the request of the worker, at the capture scale, and stop with it', async () => {
  const h = sessionHarness('normal', { screenOf: retina, windows: [gameWindow], windowCapture: true });
  assert.equal((await h.start({ mode: 'window', sourceId: 'window:7:0', resolution: 720 })).ok, true);
  assert.equal(h.workerParams[0].ownCapture, true);
  const s = h.api._dev.session();
  const report = (on) => h.handlers['recorder:worker-event']({ sender: s.worker.webContents }, { type: 'window-capture', on, sessionId: s.id });
  report(true);
  assert.deepEqual({ ...h.captures[0].options }, { windowId: 7, scale: 1372 / 2560, fps: 30 });
  report(false); // no frames: the worker goes on with Chromium
  assert.equal(h.captures[0].stopped, true);
  report(true);
  await h.api.cancel();
  assert.equal(h.captures[1].stopped, true);
});

test('a window that closes while the recording is being prepared cancels it', async () => {
  const h = sessionHarness('raw', { screenOf: retina, windows: [gameWindow], windowCapture: true });
  const starting = h.start({ mode: 'window', sourceId: 'window:7:0' });
  await h.entered;
  const s = h.api._dev.session();
  h.handlers['recorder:worker-event']({ sender: s.worker.webContents }, { type: 'window-capture', on: true, sessionId: s.id });
  h.captures[0].onEnd('window closed');
  h.release.resolve();
  assert.equal((await starting).error, 'capture');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.api._dev.session(), null);
  assert.equal(h.notices.length, 1);
});

test('only a listed macOS window uses the window capture module', async () => {
  for (const [setup, input] of [
    [{ screenOf: retina }, { mode: 'window', sourceId: 'window:7:0' }],
    [{ screenOf: retina, windows: [gameWindow] }, { mode: 'screen' }],
  ]) {
    const h = sessionHarness('normal', { ...setup, windowCapture: true });
    await h.start(input);
    await h.api.cancel();
    assert.equal(h.workerParams[0].ownCapture, false);
  }
});

test('pause and mute toggles act on a running recording and do nothing otherwise', async () => {
  const h = sessionHarness('toggle');
  h.api.togglePause(); h.api.toggleMicMuted();
  assert.deepEqual(h.commands, []);
  const states = [];
  const recording = new Promise((resolve) => h.api.events.on('state', (s) => {
    states.push(s);
    if (s.status === 'countdown') { h.api.togglePause(); h.api.toggleMicMuted(); }
    if (s.status === 'recording') resolve();
  }));
  assert.equal((await h.start()).ok, true);
  await recording;
  assert.equal(h.commands.includes('pause') || h.commands.includes('mute'), false);
  h.api._dev.session().hasMic = true;
  h.api.toggleMicMuted(); assert.equal(states.at(-1).micMuted, true);
  h.api.togglePause(); assert.equal(states.at(-1).status, 'paused');
  h.api.toggleMicMuted(); assert.equal(states.at(-1).micMuted, false);
  h.api.togglePause(); assert.equal(states.at(-1).status, 'recording');
  await h.api.cancel();
  const sent = h.commands.length;
  h.api.togglePause(); h.api.toggleMicMuted();
  assert.equal(h.commands.length, sent);
});

async function recordClicks(stage, input, setup) {
  const h = sessionHarness(stage, { highlightClicks: true, ...setup });
  const recording = new Promise((resolve) => h.api.events.on('state', (s) => { if (s.status === 'recording') resolve(); }));
  assert.equal((await h.start(input)).ok, true);
  await recording;
  await new Promise((resolve) => setImmediate(resolve));
  return h;
}

test('clicks reach the worker only while recording and not from the recording controls', async () => {
  const h = await recordClicks('clicks');
  const { listener } = h.clicks;
  listener({ x: 1, y: 1 });
  h.pointer.overControls = true;
  listener({ x: 13, y: 1 });
  h.pointer.overControls = false;
  h.api.pause();
  listener({ x: 2, y: 1 });
  h.api.resume();
  listener({ x: 3, y: 1 });
  await h.api.cancel();
  listener({ x: 4, y: 1 });
  assert.deepEqual(h.clicks.drawn.map((c) => c.x), [1, 3]);
  assert.deepEqual([h.clicks.starts, h.clicks.stops], [[null], 1]);
});

test('a window recording asks for clicks on that window', async () => {
  const h = await recordClicks('clicks', { mode: 'window', sourceId: 'window:7:0' });
  assert.deepEqual(h.clicks.starts, [7]);
  await h.api.cancel();
});

test('stopping a recording stops listening once', async () => {
  const h = await recordClicks('clicks');
  await h.api.stop();
  assert.equal(h.api._dev.session(), null);
  assert.equal(h.clicks.stops, 1);
});

test('cancelling while the helper is still starting to listen stops it afterwards', async () => {
  const h = await recordClicks('clicks-pending');
  await h.entered;
  const cancelling = h.api.cancel();
  h.release.resolve();
  await cancelling;
  assert.deepEqual([h.clicks.listener, h.clicks.stops], [null, 1]);
});

test('a recording goes on without rings when the helper cannot listen', async () => {
  const h = await recordClicks('clicks-reject');
  assert.equal(h.api._dev.session().phase, 'recording');
  assert.equal(h.notices.length, 0);
  await h.api.cancel();
  assert.equal(h.api._dev.session(), null);
});

test('clicks are saved independently of the ring option when the helper supports them', async () => {
  for (const [stage, highlightClicks, available] of [['clicks', false, true], ['clicks-unsupported', true, false]]) {
    const h = await recordClicks(stage, undefined, { highlightClicks });
    assert.equal(h.workerParams[0].highlightClicks, false);
    await h.api.cancel();
    const calls = available ? 1 : 0;
    assert.deepEqual([h.clicks.starts.length, h.clicks.stops], [calls, calls]);
  }
});

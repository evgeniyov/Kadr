'use strict';
// Delayed capture, recording shortcuts, deep links and the tray items that show them.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { EventEmitter } = require('node:events');

function load(relative, mocks, globals = {}) {
  const filename = path.resolve(__dirname, '..', relative), module = { exports: {} };
  const localRequire = createRequire(filename);
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module, require: (id) => (Object.hasOwn(mocks, id) ? mocks[id] : localRequire(id)),
    console: { log() {}, warn() {}, error() {} }, process, Buffer, URL, setTimeout, clearTimeout, ...globals,
  }, { filename });
  return module.exports;
}

function delayedHarness({ seconds = 5, mode = 'area', escTaken = false } = {}) {
  const shortcuts = new Map(escTaken ? [['Escape', () => {}]] : []), timers = [], windows = [], used = [];
  const display = { id: 1, bounds: { x: 0, y: 0, width: 100, height: 80 }, scaleFactor: 1 };
  const values = { delayedCapture: { seconds, mode }, afterCapture: 'none' };
  const ctx = {
    isMac: true, t: (k) => k, notify() {}, settings: { get: (key) => values[key] },
    modules: { native: {
      capabilities: () => ({ captureDisplays: true }),
      captureDisplays: async () => { used.push('displays'); return []; },
      listWindows: async () => { used.push('windows'); return []; },
      activeWindow: async () => { used.push('activeWindow'); return null; },
    } },
    createWindow: (kind, opts) => {
      const win = Object.assign(new EventEmitter(), { opts, destroyed: false, isDestroyed: () => win.destroyed, destroy() { win.destroyed = true; },
        setAlwaysOnTop() {}, setIgnoreMouseEvents() {}, setContentProtection() {}, showInactive() {} });
      windows.push(win);
      return win;
    },
  };
  const api = load('src/main/capture.js', { './context': ctx, './clip': {}, electron: {
    screen: { getAllDisplays: () => [display], getDisplayNearestPoint: () => display, getCursorScreenPoint: () => ({ x: 0, y: 0 }) },
    systemPreferences: { getMediaAccessStatus: () => 'granted' },
    globalShortcut: { isRegistered: (k) => shortcuts.has(k), register: (k, fn) => { shortcuts.set(k, fn); return true; }, unregister: (k) => shortcuts.delete(k) },
  } }, {
    setTimeout: (fn, ms) => { const timer = { fn, ms }; timers.push(timer); return timer; },
    clearTimeout: (timer) => timers.splice(timers.indexOf(timer), 1),
  });
  return { api, shortcuts, timers, windows, used };
}

test('Esc cancels the delayed screenshot, frees the key and lets the next capture start', async () => {
  const h = delayedHarness({ seconds: 10 });
  const capturing = h.api.start({ mode: 'delayed' });
  assert.equal(h.windows[0].opts.params.countdown, 10);
  assert.equal(h.timers[0].ms, 10000);
  h.shortcuts.get('Escape')();
  assert.equal(await capturing, null);
  assert.equal(h.windows[0].destroyed, true);
  assert.equal(h.shortcuts.size, 0);
  assert.equal(h.timers.length, 0);
  assert.deepEqual(h.used, []);
  h.api.start({ mode: 'delayed' });
  assert.equal(h.windows.length, 2);
});

for (const [mode, used] of [['fullscreen', ['displays']], ['activeWindow', ['activeWindow', 'displays']]]) {
  test(`the delayed screenshot captures ${mode} once the countdown ends`, async () => {
    const h = delayedHarness({ mode });
    const capturing = h.api.start({ mode: 'delayed' });
    assert.deepEqual(h.used, []);
    h.timers.shift().fn();
    await new Promise(setImmediate);
    assert.equal(h.windows[0].destroyed, true);
    assert.equal(h.shortcuts.size, 0, 'Esc is free again before the capture');
    h.timers.shift().fn();
    await capturing;
    assert.deepEqual(h.used, used);
  });
}

test('the countdown leaves an Esc shortcut that someone else holds alone', async () => {
  const h = delayedHarness({ mode: 'fullscreen', escTaken: true });
  h.api.start({ mode: 'delayed' });
  h.timers.shift().fn();
  await new Promise(setImmediate);
  assert.equal(h.shortcuts.has('Escape'), true);
});

test('kadr:// links pause and mute, and unknown record commands still open the panel', () => {
  const calls = [];
  const recording = Object.fromEntries(['openPanel', 'stop', 'togglePause', 'toggleMicMuted'].map((k) => [k, () => calls.push(k)]));
  const { run } = load('src/main/deeplinks.js', { electron: {}, './context': { settings: { get: () => true }, modules: { recording } } });
  for (const p of ['record', 'record/stop', 'record/pause', 'record/mute', 'record/constructor']) run(`kadr://${p}`);
  assert.deepEqual(calls, ['openPanel', 'stop', 'togglePause', 'toggleMicMuted', 'openPanel']);
});

test('the tray shows the chosen delay, the version and the recording shortcuts', () => {
  let menu;
  const settings = new EventEmitter(), events = new EventEmitter(), delayedCapture = { seconds: 3 };
  settings.get = (key) => ({ 'delayedCapture.seconds': delayedCapture.seconds, 'hotkeys.recordPauseResume': 'Alt+P', 'hotkeys.recordMuteUnmute': 'Alt+M' })[key];
  const tray = { setImage() {}, setTitle() {}, setToolTip() {}, setContextMenu(m) { menu = m; }, on() {} };
  const { register } = load('src/main/tray.js', {
    './clip': {}, './context': { paths: { appRoot: '' }, settings, modules: { recording: { events } }, t: (k, v) => (v ? `${k} ${Object.values(v)}` : k) },
    electron: { app: { on() {}, getVersion: () => '1.0.18' }, Tray: function Tray() { return tray; }, Menu: { buildFromTemplate: (m) => m }, nativeImage: { createFromPath: () => ({}) } },
  });
  register();
  const item = (label) => menu.find((i) => i.label === label);
  assert(item('action.delayed 3'));
  assert(item('action.checkUpdates 1.0.18'));
  delayedCapture.seconds = 10;
  settings.emit('change', {}, { delayedCapture: { seconds: 10 } });
  assert(item('action.delayed 10'));
  events.emit('state', { status: 'recording', hasMic: true, micMuted: false });
  assert.equal(item('action.recordPause').accelerator, 'Alt+P');
  assert.equal(item('action.recordMuteMic').accelerator, 'Alt+M');
});

'use strict';
// src/main/library.js on a real temporary folder, with Electron and the timers replaced.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { EventEmitter } = require('node:events');
const atomic = require('../src/main/atomic-file');

const source = path.resolve(__dirname, '../src/main/library.js');
// One moment for every item: the list is sorted by time, so a clock tick between two items would reorder them.
const created = Date.now();
const shot = (id, extra) => ({ id, file: `${id}.png`, thumb: `${id}.thumb.jpg`, text: `text of ${id}`, version: 0, created, width: 10, height: 10, ...extra });
function makeDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadr-library-undo-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'library'));
  return dir;
}

function seed(dir, items) {
  const library = path.join(dir, 'library');
  atomic.writeJsonSync(path.join(library, 'index.json'), items);
  for (const it of items) for (const f of it.video ? [it.thumb] : [it.file, it.thumb]) fs.writeFileSync(path.join(library, f), `original ${it.id}`);
}

// Calling start() again on the same directory is a restart of the app.
function start(dir, { limits = {}, enabled = true, ffmpeg, atomicOverrides = {}, failUnlink = () => false, layerOverrides } = {}) {
  const library = path.join(dir, 'library');
  const handlers = {}, listeners = {}, timers = [], opened = [], drags = [], revealed = [], posters = [], editors = [];
  const image = { isEmpty: () => false, getSize: () => ({ width: 10, height: 10 }), resize() { return this; }, toJPEG: () => Buffer.from('thumb') };
  let serial = 0;
  const win = Object.assign(new EventEmitter(), { webContents: { send() {} } });
  const ctx = {
    paths: { library, tmp: dir }, newId: () => `new${++serial}`, t: (k) => k, notify() {},
    windowsOfKind: () => [], createWindow: () => win, dataUrl: (p) => p,
    handle: (k, f) => { handlers[k] = f; }, on: (k, f) => { listeners[k] = f; },
    settings: { get: (k) => (k === 'library.enabled' ? enabled : { maxItems: 1000, keepDays: 0, ...limits }) },
    modules: {
      native: { capabilities: () => ({ ocr: true }), ocr: async () => ({ lines: [{ text: 'recognised' }] }) },
      editor: { openEditor: (options) => editors.push(options) },
      recording: { openVideoEditor: async (file) => { opened.push(file); return win; } },
    },
  };
  const mocks = {
    electron: {
      nativeImage: { createFromBuffer: () => image, createFromPath: () => image },
      shell: { showItemInFolder: (f) => revealed.push(f) },
      screen: { getCursorScreenPoint: () => ({}), getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1000, height: 800 } }) },
    },
    './clip': { writeImage: async () => {} }, './context': ctx,
    './basics': { toBuffer: (b) => b, startDrag: (_, options) => drags.push(options) },
    './ffmpeg': { run: ffmpeg || (async (args) => { posters.push(args); }) },
    './atomic-file': { ...atomic, ...atomicOverrides },
    ...(layerOverrides && { './library-layers': { ...require('../src/main/library-layers'), ...layerOverrides } }),
    fs: { ...fs, promises: { ...fs.promises, unlink: async (f) => {
      if (failUnlink(f)) throw Object.assign(new Error('synthetic locked file'), { code: 'EPERM' });
      return fs.promises.unlink(f);
    } } },
  };
  const module = { exports: {} }, localRequire = createRequire(source);
  vm.runInNewContext(fs.readFileSync(source, 'utf8'), {
    require: (id) => (Object.hasOwn(mocks, id) ? mocks[id] : localRequire(id)),
    module, Buffer, structuredClone, AbortSignal, console: { error() {}, warn() {} },
    setTimeout: (fn, ms) => { const h = { fn, ms, cancelled: false }; timers.push(h); return h; },
    clearTimeout: (h) => { if (h) h.cancelled = true; },
  }, { filename: source });
  const lib = module.exports;
  lib.register();
  const call = (channel, ...args) => handlers[`library:${channel}`]({}, ...args);
  return {
    lib, win, opened, editors, drags, revealed, posters, timers, call,
    drag: (id) => listeners['library:start-drag']({}, id),
    ids: (options) => Array.from(call('list', options), (it) => it.id),
    expire: () => Promise.all(timers.filter((h) => h.ms > 8000 && !h.cancelled).map((h) => { h.cancelled = true; return h.fn(); })),
    exists: (name) => fs.existsSync(path.join(library, name)),
    index: () => JSON.parse(fs.readFileSync(path.join(library, 'index.json'))),
  };
}

module.exports = { shot, makeDir, seed, start };

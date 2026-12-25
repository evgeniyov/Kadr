'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { EventEmitter } = require('node:events');

const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
function load(relative, mocks, timers) {
  const filename = path.resolve(__dirname, '..', relative), module = { exports: {} };
  const localRequire = createRequire(filename);
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module, require: (id) => Object.hasOwn(mocks, id) ? mocks[id] : localRequire(id),
    console: { log() {}, warn() {}, error() {} }, process, Buffer,
    setTimeout: (fn, ms) => { const timer = { fn, ms, unref() {} }; timers.add(timer); return timer; },
    clearTimeout: (timer) => timers.delete(timer),
  }, { filename });
  return module.exports;
}
function fakeWindow({ loading = false, params = {} } = {}) {
  const win = new EventEmitter();
  win.destroyed = false; win.visible = false; win.params = params;
  win.webContents = Object.assign(new EventEmitter(), {
    sent: [], isLoading: () => loading, isDestroyed: () => win.destroyed,
    send(channel, payload) { this.sent.push({ channel, payload }); }, focus() {},
  });
  Object.assign(win, {
    destroy() { if (this.destroyed) return; this.destroyed = true; this.emit('closed'); },
    isDestroyed: () => win.destroyed, show() { win.visible = true; }, showInactive() { win.visible = true; },
    hide() { win.visible = false; }, getBounds: () => ({ x: 0, y: 0, width: 100, height: 80 }),
    setBounds() {}, focus() {}, setAlwaysOnTop() {}, setVisibleOnAllWorkspaces() {},
    setContentProtection() {}, setIgnoreMouseEvents() {}, getMediaSourceId: () => 'window:1:0',
  });
  return win;
}
const region = { displayId: 1, scaleFactor: 1, displayBounds: { x: 0, y: 0, width: 100, height: 80 }, rect: { x: 5, y: 5, width: 40, height: 40 }, global: { x: 5, y: 5, width: 40, height: 40 } };
function scrollHarness({ sources, getSources, selectRegion } = {}) {
  const windows = [], timers = new Set(), handlers = {}, ipcMain = new EventEmitter(), delivered = [], scrolls = [], notices = [];
  let id = 0;
  const ctx = {
    isMac: false, newId: () => String(++id), t: (k) => k, notify: (...args) => notices.push(args), trustedSender: () => true,
    settings: { get: (key) => key === 'scrolling.step' ? 0.6 : true }, handle: (channel, handler) => { handlers[channel] = handler; },
    modules: { capture: { selectRegion: selectRegion || (async () => region), deliver: async (img) => delivered.push(img) }, native: { capabilities: () => ({ scroll: true }), scroll: async (request) => { scrolls.push(request); } } },
    createWindow: (kind, opts) => { const win = fakeWindow({ loading: true, params: opts.params }); windows.push(win); return win; },
  };
  const api = load('src/main/scroll-capture.js', {
    './context': ctx, './basics': { toBuffer: (x) => x },
    electron: { ipcMain, desktopCapturer: { getSources: getSources || (async () => sources || [{ id: 'screen:1', display_id: '1' }]) },
      globalShortcut: { register() {}, unregister() {} }, nativeImage: { createFromBuffer: (x) => x },
      screen: { getAllDisplays: () => [{ id: 1 }], getDisplayMatching: () => ({ workArea: region.displayBounds }) } },
  }, timers);
  api.register();
  const worker = () => windows.findLast((w) => w.params.role === 'worker');
  const ready = async () => { await flush(); worker().webContents.emit('did-finish-load'); await flush(); };
  const reply = (channel, result, error) => {
    const w = worker(), request = w.webContents.sent.findLast((m) => m.channel === channel);
    assert(request, `missing ${channel}`);
    ipcMain.emit('scroll:reply', { sender: w.webContents }, { id: request.payload.id, result, error });
  };
  return { api, windows, timers, handlers, ipcMain, delivered, scrolls, notices, worker, ready, reply };
}

function captureHarness({ loading = false, sources = [], displays: suppliedDisplays, captureDisplays, execFile, native = {}, basics, customizeSettings } = {}) {
  const windows = [], timers = new Set(), handlers = {}, writes = [], unlinks = [];
  const previews = [], notices = [], crops = [], decodes = [], colors = [];
  const files = new Set();
  const display = { id: 1, bounds: region.displayBounds, size: { width: 100, height: 80 }, scaleFactor: 1 };
  const displays = suppliedDisplays || [display];
  const screen = Object.assign(new EventEmitter(), {
    getAllDisplays: () => displays, getCursorScreenPoint: () => ({ x: 1, y: 1 }),
    getDisplayNearestPoint: () => display, getDisplayMatching: () => displays[0],
  });
  const settings = { afterCapture: 'preview', library: { enabled: false }, windowCapture: { shadow: true, backdrop: true } };
  customizeSettings?.(settings);
  const image = (data, rect = { x: 0, y: 0, width: 100, height: 80 }) => ({
    getSize: () => ({ width: rect.width, height: rect.height }),
    crop: (rect) => { crops.push({ ...rect }); return image(data, rect); },
    toPNG: () => Buffer.from(JSON.stringify({ data: String(data), ...rect })),
  });
  const ctx = {
    isMac: !!captureDisplays, paths: { captures: '/synthetic' }, settings: { get: (key) => key ? key.split('.').reduce((s, k) => s?.[k], settings) : settings },
    modules: {
      native: { capabilities: () => ({ captureDisplays: !!captureDisplays, captureWindow: !!native.captureWindow }), captureDisplays, ...native },
      preview: { show: (opts) => previews.push(opts) },
    },
    newId: () => 'result', formatFileName: () => 'capture',
    t: (key) => key, notify: (...args) => notices.push(args), dataUrl: (file) => file,
    handle: (channel, handler) => { handlers[channel] = handler; },
    createWindow: (_kind, opts) => { const win = fakeWindow({ loading, params: opts.params }); windows.push(win); return win; },
  };
  const api = load('src/main/capture.js', {
    fs: {
      writeFileSync: (file, data) => writes.push({ file, data }),
      readFileSync(file) { assert(files.has(file)); return Buffer.from('synthetic screenshot'); },
      promises: {
        async unlink(file) { unlinks.push(file); files.delete(file); },
        async writeFile(file, data) { writes.push({ file, data }); },
      },
    },
    ...(execFile && { child_process: { execFile: (cmd, args, cb) => execFile(cmd, args, cb, files) } }),
    './context': ctx, './basics': basics, electron: {
      app: { focus() {} }, screen, desktopCapturer: { getSources: async () => sources },
      nativeImage: { createFromBuffer: (data) => { decodes.push(data); return image(data); } },
      systemPreferences: { getMediaAccessStatus: () => 'granted' },
    },
    './clip': { async writeText(color) { colors.push(color); } },
  }, timers);
  api.register();
  return { api, windows, timers, handlers, screen, writes, unlinks, files, previews, notices, crops, decodes, colors };
}

function tick(timers, ms) {
  for (const timer of [...timers]) {
    if (timer.ms !== ms) continue;
    timers.delete(timer);
    timer.fn();
  }
  return flush();
}

test('active window capture succeeds even when display capture would fail', async () => {
  let displayCalls = 0;
  const data = Buffer.from('window');
  const h = captureHarness({
    captureDisplays: async () => { displayCalls++; return null; },
    execFile: (_cmd, _args, cb) => cb(new Error('display capture failed')),
    native: {
      activeWindow: async () => ({ id: 2, bounds: region.rect }),
      captureWindow: async () => ({ png: data, scale: 1 }),
    },
  });
  const result = await h.api.start({ mode: 'activeWindow', return: true });
  assert.equal(JSON.parse(result?.data || '{}').data, 'window');
  assert.equal(displayCalls, 0);
});

test('repeat capture clips a partially visible area and requests reselection once it is off-screen', async () => {
  const display = { id: 1, bounds: { ...region.displayBounds }, scaleFactor: 1 };
  const h = captureHarness({
    displays: [display],
    captureDisplays: async () => [{
      displayId: 1, path: '/synthetic/display.png',
      pixelWidth: display.bounds.width, pixelHeight: display.bounds.height,
    }],
  });
  const freeze = () => h.files.add('/synthetic/display.png');
  freeze();
  const selecting = h.api.start({ mode: 'area', return: true });
  await flush();
  h.handlers['overlay:done']({}, { displayId: 1, rect: { x: 80, y: 60, width: 20, height: 20 } });
  assert.equal((await selecting).width, 20);
  Object.assign(display.bounds, { width: 90, height: 65 });
  freeze();
  await h.api.start({ mode: 'repeatArea', return: true });
  assert.deepEqual(h.crops.at(-1), { x: 80, y: 60, width: 10, height: 5 });

  const cropCount = h.crops.length;
  Object.assign(display.bounds, { width: 70, height: 50 });
  freeze();
  assert.equal(await h.api.start({ mode: 'repeatArea', return: true }), null);
  assert.equal(h.crops.length, cropCount);
  assert.deepEqual(h.notices, [['notify.repeatAreaUnavailable']]);
});

test('PNG autosave writes the same bytes as delivery with one encoding', async () => {
  let encodes = 0;
  const saved = [];
  const bytes = Buffer.from('encoded capture');
  const img = { getSize: () => ({ width: 10, height: 10 }), toPNG: () => { encodes++; return bytes; } };
  const h = captureHarness({
    customizeSettings: (settings) => Object.assign(settings, { saveAfterCapture: true, imageFormat: 'png' }),
    basics: {
      encodeImageForSave: async (img) => ({ data: img.toPNG(), ext: 'png' }),
      saveBytes: async (file) => { saved.push(file); return '/synthetic/saved.png'; },
    },
  });
  await h.api.deliver(img);
  assert.equal(encodes, 1);
  assert.equal(saved[0].data, h.writes[0].data);
  assert.equal(saved[0].ext, 'png');
});

test('color picker keeps the frozen image available without decoding it in main', async () => {
  const h = captureHarness({
    captureDisplays: async () => [{ displayId: 1, path: '/synthetic/color.png', pixelWidth: 100, pixelHeight: 80 }],
  });
  h.files.add('/synthetic/color.png');
  const choosing = h.api.start({ mode: 'colorPicker' });
  await flush();
  const overlay = h.windows[0].webContents.sent.find(({ channel }) => channel === 'overlay:start');
  assert(overlay);
  await tick(h.timers, 300);
  assert.equal(h.decodes.length, 0);
  h.handlers['overlay:done']({}, { color: '#123456' });
  await choosing;
  assert.deepEqual(h.colors, ['#123456']);
});

for (const hasFrame of [false, true]) {
  test(`manual grab failure ${hasFrame ? 'keeps the stitched capture available to Done' : 'notifies and closes an empty session'}`, async () => {
    const h = scrollHarness();
    const starting = h.api.start({ manual: true });
    await h.ready();
    h.reply('scroll:init', {});
    await starting;
    if (hasFrame) {
      h.reply('scroll:grab', { first: true, changed: true, height: 40 });
      await flush();
      await tick(h.timers, 140);
    }
    h.reply('scroll:grab', null, 'frame failed');
    await flush();

    if (hasFrame) {
      const panel = h.windows.find((w) => w.params.role === 'panel');
      assert.equal(panel.destroyed, false);
      assert(panel.webContents.sent.some(({ channel, payload }) => channel === 'scroll:message' && payload === 'scroll.grabFailed'));
      const finishing = h.handlers['scroll:finish']();
      const png = Buffer.from('stitched image');
      h.reply('scroll:finish', { data: png, scale: 1 });
      await finishing;
      assert.deepEqual(h.delivered, [png]);
    } else {
      assert.deepEqual(h.notices, [['notify.captureFailed', 'frame failed']]);
    }
    assert(h.windows.every((w) => w.destroyed));
  });
}

test('auto-scroll leaves at least eight rows of overlap for a short region', async () => {
  const shortRegion = { ...region, global: { ...region.global, height: 32 }, rect: { ...region.rect, height: 32 } };
  const h = scrollHarness({ selectRegion: async () => shortRegion });
  const starting = h.api.start({ manual: false });
  await h.ready();
  h.reply('scroll:init', {});
  await starting;
  const running = h.handlers['scroll:start-auto']();
  h.reply('scroll:grab', { first: true, changed: true, height: 32 });
  await flush();
  assert(h.scrolls[0].deltaY > 0 && h.scrolls[0].deltaY <= 24);
  h.api.cancel();
  await tick(h.timers, 320);
  await running;
});

test('loss of overlap pauses auto-scroll and leaves the partial capture available to Done', async () => {
  const h = scrollHarness();
  const starting = h.api.start({ manual: false });
  await h.ready();
  h.reply('scroll:init', {});
  await starting;
  const running = h.handlers['scroll:start-auto']();
  h.reply('scroll:grab', { first: true, changed: true, height: 40 });
  await flush();
  await tick(h.timers, 320);
  h.reply('scroll:grab', { lost: true, height: 40, changed: false });
  await flush();
  const panel = h.windows.find((w) => w.params.role === 'panel');
  assert(panel.webContents.sent.some(({ channel, payload }) => channel === 'scroll:message' && payload === 'scroll.overlapLost'));
  assert.equal(h.scrolls.length, 1);
  assert(!h.worker().webContents.sent.some(({ channel }) => channel === 'scroll:finish'));
  await running;
  const finishing = h.handlers['scroll:finish']();
  h.reply('scroll:finish', { data: Buffer.from('partial'), scale: 1 });
  await finishing;
  assert.equal(h.delivered.length, 1);
});

function libraryHarness() {
  const handlers = {}, timers = new Set(), notifications = [], files = new Map();
  const id = (name) => ({ id: name, file: `${name}.png`, thumb: `${name}.thumb.jpg` });
  const created = new Date(2026, 11, 22, 12).getTime();
  const items = ['first', 'second'].map((name) => ({ ...id(name), appName: 'Sample App', created, width: 20, height: 30 }));
  const img = {
    isEmpty: () => false, getSize: () => ({ width: 20, height: 30 }),
    resize: () => img, toJPEG: () => Buffer.from('thumb'),
  };
  const ctx = {
    paths: { library: '/synthetic' },
    settings: { get: () => ({}) },
    handle: (channel, handler) => { handlers[channel] = handler; },
    on() {}, dataUrl: (name) => name,
    windowsOfKind: () => [{ webContents: { send: (channel) => notifications.push(channel) } }],
    modules: { native: {
      capabilities: () => ({ ocr: true }),
      ocr: async (png) => ({ lines: [{ text: 'Indexed ' + png.toString() }] }),
    } },
  };
  const api = load('src/main/library.js', {
    './context': ctx, './clip': {}, './basics': { toBuffer: (data) => data },
    './atomic-file': {
      readJson: () => ({ data: items }),
      writeFileAtomic: async (name, data) => { files.set(name, data); },
    },
    fs: { existsSync: () => true, readdirSync: () => [], promises: { readFile: async (name) => files.get(name) } },
    electron: { nativeImage: { createFromBuffer: () => img } },
  }, timers);
  api.register();
  return { api, timers, notifications, search: (query) => handlers['library:list']({}, { query }) };
}

test('background OCR invalidates an open search once after indexing the batch', async () => {
  const h = libraryHarness();
  await h.api.add(Buffer.from('alpha'), {}, { id: 'alpha' });
  await h.api.add(Buffer.from('beta'), {}, { id: 'beta' });
  h.notifications.length = 0;
  assert.equal(h.search('indexed').length, 0);
  const ocrTimer = [...h.timers].find((timer) => timer.ms === 1500);
  assert(ocrTimer);
  await ocrTimer.fn();
  assert.equal(h.search('indexed').length, 2);
  assert.deepEqual(h.notifications, ['library:changed']);
});

test('library search parses once and matches words against both date formats', () => {
  const h = libraryHarness();
  let parses = 0;
  for (const date of ['22.12.2026', '12/22/2026']) {
    const query = { toLowerCase: () => { parses++; return `  sample   ${date} 20x30  `; } };
    assert.equal(h.search(query).length, 2);
  }
  assert.equal(parses, 2);
  assert.equal(h.search('sample missing').length, 0);
});

test('QR fallback preserves original coordinates after resize with a single PNG decode', async () => {
  let decodes = 0;
  const corners = {
    topLeftCorner: { x: 10, y: 20 }, topRightCorner: { x: 30, y: 20 },
    bottomLeftCorner: { x: 10, y: 50 }, bottomRightCorner: { x: 30, y: 50 },
  };
  const api = load('src/main/ocr.js', {
    './context': { modules: { native: { capabilities: () => ({ ocr: true }), ocr: async () => ({ lines: [] }) } } },
    './basics': { toBuffer: (data) => data },
    electron: { nativeImage: { createFromBuffer: () => {
      decodes++;
      return {
        getSize: () => ({ width: 3200, height: 200 }),
        resize: () => ({ getSize: () => ({ width: 1600, height: 100 }), toBitmap: () => Buffer.alloc(4) }),
      };
    } } },
    jsqr: (_rgba, width, height) => {
      assert.equal(width, 1600);
      assert.equal(height, 100);
      return { data: 'QR content', location: corners };
    },
  }, new Set());
  const { qr } = await api.recognize(Buffer.from('PNG'));
  assert.equal(qr[0].text, 'QR content');
  assert.deepEqual({ ...qr[0].box }, { x: 20, y: 40, width: 40, height: 60 });
  assert.equal(decodes, 1);
});

test('scroll worker skips repeated canvas reads only in manual mode after the first frame', async () => {
  for (const manual of [true, false]) {
    const filename = path.resolve(__dirname, '../src/renderer/scroller/index.js');
    const listeners = {}, replies = [], callbacks = new Map(), timers = new Set();
    let callbackID = 0, reads = 0;
    const video = {
      videoWidth: 100,
      play: async () => {},
      requestVideoFrameCallback: (callback) => {
        callbacks.set(++callbackID, callback);
        return callbackID;
      },
      cancelVideoFrameCallback: (id) => callbacks.delete(id),
    };
    const present = () => {
      for (const [id, callback] of [...callbacks]) {
        callbacks.delete(id);
        callback();
      }
    };
    const kadr = {
      on: (channel, callback) => { listeners[channel] = callback; },
      send: (_channel, reply) => replies.push(reply),
    };
    class Stitcher {
      add() {
        const first = !this.prev;
        this.prev = {};
        return { first, changed: first, height: 40 };
      }
      thumbnail() { return 'preview'; }
      compose() { return null; }
    }
    class OffscreenCanvas {
      getContext() {
        return { save() {}, restore() {}, drawImage() {}, getImageData: () => { reads++; return {}; } };
      }
    }
    const source = fs.readFileSync(filename, 'utf8').replace(/^import .*;$/gm, '');
    await vm.runInNewContext(`(async () => { ${source} })()`, {
      kadr, Stitcher, OffscreenCanvas, initPage: async () => ({ params: { role: 'worker' } }),
      navigator: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [] }) } },
      document: { createElement: () => video },
      setTimeout: (fn, ms) => { const timer = { fn, ms }; timers.add(timer); return timer; },
      clearTimeout: (timer) => timers.delete(timer),
    }, { filename });
    await listeners['scroll:init']({ ...region, region: region.rect, manual });
    assert.equal(replies.at(-1).error, undefined);
    const grab = async () => {
      const done = listeners['scroll:grab']({ expected: 0 });
      await tick(timers, 250); // No new presentation during this grab.
      await done;
      assert.equal(replies.at(-1).error, undefined);
    };
    await grab();
    assert.equal(reads, 1);
    await grab();
    assert.equal(reads, manual ? 1 : 2);
    if (manual) {
      present();
      await grab();
      assert.equal(reads, 2);
      present(); // Arrives after the last poll, right before Done.
      await listeners['scroll:finish']({});
      assert.equal(replies.at(-1).error, undefined);
      assert.equal(reads, 3);
    }
  }
});

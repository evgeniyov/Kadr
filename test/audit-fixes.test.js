'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { createRequire } = require('module');
const { spawnSync } = require('child_process');

const root = path.join(__dirname, '..');
const mediaTypes = require('../src/main/media-types');
const security = require('../src/main/security');
const { RpcClient } = require('../src/main/native/rpc');
const ffmpeg = require('../src/main/ffmpeg');
const post = require('../src/main/recording/post');

function makeTmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadr-audit-fixes-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function loadCjs(rel, mocks = {}, globals = {}) {
  const file = path.join(root, rel);
  const localRequire = createRequire(file);
  const mod = { exports: {} };
  vm.runInNewContext(
    fs.readFileSync(file, 'utf8'),
    {
      require: (id) => (Object.hasOwn(mocks, id) ? mocks[id] : localRequire(id)),
      module: mod,
      exports: mod.exports,
      __dirname: path.dirname(file),
      __filename: file,
      Buffer,
      console,
      process,
      structuredClone,
      setTimeout,
      clearTimeout,
      URL,
      ...globals,
    },
    { filename: file },
  );
  return mod.exports;
}

test('media-types keeps openable regex, MIME map, data sets, and save extensions consistent', () => {
  for (const ext of [...mediaTypes.IMAGE_EXTS, ...mediaTypes.VIDEO_EXTS]) {
    assert.ok(mediaTypes.OPENABLE_RE.test(`sample.${ext}`), `OPENABLE_RE should match .${ext}`);
    assert.ok(mediaTypes.DATA_EXT_SET.has(`.${ext}`), `DATA_EXT_SET should include .${ext}`);
    assert.ok(mediaTypes.MIME[`.${ext}`], `MIME should define .${ext}`);
  }
  for (const ext of mediaTypes.AUDIO_EXTS) {
    assert.ok(mediaTypes.DATA_EXT_SET.has(`.${ext}`), `DATA_EXT_SET should include .${ext}`);
    assert.ok(mediaTypes.MIME[`.${ext}`], `MIME should define .${ext}`);
  }
  for (const ext of mediaTypes.SAVE_EXTS) {
    assert.equal(security.safeExtension(ext), ext);
  }
});

test('scroller stitcher trims sticky footer across multiple small chunks without duplication', async (t) => {
  const prevImageData = globalThis.ImageData;
  globalThis.ImageData = class ImageData {
    constructor(a, b, c) {
      if (typeof a === 'number') {
        this.width = a;
        this.height = b;
        this.data = new Uint8ClampedArray(a * b * 4);
      } else {
        this.data = a;
        this.width = b;
        this.height = c;
      }
    }
  };
  t.after(() => { globalThis.ImageData = prevImageData; });
  const { Stitcher } = await import('../src/renderer/scroller/stitch.js');
  const width = 40;
  const height = 240;
  const footerHeight = 40;
  const makeFrame = (scrollY, withFooter) => {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) {
      const isFooter = withFooter && y >= height - footerHeight;
      const rowId = isFooter ? 9000 + (y - (height - footerHeight)) : scrollY + y;
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 4;
        data[i] = (rowId * 37 + x * 13) & 255;
        data[i + 1] = (rowId * 73 + x * 29) & 255;
        data[i + 2] = (rowId * 17 + x * 53) & 255;
        data[i + 3] = 255;
      }
    }
    return new globalThis.ImageData(data, width, height);
  };

  // Frame 0 has no sticky footer yet; frames 1 and 2 share a 40px sticky footer while
  // scrolling by 15px per step, so the 40px cut spans more than the 15px tail chunk.
  const stitcher = new Stitcher(width, height, { maxHeight: 2000 });
  stitcher._appendThumb = () => {};
  stitcher._rebuildThumbTail = () => {};

  const f0 = makeFrame(0, false);
  const f1 = makeFrame(15, true);
  const f2 = makeFrame(30, true);

  assert.equal(stitcher.add(f0).first, true);
  const r1 = stitcher.add(f1, 15);
  assert.equal(r1.changed, true);
  assert.equal(r1.dy, 15);
  const r2 = stitcher.add(f2, 15);
  assert.equal(r2.changed, true);
  assert.equal(r2.dy, 15);
  // Total stitched height (content + final footer) must be 240 + 15 + 15 = 270,
  // not 310 with an untrimmed 40px footer baked into the middle.
  assert.equal(stitcher.height, 270);
  assert.equal(stitcher.total, 230);
});

test('RpcClient invokes onCall after ensure() so onHello does not clear heavy state on cold start', async () => {
  let heavy = false;
  const order = [];
  const rpc = new RpcClient({
    name: 'test-rpc',
    spawn: () => {
      let onMsg = () => {};
      let onExit = () => {};
      return {
        pid: 4242,
        send(m) {
          setImmediate(() => {
            if (m.cmd === 'hello') onMsg({ id: m.id, ok: true, result: { ok: true } });
            else onMsg({ id: m.id, ok: true, result: { echoed: m.cmd } });
          });
        },
        onMessage: (cb) => (onMsg = cb),
        onExit: (cb) => (onExit = cb),
        kill() { setImmediate(() => onExit(null, 'SIGKILL')); },
        close() { setImmediate(() => onExit(0, null)); },
      };
    },
    onHello: () => {
      order.push('hello');
      heavy = false;
    },
    onCall: (cmd) => {
      order.push(`call:${cmd}`);
      if (cmd === 'ocr') heavy = true;
    },
  });
  try {
    const res = await rpc.call('ocr', {});
    assert.deepEqual(res, { echoed: 'ocr' });
    assert.deepEqual(order, ['hello', 'call:ocr']);
    assert.equal(heavy, true, 'heavy flag must remain true after cold-start heavy command');
  } finally {
    rpc.stop();
  }
});

test('ffmpeg.run buffers CR-delimited progress lines and preserves probe header + error tail', async () => {
  const script = [
    "process.stderr.write('Input #0, mov,mp4:\\n  Duration: 00:00:05.00\\n');",
    "process.stderr.write('x'.repeat(30000) + '\\n');",
    "process.stderr.write('frame=1 ti');",
    "process.stderr.write('me=00:00:01.50 speed=1x\\rframe=2 time=00:00:03.25 speed=1x\\r');",
    "process.stderr.write('final tail marker\\n');",
  ].join('');
  const lines = [];
  // Load ffmpeg.js with spawn redirected to run our synthetic node script.
  const childProcess = require('child_process');
  const ffmpegMod = loadCjs('src/main/ffmpeg.js', {
    child_process: {
      spawn: () => childProcess.spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] }),
    },
  });
  const res = await ffmpegMod.run(['-i', 'ignored'], { onStderr: (line) => lines.push(line) });
  assert.match(res.stderr, /Input #0, mov,mp4/);
  assert.match(res.stderr, /final tail marker/);
  const times = lines.map((l) => ffmpeg.parseTime(l)).filter((t) => t != null);
  assert.deepEqual(times, [1.5, 3.25]);
});

test('post.finalize finishes cleanly on system-audio-only WebM with unknown duration', async (t) => {
  const dir = makeTmp(t);
  const bin = ffmpeg.ffmpegPath();
  const run = (args) => {
    const r = spawnSync(bin, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args], { encoding: 'utf8', timeout: 20000 });
    assert.equal(r.status, 0, r.stderr);
  };
  const rawVideo = path.join(dir, 'raw.webm');
  const sysAudio = path.join(dir, 'sys.m4a');
  const outWithDuration = path.join(dir, 'out-dur.webm');
  const outNoDuration = path.join(dir, 'out-nodur.webm');
  // Streaming/pipe-like WebM without duration cues + separate macOS system audio m4a.
  run(['-f', 'lavfi', '-i', 'color=c=navy:s=160x90:r=5:d=1', '-c:v', 'libvpx', '-live', '1', rawVideo]);
  run(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.6', '-c:a', 'aac', sysAudio]);

  await post.finalize({ input: rawVideo, output: outWithDuration, system: { path: sysAudio, offsetMs: 0, volume: 1 }, durationMs: 1000 });
  const info1 = await post.probe(outWithDuration);
  assert.equal(info1.video, 'vp8');
  assert.equal(info1.audio, 'opus');
  assert.ok(info1.durationMs > 0);

  // Even without durationMs fallback, finalize must terminate instead of hanging.
  await post.finalize({ input: rawVideo, output: outNoDuration, system: { path: sysAudio, offsetMs: 0, volume: 1 } });
  const info2 = await post.probe(outNoDuration);
  assert.equal(info2.video, 'vp8');
  assert.equal(info2.audio, 'opus');
  assert.ok(info2.durationMs > 0);
});

test('basics app:open-path creates configured save folder for settings and app:grant-file survives broken paths', async (t) => {
  const dir = makeTmp(t);
  const saveFolder = path.join(dir, 'KadrShots');
  const recFolder = path.join(dir, 'KadrRecs');
  const handlers = new Map();
  const listeners = new Map();
  const opened = [];
  const fakeSender = { id: 1 };
  const fakeCtx = {
    isMac: false,
    isWin: false,
    paths: { tmp: dir, appRoot: root },
    settings: {
      get: (k) => (k === 'saveFolder' ? saveFolder : k === 'recording.saveFolder' ? recFolder : { saveFolder, recording: { saveFolder: recFolder }, fileNameTemplate: 'Kadr' }),
      set: () => {},
      reset: () => {},
      defaults: {},
    },
    entryFor: () => ({ page: 'settings' }),
    handle: (ch, fn) => handlers.set(ch, fn),
    on: (ch, fn) => listeners.set(ch, fn),
    grantPath: (sender, p) => security.realPath(p),
    assertPath: () => { throw new Error('unexpected assertPath'); },
    t: (k) => k,
    notify: () => {},
    formatFileName: () => 'Kadr',
    uniquePath: (d, b, e) => path.join(d, `${b}.${e}`),
    newId: () => 'id1',
    modules: {},
  };
  const basics = loadCjs('src/main/basics.js', {
    electron: {
      app: { getLocale: () => 'en', getVersion: () => '1.0.16', focus: () => {}, quit: () => {} },
      BrowserWindow: { fromWebContents: () => null },
      nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
      shell: { openPath: async (p) => { opened.push(p); return ''; }, showItemInFolder: () => {}, openExternal: () => {} },
      dialog: {},
      systemPreferences: {},
    },
    './clip': {},
    './context': fakeCtx,
  });
  basics.register();

  assert.equal(fs.existsSync(saveFolder), false);
  await handlers.get('app:open-path')({ sender: fakeSender }, saveFolder);
  assert.equal(fs.existsSync(saveFolder), true);
  assert.deepEqual(opened, [saveFolder]);

  // Broken path / missing file must not throw synchronously from ipcMain.on.
  assert.doesNotThrow(() => listeners.get('app:grant-file')({ sender: fakeSender }, path.join(dir, 'does-not-exist.png')));
});

test('pin click-through reports hasClickThrough, refreshes tray, and unlockAll restores mouse events', (t) => {
  const dir = makeTmp(t);
  let trayRefreshes = 0;
  let ignored = false;
  let winClosed = null;
  const fakeWin = {
    webContents: { id: 7 },
    setAlwaysOnTop: () => {},
    setAspectRatio: () => {},
    setVisibleOnAllWorkspaces: () => {},
    setOpacity: () => {},
    setIgnoreMouseEvents: (v) => { ignored = v; },
    hasShadow: () => true,
    once: () => {},
    on: (ev, fn) => { if (ev === 'closed') winClosed = fn; },
    isDestroyed: () => false,
    close: () => winClosed?.(),
  };
  let lastMenuTemplate = null;
  const fakeCtx = {
    isMac: false,
    paths: { tmp: dir, captures: dir },
    settings: { get: () => 1 },
    newId: () => 'pin1',
    dataUrl: (f) => `kadr://app/__data__/${path.basename(f)}`,
    createWindow: () => fakeWin,
    t: (k) => k,
    handle: () => {},
    modules: { tray: { refresh: () => { trayRefreshes++; } } },
  };
  const pin = loadCjs('src/main/pin.js', {
    electron: {
      Menu: { buildFromTemplate: (tpl) => { lastMenuTemplate = tpl; return { popup: () => {} }; } },
      nativeImage: { createFromBuffer: () => ({ isEmpty: () => false, getSize: () => ({ width: 100, height: 80 }) }) },
      screen: { getCursorScreenPoint: () => ({ x: 0, y: 0 }), getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1000, height: 800 } }) },
    },
    './clip': {},
    './context': fakeCtx,
    './basics': { toBuffer: (b) => b, saveBytes: () => {} },
  });
  let menuHandler = null;
  fakeCtx.handle = (ch, fn) => { if (ch === 'pin:menu') menuHandler = fn; };
  pin.register();
  pin.create({ data: Buffer.from([1, 2, 3]), scale: 1 });
  assert.equal(pin.hasClickThrough(), false);
  menuHandler({ sender: { id: 7 } });
  const ctItem = lastMenuTemplate.find((i) => i.label === 'pin.clickThrough');
  assert.ok(ctItem);
  ctItem.click();
  assert.equal(ignored, true);
  assert.equal(pin.hasClickThrough(), true);
  assert.equal(trayRefreshes, 1);

  pin.unlockAll();
  assert.equal(ignored, false);
  assert.equal(pin.hasClickThrough(), false);
  assert.equal(trayRefreshes, 2);
});

test('editor pixelate conceals right and bottom edge pixels without transparent bleed', async () => {
  const { conceal } = await import('../src/renderer/editor/objects/effects.js');
  const drawCalls = [];
  const scratchCanvas = { tag: 'scratch' };
  const env = {
    target: { width: 100, height: 100 },
    offset: { x: 0, y: 0 },
    scratch: (_i, w, h) => ({
      canvas: { ...scratchCanvas, width: w, height: h },
      ctx: {
        imageSmoothingEnabled: false,
        imageSmoothingQuality: 'low',
        clearRect: () => {},
        drawImage: (...args) => drawCalls.push({ stage: 'down', args }),
      },
    }),
  };
  const ctx = {
    imageSmoothingEnabled: true,
    save: () => {},
    restore: () => {},
    beginPath: () => {},
    rect: () => {},
    clip: () => {},
    drawImage: (...args) => drawCalls.push({ stage: 'up', args }),
  };
  // 21x21 box touching right/bottom edges (79..100) where 21 % block !== 0.
  const obj = { type: 'conceal', x: 79, y: 79, w: 21, h: 21, mode: 'pixelate', textOnly: false, size: 'm', k: 1 };
  conceal.draw(ctx, obj, env);
  const down = drawCalls.find((c) => c.stage === 'down');
  const up = drawCalls.find((c) => c.stage === 'up');
  assert.ok(down && up);
  // Source rect sampled from target must stay strictly inside target bounds (79 + 21 === 100).
  assert.equal(down.args[1], 79);
  assert.equal(down.args[2], 79);
  assert.equal(down.args[3], 21);
  assert.equal(down.args[4], 21);
  // Destination rect must cover the full 21x21 box cleanly.
  assert.equal(up.args[7], 21);
  assert.equal(up.args[8], 21);
});

test('library.reserve serializes an early updateImage behind fast-path add', async (t) => {
  const dir = makeTmp(t);
  const { EventEmitter } = require('events');
  const fakeCtx = {
    paths: { library: dir, tmp: dir, appRoot: root },
    settings: { get: () => ({ enabled: true, maxItems: 50, keepDays: 0 }) },
    dataUrl: (f) => `kadr://app/__data__/${path.basename(f)}`,
    newId: () => 'reserved1',
    windowsOfKind: () => [],
    handle: () => {},
    on: () => {},
    notify: () => {},
    t: (k) => k,
    modules: {},
  };
  const library = loadCjs('src/main/library.js', {
    electron: {
      nativeImage: {
        createFromBuffer: (buf) => ({
          isEmpty: () => !buf?.length,
          getSize: () => ({ width: 4, height: 4 }),
          resize: () => ({ toJPEG: () => Buffer.from('thumb') }),
        }),
      },
      shell: {},
      screen: {},
    },
    './clip': {},
    './context': fakeCtx,
    './basics': { toBuffer: (b) => Buffer.from(b), startDrag: () => {} },
  });
  const slot = library.reserve('reserved1');
  const earlyEdit = library.updateImage('reserved1', Buffer.from('EDITED_PNG'), 0);
  await new Promise((r) => setTimeout(r, 15));
  await slot.commit(Buffer.from('ORIGINAL_PNG'), { scale: 1 });
  const updated = await earlyEdit;
  assert.deepEqual({ id: updated.id, version: updated.version }, { id: 'reserved1', version: 1 });
  assert.equal(fs.readFileSync(path.join(dir, 'reserved1.png'), 'utf8'), 'EDITED_PNG');
  await library.flush();
});

test('permissions spawns relauncher on will-quit, not on cancelled before-quit', () => {
  const { EventEmitter } = require('events');
  const app = Object.assign(new EventEmitter(), { isPackaged: true, quit: () => {} });
  let spawned = 0;
  const fakeCtx = {
    isMac: true,
    settings: { get: () => null, set: () => {} },
    notify: () => {},
    t: (k) => k,
    modules: {},
  };
  const perms = loadCjs(
    'src/main/permissions.js',
    {
      electron: { app, shell: { openExternal: () => {} }, systemPreferences: { getMediaAccessStatus: () => 'denied' } },
      child_process: { spawn: () => { spawned++; return { unref() {} }; } },
      './context': fakeCtx,
    },
    { process: { ...process, execPath: '/Applications/Kadr.app/Contents/MacOS/Kadr' } },
  );
  perms.register();
  app.emit('before-quit');
  assert.equal(spawned, 0, 'cancelled before-quit must not spawn relauncher');
  perms.quitApp();
  app.emit('browser-window-focus');
  app.emit('will-quit');
  assert.equal(spawned, 1, 'will-quit after focus reset should spawn relauncher');
});

test('shared recorder options format microphone lists consistently for Panel and Settings', async () => {
  const opts = await import('../src/renderer/recorder/shared/options.mjs');
  const formatted = opts.formatMicrophoneOptions(
    [
      { deviceId: 'default', kind: 'audioinput', label: 'Default - Studio Mic' },
      { deviceId: 'usb-1', kind: 'audioinput', label: '' },
    ],
    {
      defaultLabel: 'System default',
      unnamedLabel: (n) => `Microphone ${n}`,
      currentId: 'missing-device-id-12345',
      keepUnknownCurrent: true,
    },
  );
  assert.deepEqual(formatted, [
    ['default', 'System default — Studio Mic'],
    ['usb-1', 'Microphone 1'],
    ['missing-device-id-12345', 'missing-devi'],
  ]);
});

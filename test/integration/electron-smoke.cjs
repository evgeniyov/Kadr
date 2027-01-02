'use strict';
// Hidden real renderers, isolated userData, synthetic files and fake media devices only.
// Run explicitly on a machine with a graphical session: npm run test:electron.
const { app, session, nativeImage, dialog, globalShortcut, net, screen, shell } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert/strict');
const { spawnSync } = require('child_process');
const { once } = require('events');
const { ffmpegPath } = require('../../src/main/ffmpeg');
const root = path.resolve(__dirname, '../..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kadr-electron-smoke-'));
app.setPath('userData', path.join(tmp, 'profile'));
app.commandLine.appendSwitch('use-fake-device-for-media-stream');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
process.argv.push('--dev');
const protocol = require('../../src/main/protocol');
protocol.registerSchemeAsPrivileged();
let ctx;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(win, expression) {
  for (let i = 0; i < 150; i++) {
    if (await win.webContents.executeJavaScript(expression)) return;
    await wait(100);
  }
  throw new Error(`Renderer timed out: ${expression}`);
}

// Removes parts of the 2 s clip with the keyboard, undoes, plays over them and exports.
async function removeParts(win, clip) {
  const run = (body) => win.webContents.executeJavaScript(`(async () => {
    const video = document.querySelector('#video');
    const mod = { [kadr.platform === 'darwin' ? 'metaKey' : 'ctrlKey']: true };
    const key = (code, more) => window.dispatchEvent(new KeyboardEvent('keydown', { code, key: code.replace('Key', '').toLowerCase(), ...more }));
    const go = (time) => { video.currentTime = time; };
    const cuts = () => [...document.querySelectorAll('.timeline .cut')].map((n) => [n.style.left, n.style.width]);
    const clip = () => document.querySelector('#clip').textContent.match(/[\\d:.]+$/)?.[0];
    ${body}
  })()`);
  const states = await run(`
    go(0.4); key('KeyX');
    const marking = !document.querySelector('.timeline .marked').classList.contains('hidden');
    go(0.8); key('KeyX');
    go(1.6); key('KeyX'); go(1.2); key('KeyX');
    const both = [cuts().length, clip()];
    key('KeyZ', mod); const undone = [cuts().length, clip()];
    key('KeyZ', { ...mod, shiftKey: true }); const redone = [cuts().length, clip()];
    go(0.2); key('KeyI'); const trimmed = clip();
    key('KeyZ', mod);
    document.querySelector('.timeline .cut .restore').click(); const restored = [cuts(), clip()];
    key('KeyZ', mod);
    go(0); key('KeyX'); go(2); key('KeyX'); const refused = cuts().length;
    key('Escape', { key: 'Escape' });
    const cancelled = document.querySelector('.timeline .marked').classList.contains('hidden');
    return { marking, both, undone, redone, trimmed, restored, refused, cancelled, summary: document.querySelector('#summary').textContent };`);
  assert.deepEqual({ ...states, summary: undefined }, { marking: true, both: [2, '0:01.20'], undone: [1, '0:01.60'], redone: [2, '0:01.20'],
    trimmed: '0:01.00', restored: [[['60%', '20%']], '0:01.60'], refused: 2, cancelled: true, summary: undefined });
  assert(states.summary.includes('0:01.20') && states.summary.includes(ctx.t('recorder.editor.modeEncode')), states.summary);

  const seen = await run(`
    go(0);
    const times = [];
    video.playbackRate = 0.5;
    await video.play();
    for (const until = performance.now() + 6000; performance.now() < until && !video.paused; ) {
      times.push(video.currentTime);
      await new Promise((r) => setTimeout(r, 10));
    }
    video.pause();
    return times;`);
  // Playback reports time in steps, so a part may show for a moment before it is skipped.
  const inside = seen.filter((x) => (x > 0.55 && x < 0.79) || (x > 1.35 && x < 1.59));
  assert.deepEqual(inside, [], 'playback skips removed parts');
  assert(seen.some((x) => x > 0.8 && x < 1.2) && seen.some((x) => x > 1.6), `playback goes on after them: ${seen.at(-1)}`);

  // Drag the end of the first part from 0.8 s to 1.0 s, then take it back.
  const [x0, x1, y] = await run(`const r = document.querySelector('.timeline').getBoundingClientRect();
    return [r.left + r.width * 0.4 - 2, r.left + r.width * 0.5, r.top + r.height / 2].map(Math.round);`);
  win.webContents.sendInputEvent({ type: 'mouseDown', x: x0, y, button: 'left', clickCount: 1 });
  win.webContents.sendInputEvent({ type: 'mouseMove', x: x1, y, button: 'left', modifiers: ['leftButtonDown'] });
  win.webContents.sendInputEvent({ type: 'mouseUp', x: x1, y, button: 'left', clickCount: 1 });
  await until(win, `!document.querySelector('.timeline').classList.contains('dragging') && Math.abs(parseFloat(document.querySelector('.timeline .cut').style.width) - 30) < 0.5`);
  assert.equal(await run(`key('KeyZ', mod); return clip();`), '0:01.20', 'one drag is one undo step');

  await run(`key('KeyS', { ...mod, key: 's' });`);
  await until(win, `!document.querySelector('#done').classList.contains('hidden')`);
  const file = fs.readdirSync(tmp).find((n) => n.startsWith('fixture (') && n.endsWith('.mp4'));
  const info = await require('../../src/main/recording/post').probe(path.join(tmp, file));
  assert.equal(info.durationMs, 1200);
  assert.deepEqual(fs.readdirSync(tmp).filter((n) => n.includes('.part.')), []);
  assert(fs.existsSync(clip));
  console.log('PASS removed parts: keys, undo, restore, skipping playback and export');
}

async function editorRegressions(png, prepared) {
  const library = ctx.modules.library.openWindow();
  await until(library, '!!window.kadr');
  const item = await ctx.modules.library.add(png);
  async function openItem() {
    await library.webContents.executeJavaScript(`kadr.invoke('library:open', ${JSON.stringify(item.id)})`);
    const win = ctx.windowsOfKind('editor').at(-1);
    await until(win, '!!window.__editor');
    return win;
  }
  const first = await openItem();
  const stale = await openItem();
  const notifications = [];
  const notify = ctx.notify;
  ctx.notify = (...args) => notifications.push(args);
  let restoredPixel, separateCopy, copies, conflictNotice;
  try {
    assert(await first.webContents.executeJavaScript(`(() => {
      const { app, output } = window.__editor;
      const mark = app.newObject('rect', 0, 0, { rectFill: 'solid', color: '#000000' });
      app.doc.add(Object.assign(mark, { w: 1, h: 1 }));
      return output.save();
    })()`));
    const pixel = (file) => Array.from(nativeImage.createFromPath(file).toBitmap().subarray(0, 4));
    assert.deepEqual(pixel(item.path), [0, 0, 0, 255]);
    assert(await stale.webContents.executeJavaScript('window.__editor.output.save()'));
    restoredPixel = pixel(item.path);
    const list = () => library.webContents.executeJavaScript("kadr.invoke('library:list')");
    const copy = (await list()).find(({ id }) => id !== item.id);
    separateCopy = copy && pixel(copy.path);
    assert(await stale.webContents.executeJavaScript('window.__editor.output.save()'));
    copies = (await list()).length;
    conflictNotice = notifications.some(([title]) => title === ctx.t('editor.libraryConflict.title'));
  } finally {
    ctx.notify = notify;
  }

  const edit = "window.__editor.app.setBackdrop({ enabled: true, padding: 8 }); window.__editor.app.dirty";
  const prompts = [];
  const showMessageBox = dialog.showMessageBox;
  const clip = require('../../src/main/clip');
  const writeImage = clip.writeImage;
  let clipboardImage;
  let libraryStayedOpen, captureStayedOpen;
  let onPrompt;
  function closeOrCancel(win) {
    return new Promise((resolve) => {
      const onClosed = () => resolve(false);
      win.once('closed', onClosed);
      onPrompt = () => {
        win.removeListener('closed', onClosed);
        resolve(true);
      };
      win.close();
    });
  }
  dialog.showMessageBox = async (win) => {
    prompts.push(win);
    onPrompt();
    return { response: 2 };
  };
  clip.writeImage = async (data) => { clipboardImage = nativeImage.createFromBuffer(data).getSize(); };
  try {
    assert(await stale.webContents.executeJavaScript(edit));
    libraryStayedOpen = await closeOrCancel(stale);
    assert(await prepared.webContents.executeJavaScript(edit));
    captureStayedOpen = await closeOrCancel(prepared);
    if (captureStayedOpen) {
      const closed = once(prepared, 'closed');
      await prepared.webContents.executeJavaScript("window.__editor.actions.escape()");
      await closed;
    }
  } finally {
    clip.writeImage = writeImage;
    dialog.showMessageBox = showMessageBox;
  }
  console.log('Library close kept edits:', libraryStayedOpen, 'Capture close kept edits:', captureStayedOpen);
  console.log('Original pixel after stale save:', restoredPixel, 'New copy pixel:', separateCopy);
  assert.deepEqual(restoredPixel, [0, 0, 0, 255]);
  assert.deepEqual(separateCopy, [0, 0, 255, 255]);
  assert.equal(copies, 2);
  assert.equal(conflictNotice, true);
  assert.deepEqual(prompts, [stale, prepared]);
  assert.equal(libraryStayedOpen, true);
  assert.equal(captureStayedOpen, true);
  assert.deepEqual(clipboardImage, { width: 18, height: 18 });
  console.log('PASS stale library save forks once, dirty capture/library close asks, Esc copies and closes');
}

// Edits library images in real windows, reopens them and compares every pixel with the flat PNG.
async function editorLayers() {
  ctx.settings.set({ library: { enabled: true }, editor: { backdrop: { enabled: false } } });
  const library = ctx.modules.library.openWindow();
  await until(library, '!!window.kadr');
  const clip = require('../../src/main/clip');
  const { writeImage } = clip;
  clip.writeImage = async () => {};
  const js = (win, body) => win.webContents.executeJavaScript(`(async () => {
    const { app, output, actions } = window.__editor;
    const add = (type, props, at) => {
      const o = Object.assign(app.newObject(type, at.x || 0, at.y || 0, props), at);
      app.doc.add(o);
      app.commit();
      return o;
    };
    ${body}
  })()`);
  const open = async (id) => {
    await library.webContents.executeJavaScript(`kadr.invoke('library:open', ${JSON.stringify(id)})`);
    const win = ctx.windowsOfKind('editor').at(-1);
    await until(win, '!!window.__editor');
    return win;
  };
  // Esc in the editor: copy, store in the library, close.
  const copyAndClose = async (win) => {
    const closed = once(win, 'closed');
    await js(win, 'app.select(null); actions.escape();');
    await closed;
  };
  // A light page with thin dark "secret" lines at 60,60 - 160,100 and stripes to tell positions apart.
  const page = async (win) => js(win, `
    const c = document.createElement('canvas');
    c.width = 400; c.height = 240;
    const g = c.getContext('2d');
    g.fillStyle = '#f4f1ea'; g.fillRect(0, 0, 400, 240);
    for (let x = 0; x < 400; x += 20) { g.fillStyle = 'hsl(' + x + ' 60% 60%)'; g.fillRect(x, 180, 10, 40); }
    g.fillStyle = '#123456'; for (let x = 60; x < 160; x += 3) g.fillRect(x, 60, 1, 40);
    app.doc.setBase(c);
    app.commit();`);
  const state = (win) => js(win, `
    const res = await fetch(app.params.imageUrl);
    const flat = await createImageBitmap(await res.blob());
    const now = output.renderCanvas();
    const pixels = (img) => {
      const c = document.createElement('canvas');
      c.width = img.width; c.height = img.height;
      const g = c.getContext('2d', { willReadFrequently: true });
      g.drawImage(img, 0, 0);
      return g.getImageData(0, 0, c.width, c.height).data;
    };
    const a = pixels(flat), b = pixels(now);
    let diff = flat.width === now.width && flat.height === now.height ? 0 : 255;
    for (let i = 0; !diff && i < a.length; i++) if (Math.abs(a[i] - b[i]) > 2) diff = Math.abs(a[i] - b[i]);
    return { diff, size: [now.width, now.height], types: app.doc.objects.map((o) => o.type), backdrop: !!app.backdrop.enabled,
      dirty: app.dirty, canUndo: app.history.canUndo, scale: app.doc.scale };`);
  const folder = (id) => path.join(ctx.paths.library, `${id}.layers`);
  // Does any stored file still show the colour of these lines?
  const secretIn = (dir) => fs.readdirSync(dir).filter((name) => name.endsWith('.png')).some((name) => {
    const bitmap = nativeImage.createFromPath(path.join(dir, name)).toBitmap();
    for (let i = 0; i < bitmap.length; i += 4) if (bitmap[i] === 0x56 && bitmap[i + 1] === 0x34 && bitmap[i + 2] === 0x12) return true;
    return false;
  });
  const blank = nativeImage.createFromBitmap(Buffer.alloc(16, 255), { width: 2, height: 2 }).toPNG();
  async function edit(setup) {
    ctx.settings.set({ editor: { backdrop: { enabled: false } } });
    const { id } = await ctx.modules.library.add(blank, { scale: 2 });
    const win = await open(id);
    await page(win);
    await js(win, setup);
    await copyAndClose(win);
    return { id, win: await open(id) };
  }
  const backdrop = "app.setBackdrop({ enabled: true, type: 'gradient', gradient: 3, padding: 30, innerRadius: 12, autocrop: false });";

  try {
    const { id, win } = await edit(`
      ${backdrop}
      add('arrow', { color: '#FF3B30' }, { x1: 40, y1: 150, x2: 200, y2: 120, mx: 120, my: 135 });
      add('text', { color: '#0A84FF' }, { x: 210, y: 40, text: 'Movable text' });
      add('counter', {}, { x: 300, y: 150 });
      const photo = document.createElement('canvas');
      photo.width = 40; photo.height = 30;
      photo.getContext('2d').fillStyle = '#00aa55';
      photo.getContext('2d').fillRect(0, 0, 40, 30);
      add('image', { asset: app.doc.addAsset(photo) }, { x: 250, y: 90, w: 80, h: 60 });`);
    let seen = await state(win);
    assert.deepEqual(seen, { diff: seen.diff, size: [520, 360], types: ['image', 'arrow', 'text', 'counter'], backdrop: true, dirty: false, canUndo: false, scale: 2 });
    assert(seen.diff <= 2, `reopened image differs from the PNG by ${seen.diff}`);
    // KADR_SMOKE_SHOTS=<folder> keeps pictures of the window for a look.
    const shot = async (name) => {
      if (!process.env.KADR_SMOKE_SHOTS) return;
      fs.mkdirSync(process.env.KADR_SMOKE_SHOTS, { recursive: true });
      fs.writeFileSync(path.join(process.env.KADR_SMOKE_SHOTS, name), (await win.webContents.capturePage(undefined, { stayHidden: true })).toPNG());
    };
    await shot('reopened.png');
    ctx.settings.set({ editor: { backdrop: { enabled: true } } });
    await js(win, "app.select(app.doc.objects.find((o) => o.type === 'arrow').id); app.nudgeSelected(60, 40); app.setBackdrop({ enabled: false });");
    await wait(500); // longer than the delay before settings are written
    assert.equal(ctx.settings.get('editor.backdrop.enabled'), true, 'an old image does not change the default for new captures');
    await shot('changed.png');
    const moved = await js(win, "return app.doc.objects.find((o) => o.type === 'arrow').x1;");
    await copyAndClose(win);
    const again = await open(id);
    seen = await state(again);
    assert.deepEqual([seen.size, seen.backdrop, seen.types.length], [[400, 240], false, 4]);
    assert(seen.diff <= 2);
    assert.equal(moved, 100);
    assert.equal(await js(again, "return app.doc.objects.find((o) => o.type === 'arrow').x1;"), moved);
    again.destroy();
    console.log('PASS library image reopens with its objects and backdrop, is changed and stored again');

    // What is under a conceal object is baked, the rest stays editable and looks the same.
    const secret = '{ x: 50, y: 50, w: 120, h: 60 }';
    const cases = {
      pixelate: [`add('conceal', { concealType: 'pixelate' }, ${secret}); add('arrow', {}, { x1: 40, y1: 150, x2: 200, y2: 120, mx: 120, my: 135 });`, ['arrow'], false],
      'pixelate with a backdrop': [`${backdrop} add('conceal', { concealType: 'pixelate' }, ${secret}); add('text', {}, { x: 60, y: 60, text: 'note' });`, ['text'], true],
      'blur with a backdrop': [`${backdrop} add('conceal', { concealType: 'blur' }, ${secret}); add('text', {}, { x: 60, y: 60, text: 'note' });`, ['text'], true],
      'erase, pending text recognition': [`${backdrop} add('conceal', { concealType: 'erase-text' }, ${secret}); add('oval', {}, { x: 60, y: 60, w: 50, h: 30 });`, ['oval'], true],
      'counters on both sides': [`add('counter', {}, { x: 300, y: 60 }); app.doc.add(Object.assign(app.newObject('conceal', 0, 0, { concealType: 'erase' }), ${secret}), 1); add('counter', {}, { x: 340, y: 60 });`, ['counter'], false],
      'spotlights on both sides': [`${backdrop} add('spotlight', {}, { x: 20, y: 20, w: 200, h: 140 }); add('conceal', { concealType: 'erase' }, ${secret}); add('spotlight', {}, { x: 240, y: 20, w: 90, h: 90 }); add('line', {}, { x1: 10, y1: 10, x2: 90, y2: 30 });`, ['line'], null],
      'blur across the edge of the image': [`${backdrop} add('conceal', { concealType: 'blur' }, { x: -20, y: 40, w: 200, h: 80 }); add('line', {}, { x1: -20, y1: 10, x2: 90, y2: 30 });`, ['line'], null],
      'arrow into the padding below a conceal': [`${backdrop} app.doc.add(Object.assign(app.newObject('arrow', 0, 0), { x1: -25, y1: 10, x2: 200, y2: 120, mx: 87, my: 65 }), 0); app.doc.add(Object.assign(app.newObject('conceal', 0, 0, { concealType: 'erase' }), ${secret}), 1); add('line', {}, { x1: 10, y1: 10, x2: 90, y2: 30 });`, ['line'], null],
      'auto-crop': [`${backdrop} app.setBackdrop({ autocrop: true }); add('conceal', { concealType: 'erase' }, ${secret}); add('line', {}, { x1: 10, y1: 10, x2: 90, y2: 30 });`, ['line'], null],
    };
    for (const [name, [setup, types, hasBackdrop]] of Object.entries(cases)) {
      const h = await edit(setup);
      const now = await state(h.win);
      console.log(`${name}: difference ${now.diff}, backdrop ${now.backdrop}`);
      assert(now.diff <= 2, `${name}: reopened image differs by ${now.diff}`);
      assert.deepEqual(now.types, types, name);
      if (hasBackdrop !== null) assert.equal(now.backdrop, hasBackdrop, name);
      assert.equal(secretIn(folder(h.id)), false, name);
      h.win.destroy();
    }
    // A backdrop picture is stored as the user's own file.
    const photo = path.join(ctx.paths.userData, 'photo.jpg');
    fs.writeFileSync(photo, nativeImage.createFromPath(path.join(folder(id), 'base.png')).toJPEG(80));
    const pictured = await edit(`await app.loadBackdropImage(${JSON.stringify(ctx.dataUrl(photo))});
      app.setBackdrop({ enabled: true, type: 'image', padding: 30 });`);
    assert.deepEqual(fs.readFileSync(path.join(folder(pictured.id), 'backdrop.png')), fs.readFileSync(photo));
    seen = await state(pictured.win);
    assert.deepEqual([seen.diff, seen.backdrop, seen.types], [0, true, []]);
    pictured.win.destroy();
    const plain = await edit("add('line', {}, { x1: 10, y1: 10, x2: 90, y2: 30 });");
    assert.equal(secretIn(folder(plain.id)), true, 'the same lines without a conceal object is found');
    plain.win.destroy();
    console.log('PASS concealed pixels are in none of the stored files and the reopened image looks the same');

    // Only a conceal object: nothing is left to edit, and the default backdrop stays away.
    const flat = await edit(`add('conceal', { concealType: 'erase' }, ${secret});`);
    assert(!fs.existsSync(folder(flat.id)));
    flat.win.destroy();
    ctx.settings.set({ editor: { backdrop: { enabled: true } } });
    flat.win = await open(flat.id);
    seen = await state(flat.win);
    assert.deepEqual([seen.diff, seen.size, seen.types, seen.backdrop, seen.dirty], [0, [400, 240], [], false, false]);
    flat.win.destroy();
    console.log('PASS flat edited image opens without the default backdrop');
  } finally {
    clip.writeImage = writeImage;
    ctx.settings.set({ library: { enabled: false }, editor: { backdrop: { enabled: false } } });
  }
}

async function libraryRecordings(clip) {
  const video = path.join(tmp, 'Synthetic recording.mp4');
  fs.copyFileSync(clip, video);
  const original = fs.readFileSync(video);
  ctx.settings.set({ library: { enabled: true } });
  const library = ctx.modules.library.openWindow();
  const js = (code) => library.webContents.executeJavaScript(code);
  try {
    const { id } = await ctx.modules.library.addRecording(video, await ctx.modules.recording._dev.probe(video));
    await js(`document.querySelector('[data-kind="recordings"]').click()`);
    await until(library, `document.querySelectorAll('.tile').length === 1 && document.querySelector('.thumb img')?.naturalWidth === 160`);
    assert.equal(await js(`document.querySelector('.duration').textContent`), '0:02');
    assert.equal(await js(`document.querySelectorAll('.tile .play').length`), 1);
    for (const channel of ['copy', 'pin']) assert(await js(`kadr.invoke('library:${channel}', '${id}').then(() => false, () => true)`));

    await js(`document.querySelector('.tile').click()`);
    const key = (init) => js(`dispatchEvent(new KeyboardEvent('keydown', ${JSON.stringify(init)}))`);
    await key({ key: 'Backspace' });
    await until(library, `!document.querySelector('.tile') && !!document.querySelector('.undo button')`);
    await key({ key: 'я', code: 'KeyZ', metaKey: true });
    await until(library, `document.querySelectorAll('.tile').length === 1`);

    assert.equal(await js(`kadr.invoke('library:open', '${id}')`), true);
    const editors = [...ctx.registry.values()].filter((r) => r.page === 'recorder/editor' && r.params.file === video);
    assert.equal(editors.length, 1);
    editors[0].win.destroy();
    assert.deepEqual(fs.readFileSync(video), original);
    fs.unlinkSync(video);
    assert.equal(await js(`kadr.invoke('library:open', '${id}')`), false);
    await until(library, `!!document.querySelector('.tile.gone .missing')`);
  } finally {
    ctx.settings.set({ library: { enabled: false } });
  }
  console.log('PASS recording in the library: poster, filter, undo, open, missing file');
}

// The editor window with a fake recogniser: choose, cancel, correct a line, cut, burn, export.
async function subtitleLines() {
  if (process.platform !== 'darwin') return;
  const { subtitles } = require('../../src/main/native');
  const real = { ...subtitles };
  const video = path.join(tmp, 'speech.mp4');
  const made = spawnSync(ffmpegPath(), ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=640x360:r=5:d=4', '-f', 'lavfi', '-i', 'sine=d=4', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', video], { timeout: 20000 });
  assert.equal(made.status, 0, made.stderr?.toString());
  const modes = [];
  subtitles.locales = async () => ({ ru: 'ready', en: 'ready' });
  subtitles.transcribe = async ({ language }, { signal, onProgress }) => {
    onProgress({ phase: 'recognize', fraction: 0.5 });
    if (modes.push(language) === 1) await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    return [[0.4, 0.8, 'One.'], [2, 2.5, 'Two'], [2.5, 3, 'words']].map(([start, end, text]) => ({ start, end, text }));
  };
  const win = await ctx.modules.recording.openVideoEditor(video);
  const js = (code) => win.webContents.executeJavaScript(`(() => { const $ = (s) => document.querySelector(s); ${code} })()`);
  try {
    await until(win, `!!document.querySelector('#subtitles:not([hidden]) button') && document.querySelector('#video').readyState >= 1`);
    await js(`$('#subtitles button').click(); $('.subtitle-controls .btn').click();`);
    await until(win, `document.querySelector('#subtitles progress')?.value === 0.5`);
    assert.equal(await js(`return $('#export-new').disabled`), true);
    await js(`$('.subtitle-controls .btn:last-child').click()`);
    await until(win, `document.querySelector('#subtitles [role=status]').textContent === ${JSON.stringify(ctx.t('recorder.subtitles.cancelled'))}`);
    await js(`$('.subtitle-controls .btn').click()`);
    await until(win, `document.querySelectorAll('.subtitle-list li').length === 2`);
    await js(`const text = $('.subtitle-list textarea'); text.value = 'Corrected'; text.dispatchEvent(new Event('input'));
      const end = document.querySelectorAll('.subtitle-list input')[3]; end.value = '3.2'; end.dispatchEvent(new Event('change')); // the line keeps all its text
      $('.subtitle-burn input').click();
      for (const at of [1, 2.4]) { $('#video').currentTime = at; window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyX', key: 'x' })); }
      $('#export-new').click();`);
    await until(win, `!document.querySelector('#done').classList.contains('hidden')`);
  } finally {
    Object.assign(subtitles, real);
    win.destroy();
  }
  const srt = fs.readdirSync(tmp).find((name) => name.startsWith('speech') && name.endsWith('.srt'));
  assert.equal(fs.readFileSync(path.join(tmp, srt), 'utf8'), '1\n00:00:00,400 --> 00:00:01,000\nCorrected\n\n2\n00:00:01,000 --> 00:00:01,800\nTwo words\n\n');
  const box = (at) => spawnSync(ffmpegPath(), ['-loglevel', 'error', '-ss', String(at), '-i', path.join(tmp, srt.replace('.srt', '.mp4')), '-frames:v', '1', '-vf', 'crop=60:40:290:295,scale=1:1:flags=area,format=rgb24', '-f', 'rawvideo', 'pipe:1'], { timeout: 20000 }).stdout[2];
  assert(box(0.1) > 200 && box(0.7) < 200, `burned line: blue ${box(0.1)} before it, ${box(0.7)} under it`);
  assert(!fs.readdirSync(ctx.paths.tmp).some((name) => name.startsWith('subtitles-')));
  console.log('PASS subtitles: progress, cancel, correction, cut, burned lines and SRT');
}

async function languagePacks() {
  // One small made-up pack instead of Mozilla's storage.
  const { createHash } = require('node:crypto');
  const { gzipSync } = require('node:zlib');
  const models = Object.fromEntries([['uk', 'en'], ['en', 'uk']].map(([sourceLanguage, targetLanguage]) => [`${sourceLanguage}-${targetLanguage}`, [{
    sourceLanguage, targetLanguage, releaseStatus: 'Release',
    files: { model: { path: 'model', uncompressedSize: 5e7, uncompressedHash: createHash('sha256').update('model').digest('hex') }, lexicalShortlist: { path: 'lex' }, vocab: { path: 'vocab' } },
  }]]));
  const { net } = require('electron');
  const realFetch = net.fetch;
  net.fetch = async (url, options) => {
    if (url.endsWith('/models.json')) return Response.json({ baseUrl: 'https://models.test', models });
    if (!url.startsWith('https://models.test/')) return realFetch.call(net, url, options);
    const body = gzipSync(url.split('/').at(-1));
    return new Response(body, { headers: { 'content-length': String(body.length) } });
  };
  ctx.modules.translate = require('../../src/main/translate');
  ctx.modules.translate.register();
  const row = (code) => `[...document.querySelectorAll('[data-name]')].find((r) => r.dataset.name.startsWith('${code} '))`;
  const press = (code) => `(${row(code)}).querySelector('button').click()`;
  const packFile = path.join(ctx.paths.userData, 'translation', 'uk', 'pack.json');
  const settings = ctx.createWindow('settings', { show: false, params: { tab: 'translate' } });
  try {
    await until(settings, `!!(${row('uk')})`);
    const js = (code) => settings.webContents.executeJavaScript(code);
    assert.equal(await js("document.querySelector('select').value"), 'ru');
    await js("{ const s = document.querySelector('select'); s.value = 'uk'; s.dispatchEvent(new Event('change')); }");
    for (let i = 0; i < 50 && ctx.settings.get('translateTo') !== 'uk'; i++) await wait(50);
    assert.equal(ctx.settings.get('translateTo'), 'uk');
    await js(press('uk'));
    await until(settings, `!!${row('uk')}.querySelector('.perm.ok')`);
    assert(fs.existsSync(packFile));
    await js(press('de'));
    await until(settings, `!!document.querySelector('.toast') && ${row('de')}.querySelectorAll('button').length === 1`);
    await js("{ const f = document.querySelector('[type=search]'); f.value = 'uk'; f.dispatchEvent(new Event('input')); }");
    assert.equal(await js("[...document.querySelectorAll('[data-name]:not(.hidden)')].length"), 1);
    await js(press('uk'));
    await until(settings, `!${row('uk')}.querySelector('.perm.ok')`);
    assert(!fs.existsSync(packFile));
  } finally {
    settings.destroy();
    net.fetch = realFetch;
    ctx.settings.set({ translateTo: 'ru' });
  }
  console.log('PASS language packs are downloaded, found and deleted in the settings');
}

async function recordingResolution() {
  const recorder = ctx.modules.recording;
  Object.assign(recorder._dev.options, {
    fakeSources: true, fakeDevices: true, permissions: { screen: 'granted', microphone: 'granted' },
  });
  ctx.settings.set({ recording: {
    saveFolder: path.join(tmp, 'video'), afterRecording: 'none', indicator: 'none',
    mic: false, systemAudio: false, countdown: 0,
  } });
  const selector = "document.querySelector('#recording-resolution')";
  const choose = (win, value) => win.webContents.executeJavaScript(`{
    const select = ${selector};
    select.value = '${value}';
    select.dispatchEvent(new Event('change'));
  }`);
  const panel = recorder.openPanel();
  await until(panel, `${selector}?.value === 'original'`);
  const settings = ctx.createWindow('settings', { show: false, params: { tab: 'recording' } });
  await until(settings, `${selector}?.value === 'original'`);
  await choose(settings, 720);
  await until(panel, `${selector}?.value === '720'`);
  await choose(panel, 1080);
  await until(settings, `${selector}?.value === '1080'`);

  async function record(opts, expected) {
    const started = new Promise((resolve) => {
      function onState({ status }) {
        if (status !== 'recording' && status !== 'idle') return;
        recorder.events.off('state', onState);
        resolve(status);
      }
      recorder.events.on('state', onState);
    });
    assert.deepEqual(await recorder._dev.start(opts), { ok: true });
    assert.equal(await started, 'recording');
    await wait(800);
    const saved = await recorder.stop();
    assert.equal(saved?.raw, false);
    assert.deepEqual([saved.width, saved.height], expected);
    console.log('PASS recorded', opts.mode, saved.video, saved.width, saved.height);
  }
  await record({ mode: 'screen', testDisplay: { width: 1440, height: 900, scaleFactor: 2 } }, [1728, 1080]);
  await record({ mode: 'window', testDisplay: { width: 480, height: 320 } }, [480, 320]);
  await record({
    mode: 'region', resolution: 480, format: 'webm',
    testDisplay: { width: 960, height: 640, scaleFactor: 2 },
    region: { displayId: screen.getPrimaryDisplay().id, x: 80, y: 40, width: 480, height: 320 },
  }, [720, 480]);
  settings.destroy();
}

// The dot opens under the pointer, folds when it leaves, and clicks on it draw no ring.
async function recordingDot() {
  const recorder = ctx.modules.recording;
  ctx.settings.set({ recording: { indicator: 'dot', indicatorPosition: 'top-right' } });
  const cursor = screen.getCursorScreenPoint;
  const started = new Promise((resolve) => recorder.events.on('state', (s) => s.status === 'recording' && resolve()));
  assert.deepEqual(await recorder._dev.start({ mode: 'screen', testDisplay: { width: 640, height: 400 } }), { ok: true });
  await started;
  try {
    const { controls } = recorder._dev.session();
    const { workArea } = screen.getPrimaryDisplay();
    const b = controls.getBounds();
    assert.deepEqual([b.x + b.width, b.y], [workArea.x + workArea.width, workArea.y]);
    await until(controls, "document.body.classList.contains('folded')");
    screen.getCursorScreenPoint = () => ({ x: b.x + b.width - 25, y: b.y + 25 });
    await controls.webContents.executeJavaScript("document.querySelector('#led').dispatchEvent(new MouseEvent('mousemove', { bubbles: true }))");
    await wait(400);
    assert.equal(await controls.webContents.executeJavaScript("document.body.classList.contains('folded')"), false);
    assert.equal(require('../../src/main/recording/windows').overControls(controls), true);
    screen.getCursorScreenPoint = () => ({ x: b.x - 200, y: b.y + 300 });
    await until(controls, "document.body.classList.contains('folded')");
    assert.equal(require('../../src/main/recording/windows').overControls(controls), false);
  } finally {
    screen.getCursorScreenPoint = cursor;
    await recorder.cancel();
    ctx.settings.set({ recording: { indicator: 'none' } });
  }
  console.log('PASS the recording dot opens under the pointer and folds again');
}

// Fake clicks on the synthetic source: the ring sits on the click, grows, fades and is gone
// at the end, also when the source stops delivering frames. Uses the settings of recordingResolution.
async function clickRings() {
  const recorder = ctx.modules.recording;
  const { x, y } = screen.getPrimaryDisplay().bounds;
  const testDisplay = { width: 960, height: 640, scaleFactor: 1 };
  const region = { displayId: screen.getPrimaryDisplay().id, x: 80, y: 40, width: 800, height: 560 };
  const window = { x: x + 300, y: y + 200, width: 480, height: 320 }; // half the size of the picture
  for (const [name, opts, click, size, at] of [
    ['screen', { mode: 'screen' }, [600, 200], [960, 640], [600, 200]],
    ['still screen', { mode: 'screen', testStillAfterMs: 500 }, [600, 200], [960, 640], [600, 200]],
    ['still region', { mode: 'region', region, testStillAfterMs: 500 }, [600, 200], [800, 560], [520, 160]],
    ['still region, smaller', { mode: 'region', region, resolution: 480, testStillAfterMs: 500 }, [600, 200], [686, 480], [445.9, 137.1]],
    ['still window', { mode: 'window', testStillAfterMs: 500 }, [600, 300], [960, 640], [600, 200]],
    ['option off', { mode: 'screen', highlightClicks: false }, [600, 200], [960, 640], null],
  ]) {
    const recording = new Promise((resolve) => {
      const onState = ({ status }) => { if (status === 'recording') { recorder.events.off('state', onState); resolve(); } };
      recorder.events.on('state', onState);
    });
    assert.deepEqual(await recorder._dev.start({ highlightClicks: true, resolution: 'original', format: 'mp4', testDisplay, ...opts }), { ok: true });
    await recording;
    const { worker, fakeClicks } = recorder._dev.session();
    // Counts frames whose pixels were copied after the capture, and notes when the last frame was sent.
    await worker.webContents.executeJavaScript(`{
      const Native = VideoFrame;
      window.copies = 0;
      window.sentAt = performance.now();
      const write = WritableStreamDefaultWriter.prototype.write;
      WritableStreamDefaultWriter.prototype.write = function (frame) { sentAt = performance.now(); return write.call(this, frame); };
      window.VideoFrame = new Proxy(Native, { construct(T, args) { if (ArrayBuffer.isView(args[0])) copies++; return Reflect.construct(T, args); } });
      const draw = OffscreenCanvasRenderingContext2D.prototype.drawImage;
      OffscreenCanvasRenderingContext2D.prototype.drawImage = function (...args) { copies++; return draw.apply(this, args); };
    } 0`);
    await wait(900);
    fakeClicks.emit({ x: x + click[0], y: y + click[1], window });
    await wait(1000);
    // On a still picture only the ring sends frames. A slow machine sends the last one late.
    if (opts.testStillAfterMs) await until(worker, 'performance.now() - sentAt > 500');
    const copies = await worker.webContents.executeJavaScript('copies');
    const saved = await recorder.stop();
    assert.deepEqual([saved.width, saved.height], size, name);
    assert.equal(saved.clicks.length, 1, `${name}: the click is stored`);
    if (!at) {
      assert.equal(copies, 0, 'without the option no frame is copied');
      continue;
    }
    const [w, h] = size;
    const decoded = spawnSync(ffmpegPath(), ['-hide_banner', '-loglevel', 'error', '-i', saved.path, '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { timeout: 20000, maxBuffer: 2 ** 30 });
    assert.equal(decoded.status, 0, decoded.stderr?.toString());
    const rings = [];
    let last = null;
    for (let start = 0; start < decoded.stdout.length; start += w * h * 3) {
      last = null;
      const [left, top] = at.map((v) => Math.round(v) - 40);
      // The click is on the green quarter: yellow differs from it, and from the white box, in red and blue.
      for (let py = top; py < top + 80; py++) for (let px = left; px < left + 80; px++) {
        const o = start + (py * w + px) * 3;
        if (decoded.stdout[o] < 130 || decoded.stdout[o + 2] > 110) continue;
        last ??= { x0: px, x1: px, y0: py, y1: py, red: 0 };
        last = { x0: Math.min(last.x0, px), x1: Math.max(last.x1, px), y0: Math.min(last.y0, py), y1: Math.max(last.y1, py), red: Math.max(last.red, decoded.stdout[o]) };
      }
      if (last) rings.push(last);
    }
    // About 18 at full speed; a CI machine with a software encoder has drawn only 6.
    assert(rings.length >= 4, `${name}: ${rings.length} frames with a ring`);
    assert.equal(last, null, `${name}: a ring is left at the end`);
    // A software encoder can show traces of the last ring for a moment: they no longer fade.
    const fading = rings.filter((r, i) => !i || r.red < rings[i - 1].red - 3);
    const middle = fading[Math.floor(fading.length / 2)];
    // The software encoder, used for odd sizes, moves the whole picture by a pixel.
    assert(Math.abs((middle.x0 + middle.x1 + 1) / 2 - at[0]) <= 2 && Math.abs((middle.y0 + middle.y1 + 1) / 2 - at[1]) <= 2, `${name}: ${JSON.stringify(middle)}`);
    assert(middle.x1 - middle.x0 > rings[0].x1 - rings[0].x0 + 6, `${name}: the ring grows`);
    assert(rings.at(-1).red < rings[1].red - 40, `${name}: the ring fades`);
  }
  console.log('PASS click rings: position, growth and fade; no copied frames with the option off');
}

// A recording with a pause between two clicks: their stored times against the frames that show the
// rings, then the zoom in a real editor window and in the file that Save As writes.
async function recordingClickZoom() {
  const recorder = ctx.modules.recording;
  const { x, y } = screen.getPrimaryDisplay().bounds;
  const [w, h] = [640, 360];
  const recording = new Promise((resolve) => {
    const onState = ({ status }) => { if (status === 'recording') { recorder.events.off('state', onState); resolve(); } };
    recorder.events.on('state', onState);
  });
  assert.deepEqual(await recorder._dev.start({ mode: 'screen', format: 'mp4', highlightClicks: true, resolution: 'original', testDisplay: { width: w, height: h, scaleFactor: 1 } }), { ok: true });
  await recording;
  const { fakeClicks } = recorder._dev.session();
  await wait(1000);
  fakeClicks.emit({ x: x + 400, y: y + 90 });
  await wait(700);
  recorder.pause();
  fakeClicks.emit({ x: x + 100, y: y + 100 });
  await wait(1500);
  recorder.resume();
  await wait(700);
  fakeClicks.emit({ x: x + 480, y: y + 135 });
  await wait(2500);
  const saved = await recorder.stop();
  assert.deepEqual(saved.clicks.map((c) => [c.x, c.y]), [[0.625, 0.25], [0.75, 0.375]]);

  const frames = (file) => {
    const r = spawnSync(ffmpegPath(), ['-hide_banner', '-loglevel', 'error', '-i', file, '-vf', 'fps=60', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { timeout: 20000, maxBuffer: 2 ** 30 });
    assert.equal(r.status, 0, r.stderr?.toString());
    return Array.from({ length: r.stdout.length / (w * h * 3) }, (_, i) => r.stdout.subarray(i * w * h * 3, (i + 1) * w * h * 3));
  };
  // The rings are yellow on the green quarter.
  const shown = frames(saved.path);
  const late = saved.clicks.map((c) => {
    const [cx, cy] = [Math.round(c.x * w), Math.round(c.y * h)];
    const first = shown.findIndex((f) => {
      for (let py = cy - 24; py < cy + 24; py++) for (let px = cx - 24; px < cx + 24; px++) {
        const o = (py * w + px) * 3;
        if (f[o] > 130 && f[o + 1] > 130 && f[o + 2] < 110) return true;
      }
      return false;
    });
    assert(first > 0, 'a ring is visible');
    return first / 60 - c.time;
  });
  console.log(`rings appear ${late.map((v) => Math.round(v * 1000)).join(' and ')} ms after the stored times`);
  assert(late.every((v) => Math.abs(v) < 0.15), `click times: ${late}`);

  const win = await recorder.openVideoEditor(saved.path);
  const js = (source) => win.webContents.executeJavaScript(source);
  await until(win, `document.querySelector('#video').readyState >= 2`);
  const option = `document.querySelector('#options input[aria-label="${ctx.t('recorder.editor.clickZoom')}"]')`;
  assert.deepEqual(await js(`[${option}.checked, document.querySelectorAll('.click-mark').length]`), [false, 0]);
  await js(`${option}.click()`);
  assert.equal(await js("document.querySelectorAll('.click-mark').length"), 2);
  await js("document.querySelectorAll('.click-mark')[1].click()");
  assert.equal(await js("document.querySelectorAll('.click-mark').length"), 1);

  // Where the corner between the four quarters is in the preview, as a share of the picture.
  const time = saved.clicks[0].time + 0.5;
  await js(`document.querySelector('#video').currentTime = ${time}`);
  await until(win, "!document.querySelector('#video').seeking && document.querySelector('#video').style.transform.includes('scale(1.5')");
  const corner = await js(`(() => {
    const box = document.querySelector('#video').getBoundingClientRect();
    const stage = document.querySelector('#stage').getBoundingClientRect();
    const k = Math.min(stage.width / ${w}, stage.height / ${h});
    const at = (from, size, all, picture) => (from + size / 2 - (all - picture * k) / 2) / (picture * k);
    return [at(box.left - stage.left, box.width, stage.width, ${w}), at(box.top - stage.top, box.height, stage.height, ${h})];
  })()`);
  if (process.env.KADR_SMOKE_SHOTS) fs.writeFileSync(path.join(process.env.KADR_SMOKE_SHOTS, 'zoom-editor.png'), (await win.webContents.capturePage()).toPNG());

  const target = path.join(tmp, 'click-zoom.mp4');
  const dialogBefore = dialog.showSaveDialog;
  dialog.showSaveDialog = async () => ({ canceled: false, filePath: target });
  try {
    await js("document.querySelector('#export-as').click()");
    await until(win, "!document.querySelector('#done').classList.contains('hidden')");
  } finally {
    dialog.showSaveDialog = dialogBefore;
  }
  const frame = frames(target)[Math.round(time * 60)];
  const red = (px, py) => frame[(py * w + px) * 3] > 150 && frame[(py * w + px) * 3 + 1] < 130;
  // The left upper quarter is red; the white box may cover a part of its edges.
  let [right, bottom] = [0, 0];
  for (let py = 0; py < h; py++) for (let px = 0; px < w; px++) if (red(px, py)) [right, bottom] = [Math.max(right, px + 1), Math.max(bottom, py + 1)];
  assert(Math.abs(right / w - corner[0]) < 0.01 && Math.abs(bottom / h - corner[1]) < 0.01, `export ${[right / w, bottom / h]}, preview ${corner}`);
  assert.deepEqual((await require('../../src/main/recording/post').probe(target)).clicks, [], 'a zoomed video offers no second zoom');
  win.destroy();
  console.log('PASS click zoom: times without pauses, off at first, marks can go, the export shows what the preview does');
}

async function resetHotkeys() {
  const registered = new Set();
  const { register, unregister } = globalShortcut;
  globalShortcut.register = (key) => { registered.add(key); return true; };
  globalShortcut.unregister = (key) => registered.delete(key);
  try {
    require('../../src/main/hotkeys').register();
    const defaultArea = ctx.settings.defaults.hotkeys.area;
    const customArea = 'Alt+F12';
    ctx.settings.set({ hotkeys: { area: customArea } });
    assert(registered.has(customArea) && !registered.has(defaultArea));
    const settings = ctx.createWindow('settings', { show: false });
    await until(settings, '!!window.kadr');
    await settings.webContents.executeJavaScript("kadr.invoke('settings:reset')");
    assert.equal(ctx.settings.get('hotkeys.area'), defaultArea);
    console.log('Default shortcut registered after reset:', registered.has(defaultArea));
    assert(registered.has(defaultArea) && !registered.has(customArea));
    console.log('PASS settings reset re-registers global shortcuts');
  } finally {
    Object.assign(globalShortcut, { register, unregister });
  }
}

// Settings → About against a fake GitHub answer; the page opens only through the main process.
async function updateCheck() {
  const { fetch } = net, { openExternal } = shell, opened = [];
  // Pages load through net.fetch too: replace only the GitHub request.
  net.fetch = async (url, init) => (String(url).startsWith('https://api.github.com/')
    ? Response.json({ tag_name: 'v999.0.1', html_url: 'https://github.com/evgeniyov/Kadr/releases/tag/v999.0.1' })
    : fetch.call(net, url, init));
  shell.openExternal = async (url) => { opened.push(url); };
  try {
    require('../../src/main/updates').register();
    const settings = ctx.createWindow('settings', { show: false, params: { tab: 'about' } });
    await until(settings, "!!document.querySelector('.about + .group .btn:not(.primary)')");
    await settings.webContents.executeJavaScript("document.querySelector('.about + .group .btn:not(.primary)').click()");
    await until(settings, "document.querySelector('[role=status]').textContent.includes('999.0.1')");
    await settings.webContents.executeJavaScript("document.querySelector('.about + .group .btn.primary').click()");
    await wait(200);
    assert.deepEqual(opened, ['https://github.com/evgeniyov/Kadr/releases/tag/v999.0.1']);
    settings.destroy();
    console.log('PASS update check shows the new version and opens its release page');
  } finally {
    net.fetch = fetch;
    shell.openExternal = openExternal;
  }
}

// Esc is faked, so nothing is captured and no real shortcut is taken.
async function delayedCountdown() {
  const { register, unregister, isRegistered } = globalShortcut;
  let esc = null;
  globalShortcut.isRegistered = () => false;
  globalShortcut.register = (key, fn) => { assert.equal(key, 'Escape'); esc = fn; return true; };
  globalShortcut.unregister = () => { esc = null; };
  try {
    ctx.settings.set({ delayedCapture: { seconds: 10 } });
    const capturing = require('../../src/main/capture').start({ mode: 'delayed' });
    const win = ctx.windowsOfKind('overlay')[0];
    await until(win, "document.querySelector('#countdown span')?.textContent === '10'");
    esc();
    assert.equal(await capturing, null);
    assert.equal(win.isDestroyed(), true);
    assert.equal(esc, null);
    console.log('PASS delayed countdown uses the chosen delay and Esc cancels it');
  } finally {
    Object.assign(globalShortcut, { register, unregister, isRegistered });
  }
}
const deadline = setTimeout(() => { console.error('Smoke test timed out'); app.exit(1); }, 90000);
app.whenReady().then(async () => {
  app.dock?.hide();
  app.focus = () => {};
  ctx = require('../../src/main/context');
  ctx.applyLang();
  ctx.notify = () => {};
  const create = ctx.createWindow;
  ctx.createWindow = (...args) => {
    const win = create(...args);
    win.show = win.showInactive = win.focus = () => {};
    return win;
  };
  ctx.settings.set({ saveFolder: path.join(tmp, 'output'), library: { enabled: false }, editor: { backdrop: { enabled: false } } });
  const security = require('../../src/main/security');
  session.defaultSession.setPermissionCheckHandler((wc, permission, requestingOrigin, details) =>
    security.permissionAllowed(wc, ctx.entryFor(wc), permission, { ...details, requestingOrigin }));
  session.defaultSession.setPermissionRequestHandler((wc, permission, cb, details) =>
    cb(security.permissionAllowed(wc, ctx.entryFor(wc), permission, details)));
  protocol.handle({ appRoot: root, userData: ctx.paths.userData });
  ctx.modules = { basics: require('../../src/main/basics'), editor: require('../../src/main/editor'),
    library: require('../../src/main/library'), ocr: require('../../src/main/ocr'), recording: require('../../src/main/recording') };
  for (const module of Object.values(ctx.modules)) module.register();
  assert.equal(ctx.entryFor(null), undefined);
  const png = nativeImage.createFromBitmap(Buffer.from([0, 0, 255, 255, 0, 255, 0, 255, 255, 0, 0, 255, 255, 255, 255, 255]), { width: 2, height: 2 }).toPNG();
  const input = path.join(tmp, 'fixture.png'); fs.writeFileSync(input, png);
  const win = ctx.modules.editor.openEditor({ imagePath: input });
  await until(win, '!!window.__editor');
  const saved = await win.webContents.executeJavaScript('window.__editor.output.save({ format: "png" })');
  assert(saved && saved.startsWith(path.join(tmp, 'output')));
  assert.deepEqual(nativeImage.createFromPath(saved).getSize(), { width: 2, height: 2 });
  assert(await win.webContents.executeJavaScript(`window.kadr.invoke('native:capabilities').then(c => c.ocr)`));
  assert(await win.webContents.executeJavaScript(`window.kadr.invoke('recorder:chunk', []).then(() => false, () => true)`));
  assert(await win.webContents.executeJavaScript(`navigator.mediaDevices.getUserMedia({ video: true }).then(s => { s.getTracks().forEach(t => t.stop()); return false; }, () => true)`));
  console.log('PASS real editor bootstrap, PNG export, IPC denial, camera denial');

  const dirtyStates = await win.webContents.executeJavaScript(`(() => {
    const { app, output } = window.__editor;
    app.dirty = false;
    app.setBackdrop({ enabled: true, padding: 8 });
    const backdropDirty = app.dirty;
    app.setBackdrop({ enabled: false });
    const text = app.newObject('text', 0, 0);
    app.doc.add(text);
    app.textEditor.begin(text, { isNew: true });
    app.dirty = false;
    app.textEditor.ta.value = 'Synthetic unsaved text';
    app.textEditor.ta.dispatchEvent(new Event('input'));
    const typingDirty = app.dirty;
    const stillEditing = app.textEditor.active;
    app.textEditor.commit();
    app.undo();
    return { backdropDirty, typingDirty, stillEditing, remainingObjects: app.doc.objects.length };
  })()`);
  assert.deepEqual(dirtyStates, { backdropDirty: true, typingDirty: true, stillEditing: true, remainingObjects: 0 });
  console.log('PASS backdrop-only and live text edits are marked unsaved; text undo restores the image');

  const gif = path.join(tmp, 'concealed.gif');
  const showSaveDialog = dialog.showSaveDialog;
  dialog.showSaveDialog = async () => ({ canceled: false, filePath: gif });
  try {
    await win.webContents.executeJavaScript(`(async () => {
      const { app, output } = window.__editor;
      const canvas = document.createElement('canvas');
      canvas.width = 32;
      canvas.height = 16;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = 'white';
      ctx.fillRect(0, 0, 32, 16);
      ctx.fillStyle = 'red';
      ctx.fillRect(4, 4, 8, 8);
      app.doc.setBase(canvas);
      const cover = app.newObject('conceal', 4, 4, { concealType: 'erase' });
      app.doc.add(Object.assign(cover, { w: 8, h: 8 }));
      const mark = app.newObject('rect', 20, 4, { rectFill: 'solid', color: '#0000FF' });
      app.doc.add(Object.assign(mark, { w: 8, h: 8 }));
      await output.exportGif();
    })()`);
  } finally {
    dialog.showSaveDialog = showSaveDialog;
  }
  const decoded = spawnSync(ffmpegPath(), ['-hide_banner', '-loglevel', 'error', '-i', gif,
    '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { timeout: 20000 });
  assert.equal(decoded.status, 0, decoded.stderr?.toString());
  assert.equal(decoded.stdout.length, 2 * 32 * 16 * 3);
  const pixel = (frame, x, y) => {
    const offset = ((frame * 16 + y) * 32 + x) * 3;
    return Array.from(decoded.stdout.subarray(offset, offset + 3));
  };
  assert.deepEqual(pixel(0, 8, 8), [255, 255, 255]);
  assert.deepEqual(pixel(1, 8, 8), [255, 255, 255]);
  assert.deepEqual(pixel(0, 24, 8), [255, 255, 255]);
  assert.deepEqual(pixel(1, 24, 8), [0, 0, 255]);
  console.log('PASS real GIF keeps concealment in both decoded frames');

  const scroller = ctx.createWindow('scroller', { params: { role: 'worker' }, webPreferences: { backgroundThrottling: false } });
  await until(scroller, '!!window.kadr');
  assert(await scroller.webContents.executeJavaScript(`navigator.mediaDevices.getUserMedia({ video: true, audio: false }).then(s => { const ok = s.getVideoTracks().length === 1; s.getTracks().forEach(t => t.stop()); return ok; })`));
  assert(await scroller.webContents.executeJavaScript(`navigator.mediaDevices.getUserMedia({ audio: true, video: false }).then(s => { s.getTracks().forEach(t => t.stop()); return false; }, () => true)`));
  console.log('PASS scroll worker synthetic video permission, microphone denied');

  ctx.modules.editor.prepareEditor();
  const prepared = ctx.modules.editor.openEditor({ imagePath: path.join(ctx.paths.captures, 'not-written.png'),
    usePrepared: true, pixels: { width: 2, height: 2, data: nativeImage.createFromBuffer(png).toBitmap() } });
  await until(prepared, '!!window.__editor');
  const rawSaved = await prepared.webContents.executeJavaScript('window.__editor.output.save({ format: "png" })');
  assert.deepEqual(nativeImage.createFromPath(rawSaved).toBitmap(), nativeImage.createFromBuffer(png).toBitmap());
  assert.equal(ctx.entryFor(prepared.webContents).params.pixels, undefined);
  console.log('PASS prepared editor receives raw pixels before PNG exists and releases the buffer');

  const [width, height] = [1600, 1000];
  const pixels = Buffer.alloc(width * height * 4, 255);
  for (let i = 0; i < pixels.length; i += 4) pixels.writeUIntLE((i * 2654435) % 0xffffff, i, 3);
  const large = await require('../../src/main/png').encodePng(nativeImage.createFromBitmap(pixels, { width, height }));
  assert(nativeImage.createFromBuffer(large).toBitmap().equals(pixels));
  console.log('PASS large screenshot encoded in a worker keeps every pixel');

  const clip = path.join(tmp, 'fixture.mp4');
  const encode = spawnSync(ffmpegPath(), ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:r=5:d=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', clip], { timeout: 20000 });
  assert.equal(encode.status, 0, encode.stderr?.toString());
  const videoWin = await ctx.modules.recording.openVideoEditor(clip);
  assert(videoWin);
  await until(videoWin, '!!document.querySelector("video") && document.querySelector("video").readyState >= 2');
  const range = await videoWin.webContents.executeJavaScript(`(async () => { const v = document.querySelector('video'); const r = await fetch(v.src, { headers: { Range: 'bytes=10-29' } }); return [r.status, (await r.arrayBuffer()).byteLength, r.headers.get('Content-Range')]; })()`);
  assert.equal(range[0], 206); assert.equal(range[1], 20); assert(range[2].startsWith('bytes 10-29/'));
  console.log('PASS video editor playback and byte-range seek response');
  await removeParts(videoWin, clip);
  const probeErrors = [];
  for (const probe of [() => editorRegressions(png, prepared), () => libraryRecordings(clip), subtitleLines, editorLayers, recordingResolution, recordingDot, clickRings, recordingClickZoom, languagePacks, resetHotkeys, updateCheck, delayedCountdown]) {
    try { await probe(); } catch (e) { probeErrors.push(e); }
  }
  if (probeErrors.length) throw new AggregateError(probeErrors, 'Electron regression probes failed');
  await ctx.modules.library.flush();
}).then(() => finish(0), (error) => { console.error(error); finish(1); });
function finish(code) {
  clearTimeout(deadline);
  for (const entry of ctx?.registry.values() || []) if (!entry.win.isDestroyed()) entry.win.destroy();
  fs.rmSync(tmp, { recursive: true, force: true });
  app.exit(code);
}

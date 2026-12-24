'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const atomic = require('../src/main/atomic-file');
const { shot, makeDir, seed, start } = require('./library-harness');
const { Canvas, install } = require('./fake-canvas');

const base = { id: 'o1', color: '#FF3B30', size: 3, opacity: 1, shadow: false, k: 1 };
const arrow = { ...base, type: 'arrow', x1: 1, y1: 2, x2: 30, y2: 40, mx: 15, my: 21, style: 'classic' };
const picture = { ...base, id: 'o2', type: 'image', x: 1, y: 1, w: 5, h: 5, asset: 0 };
const layers = (extra) => ({
  scale: 2, counterOffset: 1, objects: [arrow, picture], backdrop: { enabled: true, type: 'image', padding: 40 },
  base: Buffer.from('clean base'), assets: [Buffer.from('pasted')], backdropImage: Buffer.from('photo'), ...extra,
});
const folder = (dir, id = 'a') => path.join(dir, 'library', `${id}.layers`);
const stateFile = (dir) => path.join(folder(dir), 'layers.json');
const update = (h, extra) => h.call('update-image', { id: 'a', baseVersion: 0, data: Buffer.from('flat'), layers: layers(), ...extra });
async function open(h, id = 'a') {
  await h.call('open', id);
  return h.editors.at(-1);
}
async function edited(t, options) {
  const dir = makeDir(t); seed(dir, [shot('a'), shot('b')]);
  const h = start(dir, options);
  await update(h);
  return { dir, h };
}

test('an edited image reopens with its objects, assets, scale and backdrop, also after a restart', async (t) => {
  const { dir, h } = await edited(t);
  await h.lib.flush();
  for (const run of [h, start(dir)]) {
    const { layers: got, backdrop, meta, imagePath } = await open(run);
    assert.deepEqual(got.objects, [arrow, picture]);
    assert.deepEqual([got.scale, got.counterOffset], [2, 1]);
    assert.deepEqual(backdrop, { enabled: true, type: 'image', padding: 40 });
    assert.deepEqual([got.base, ...got.assets, got.backdropImage].map((f) => fs.readFileSync(f, 'utf8')), ['clean base', 'pasted', 'photo']);
    assert.equal(meta.libraryVersion, 1);
    assert.equal(fs.readFileSync(imagePath, 'utf8'), 'flat');
  }
});

test('an edited image without layers opens flat and without the default backdrop, a new one keeps the default', async (t) => {
  const { h } = await edited(t);
  await update(h, { baseVersion: 1, layers: null });
  const flat = await open(h);
  assert.equal(flat.layers, null);
  assert.deepEqual({ ...flat.backdrop }, { enabled: false });
  assert.equal((await open(h, 'b')).backdrop, null);
});

test('layers of another version of the image are ignored and removed', async (t) => {
  const { dir, h } = await edited(t);
  await h.lib.flush();
  // An older Kadr replaces the pixels and knows nothing about the layers.
  const index = h.index();
  Object.assign(index[0], { version: 2 });
  atomic.writeJsonSync(path.join(dir, 'library', 'index.json'), index);
  const next = start(dir);
  assert.equal((await open(next)).layers, null);
  assert(!fs.existsSync(folder(dir)));
});

test('damaged or unknown layers open the flat image', async (t) => {
  const { dir, h } = await edited(t);
  const good = JSON.parse(fs.readFileSync(stateFile(dir), 'utf8'));
  const bad = {
    'cut off': JSON.stringify(good).slice(0, 80),
    'not an object': 'null',
    'newer format': JSON.stringify({ ...good, format: 2 }),
    'other version': JSON.stringify({ ...good, version: 0 }),
    'unknown object': JSON.stringify({ ...good, objects: [{ ...arrow, type: 'hologram' }] }),
    'conceal object': JSON.stringify({ ...good, objects: [{ ...base, type: 'conceal', x: 0, y: 0, w: 9, h: 9 }] }),
    'missing coordinate': JSON.stringify({ ...good, objects: [{ ...arrow, x2: null }] }),
    'missing asset': JSON.stringify({ ...good, objects: [{ ...picture, asset: 1 }] }),
    'backdrop colour': JSON.stringify({ ...good, backdrop: { enabled: true, solid: 'nonsense' } }),
  };
  for (const [name, text] of Object.entries(bad)) {
    fs.writeFileSync(stateFile(dir), text);
    const { layers: got, backdrop } = await open(h);
    assert.equal(got, null, name);
    assert.deepEqual({ ...backdrop }, { enabled: false }, name);
  }
  fs.writeFileSync(stateFile(dir), JSON.stringify(good));
  assert((await open(h)).layers);
  fs.rmSync(path.join(folder(dir), 'asset-0.png'));
  assert.equal((await open(h)).layers, null, 'missing file');
});

test('the old layers are gone before the new pixels are written, and a crash in between leaves a flat image', async (t) => {
  const { dir, h } = await edited(t);
  await h.lib.flush();
  let layersDuringWrite, indexDuringWrite;
  const next = start(dir, { atomicOverrides: { writeFileAtomic: async (file, data) => {
    if (!file.endsWith('a.png')) return atomic.writeFileAtomic(file, data);
    layersDuringWrite = fs.existsSync(folder(dir));
    indexDuringWrite = fs.readFileSync(path.join(dir, 'library', 'index.json'));
    throw new Error('synthetic crash');
  } } });
  await assert.rejects(update(next, { baseVersion: 1 }), /synthetic crash/);
  assert.equal(layersDuringWrite, false);
  fs.writeFileSync(path.join(dir, 'library', 'index.json'), indexDuringWrite);
  const restarted = await open(start(dir));
  assert.equal(restarted.layers, null);
  assert.deepEqual({ ...restarted.backdrop }, { enabled: false });
});

test('an image is not replaced while its old layers cannot be removed', async (t) => {
  const { dir, h } = await edited(t);
  await h.lib.flush();
  const locked = start(dir, { layerOverrides: { remove: async () => { throw new Error('synthetic locked folder'); } } });
  await assert.rejects(update(locked, { baseVersion: 1, data: Buffer.from('redacted') }), /synthetic locked folder/);
  const old = await open(locked);
  assert.equal(fs.readFileSync(old.imagePath, 'utf8'), 'flat');
  assert.equal(old.layers, null);
});

test('a failed or invalid layer write still stores the flat image', async (t) => {
  const failing = { layerOverrides: { write: async () => { throw new Error('synthetic full disk'); } } };
  for (const [options, extra] of [[failing, {}], [{}, { layers: layers({ objects: [{ ...arrow, x1: NaN }] }) }], [{}, { layers: {} }]]) {
    const dir = makeDir(t); seed(dir, [shot('a')]);
    const h = start(dir, options);
    const saved = await update(h, extra);
    assert.equal(saved.version, 1);
    const flat = await open(h);
    assert.equal(fs.readFileSync(flat.imagePath, 'utf8'), 'flat');
    assert.equal(flat.layers, null);
    assert(!fs.existsSync(folder(dir)));
  }
});

test('undo of a deletion keeps the image editable, an expired deletion removes its layers', async (t) => {
  const { dir, h } = await edited(t);
  const { batch } = await h.call('delete', ['a']);
  await h.call('undo-delete', batch);
  assert.equal((await open(h)).layers.objects.length, 2);
  await h.call('delete', ['a']);
  assert(fs.existsSync(folder(dir)));
  await h.expire();
  assert(!fs.existsSync(folder(dir)));
});

test('clearing, retention limits, an interrupted deletion and strays leave no layers behind', async (t) => {
  const cleared = await edited(t);
  await cleared.h.call('clear');
  assert(!fs.existsSync(folder(cleared.dir)));

  const pruned = await edited(t, { limits: { maxItems: 2 } });
  await pruned.h.lib.add(Buffer.from('new'));
  await pruned.h.lib.add(Buffer.from('newer'));
  assert(!pruned.h.ids().includes('a') && !fs.existsSync(folder(pruned.dir)));

  const interrupted = await edited(t);
  await interrupted.h.call('delete', ['a']);
  const strays = [folder(interrupted.dir, 'gone'), folder(interrupted.dir, 'b')];
  for (const stray of strays) { fs.mkdirSync(stray); fs.writeFileSync(path.join(stray, 'base.png'), 'stray'); }
  assert.deepEqual(start(interrupted.dir).ids(), ['b']);
  for (const left of [folder(interrupted.dir), ...strays]) assert(!fs.existsSync(left), left);
});

test('a save that forks a copy keeps the layers with the copy', async (t) => {
  const { dir, h } = await edited(t);
  const copy = await update(h, { layers: layers({ objects: [{ ...arrow, x1: 7 }] }) });
  assert.notEqual(copy.id, 'a');
  await h.lib.flush();
  const next = start(dir);
  assert.equal((await open(next, copy.id)).layers.objects[0].x1, 7);
  assert.equal((await open(next, 'a')).layers.objects[0].x1, 1);
  const flat = await update(h, { layers: null });
  assert.deepEqual({ ...(await open(h, flat.id)).backdrop }, { enabled: false });
});

// ---- The renderer's side on a software canvas ----------------------------------

const SECRET = [0x12, 0x34, 0x56];
const BURIED = 'text below the conceal object';

async function editor() {
  install({ fetch: async (url) => new Response(fs.readFileSync(url)) });
  const [{ captureLayers, encodeLayers, loadLayers }, { Doc, makeCanvas }, { Renderer }] = await Promise.all(
    ['layers', 'doc', 'render'].map((name) => import(`../src/renderer/editor/${name}.js`)));
  const app = (canvas, scale, stored, backdrop = { enabled: false }) => {
    const doc = new Doc(canvas, scale, stored);
    return { doc, backdrop, renderer: new Renderer(doc) };
  };
  const render = ({ doc, renderer, backdrop }) => {
    const layout = renderer.layout(backdrop);
    const canvas = makeCanvas(layout.width, layout.height);
    renderer.render(canvas, { layout, backdrop: layout.backdrop ? backdrop : null });
    return canvas;
  };
  const reopen = async (options) => {
    const stored = await loadLayers(options.layers);
    return app(stored.base, stored.scale, stored, options.backdrop);
  };
  const store = async (h, from, version = 0) => {
    const flat = render(from);
    await update(h, { baseVersion: version, data: Buffer.from(flat.data), layers: await encodeLayers(captureLayers(from)) });
    return flat;
  };
  return { app, reopen, store, render };
}

function secretPage() {
  const canvas = new Canvas(60, 40);
  const g = canvas.getContext();
  g.fillStyle = '#eeeeee'; g.fillRect(0, 0, 60, 40);
  g.fillStyle = '#123456'; g.fillRect(10, 10, 12, 8);
  return canvas;
}
const box = { ...base, type: 'rect', fill: 'solid', radius: 0, x: 30, y: 20, w: 10, h: 10 };
const storedBytes = (dir) => fs.readdirSync(folder(dir)).map((name) => fs.readFileSync(path.join(folder(dir), name)));
const holds = (dir, bytes) => storedBytes(dir).some((file) => file.includes(bytes));

test('pixels, text and images under a conceal object are in none of the stored files', async (t) => {
  const { app, reopen, store, render } = await editor();
  const solid = { enabled: true, type: 'solid', solid: '#224466', padding: 6, innerRadius: 0, shadow: 0 };
  const cover = { ...base, id: 'c', type: 'conceal', mode: 'erase', textOnly: false, boxes: null, ocrKey: '', x: 8, y: 8, w: 16, h: 12 };
  const secretImage = new Canvas(4, 4);
  secretImage.getContext().fillStyle = '#123456';
  secretImage.getContext().fillRect(0, 0, 4, 4);
  const buried = [
    { ...base, id: 'i', type: 'image', x: 12, y: 12, w: 4, h: 4, asset: 0 },
    { ...base, id: 'n', type: 'counter', x: -500, y: -500, label: BURIED },
  ];
  const pending = { ...cover, textOnly: true, boxes: [{ x: 1, y: 1, w: 1, h: 1 }], ocrKey: 'recognised before a resize' };
  for (const conceal of [cover, pending]) for (const backdrop of [{ enabled: false }, solid]) {
    const dir = makeDir(t); seed(dir, [shot('a')]);
    const h = start(dir);
    const doc = { objects: [...buried, conceal, box], assets: [secretImage] };
    const source = app(secretPage(), 1, doc, backdrop);
    const flat = await store(h, source);
    assert(!holds(dir, Buffer.from(SECRET)));
    assert(!holds(dir, Buffer.from(BURIED)) && !holds(dir, Buffer.from('boxes')));
    assert.equal(source.doc.objects.length, 4, 'the open editor still has everything');

    const again = await reopen(await open(h));
    assert.deepEqual(again.doc.objects.map((o) => o.type), ['rect']);
    assert.equal(again.backdrop.enabled, backdrop.enabled);
    assert.deepEqual(render(again).data, flat.data);
    assert.equal(again.doc.counterNumber({}), 2, 'numbering goes on after the baked counter');
  }

  // The same page without a conceal object does store these pixels, so the search works.
  const dir = makeDir(t); seed(dir, [shot('a')]);
  await store(start(dir), app(secretPage(), 1, { objects: [box] }));
  assert(holds(dir, Buffer.from(SECRET)));
});

test('nothing is stored when only a conceal object, or nothing at all, is left', async (t) => {
  const { app, store } = await editor();
  for (const objects of [[], [{ ...base, type: 'conceal', mode: 'erase', x: 8, y: 8, w: 16, h: 12 }]]) {
    const dir = makeDir(t); seed(dir, [shot('a')]);
    const h = start(dir);
    await store(h, app(secretPage(), 1, { objects }));
    assert(!fs.existsSync(folder(dir)));
    assert.equal((await open(h)).layers, null);
  }
});

test('moving an object and removing the backdrop after reopening is stored again', async (t) => {
  const { app, reopen, store, render } = await editor();
  const dir = makeDir(t); seed(dir, [shot('a')]);
  const h = start(dir);
  await store(h, app(secretPage(), 2, { objects: [box] }, { enabled: true, type: 'solid', solid: '#224466', padding: 6, innerRadius: 0, shadow: 0 }));
  const second = await reopen(await open(h));
  assert.equal(second.doc.scale, 2);
  second.doc.objects[0].x = 45;
  second.backdrop = { enabled: false };
  const flat = await store(h, second, 1);
  assert.deepEqual([flat.width, flat.height], [60, 40]);
  const third = await reopen(await open(h));
  assert.equal(third.doc.objects[0].x, 45);
  assert.equal(third.backdrop.enabled, false);
  assert.deepEqual(render(third).data, flat.data);
});

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function harness() {
  const timers = new Map();
  const reads = [];
  const blits = [];
  const frames = [];
  const clock = { now: () => 113 };
  const listeners = () => ({
    handlers: new Map(),
    addEventListener(name, fn) { this.handlers.set(name, fn); },
    dispatch(name, detail) { this.handlers.get(name)(detail); },
  });
  const viewport = Object.assign(listeners(), { style: {}, getBoundingClientRect: () => ({ left: 0, top: 0 }) });
  let nextTimer = 0;
  const sandbox = vm.createContext({
    EventTarget, CustomEvent, structuredClone, performance: clock,
    window: listeners(), isMac: false,
    document: { createElement: () => ({
      getContext: () => ({
        drawImage: (...args) => blits.push(args),
        getImageData: (x, y, width, height) => {
          reads.push([x, y, width, height]);
          const data = new Uint8ClampedArray(width * height * 4);
          data.set([20, 30, 40, 128], 0);
          data.set([20, 30, 40, 128], ((Math.min(5, height - 1) * width) + Math.min(5, width - 1)) * 4);
          return { width, height, data };
        },
      }),
    }) },
    console: { warn() {} },
    t: (key) => key, toast() {}, getSettings: () => ({}),
    setTimeout(fn, delay) {
      timers.set(++nextTimer, { fn, delay });
      return nextTimer;
    },
    clearTimeout: (id) => timers.delete(id),
    requestAnimationFrame: (fn) => frames.push(fn),
    setInterval: () => 1, clearInterval() {},
    normalizeHex: (s) => s, EXTRA_DEFAULTS: {}, OBJECT_TOOLS: new Set(['rect', 'arrow']),
    TOOLS: [{ id: 'arrow', key: 'A' }],
    typeOf: () => ({
      translate(o, dx, dy) { o.x += dx; o.y += dy; },
      drag(o, x0, y0, x1, y1) { o.w = x1 - x0; o.h = y1 - y0; },
    }),
    rectHandles: () => [], formatColor: ({ r, g, b, a }) => [r, g, b, a].join(','),
    Renderer: class { unfreeze() {} },
    View: class {
      w = 800;
      h = 600;
      zoom = 2;
      screenToOut(x, y) { return [(x - 10) / this.zoom, (y - 20) / this.zoom]; }
      outToScreen(x, y) { return [x * this.zoom + 10, y * this.zoom + 20]; }
      clampPan() {}
    },
    fetch: async (url) => ({ ok: true, blob: async () => url }),
    createImageBitmap: async (url) => {
      if (url === 'bad') throw Error('decode failed');
      return { url };
    },
    Image: class { async decode() { throw Error('decode failed'); } },
  });

  function load(file, names) {
    const code = fs.readFileSync(path.join(__dirname, '../src/renderer/editor', file), 'utf8')
      .replace(/^import .*;\s*$/gm, '').replace(/^export /gm, '');
    Object.assign(sandbox, vm.runInContext(`(() => { ${code}\nreturn { ${names} }; })()`, sandbox));
  }
  load('geom.js', 'rectKey, pointInRect, mapRect');
  load('doc.js', 'Doc, History, makeCanvas');
  load('pixels.js', 'readPixels, readPixel, pixelAt');
  load('tools/object-tool.js', 'ObjectTool');
  load('tools/special.js', 'CropTool, PickerTool');
  load('selection.js', 'PixelSelection');
  load('overlay.js', 'drawOverlay');
  load('app.js', 'App');
  load('input.js', 'attachInput');
  const app = new sandbox.App({
    params: {}, settings: {}, base: { width: 100, height: 80 }, dom: { viewport },
  });
  app.layout = { width: 3840, height: 2160, ox: 15, oy: 10 };
  app.composite.width = app.layout.width;
  app.composite.height = app.layout.height;
  app.persistEditor = () => {};
  app.textEditor = { commit() {} };
  sandbox.attachInput(app, {});

  return {
    sandbox, app, timers, reads, blits, frames, load,
    runTimer(id) {
      const { fn } = timers.get(id);
      timers.delete(id);
      fn();
    },
    pointer(name, clientX, clientY) {
      viewport.dispatch(name, { button: 0, clientX, clientY, target: {} });
    },
  };
}

test('switching tools with the mouse down cancels the unfinished annotation', () => {
  const { app, sandbox, pointer } = harness();
  const rect = new sandbox.ObjectTool(app, 'rect', { creates: 'rect' });
  app.registerTool('rect', rect);
  let receivedRelease = false;
  app.registerTool('arrow', { onUp() { receivedRelease = true; } });
  app.hitTest = () => null;
  app.newObject = (type, x, y) => ({ id: 'new', type, x, y });
  app.setTool('rect');
  pointer('pointerdown', 60, 60);
  pointer('pointermove', 100, 90);
  assert.equal(app.doc.get('new').w, 20);
  sandbox.window.dispatch('keydown', { key: 'a', code: 'KeyA', preventDefault() {} });
  pointer('pointerup', 100, 90);
  assert.equal(app.doc.get('new'), null);
  assert.equal(rect.busy, false);
  assert.equal(receivedRelease, false);
  assert.equal(app.history.canUndo, false);
  assert.equal(app.dirty, false);
});

test('conceal OCR updates the committed result without recording a halfway drag', async () => {
  const { app } = harness();
  const conceal = app.doc.add({ id: 'conceal', type: 'conceal', textOnly: true, x: 1, y: 1, w: 8, h: 8 });
  const rect = app.doc.add({ id: 'rect', type: 'rect', x: 10 });
  app.commit();
  let resolve;
  app.ocrRegion = () => new Promise((done) => { resolve = done; });
  const ocr = app.ensureConcealOcr(conceal);
  rect.x = 25;
  resolve({ rect: { x: 1, y: 1 }, lines: [{ box: { x: 1, y: 1, width: 3, height: 4 } }] });
  await ocr;
  rect.x = 35;
  app.commit();
  app.undo();
  assert.equal(app.doc.get('rect').x, 10);
  assert.equal(app.doc.get('conceal').boxes[0].x, 2);
  app.redo();
  assert.equal(app.doc.get('rect').x, 35);
  assert.equal(app.doc.get('conceal').boxes[0].x, 2);
});

test('same-size shifted crop clears the selection, while canceled and unchanged crops preserve it', () => {
  const { app, sandbox } = harness();
  app.pixelSelection = new sandbox.PixelSelection(app, {});
  app.registerTool('crop', new sandbox.CropTool(app));
  app.registerTool('select', {});
  app.setTool('select');
  const mask = { w: 100, h: 80 };
  app.pixelSelection.set(mask);
  app.setTool('crop');
  app.tool.cancel();
  assert.equal(app.pixelSelection.mask, mask);
  app.setTool('crop');
  app.tool.apply();
  assert.equal(app.pixelSelection.mask, mask);
  app.setTool('crop');
  app.tool.rect.x = 5;
  app.tool.apply();
  assert.equal(app.doc.width, mask.w);
  assert.equal(app.pixelSelection.mask, null);
  assert.equal(app.history.canUndo, true);
});

test('a failed backdrop decode preserves the active backdrop', async () => {
  const { app } = harness();
  await app.loadBackdropImage('good');
  const image = app.renderer.bgImage;
  assert.equal(image.url, 'good');
  const loaded = await app.loadBackdropImage('bad');
  assert.equal(app.renderer.bgImage, image);
  assert.equal(app.backdropImageUrl, 'good');
  assert.equal(loaded, false);
  assert.equal(await app.loadBackdropImage('replacement'), true);
  assert.equal(app.renderer.bgImage.url, 'replacement');
  assert.equal(app.backdropImageUrl, 'replacement');
});

test('the picker magnifier always shows the pixel a click would copy', () => {
  const { app, sandbox, pointer, blits } = harness();
  app.registerTool('picker', new sandbox.PickerTool(app));
  app.setTool('picker');
  const magnify = () => {
    const styles = [];
    app.tool.drawOverlay(new Proxy({
      fillRect() { styles.push(this.fillStyle); },
      measureText: () => ({ width: 50 }),
    }, { get: (obj, name) => obj[name] ?? (() => {}) }));
    return styles;
  };
  for (const [sx, sy, x, y] of [[80, 80, 35, 30], [84, 88, 37, 34]]) {
    pointer('pointermove', sx, sy);
    const cells = magnify();
    assert.equal(cells.length, 121);
    assert.equal(cells[60], 'rgba(20,30,40,0.5019607843137255)');
    assert.deepEqual(blits.find((b) => b[3] === 11).slice(1, 5), [x - 5, y - 5, 11, 11]);
    assert.equal(sandbox.formatColor(app.tool.pixel({ sx, sy })), '20,30,40,128');
    assert.deepEqual(blits.at(-1).slice(1, 5), [x, y, 1, 1]);
    blits.length = 0;
  }
  pointer('pointermove', 12, 22); // Pixel (1, 1): the patch hangs over the top-left corner.
  assert.equal(magnify()[0], '#808080');
  assert.equal(app.tool.pixel({ sx: 9, sy: 22 }), null);
});

test('the status colour reads one pixel, is not postponed by movement and follows a pan', () => {
  const h = harness();
  const { app, sandbox, pointer, timers, reads, blits } = h;
  app.view.panBy = () => {};
  pointer('pointermove', 80, 80);
  const [first] = timers.keys();
  pointer('pointermove', 17, 29);
  assert.deepEqual([...timers.keys()], [first]);
  h.runTimer(first);
  assert.deepEqual(reads, [[0, 0, 1, 1]]);
  assert.deepEqual(blits.pop().slice(1), [3, 4, 1, 1, 0, 0, 1, 1]);
  assert.equal(sandbox.formatColor(app.colorAtScreen(17, 29)), '20,30,40,128');
  assert.equal(app.colorAtScreen(40, 60), null);

  sandbox.window.dispatch('keydown', { key: ' ', code: 'Space', preventDefault() {} });
  pointer('pointerdown', 17, 29);
  pointer('pointermove', 57, 49);
  assert.deepEqual([app.cursor.sx, app.cursor.sy], [57, 49]);
});

test('OCR badge schedules only one redraw at its next phase and cancels when the badge disappears', () => {
  const h = harness();
  const { app, sandbox, timers, frames } = h;
  const object = app.doc.add({ id: 'conceal', type: 'conceal', textOnly: true, x: 0, y: 0, w: 10, h: 10 });
  app.select(object.id);
  app.ocrInFlight.set(object.id, {});
  app.raf = 0;
  frames.length = 0;
  const g = new Proxy({}, { get: () => () => {} });
  sandbox.drawOverlay(app, g);
  sandbox.drawOverlay(app, g);
  assert.equal(frames.length, 0);
  const [[id, timer]] = timers;
  assert.equal(timers.size, 1);
  assert.equal(timer.delay, 137);
  h.runTimer(id);
  assert.equal(frames.length, 1);

  sandbox.performance.now = () => 251;
  sandbox.drawOverlay(app, g);
  assert.equal(timers.size, 1);
  app.ocrInFlight.delete(object.id);
  sandbox.drawOverlay(app, g);
  assert.equal(timers.size, 0);
});

test('rebuilding localized chrome stops detached status updates and thumbnail work', () => {
  const { app, sandbox, load, timers } = harness();
  const hosts = new Map();
  function el(tag, props, ...children) {
    if (props?.tag) children.unshift(props);
    return {
      props, tag, dataset: { ...props?.dataset }, style: {},
      children,
      append(...nodes) { this.children.push(...nodes); },
      replaceChildren(...nodes) { this.children = nodes; },
      setAttribute(name, value) { this[name] = value; },
      addEventListener() {},
      getContext: () => ({ clearRect() {}, drawImage() {} }),
      width: props?.width, height: props?.height,
    };
  }
  Object.assign(sandbox, {
    el, $: (id) => {
      if (!hosts.has(id)) hosts.set(id, el(id));
      return hosts.get(id);
    },
    icon() {},
    TOOLS: 'select crop wand lasso arrow rect oval line text counter freehand highlighter conceal spotlight magnifier ruler picker'
      .split(' ').map((id) => ({ id })),
  });
  load('ui/toolbar.js', 'buildToolbar, sc');
  load('ui/statusbar.js', 'buildStatusBar');
  app.toolId = 'picker';
  const disposeToolbar = sandbox.buildToolbar(app, {}, {});
  const disposeStatusBar = sandbox.buildStatusBar(app);
  const oldDimensions = hosts.get('#statusbar').children[0].children[0];
  app.emit('frame');
  assert.equal(timers.size, 1);
  disposeToolbar?.();
  disposeStatusBar?.();
  assert.equal(timers.size, 0);

  sandbox.buildToolbar(app, {}, {});
  sandbox.buildStatusBar(app);
  const picker = hosts.get('#tools').children.filter((node) => node.dataset.tool === 'picker').at(-1);
  assert.equal(picker['aria-pressed'], 'true');
  app.layout = { width: 200, height: 300 };
  app.emit('frame');
  assert.equal(timers.size, 1);
  assert.equal(oldDimensions.textContent, '3840 × 2160 px');
  assert.equal(hosts.get('#statusbar').children[0].children[0].textContent, '200 × 300 px');
});

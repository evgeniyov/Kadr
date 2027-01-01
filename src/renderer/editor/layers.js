// What the library keeps next to a flat image so that it can be edited again
// (stored by src/main/library-layers.js).
import { canvasToBytes } from '../../shared/ui.js';
import { loadBitmap } from './app.js';
import { Doc, makeCanvas } from './doc.js';
import { Renderer } from './render.js';
import { typeOf } from './objects/index.js';
import { readPixels } from './pixels.js';

// A snapshot of the document and its look. Later edits do not change it.
export function captureLayers(app) {
  return {
    ...app.doc.snapshot(),
    assets: app.doc.assets,
    counterOffset: app.doc.counterOffset,
    backdrop: app.backdrop.enabled ? { ...app.backdrop } : null,
    bgImage: app.renderer.bgImage,
    bgImageUrl: app.backdropImageUrl,
    cache: app.renderer.cache,
  };
}

// The first `end` objects (all by default) on their base. `cache` keeps the erase colours
// the user has seen, but it is only valid for the same layout.
function draw(layers, backdrop, { end, cache = new Map() } = {}) {
  const doc = new Doc(layers.base, layers.scale);
  Object.assign(doc, { baseVersion: layers.baseVersion, objects: layers.objects, assets: layers.assets, counterOffset: layers.counterOffset });
  const renderer = new Renderer(doc);
  Object.assign(renderer, { bgImage: layers.bgImage, cache });
  const layout = renderer.layout(backdrop);
  const canvas = makeCanvas(layout.width, layout.height);
  renderer.render(canvas, { layout, backdrop: layout.backdrop ? backdrop : null, end });
  return { canvas, layout };
}

// Make the first `end` objects, and the backdrop if given, part of the base.
function flatten(layers, end, backdrop, cache) {
  const { canvas, layout } = draw(layers, backdrop, { end, cache });
  const baked = layers.objects.slice(0, end);
  // All spotlights are drawn together, at the first one.
  const spotlit = baked.some((o) => o.type === 'spotlight');
  const objects = structuredClone(layers.objects.slice(end).filter((o) => !(spotlit && o.type === 'spotlight')));
  for (const o of objects) typeOf(o).translate(o, layout.ox, layout.oy);
  return {
    ...layers,
    base: canvas,
    baseVersion: new Doc(canvas).baseVersion,
    objects,
    backdrop: backdrop ? null : layers.backdrop,
    counterOffset: layers.counterOffset + baked.filter((o) => o.type === 'counter').length,
  };
}

function sameImage(a, b) {
  if (a.width !== b.width || a.height !== b.height) return false;
  const p = readPixels(a).data;
  const q = readPixels(b).data;
  for (let i = 0; i < p.length; i++) if (Math.abs(p[i] - q[i]) > 2) return false;
  return true;
}

// Concealed pixels must never reach the disk: everything up to the topmost conceal object
// becomes part of the base, only what lies above it stays editable.
function bakeConcealed(layers) {
  const { objects, backdrop, cache } = layers;
  const end = objects.findLastIndex((o) => o.type === 'conceal') + 1;
  if (!end) return layers;
  if (!backdrop) return flatten(layers, end, null, cache);
  // If a custom backdrop may contain covered pixels, bake it without retaining the source.
  if (backdrop.type !== 'image' || !objects.some((o) => o.type === 'conceal' && o.opaque)) {
    const plain = flatten(layers, end, null);
    if (sameImage(draw(plain, backdrop).canvas, draw(layers, backdrop, { cache }).canvas)) return plain;
  }
  // The backdrop took part in what was concealed: a blur next to it, an arrow under the
  // conceal object that leaves the image, another auto-crop. Then it becomes part of the base too.
  const last = objects.findLastIndex((o) => o.type === 'conceal' || o.type === 'spotlight') + 1;
  return flatten(layers, last, backdrop, cache);
}

function imageBytes(img) {
  const c = makeCanvas(img.width, img.height);
  c.getContext('2d').drawImage(img, 0, 0);
  return canvasToBytes(c, 'png');
}

async function readFile(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.blob();
}

// → what `library:update-image` takes as `layers`, or null when nothing is editable.
export async function encodeLayers(captured) {
  if (!captured.objects.length && !captured.backdrop) return null;
  const { base, scale, objects, backdrop, counterOffset, assets, bgImage, bgImageUrl } = bakeConcealed(captured);
  if (!objects.length && !backdrop) return null;
  const used = [...new Set(objects.filter((o) => o.type === 'image').map((o) => o.asset))];
  const { imagePath, ...look } = backdrop || {};
  const ownImage = backdrop?.type === 'image' && bgImage;
  return {
    scale,
    counterOffset,
    objects: objects.map((o) => (o.type === 'image' ? { ...o, asset: used.indexOf(o.asset) } : o)),
    backdrop: backdrop && look,
    base: await canvasToBytes(base, 'png'),
    assets: await Promise.all(used.map((id) => imageBytes(assets.get(id)))),
    // The original file is smaller than a new PNG of a photo.
    backdropImage: ownImage ? new Uint8Array(await (await readFile(bgImageUrl)).arrayBuffer()) : null,
  };
}

// The stored files behind the URLs → images. Throws if one of them cannot be used.
export async function loadLayers({ base, assets, backdropImage, ...rest }) {
  const [baseImage, ...images] = await Promise.all([base, ...assets].map(loadBitmap));
  const canvas = makeCanvas(baseImage.width, baseImage.height);
  canvas.getContext('2d').drawImage(baseImage, 0, 0);
  let own = null;
  if (backdropImage) {
    // The next save replaces the file, the open editor still needs it.
    const url = URL.createObjectURL(await readFile(backdropImage));
    own = { url, image: await loadBitmap(url) };
  }
  return { ...rest, base: canvas, assets: images, backdropImage: own };
}

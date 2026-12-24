'use strict';
// What keeps an edited library image editable: `<id>.layers/` next to `<id>.png` holds the
// clean base pixels, the annotation objects and the images they use.
// The folder name has a dot in it, so the orphan scan never takes it for a screenshot,
// and one recursive removal always takes everything with it.

const fs = require('fs');
const path = require('path');
const { writeFileAtomic } = require('./atomic-file');

const FORMAT = 1;
const SUFFIX = '.layers';
const num = Number.isFinite;
const nums = (...keys) => (o) => keys.every((key) => num(o[key]));
const optional = (value, valid) => value === undefined || valid(value);
const isObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value);

const rect = nums('x', 'y', 'w', 'h');
const segment = nums('x1', 'y1', 'x2', 'y2');
const stroke = (o) => Array.isArray(o.points) && o.points.length > 0 &&
  o.points.every((p) => Array.isArray(p) && p.length === 2 && p.every(num));
// `conceal` is missing on purpose: the editor bakes it into the base, and a file that
// still names one must not be trusted (or written).
const GEOMETRY = {
  arrow: (o) => segment(o) && nums('mx', 'my')(o),
  rect,
  oval: rect,
  line: segment,
  text: (o) => nums('x', 'y', 'fontSize')(o) && typeof o.text === 'string',
  counter: nums('x', 'y'),
  freehand: stroke,
  highlighter: stroke,
  spotlight: (o) => rect(o) && num(o.dim),
  magnifier: nums('sx', 'sy', 'tx', 'ty', 'r', 'zoom'),
  ruler: segment,
  image: rect,
};

const validObject = (o, assets) => isObject(o) && typeof o.id === 'string' && typeof o.color === 'string' &&
  nums('size', 'opacity', 'k')(o) && Object.hasOwn(GEOMETRY, o.type) && GEOMETRY[o.type](o) &&
  (o.type !== 'image' || (Number.isInteger(o.asset) && o.asset >= 0 && o.asset < assets));

const isColor = (value) => /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(value);
const validBackdrop = (b) => b === null || (isObject(b) && b.enabled === true &&
  ['type', 'ratio'].every((key) => optional(b[key], (v) => typeof v === 'string')) &&
  ['gradientFrom', 'gradientTo', 'solid'].every((key) => optional(b[key], isColor)) &&
  ['gradient', 'gradientAngle', 'padding', 'innerRadius', 'outerRadius', 'shadow'].every((key) => optional(b[key], num)));

const valid = (data) => isObject(data) && data.format === FORMAT && num(data.scale) && data.scale > 0 &&
  Number.isInteger(data.assets) && data.assets >= 0 && Number.isInteger(data.counterOffset) && data.counterOffset >= 0 &&
  typeof data.backdropImage === 'boolean' && validBackdrop(data.backdrop) &&
  Array.isArray(data.objects) && data.objects.every((o) => validObject(o, data.assets));

function files(libraryDir, id, { assets, backdropImage }) {
  const dir = path.join(libraryDir, id + SUFFIX);
  return {
    base: path.join(dir, 'base.png'),
    assets: Array.from({ length: assets }, (_, i) => path.join(dir, `asset-${i}.png`)),
    // The user's own file, maybe a JPEG: the name only lets kadr:// serve it.
    backdropImage: backdropImage ? path.join(dir, 'backdrop.png') : null,
    state: path.join(dir, 'layers.json'),
  };
}

// `layers` comes from the editor: { base, assets: [bytes], backdropImage, scale, objects, backdrop, counterOffset }.
async function write(libraryDir, id, version, { base, assets, backdropImage, scale, objects, backdrop, counterOffset }) {
  const data = { format: FORMAT, version, scale, counterOffset, objects, backdrop, assets: assets.length, backdropImage: !!backdropImage };
  if (!valid(data)) throw new Error('invalid layers');
  await remove(libraryDir, id);
  const to = files(libraryDir, id, data);
  await fs.promises.mkdir(path.dirname(to.state));
  await writeFileAtomic(to.base, base);
  for (const [i, file] of to.assets.entries()) await writeFileAtomic(file, assets[i]);
  if (backdropImage) await writeFileAtomic(to.backdropImage, backdropImage);
  await writeFileAtomic(to.state, JSON.stringify(data));
}

// Null when there is nothing usable: the caller opens the flat image instead.
async function read(libraryDir, id, version) {
  try {
    const { state } = files(libraryDir, id, { assets: 0 });
    const data = JSON.parse(await fs.promises.readFile(state, 'utf8'));
    if (!valid(data) || data.version !== version) throw new Error('damaged or unknown layers');
    const { scale, objects, backdrop, counterOffset } = data;
    const { base, assets, backdropImage } = files(libraryDir, id, data);
    await Promise.all([base, ...assets, backdropImage].map((file) => file && fs.promises.access(file)));
    return { scale, objects, backdrop, counterOffset, base, assets, backdropImage };
  } catch (e) {
    console.warn('[library] opening the flat image', e.message);
    return null;
  }
}

function remove(libraryDir, id) {
  return fs.promises.rm(path.join(libraryDir, id + SUFFIX), { recursive: true, force: true });
}
function removeSync(libraryDir, id) {
  fs.rmSync(path.join(libraryDir, id + SUFFIX), { recursive: true, force: true });
}

// At startup: folders whose item is gone, or whose pixels have changed since.
function removeStrays(libraryDir, names, currentIds) {
  for (const name of names) {
    if (!name.endsWith(SUFFIX) || currentIds.has(name.slice(0, -SUFFIX.length))) continue;
    try { fs.rmSync(path.join(libraryDir, name), { recursive: true, force: true }); } catch (e) {
      console.warn('[library] cannot remove old layers yet', e.message);
    }
  }
}

module.exports = { write, read, remove, removeSync, removeStrays };

'use strict';
// A tiny software canvas: enough of the 2D context for solid shapes, images and the
// conceal effects, without smoothing, transparency or shadows. A "PNG" is the raw RGBA
// pixels behind their size, so a test can look for a colour in the bytes of a file.

const parse = (color) => {
  const hex = /^#(..)(..)(..)$/.exec(color);
  const parts = hex ? hex.slice(1).map((v) => parseInt(v, 16)) : color.match(/[\d.]+/g).map(Number);
  return [...parts.slice(0, 3), 255];
};
const cut = (a, b) => ({ x0: Math.max(a.x0, b.x0), y0: Math.max(a.y0, b.y0), x1: Math.min(a.x1, b.x1), y1: Math.min(a.y1, b.y1) });

class Context {
  constructor(canvas) {
    this.canvas = canvas;
    this.fillStyle = '#000000';
    this.globalCompositeOperation = 'source-over';
    this.at = { x: 0, y: 0 };
    this.clipRect = { x0: 0, y0: 0, x1: Infinity, y1: Infinity };
    this.stack = [];
  }
  save() { this.stack.push([{ ...this.at }, this.clipRect, this.fillStyle, this.globalCompositeOperation]); }
  restore() { [this.at, this.clipRect, this.fillStyle, this.globalCompositeOperation] = this.stack.pop(); }
  setTransform(a, b, c, d, x, y) { this.at = { x, y }; }
  translate(x, y) { this.at.x += x; this.at.y += y; }
  beginPath() { this.path = null; }
  rect(x, y, w, h) { this.path = [x, y, w, h]; }
  roundRect(x, y, w, h) { this.path = [x, y, w, h]; }
  clip() { this.clipRect = cut(this.clipRect, this.#area(...this.path)); }
  fill() { if (this.path) this.fillRect(...this.path); }
  arc() {} // circles and text are not drawn
  stroke() {}
  fillText() {}
  #area(x, y, w, h) {
    const x0 = Math.round(x + this.at.x), y0 = Math.round(y + this.at.y);
    return { x0, y0, x1: x0 + Math.round(w), y1: y0 + Math.round(h) };
  }
  #paint(rect, colorAt) {
    const { width, height, data } = this.canvas;
    const all = this.#area(...rect);
    const { x0, y0, x1, y1 } = cut(cut(all, this.clipRect), { x0: 0, y0: 0, x1: width, y1: height });
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
      const color = colorAt((x - all.x0) / (all.x1 - all.x0), (y - all.y0) / (all.y1 - all.y0));
      if (color) data.set(color, (y * width + x) * 4);
    }
  }
  fillRect(...rect) {
    const color = parse(this.fillStyle);
    this.#paint(rect, () => color);
  }
  clearRect(...rect) { this.#paint(rect, () => [0, 0, 0, 0]); }
  drawImage(img, ...args) {
    const [sx, sy, sw, sh, ...to] = args.length === 8 ? args : [0, 0, img.width, img.height, args[0], args[1], args[2] ?? img.width, args[3] ?? img.height];
    const from = Uint8ClampedArray.from(img.data); // the canvas may be drawn onto itself
    this.#paint(to, (u, v) => {
      const x = Math.floor(sx + u * sw), y = Math.floor(sy + v * sh);
      if (x < 0 || y < 0 || x >= img.width || y >= img.height) return null;
      const i = (y * img.width + x) * 4;
      return from[i + 3] ? from.subarray(i, i + 4) : null;
    });
  }
  getImageData(x, y, width, height) {
    const out = new Canvas(width, height);
    out.getContext('2d').drawImage(this.canvas, -x, -y);
    return { width, height, data: out.data };
  }
  measureText(text) { return { width: text.length * 8 }; }
}

class Canvas {
  #size = [0, 0];
  constructor(width = 0, height = 0) { this.#resize(width, height); }
  #resize(width, height) {
    this.#size = [width, height];
    this.data = new Uint8ClampedArray(width * height * 4);
  }
  get width() { return this.#size[0]; }
  set width(v) { this.#resize(v, this.height); }
  get height() { return this.#size[1]; }
  set height(v) { this.#resize(this.width, v); }
  getContext() { return (this.context ||= new Context(this)); }
  toBlob(done) { done(new Blob([Uint32Array.of(this.width, this.height), this.data])); }
}

async function decode(blob) {
  const bytes = await blob.arrayBuffer();
  const [width, height] = new Uint32Array(bytes, 0, 2);
  const canvas = new Canvas(width, height);
  if (bytes.byteLength !== 8 + canvas.data.length) throw new Error('synthetic decode error');
  canvas.data.set(new Uint8ClampedArray(bytes, 8));
  return canvas;
}

// Renderer modules look these up when they are imported.
function install({ fetch }) {
  Object.assign(globalThis, {
    window: { kadr: { platform: 'darwin' } },
    document: { createElement: () => new Canvas() },
    OffscreenCanvas: Canvas, createImageBitmap: decode, fetch,
  });
}

module.exports = { Canvas, install };

'use strict';
// Text + QR recognition. macOS: Vision via the native helper. Elsewhere (or as a
// fallback): tesseract.js with bundled rus+eng data, and jsQR for QR codes.

const path = require('path');
const { nativeImage } = require('electron');
const ctx = require('./context');
const { toBuffer } = require('./basics');

let nativeOcrRetryAt = 0;
let tessWorker = null;
let tessIdleTimer = null;

async function getTesseract() {
  clearTimeout(tessIdleTimer);
  // Free ~100 MB of wasm memory when OCR hasn't been used for a while.
  tessIdleTimer = setTimeout(async () => {
    const w = tessWorker;
    tessWorker = null;
    if (w) (await w).terminate().catch(() => {});
  }, 3 * 60 * 1000);
  if (!tessWorker) {
    const { createWorker } = require('tesseract.js');
    tessWorker = createWorker(['rus', 'eng'], 1, {
      langPath: path.join(ctx.paths.resources, 'tessdata'),
      cachePath: path.join(ctx.paths.userData, 'tessdata-cache'),
      gzip: true,
      logger: () => {},
      errorHandler: (e) => console.error('[ocr] tesseract', e),
    });
    tessWorker.catch(() => (tessWorker = null));
  }
  return tessWorker;
}

function tessBox({ x0, y0, x1, y1 }) {
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

function wordBoxes(line, text) {
  const words = [];
  let end = 0;
  for (const word of line.words || []) {
    const value = word.text?.trim();
    if (!value) continue;
    const start = text.indexOf(value, end);
    // Map only a sequential alignment; a later copy of a word is an unsafe substitute.
    if (start < 0 || text.slice(end, start).trim() || !word.bbox) break;
    end = start + value.length;
    words.push({ start, end, box: tessBox(word.bbox) });
  }
  return words;
}

async function tesseractOcr(png, details) {
  const worker = await getTesseract();
  const { data } = await worker.recognize(png, {}, { blocks: true, text: true });
  const lines = [];
  for (const block of data.blocks || []) {
    for (const para of block.paragraphs || []) {
      for (const line of para.lines || []) {
        const text = (line.text || '').replace(/\s+$/, '');
        // The search for personal data needs badly read lines too.
        if (!text.trim() || (line.confidence < 30 && !details)) continue;
        const result = { text, confidence: line.confidence / 100, box: tessBox(line.bbox) };
        if (details) result.words = wordBoxes(line, text);
        lines.push(result);
      }
    }
  }
  return { lines };
}

function jsqrScan(png) {
  try {
    const jsQR = require('jsqr');
    let img = nativeImage.createFromBuffer(png);
    let { width, height } = img.getSize();
    const originalWidth = width;
    // Large images are slow for jsQR; QR codes survive downscaling well.
    const max = 1600;
    if (Math.max(width, height) > max) {
      const k = max / Math.max(width, height);
      img = img.resize({ width: Math.round(width * k), height: Math.round(height * k) });
      ({ width, height } = img.getSize());
    }
    const bgra = img.toBitmap();
    const rgba = new Uint8ClampedArray(bgra.length);
    for (let i = 0; i < bgra.length; i += 4) {
      rgba[i] = bgra[i + 2];
      rgba[i + 1] = bgra[i + 1];
      rgba[i + 2] = bgra[i];
      rgba[i + 3] = 255;
    }
    const res = jsQR(rgba, width, height, { inversionAttempts: 'attemptBoth' });
    if (!res?.data) return [];
    const scale = originalWidth / width;
    const xs = [res.location.topLeftCorner.x, res.location.bottomRightCorner.x, res.location.topRightCorner.x, res.location.bottomLeftCorner.x];
    const ys = [res.location.topLeftCorner.y, res.location.bottomRightCorner.y, res.location.topRightCorner.y, res.location.bottomLeftCorner.y];
    const x = Math.min(...xs) * scale;
    const y = Math.min(...ys) * scale;
    return [{ text: res.data, symbology: 'QR', box: { x, y, width: Math.max(...xs) * scale - x, height: Math.max(...ys) * scale - y } }];
  } catch (e) {
    console.warn('[ocr] jsQR failed', e.message);
    return [];
  }
}

// Recognize text and QR codes in a PNG buffer.
// → { text, lines: [{ text, box, confidence }], qr: [{ text, box }], engine }
async function recognize(pngData, { details = false } = {}) {
  const png = toBuffer(pngData);
  const native = ctx.modules.native;
  const caps = native?.capabilities?.() || {};

  let lines = null;
  let engine = 'tesseract';
  if (caps.ocr && Date.now() >= nativeOcrRetryAt) {
    try {
      const res = await native.ocr(png, { details });
      lines = res.lines || [];
      engine = 'vision';
    } catch (e) {
      console.warn('[ocr] native OCR failed, falling back to tesseract', e.message);
      // A broken system model can fail every request for tens of seconds. Keep the
      // bundled offline fallback usable while allowing Vision to recover later.
      if (/CRImageReaderError/.test(e.message)) nativeOcrRetryAt = Date.now() + 60000;
    }
  }
  const qrPromise = details ? [] : (async () => {
    if (caps.barcodes) {
      try {
        return await native.barcodes(png);
      } catch (e) {
        console.warn('[ocr] native barcodes failed', e.message);
      }
    }
    return jsqrScan(png);
  })();
  if (!lines) lines = (await tesseractOcr(png, details)).lines;
  const qr = (await qrPromise) || [];
  return { text: lines.map((l) => l.text).join('\n'), lines, qr, engine };
}

function register() {
  ctx.handle('native:ocr', (e, { data, details }) => recognize(data, { details: details === true }));
  ctx.handle('native:remove-bg', async (e, { data }) => {
    const native = ctx.modules.native;
    if (!native?.capabilities?.().removeBackground) throw new Error('unsupported');
    return native.removeBackground(toBuffer(data));
  });
  ctx.handle('native:capabilities', () => {
    const caps = ctx.modules.native?.capabilities?.() || {};
    return {
      ocr: true, // tesseract fallback is always available
      removeBackground: !!caps.removeBackground,
      systemAudio: !!caps.systemAudio || ctx.isWin,
      scrollInject: !!caps.scroll,
      windowList: !!caps.windowList,
    };
  });
}

module.exports = { register, recognize };

'use strict';
// PNG encoding of large screenshots in a worker thread. nativeImage.toPNG() blocks the main
// process for about 300 ms on a Retina display. The worker compresses the rows unfiltered and
// with the Sub filter at the same time and keeps the smaller file: text and code favour the
// first, gradients and photos the second. Files are about as large as those of toPNG().

const zlib = require('zlib');
const { promisify } = require('util');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');

const SMALL = 1e6; // pixels; toPNG() is quicker than starting a worker
const LEVEL = 4;

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'latin1');
  data.copy(out, 8);
  out.writeUInt32BE(zlib.crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

// BGRA pixels → PNG, or null when a pixel is not opaque (the pixels are premultiplied).
async function encodeOpaque(bgra, width, height) {
  const stride = width * 3 + 1;
  const plain = Buffer.allocUnsafe(stride * height);
  const sub = Buffer.allocUnsafe(stride * height);
  let from = 0;
  let to = 0;
  for (let y = 0; y < height; y++) {
    plain[to] = 0;
    sub[to++] = 1;
    let r = 0;
    let g = 0;
    let b = 0;
    for (let x = 0; x < width; x++, from += 4, to += 3) {
      if (bgra[from + 3] !== 255) return null;
      const nextR = bgra[from + 2];
      const nextG = bgra[from + 1];
      const nextB = bgra[from];
      plain[to] = nextR;
      plain[to + 1] = nextG;
      plain[to + 2] = nextB;
      sub[to] = nextR - r;
      sub[to + 1] = nextG - g;
      sub[to + 2] = nextB - b;
      r = nextR;
      g = nextG;
      b = nextB;
    }
  }
  const deflate = promisify(zlib.deflate);
  const packed = await Promise.all([plain, sub].map((rows) => deflate(rows, { level: LEVEL })));
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8); // 8-bit RGB
  return Buffer.concat([
    Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'),
    chunk('IHDR', header),
    chunk('IDAT', packed[0].length <= packed[1].length ? packed[0] : packed[1]),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function encodeInWorker(data) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(__filename, { workerData: data });
    worker.once('message', (png) => resolve(png && Buffer.from(png.buffer, png.byteOffset, png.byteLength)));
    worker.once('error', reject);
    worker.once('exit', () => reject(new Error('the PNG worker stopped')));
  });
}

// nativeImage → PNG bytes
async function encodePng(img) {
  const { width, height } = img.getSize();
  if (width * height >= SMALL) {
    const bgra = img.toBitmap();
    if (bgra.length === width * height * 4) {
      try {
        const png = await encodeInWorker({ bgra, width, height });
        if (png) return png;
      } catch (e) {
        console.warn('[png] worker failed', e.message);
      }
    }
  }
  return img.toPNG();
}

if (!isMainThread && workerData?.bgra) {
  encodeOpaque(workerData.bgra, workerData.width, workerData.height).then((png) => parentPort.postMessage(png));
}

module.exports = { encodePng };

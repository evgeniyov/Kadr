// Mouse click rings in recordings: where a click lands in the video, how a ring looks,
// and which frames carry one. Drawn into the frames, because a window recording would not
// include an overlay window.

export const RING_MS = 600;

// Where a w×h picture sits inside the output. Rounding to even dimensions can leave a
// one-pixel gap: letterbox only when the source has actually changed aspect ratio.
export function fitRect(w, h, outW, outH) {
  const k = Math.min(outW / w, outH / h);
  const width = Math.round(w * k);
  const height = Math.round(h * k);
  if (outW - width <= 1 && outH - height <= 1) return { x: 0, y: 0, width: outW, height: outH };
  return { x: Math.round((outW - width) / 2), y: Math.round((outH - height) / 2), width, height };
}

// Global click (DIP) → output pixels, or null when it is outside the recorded picture.
//   area    global DIP rect the whole source frame shows: the display, or the window at that moment
//   frame   source frame size in px (the capture may be scaled, so it stands in for the display scale)
//   source  the part of the frame that is recorded, in px (a region, or all of it)
//   dest    where that part is drawn in the output, in px (see fitRect)
export function clickPoint({ x, y }, { area, frame, source, dest }) {
  if (!(area?.width > 0 && area?.height > 0)) return null;
  const u = (((x - area.x) / area.width) * frame.width - source.x) / source.width;
  const v = (((y - area.y) / area.height) * frame.height - source.y) / source.height;
  if (!(u >= 0 && u < 1 && v >= 0 && v < 1)) return null;
  return { x: dest.x + u * dest.width, y: dest.y + v * dest.height };
}

const ringSize = ({ width, height }) => Math.max(16, Math.min(width, height) * 0.04);

// progress 0..1. A dark edge keeps the bright ring visible on light content.
export function drawRing(g, { x, y, progress }, output) {
  const size = ringSize(output);
  const radius = size * (1 - 0.7 * (1 - progress) ** 3);
  const alpha = 1 - progress ** 2;
  g.beginPath();
  g.arc(x, y, radius, 0, Math.PI * 2);
  g.lineWidth = size * 0.24;
  g.strokeStyle = `rgba(0, 0, 0, ${0.45 * alpha})`;
  g.stroke();
  g.lineWidth = size * 0.14;
  g.strokeStyle = `rgba(255, 214, 10, ${alpha})`;
  g.stroke();
}

// ---- Rings on captured pixels ----------------------------------------------------
// A frame that went through a canvas comes back in the canvas colour space. When the
// capture uses another one, H.264 parameters change in the middle of the file and
// MediaRecorder stops with an error. So the rings are blended into a copy of the frame
// that keeps its pixel format and colour space.

export const canBlend = (frame) => frame.format === 'NV12' || frame.format === 'I420';

const LUMA = { bt709: [0.2126, 0.0722], smpte170m: [0.299, 0.114], bt470bg: [0.299, 0.114], 'bt2020-ncl': [0.2627, 0.0593] };

function yuvConverter({ matrix, fullRange } = {}) {
  const [kr, kb] = LUMA[matrix] || LUMA.bt709;
  const [base, yScale, cScale] = fullRange ? [0, 1, 1] : [16, 219 / 255, 224 / 255];
  return (r, g, b) => {
    const y = kr * r + (1 - kr - kb) * g + kb * b;
    return [base + y * yScale, 128 + ((b - y) / (2 - 2 * kb)) * cScale, 128 + ((r - y) / (2 - 2 * kr)) * cScale];
  };
}

// Blends an RGBA patch into 4:2:0 pixels with its top left corner at (left, top), both even.
export function blendPatch({ data, layout, width, height, colorSpace }, { data: rgba, width: size }, left, top) {
  const toYuv = yuvConverter(colorSpace);
  const [luma, ...chroma] = layout;
  // NV12 keeps U and V side by side in one plane, I420 has a plane for each.
  const planes = chroma.length === 1 ? [{ ...chroma[0], step: 2 }, { offset: chroma[0].offset + 1, stride: chroma[0].stride, step: 2 }] : chroma.map((p) => ({ ...p, step: 1 }));
  const mix = (at, value, alpha) => {
    data[at] = Math.round(data[at] + (value - data[at]) * alpha);
  };
  for (let y = Math.max(0, -top); y < size && top + y < height; y += 2) {
    for (let x = Math.max(0, -left); x < size && left + x < width; x += 2) {
      let alpha = 0;
      let u = 0;
      let v = 0;
      for (const [dx, dy] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
        const p = ((y + dy) * size + x + dx) * 4;
        const a = rgba[p + 3] / 255;
        if (!a) continue;
        const yuv = toYuv(rgba[p], rgba[p + 1], rgba[p + 2]);
        mix(luma.offset + (top + y + dy) * luma.stride + left + x + dx, yuv[0], a);
        alpha += a;
        u += yuv[1] * a;
        v += yuv[2] * a;
      }
      if (!alpha) continue;
      const row = (top + y) / 2;
      const column = (left + x) / 2;
      [u, v].forEach((sum, i) => mix(planes[i].offset + row * planes[i].stride + column * planes[i].step, sum / alpha, alpha / 4));
    }
  }
}

let patch = null; // small canvas for one ring

// → VideoFrame: a copy of `rect` of the frame (even edges) with the rings on it.
export async function copyWithRings(frame, rect, rings, timestamp) {
  const { width, height } = rect;
  const data = new Uint8Array(frame.allocationSize({ rect }));
  const { format, colorSpace } = frame;
  const layout = await frame.copyTo(data, { rect });
  const size = Math.ceil(ringSize(rect) * 1.2) * 2;
  for (const { x, y, progress } of rings) {
    patch ??= new OffscreenCanvas(size, size).getContext('2d', { willReadFrequently: true });
    patch.clearRect(0, 0, size, size);
    const left = Math.floor((x - size / 2) / 2) * 2;
    const top = Math.floor((y - size / 2) / 2) * 2;
    drawRing(patch, { x: x - left, y: y - top, progress }, rect);
    blendPatch({ data, layout, width, height, colorSpace }, patch.getImageData(0, 0, size, size), left, top);
  }
  return new VideoFrame(data, { format, codedWidth: width, codedHeight: height, layout, timestamp, colorSpace, transfer: [data.buffer] });
}

// ---- Ring timing -------------------------------------------------------------------

// Tracks the rings on the video's own clock (frame timestamps, µs). A static screen
// delivers no frames, so the newest one is kept and `redraw(frame, timestamp)` is called
// at the recording frame rate until the last ring has faded and its traces are encoded away.
export function clickRings({ fps, redraw, now = () => performance.now() }) {
  let frame = null;
  let arrivedAt = 0;
  let rings = []; // { x, y, start }
  // A software H.264 encoder can leave blocks of the last ring in the frames after it. It
  // refreshed them within fps / 2 frames when measured, so send twice as many without a ring.
  const enoughClean = fps;
  let cleanFrames = enoughClean; // since the last one with a ring
  let last = -Infinity;
  let timer = null;

  const sourceTime = () => frame.timestamp + (now() - arrivedAt) * 1000;

  function stopTimer() {
    clearInterval(timer);
    timer = null;
  }

  function tick() {
    if (!rings.length && cleanFrames >= enoughClean) return stopTimer();
    // While the source delivers frames itself, they carry the rings.
    if (now() - arrivedAt > 1500 / fps) redraw(frame, sourceTime());
  }

  return {
    // Takes over the frame. Holding more than one could starve the capturer.
    hold(next) {
      frame?.close();
      frame = next;
      arrivedAt = now();
    },
    add({ x, y }) {
      if (!frame) return;
      rings.push({ x, y, start: sourceTime() });
      timer ??= setInterval(tick, 1000 / fps);
      tick();
    },
    // What a video frame with this timestamp shows. A source frame can be a little older
    // than a redrawn one, hence the correction.
    at(timestamp) {
      last = Math.max(timestamp, last + 1);
      rings = rings.filter((r) => last - r.start < RING_MS * 1000);
      const visible = rings.filter((r) => r.start <= last);
      cleanFrames = visible.length ? 0 : cleanFrames + 1;
      return { timestamp: last, rings: visible.map((r) => ({ x: r.x, y: r.y, progress: (last - r.start) / (RING_MS * 1000) })) };
    },
    stop() {
      stopTimer();
      rings = [];
      frame?.close();
      frame = null;
    },
  };
}

// MediaRecorder removes paused time. Use its start, pause and resume commands on the
// worker's monotonic clock so wall clock changes and pause lengths stay out of the video.
export function clickClock(now = () => performance.now()) {
  let since = null;
  let previous = 0;
  return {
    resume() {
      since ??= now();
    },
    pause() {
      if (since != null) previous += now() - since;
      since = null;
    },
    time() {
      return (previous + (since == null ? 0 : now() - since)) / 1000;
    },
  };
}

export function recordedClick(time, { x, y }, { width, height }) {
  // A rounding-sized strip can be lost when an odd capture is aligned to the encoder.
  return { time, x: Math.max(0, Math.min(1, x / width)), y: Math.max(0, Math.min(1, y / height)) };
}

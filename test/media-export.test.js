'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { ffmpegPath } = require('../src/main/ffmpeg');
const bin = ffmpegPath();
const plan = require('../src/renderer/recorder/shared/export-plan.mjs');
const { sanitizeSpec } = require('../src/main/recording/export-spec');
// Kadr ships FFmpeg 8 and reads options from files (-/metadata), which came with version 7.
// The Linux CI job has an older one; the macOS job runs these tests with the shipped build.
const ffmpegMajor = Number(/ffmpeg version n?(\d+)/.exec(spawnSync(bin, ['-version'], { encoding: 'utf8' }).stdout)?.[1] ?? Infinity);
const skip = ffmpegMajor < 7 && `FFmpeg ${ffmpegMajor} cannot read options from files`;
// Only lavfi-generated frames and tones, temporary files, and local file/pipe protocols.
test('real ffmpeg export keeps exactly the selected synthetic AAC track', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadr-media-regression-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = (args) => {
    const r = spawnSync(bin, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args], { encoding: null, timeout: 20000, maxBuffer: 5 * 1024 * 1024 });
    assert.equal(r.status, 0, r.stderr?.toString()); return r.stdout;
  };
  const input = path.join(dir, 'fixture.mp4');
  run(['-f', 'lavfi', '-i', 'color=c=blue:s=160x90:r=2:d=2', ...[440, 660, 880].flatMap((f) => ['-f', 'lavfi', '-i', `sine=frequency=${f}:duration=2`]), '-map', '0:v:0', '-map', '1:a:0', '-map', '2:a:0', '-map', '3:a:0', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', input]);
  const hashTrack = (file, track) => crypto.createHash('sha256').update(run(['-protocol_whitelist', 'file,pipe', '-i', file, '-map', `0:a:${track}`, '-c:a', 'copy', '-f', 'adts', 'pipe:1'])).digest('hex');
  const src = { durationMs: 2000, width: 160, height: 90, video: 'h264', audio: 'aac' };
  const expected = [0, 1, 2].map((i) => hashTrack(input, i)); assert.equal(new Set(expected).size, 3);
  for (const format of ['mp4', 'm4a']) for (const track of [1, 2]) {
    const output = path.join(dir, `track-${track}.${format}`);
    for (const pass of plan.buildExportArgs(src, sanitizeSpec({ format, audioTrack: track }), input, output).passes) run(['-protocol_whitelist', 'file,pipe', ...pass]);
    assert.equal(hashTrack(output, 0), expected[track], `${format}: selected track ${track}`);
    assert.notEqual(hashTrack(output, 0), expected[0], 'the mix must not replace the selected source');
  }
});
test('mixed-codec source exports selected Opus audio as compatible AAC in MP4 and M4A', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadr-mixed-audio-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = (args) => {
    const r = spawnSync(bin, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args], { encoding: 'utf8', timeout: 20000 });
    assert.equal(r.status, 0, r.stderr);
  };
  const input = path.join(dir, 'mixed.mkv');
  run(['-f', 'lavfi', '-i', 'color=c=green:s=160x90:r=2:d=1', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-f', 'lavfi', '-i', 'sine=frequency=880:duration=1', '-map', '0:v', '-map', '1:a', '-map', '2:a', '-c:v', 'libx264', '-c:a:0', 'aac', '-c:a:1', 'libopus', input]);
  const post = require('../src/main/recording/post');
  const src = await post.probe(input); assert.equal(src.audioTracks[0].codec, 'aac'); assert.equal(src.audioTracks[1].codec, 'opus');
  for (const format of ['mp4', 'm4a']) {
    const out = path.join(dir, `selected.${format}`);
    const exportPlan = plan.buildExportArgs(src, sanitizeSpec({ format, audioTrack: 1 }), input, out);
    assert.equal(exportPlan.copy, false);
    for (const pass of exportPlan.passes) run(['-protocol_whitelist', 'file,pipe', ...pass]);
    const info = await post.probe(out); assert.equal(info.audio, 'aac'); assert.equal(info.audioTracks.length, 1); assert(info.durationMs > 0);
  }
});

test('rotated phone video uses displayed dimensions when resizing and cropping', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadr-rotated-video-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = (args) => {
    const r = spawnSync(bin, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args], { encoding: 'utf8', timeout: 20000 });
    assert.equal(r.status, 0, r.stderr);
  };
  const base = path.join(dir, 'base.mp4');
  run(['-f', 'lavfi', '-i', 'testsrc2=s=160x90:r=2:d=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', base]);
  const post = require('../src/main/recording/post');
  for (const rotation of [90, 180, 270]) {
    const input = path.join(dir, `rotated-${rotation}.mp4`);
    // Set the display matrix explicitly. Some FFmpeg builds ignore the legacy rotate tag.
    run(['-display_rotation:v:0', String(rotation), '-i', base, '-c', 'copy', input]);
    const src = await post.probe(input);
    const expected = rotation === 180 ? { width: 160, height: 90 } : { width: 90, height: 160 };
    assert.equal(src.width, expected.width);
    assert.equal(src.height, expected.height);
    const size = plan.presetSize(expected, 'half');
    const output = path.join(dir, `resized-${rotation}.mp4`);
    const spec = sanitizeSpec({ format: 'mp4', crop: { x: 0, y: 0, ...expected }, size });
    for (const pass of plan.buildExportArgs(src, spec, input, output).passes) run(pass);
    const out = await post.probe(output);
    assert.equal(out.width, size.width);
    assert.equal(out.height, size.height);
    assert(out.durationMs > 0);
  }
});

const GREY = 8; // the picture around the landmarks

// Where the white landmarks are in every frame, to a fraction of a pixel. `expected(time)` gives
// their places by calculation; a mark is looked for around it, so one that is elsewhere shows up as an error.
function landmarks(file, { width, height }, fps, expected) {
  const r = spawnSync(bin, ['-hide_banner', '-loglevel', 'error', '-i', file, '-fps_mode', 'passthrough', '-vf', 'format=rgb24,format=gray', '-f', 'rawvideo', 'pipe:1'], { timeout: 20000, maxBuffer: 2 ** 28 });
  assert.equal(r.status, 0, r.stderr?.toString());
  const count = r.stdout.length / (width * height);
  return Array.from({ length: count }, (_, n) => expected(n / fps).map(({ x, y, size }) => {
    const reach = size / 2 + 5;
    if (x < reach || y < reach || x > width - reach || y > height - reach) return null; // cut off by the edge
    let sum = 0, sx = 0, sy = 0;
    for (let py = Math.floor(y - reach); py < y + reach; py++) for (let px = Math.floor(x - reach); px < x + reach; px++) {
      const light = Math.max(0, r.stdout[(n * height + py) * width + px] - GREY - 12);
      sum += light; sx += light * (px + 0.5); sy += light * (py + 0.5);
    }
    return { x: sx / sum, y: sy / sum, off: Math.hypot(sx / sum - x, sy / sum - y) };
  }));
}

test('click zoom: exports centre the clicks at their time, move smoothly and match the preview', { skip }, async (t) => {
  const post = require('../src/main/recording/post');
  const { viewRect } = require('../src/renderer/recorder/shared/click-zoom.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadr-click-zoom-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = (args) => {
    const r = spawnSync(bin, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args], { timeout: 20000 });
    assert.equal(r.status, 0, r.stderr?.toString());
  };
  // Marks at the first two clicks (they share a zoom) and at the third one, near a corner.
  const marks = [[384, 216], [256, 216], [600, 320]];
  const raw = path.join(dir, 'raw.mp4');
  const input = path.join(dir, 'renamed.mp4');
  run(['-f', 'lavfi', '-i', `color=0x080808:s=640x360:r=30:d=9,${marks.map(([x, y]) => `drawbox=x=${x - 8}:y=${y - 8}:w=16:h=16:color=white:t=fill`).join(',')}`, '-c:v', 'libx264', '-crf', '12', raw]);
  const clicks = [1, 2.5, 6].map((time, i) => ({ time, x: marks[i][0] / 640, y: marks[i][1] / 360 }));
  await post.finalize({ input: raw, output: path.join(dir, 'original.mp4'), clicks: clicks.map((c) => ({ ...c, title: 'not stored' })) });
  await post.moveFile(path.join(dir, 'original.mp4'), input);
  const src = await post.probe(input);
  assert.deepEqual(src.clicks.map((c) => c.time), [1, 2.5, 6]);
  assert(src.clicks.every((c, i) => Object.keys(c).length === 3 && Math.abs(c.x - clicks[i].x) < 1e-5 && Math.abs(c.y - clicks[i].y) < 1e-5));

  // Exports and checks every frame against the rectangle the preview uses → landmark positions.
  const check = (name, options, sourceTime) => {
    const spec = sanitizeSpec({ format: 'mp4', quality: 'max', clickZoom: { strength: 2, clicks: [0, 1, 2] }, ...options });
    const output = path.join(dir, `${name}.${spec.format}`);
    for (const args of plan.buildExportArgs(src, spec, input, output, { palette: path.join(dir, 'palette.png') }).passes) run(args);
    const { segments, clock } = plan.clickCamera(src, spec);
    const crop = spec.crop || { x: 0, y: 0, width: 640, height: 360 };
    const size = spec.size || { width: 640, height: 360 };
    const frames = landmarks(output, size, spec.fps || 30, (time) => {
      const view = viewRect(segments, clock(sourceTime(time)));
      return marks.map(([x, y]) => ({
        x: ((x - crop.x) / crop.width - view.x) / view.span * size.width,
        y: ((y - crop.y) / crop.height - view.y) / view.span * size.height,
        size: 16 / crop.width / view.span * size.width,
      }));
    });
    const worst = Math.max(...frames.flat().map((m) => (m ? m.off : 0)));
    assert(worst < 0.3, `${name}: a mark is ${worst.toFixed(2)} px from its place in the preview`);
    return frames;
  };
  const near = (mark, [x, y], what) => assert(mark && Math.hypot(mark.x - x, mark.y - y) < 0.5, `${what}: ${JSON.stringify(mark)}`);
  const oneWay = (frames, mark, from, to, direction) => {
    const xs = frames.slice(from, to + 1).map((f) => f[mark]?.x).filter((x) => x != null);
    assert(xs.length > 8 && xs.every((x, i) => !i || (x - xs[i - 1]) * direction > -0.05), xs.map((x) => x.toFixed(2)).join(' '));
    assert(Math.abs(xs.at(-1) - xs[0]) > 20);
  };

  const whole = check('whole', {}, (time) => time);
  assert.equal(whole.length, 270);
  near(whole[11][0], [384, 216], 'the whole picture before the first zoom');
  near(whole[30][0], [320, 180], 'the first click is centred when it happens');
  near(whole[57][0], [320, 180], 'the view stays');
  near(whole[75][1], [320, 180], 'the second click is centred after a pan');
  near(whole[180][2], [560, 280], 'the view stops at the edges for a click in the corner');
  near(whole[134][1], [256, 216], 'the whole picture after the group');
  near(whole[240][2], [600, 320], 'the whole picture at the end');
  oneWay(whole, 0, 12, 30, -1);
  oneWay(whole, 1, 57, 75, 1);
  oneWay(whole, 1, 111, 132, -1);

  // Trim, a removed part (3 to 5 s), double speed, crop and a smaller size.
  const edits = {
    trim: { start: 0.2, end: 8.6 }, cuts: [{ start: 3, end: 5 }], speed: 2,
    crop: { x: 32, y: 16, width: 592, height: 332 }, size: { width: 320, height: 180 },
  };
  const at = (time) => 0.2 + time * 2 + (0.2 + time * 2 >= 3 - 1e-6 ? 2 : 0);
  const cut = check('cut', edits, at);
  assert.equal(cut.length, 96);
  near(cut[12][0], [160, 90], 'the first click after a trim at double speed');
  near(cut[57][2], [(568 / 592 - 0.5) * 640, (304 / 332 - 0.5) * 360], 'the click after the removed part');
  oneWay(cut, 1, 13, 30, 1);

  const gif = check('gif', { ...edits, format: 'gif', fps: 15 }, at);
  assert.equal(gif.length, 48);
  near(gif[6][0], [160, 90], 'the first click in a GIF');
});

test('click zoom: a picture that stands still keeps moving up to the end', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadr-click-still-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const input = path.join(dir, 'in.mkv');
  const output = path.join(dir, 'out.mp4');
  const make = (args) => {
    const r = spawnSync(bin, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args], { timeout: 20000 });
    assert.equal(r.status, 0, r.stderr?.toString());
  };
  make(['-f', 'lavfi', '-i', 'color=0x080808:s=320x180:r=30:d=0.5,drawbox=x=184:y=100:w=16:h=16:color=white:t=fill', '-f', 'lavfi', '-i', 'sine=d=4', '-c:v', 'libx264', input]);
  const src = { durationMs: 4000, width: 320, height: 180, fps: 30, tbr: 30, video: 'h264', audio: 'vorbis', clicks: [{ time: 2, x: 0.6, y: 0.6 }] };
  make(plan.buildExportArgs(src, sanitizeSpec({ format: 'mp4', clickZoom: { strength: 2, clicks: [0] } }), input, output).passes[0]);
  const frames = landmarks(output, { width: 320, height: 180 }, 30, (time) => [time === 2 ? { x: 160, y: 90, size: 32 } : { x: 192, y: 108, size: 16 }]);
  assert.equal(frames.length, 120);
  assert(frames[60][0].off < 0.5 && frames[119][0].off < 0.5);
});

test('clicks keep their moment and place through exports without zoom', async (t) => {
  const post = require('../src/main/recording/post');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadr-click-keep-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const input = path.join(dir, 'in.mp4');
  const r = spawnSync(bin, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=s=160x90:r=10:d=6', '-c:v', 'libx264', '-g', '20', '-keyint_min', '20', '-sc_threshold', '0', input], { timeout: 20000 });
  assert.equal(r.status, 0, r.stderr?.toString());
  assert(Math.abs(await post.keyframeBefore(input, 3.5) - 2) < 0.001);
  const src = { ...(await post.probe(input)), clicks: [{ time: 1, x: 0.5, y: 0.5 }, { time: 2.5, x: 0.25, y: 0.5 }, { time: 5, x: 0.75, y: 0.5 }] };
  const trim = { start: 3.5, end: 6 };
  const plain = sanitizeSpec({ format: 'mp4', trim });
  assert.equal(plan.exportMode(src, plain), 'copy', 'clicks alone do not make a trim re-encode');
  assert.deepEqual(plan.exportedClicks(src, plain, 2), [{ time: 0.5, x: 0.25, y: 0.5 }, { time: 3, x: 0.75, y: 0.5 }]);
  const edited = sanitizeSpec({ format: 'mp4', trim, speed: 2, crop: { x: 80, y: 0, width: 80, height: 90 } });
  assert.deepEqual(plan.exportedClicks(src, edited), [{ time: 0.75, x: 0.5, y: 0.5 }]);
  const zoomed = sanitizeSpec({ format: 'mp4', clickZoom: { strength: 1.5, clicks: [2] } });
  assert.equal(plan.exportMode(src, zoomed), 'encode');
  assert.deepEqual(plan.exportedClicks(src, zoomed), [], 'a zoomed video cannot be zoomed again');
  const none = sanitizeSpec({ format: 'mp4', clickZoom: { strength: 1.5, clicks: [] } });
  assert.equal(plan.exportMode(src, none), 'copy', 'no marks left, nothing to zoom');
});

test('long click histories survive MP4 and WebM remux without going in a command-line argument', { skip }, async (t) => {
  const post = require('../src/main/recording/post');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadr-click-metadata-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const clicks = Array.from({ length: 2400 }, (_, i) => ({ time: i / 1000, x: 0.125, y: 0.375 }));
  for (const [format, codec] of [['mp4', 'libx264'], ['webm', 'libvpx-vp9']]) {
    const raw = path.join(dir, `raw.${format}`);
    const output = path.join(dir, `finished.${format}`);
    const encode = spawnSync(bin, [
      '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=black:s=32x32:r=2:d=3',
      '-c:v', codec, raw,
    ], { timeout: 20000 });
    assert.equal(encode.status, 0, encode.stderr?.toString());
    await post.finalize({ input: raw, output, clicks });
    const info = await post.probe(output);
    assert.equal(info.width, 32);
    assert.equal(info.clicks.length, clicks.length, format);
    assert.deepEqual(info.clicks, clicks);
    assert.deepEqual(fs.readdirSync(dir).filter((name) => name.endsWith('.clicks')), []);
  }
});

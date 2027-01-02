'use strict';
// Removing parts of a video: range maths, editor state and real ffmpeg exports.
// The synthetic clip changes its brightness and its tone every second, so each moment of
// an export tells which second of the source it shows and which one it plays. The gradient
// strip at the bottom only gives the GIF palette more than ten flat greys to work with.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { ffmpegPath } = require('../src/main/ffmpeg');
const { probe } = require('../src/main/recording/post');
const { sanitizeSpec } = require('../src/main/recording/export-spec');
const plan = require('../src/renderer/recorder/shared/export-plan.mjs');
const { addCut, cutAt, playbackJump, History } = require('../src/renderer/recorder/editor/edits.mjs');

const SECONDS = 10;
const RATE = 48000;
const TITLES = ['Kadr: mix', 'Kadr: microphone', 'Kadr: system'];
const tone = (second, track = 0) => 500 + 250 * second + 80 * track;
const CUTS = [{ start: 1.5, end: 3.2 }, { start: 5.1, end: 6.5 }, { start: 8, end: 8.25 }];
const TRIM = { start: 0.5, end: 9.5 };
let dir;
let clip;

function run(args) {
  const r = spawnSync(ffmpegPath(), ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args], { encoding: null, timeout: 120000, killSignal: 'SIGKILL', maxBuffer: 256 * 1024 * 1024 });
  assert.equal(r.status, 0, r.stderr?.toString());
  return r.stdout;
}

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadr-cuts-'));
  clip = path.join(dir, 'clip.mp4');
  run([
    '-f', 'lavfi', '-i', `color=black:s=160x90:r=30:d=${SECONDS},format=yuv420p,geq=lum='if(gt(Y,79),20+1.3*X,30+20*floor(T+0.001))':cb=128:cr=128`,
    ...[0, 1, 2].flatMap((k) => ['-f', 'lavfi', '-i', `aevalsrc='0.5*sin(2*PI*(500+250*floor(t)+${80 * k})*t)':s=${RATE}:d=${SECONDS}`]),
    '-map', '0:v', '-map', '1:a', '-map', '2:a', '-map', '3:a',
    '-c:v', 'libx264', '-g', '30', '-c:a', 'aac',
    ...TITLES.flatMap((title, i) => [`-metadata:s:a:${i}`, `handler_name=${title}`]),
    clip,
  ]);
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

async function exportClip(input, rawSpec, name) {
  const src = await probe(input);
  const spec = sanitizeSpec(rawSpec);
  const output = path.join(dir, `${name}.${plan.FORMATS[spec.format].ext}`);
  const result = plan.buildExportArgs(src, spec, input, output, { palette: path.join(dir, 'palette.png') });
  for (const args of result.passes) run(args);
  return { src, spec, output, ...result, info: await probe(output) };
}

// → source second shown at an output time.
function shownSeconds(file) {
  const luma = run(['-i', file, '-map', '0:v:0', '-vf', 'fps=60:start_time=0,crop=iw:ih*0.8:0:0,scale=1:1:flags=area,format=gray', '-f', 'rawvideo', 'pipe:1']);
  return { duration: luma.length / 60, at: (t) => Math.round((luma[Math.min(luma.length - 1, Math.round(t * 60))] * (219 / 255) + 6) / 20) - 1 };
}

// → source second heard at an output time (the strongest of the known tones, 20 ms window).
function heardSeconds(file, track = 0, sourceTrack = track) {
  const pcm = run(['-i', file, '-map', `0:a:${track}`, '-af', 'aresample=async=1:first_pts=0', '-ac', '1', '-ar', String(RATE), '-f', 's16le', 'pipe:1']);
  const samples = new Int16Array(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + (pcm.length & ~1)));
  const power = (from, hz) => {
    let re = 0, im = 0;
    for (let i = 0; i < 960; i++) {
      const x = (samples[from + i] || 0) * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / 959));
      re += x * Math.cos((2 * Math.PI * hz * i) / RATE);
      im += x * Math.sin((2 * Math.PI * hz * i) / RATE);
    }
    return re * re + im * im;
  };
  const at = (t) => {
    const from = Math.max(0, Math.round(t * RATE) - 480);
    const powers = Array.from({ length: SECONDS }, (_, s) => power(from, tone(s, sourceTrack)));
    return powers.indexOf(Math.max(...powers));
  };
  return { duration: samples.length / RATE, samples, at };
}

// Every moment that is not within `slack` of a change must come from the expected second.
function checkTimeline(seen, ranges, { speed = 1, slack = 0.045, what }) {
  let out = 0;
  let checked = 0;
  for (const r of ranges) {
    for (let t = r.start + 0.01; t < r.end; t += 0.02) {
      const edge = Math.min(t - r.start, r.end - t, Math.abs(t - Math.round(t)));
      if (edge / speed < slack) continue;
      const at = (out + t - r.start) / speed;
      assert.equal(seen.at(at), Math.floor(t), `${what}: output ${at.toFixed(3)}s must be source ${t.toFixed(3)}s`);
      checked++;
    }
    out += r.end - r.start;
  }
  assert(checked > 100);
}

test('kept ranges: trim alone is one range, removed parts split it, overlaps and outside parts are harmless', () => {
  const src = { durationMs: 10000 };
  const kept = (trim, cuts) => plan.keptRanges(src, { trim, cuts });
  assert.deepEqual(kept(null), [{ start: 0, end: 10 }]);
  assert.deepEqual(kept({ start: 2, end: 6 }, []), [{ start: 2, end: 6 }]);
  assert.deepEqual(kept(null, [{ start: 6, end: 7 }, { start: 2, end: 4 }, { start: 3, end: 5 }]), [{ start: 0, end: 2 }, { start: 5, end: 6 }, { start: 7, end: 10 }]);
  assert.deepEqual(kept({ start: 2, end: 8 }, [{ start: 0, end: 3 }, { start: 7, end: 9 }, { start: 9, end: 10 }]), [{ start: 3, end: 7 }]);
  assert.equal(plan.rangesDuration(kept(null, [{ start: 0, end: 10 }])), 0);
  assert.equal(plan.outputDuration(src, { cuts: [{ start: 1, end: 3 }], speed: 2 }), 4);
  assert.deepEqual(sanitizeSpec({ cuts: [{ start: 1, end: 2, x: 1 }, { start: 3, end: 3 }, { start: NaN, end: 2 }, null, 'x'] }).cuts, [{ start: 1, end: 2 }]);
  assert.deepEqual(sanitizeSpec({ cuts: 'x' }).cuts, []);
});

test('removed parts: overlapping ones join, touching ones stay separate to be restored one by one', () => {
  const cuts = addCut([{ start: 1, end: 2 }, { start: 5, end: 6 }], { start: 2, end: 3 });
  assert.deepEqual(cuts, [{ start: 1, end: 2 }, { start: 2, end: 3 }, { start: 5, end: 6 }]);
  assert.deepEqual(addCut(cuts, { start: 2.5, end: 5.5 }), [{ start: 1, end: 2 }, { start: 2, end: 6 }]);
  assert.deepEqual([cutAt(cuts, 1.5), cutAt(cuts, 3), cutAt(cuts, 5.5)], [0, -1, 2]);
});

test('playback jumps over removed parts and starts over at the end of a shortened clip', () => {
  const at = (cuts, trim) => (time) => playbackJump({ kept: plan.keptRanges({ durationMs: 10000 }, { trim, cuts }), cuts, duration: 10 }, time);
  const middle = at([{ start: 2, end: 4 }]);
  assert.deepEqual([1, 1.98, 3, 4, 5, 9.99].map(middle), [null, 4, 4, null, null, null]);
  assert.deepEqual([1, 3, 9.99].map(at([{ start: 0, end: 2 }])), [2, null, 2]);
  assert.equal(at([{ start: 8, end: 10 }])(7.98), 0);
  // As before cuts existed: playing from the part in front of the trim is allowed.
  assert.deepEqual([1, 6].map(at([], { start: 2, end: 6 })), [null, 2]);
});

test('undo and redo walk through edits and a new edit drops the redo steps', () => {
  const h = new History();
  h.reset({ cuts: [] });
  h.commit({ cuts: [] });
  assert.equal(h.undo(), null);
  h.commit({ cuts: [1] });
  h.commit({ cuts: [1, 2] });
  assert.deepEqual([h.undo(), h.undo(), h.undo(), h.redo()], [{ cuts: [1] }, { cuts: [] }, null, { cuts: [1] }]);
  h.commit({ cuts: [3] });
  assert.equal(h.redo(), null);
  assert.deepEqual(h.undo(), { cuts: [1] });
});

test('export mode: cuts re-encode, an unfit audio codec keeps the video copy, precise trimming does not', () => {
  const src = { durationMs: 10000, width: 160, height: 90, video: 'h264', audio: 'opus' };
  const trim = { start: 1, end: 5 };
  const mode = (spec, over) => plan.exportMode({ ...src, ...over }, { format: 'mp4', ...spec });
  assert.equal(mode({}), 'copyVideo');
  assert.equal(mode({ mute: true }), 'copy');
  assert.equal(mode({}, { audio: 'aac' }), 'copy');
  assert.equal(mode({ trim }), 'copyVideo');
  assert.equal(mode({ trim, precise: true }), 'encode');
  assert.equal(mode({ precise: true }), 'copyVideo');
  for (const change of [{ speed: 2 }, { fps: 30 }, { crop: { x: 0, y: 0, width: 80, height: 90 } }, { format: 'webm' }, { cuts: [{ start: 2, end: 3 }] }]) assert.equal(mode(change), 'encode', JSON.stringify(change));
  assert.equal(mode({ trim, cuts: [{ start: 7, end: 8 }] }, { audio: 'aac' }), 'copy', 'a part outside the clip changes nothing');
  assert.equal(mode({ cuts: [{ start: 0, end: 3 }] }, { audio: 'aac' }), 'encode', 'a removed beginning must not come back from the keyframe');
});

test('mp4 with cuts: picture and all three labelled tracks match the source on both sides of every join', async () => {
  const r = await exportClip(clip, { format: 'mp4', trim: TRIM, cuts: CUTS }, 'cuts');
  const ranges = plan.keptRanges(r.src, r.spec);
  assert.equal(ranges.length, 4);
  const expected = plan.outputDuration(r.src, r.spec);
  assert(Math.abs(expected - 5.65) < 1e-9);
  assert(Math.abs(r.info.durationMs / 1000 - expected) < 0.06, `duration ${r.info.durationMs}`);
  const picture = shownSeconds(r.output);
  assert(Math.abs(picture.duration - expected) < 0.05, `video ${picture.duration}`);
  checkTimeline(picture, ranges, { what: 'video' });
  assert.deepEqual(r.info.audioTracks.map((a) => [a.role, a.title]), [['mix', TITLES[0]], ['mic', TITLES[1]], ['system', TITLES[2]]]);
  for (const track of [0, 1, 2]) {
    const sound = heardSeconds(r.output, track);
    assert(Math.abs(sound.duration - expected) < 0.05, `audio ${sound.duration}`);
    checkTimeline(sound, ranges, { what: `audio ${track}`, slack: 0.025 });
  }
});

test('mp4 with cuts, crop, resize, fps, speed and a single source', async () => {
  const r = await exportClip(clip, { format: 'mp4', trim: TRIM, cuts: CUTS, speed: 2, fps: 15, audioTrack: 1, crop: { x: 20, y: 10, width: 120, height: 60 }, size: { width: 60, height: 30 } }, 'fast');
  const ranges = plan.keptRanges(r.src, r.spec);
  assert.deepEqual([r.info.width, r.info.height, r.info.fps, r.info.audioTracks.length], [60, 30, 15, 1]);
  assert(Math.abs(r.info.durationMs / 1000 - 5.65 / 2) < 0.1, `duration ${r.info.durationMs}`);
  checkTimeline(shownSeconds(r.output), ranges, { what: 'video', speed: 2, slack: 0.075 });
  checkTimeline(heardSeconds(r.output, 0, 1), ranges, { what: 'audio', speed: 2, slack: 0.06 });
  const muted = await exportClip(clip, { format: 'mov', cuts: CUTS, mute: true }, 'muted');
  assert.equal(muted.info.audio, null);
  checkTimeline(shownSeconds(muted.output), plan.keptRanges(muted.src, muted.spec), { what: 'muted' });
});

for (const format of ['webm', 'mkv', 'gif', 'mp3', 'm4a']) {
  test(`${format} with cuts keeps the right parts`, async () => {
    const { kind } = plan.FORMATS[format];
    const r = await exportClip(clip, { format, trim: TRIM, cuts: CUTS, quality: 'low' }, 'cuts');
    const ranges = plan.keptRanges(r.src, r.spec);
    assert(Math.abs(r.info.durationMs / 1000 - plan.outputDuration(r.src, r.spec)) < 0.1, `duration ${r.info.durationMs}`);
    if (kind === 'audio') assert.equal(r.info.video, null);
    else checkTimeline(shownSeconds(r.output), ranges, { what: format, slack: kind === 'gif' ? 0.08 : 0.045 });
    if (kind === 'gif') assert.equal(r.info.audio, null);
    else checkTimeline(heardSeconds(r.output), ranges, { what: `${format} audio`, slack: 0.03 });
    if (kind === 'video') assert.deepEqual(r.info.audioTracks.map((a) => a.role), ['mix', 'mic', 'system']);
  });
}

test('a still screen recorded at a variable rate shows the right frame right after a join', async () => {
  const input = path.join(dir, 'still.mp4');
  // One frame per second: the frame visible after each cut starts inside the removed part.
  run(['-i', clip, '-map', '0:v', '-map', '0:a:0', '-vf', "select='not(mod(n,30))'", '-fps_mode', 'vfr', '-c:v', 'libx264', '-c:a', 'copy', input]);
  const r = await exportClip(input, { format: 'mp4', cuts: CUTS }, 'still-cuts');
  const ranges = plan.keptRanges(r.src, r.spec);
  checkTimeline(shownSeconds(r.output), ranges, { what: 'video' });
  checkTimeline(heardSeconds(r.output), ranges, { what: 'audio', slack: 0.025 });
});

test('sound that starts late and ends early stays in place after cuts', async () => {
  const input = path.join(dir, 'short-audio.mkv');
  run(['-i', clip, '-map', '0:v', '-map', '0:a:0', '-af', 'atrim=0.7:6.3', '-c:v', 'copy', '-c:a', 'pcm_s16le', input]);
  const cuts = [{ start: 1.5, end: 3.2 }, { start: 4.5, end: 5.2 }, { start: 7.5, end: 8.5 }];
  const r = await exportClip(input, { format: 'mp4', cuts }, 'short-audio');
  const ranges = plan.keptRanges(r.src, r.spec);
  checkTimeline(shownSeconds(r.output), ranges, { what: 'video' });
  const sound = heardSeconds(r.output);
  for (const [out, second] of [[0.9, 0], [1.3, 1], [1.6, 3], [2.5, 4], [3, 5], [3.7, 6]]) assert.equal(sound.at(out), second, `audio at ${out}`);
  const loud = (t) => Math.max(...sound.samples.subarray(t * RATE, t * RATE + 480).map(Math.abs));
  assert(loud(0.3) < 50 && loud(4.5) < 50 && loud(6) < 50, 'silence where the source has no sound');
});

test('joins do not click', async () => {
  const input = path.join(dir, 'low-tone.wav.mkv');
  run(['-f', 'lavfi', '-i', 'color=black:s=160x90:r=30:d=4', '-f', 'lavfi', '-i', `aevalsrc='0.5*sin(2*PI*100*t)':s=${RATE}:d=4`, '-c:v', 'libx264', '-c:a', 'pcm_s16le', input]);
  // The parts meet at opposite peaks of the wave: a plain splice would jump by a full scale.
  const { output } = await exportClip(input, { format: 'mkv', cuts: [{ start: 1.0025, end: 2.0075 }], quality: 'max' }, 'click');
  const { samples } = heardSeconds(output);
  let step = 0;
  for (let i = 1; i < samples.length; i++) step = Math.max(step, Math.abs(samples[i] - samples[i - 1]));
  assert(step < 700, `largest step between samples ${step}`); // the tone itself steps by ~215
});

test('an incompatible audio codec alone copies the video bit for bit and stays in sync when trimmed', async () => {
  const input = path.join(dir, 'opus.mkv');
  run(['-i', clip, '-map', '0', '-c:v', 'copy', '-c:a', 'libopus', ...TITLES.flatMap((title, i) => [`-metadata:s:a:${i}`, `title=${title}`]), input]);
  const videoHash = (file) => crypto.createHash('sha256').update(run(['-i', file, '-map', '0:v', '-c', 'copy', '-bsf:v', 'h264_mp4toannexb', '-f', 'h264', 'pipe:1'])).digest('hex');
  const whole = await exportClip(input, { format: 'mp4' }, 'copy-video');
  assert.equal(whole.copy, false);
  assert.equal(videoHash(whole.output), videoHash(input));
  assert.equal(whole.info.audio, 'aac');
  assert.deepEqual(whole.info.audioTracks.map((a) => a.role), ['mix', 'mic', 'system']);
  const all = [{ start: 0, end: SECONDS }];
  checkTimeline(shownSeconds(whole.output), all, { what: 'video' });
  checkTimeline(heardSeconds(whole.output), all, { what: 'audio', slack: 0.03 });

  // Fast trim: starts at the keyframe before 2.5 s, and the sound starts with it.
  const fast = await exportClip(input, { format: 'mp4', trim: { start: 2.5, end: 6.5 } }, 'copy-video-trim');
  assert(fast.passes[0].includes('copy'));
  // (Copied B-frames move both streams by up to 0.08 s, as in a full stream copy.)
  const kept = [{ start: 2, end: 6.5 }];
  const picture = shownSeconds(fast.output);
  const sound = heardSeconds(fast.output);
  checkTimeline(picture, kept, { what: 'trimmed video', slack: 0.1 });
  checkTimeline(sound, kept, { what: 'trimmed audio', slack: 0.1 });
  const change = (seen, second) => { let t = second - 2.2; while (seen.at(t) < second) t += 0.005; return t; };
  for (const second of [3, 4, 5, 6]) assert(Math.abs(change(picture, second) - change(sound, second)) < 0.03, `sync at ${second}`);
  assert(sound.duration > 4.5, `audio ends with the video: ${sound.duration}`);

  const exact = await exportClip(input, { format: 'mp4', trim: { start: 2.5, end: 6.5 }, precise: true }, 'exact');
  assert(Math.abs(exact.info.durationMs - 4000) < 60, `duration ${exact.info.durationMs}`);
  checkTimeline(shownSeconds(exact.output), [{ start: 2.5, end: 6.5 }], { what: 'exact' });
});

test('click camera: shared zoom with pans, edges, bursts and long paths', () => {
  const { cameraPath, cameraParts, viewRect } = require('../src/renderer/recorder/shared/click-zoom.mjs');
  const full = { x: 0, y: 0, span: 1 };
  const click = (time, x = 0.5, y = 0.5) => ({ time, x, y });
  const camera = cameraPath([click(1, 0.6), click(2.5, 0.9, 0.2), click(9, 0.4)], 2);
  const at = (time) => viewRect(camera, time);
  for (const time of [0, 0.4, 4.5, 8.3, 11]) assert.deepEqual(at(time), full);
  assert.deepEqual(at(1), { x: 0.35, y: 0.25, span: 0.5 });
  const pan = at(2.2);
  assert(Math.abs(pan.x - 0.425) < 1e-9 && Math.abs(pan.y - 0.125) < 1e-9 && pan.span === 0.5);
  assert.deepEqual(at(2.5), { x: 0.5, y: 0, span: 0.5 });
  assert.equal(at(9).span, 0.5);

  // Ten clicks in a second on two far sides, the first one at the very start.
  const burst = cameraPath(Array.from({ length: 10 }, (_, i) => click(i / 10, i % 2 ? 0.8 : 0.3)), 2);
  assert(burst.every((s, i) => s.end > s.start && (!i || s.start >= burst[i - 1].end)));
  assert(burst.every((s) => JSON.stringify(s.from) === JSON.stringify(s.to) || s.end - s.start > 0.349), 'no sudden moves');
  assert(Math.abs(viewRect(burst, 1.3).x - 0.5) < 1e-9, 'it ends at the last click');

  const long = cameraPath(Array.from({ length: 1000 }, (_, i) => click(i * 4 + 1, 0.3)), 2);
  const parts = cameraParts(long, 4);
  assert(parts.length > 1 && parts.length <= 4);
  assert(parts.every((p) => p[0].from.span === 1 && p.at(-1).to.span === 1));
  assert.deepEqual(parts.flat(), long);
});

// An opaque white image stands in for glyphs. The cue schedule and FFmpeg are real.
const captionBlock = ({ width, height, path: file, text }) => run([
  '-f', 'lavfi', '-i', `color=white@${text ? 1 : 0}:s=${width}x${height},format=rgba`,
  '-frames:v', '1', '-update', '1', file,
]);

test('subtitles follow snapped cuts and 2x speed in both SRT and burned frames', async () => {
  const { renderOverlay, saveSidecar } = require('../src/main/recording/subtitles');
  const src = await probe(clip);
  const spec = sanitizeSpec({
    format: 'mp4', trim: { start: 0.5, end: 7 }, cuts: [{ start: 2, end: 4 }], speed: 2,
    crop: { x: 8, y: 4, width: 144, height: 80 }, size: { width: 96, height: 54 },
    burnSubtitles: true, subtitles: [
      { start: 0, end: 1, text: 'Start' },
      { start: 2.2, end: 3.8, text: 'Removed' },
      { start: 4.5, end: 5.5, text: 'Вторая строка' },
    ],
  });
  const cues = plan.subtitleTimeline(src, spec);
  const output = path.join(dir, 'subtitled.mp4');
  const imageDir = fs.mkdtempSync(path.join(dir, 'subtitles-'));
  const signal = new AbortController().signal;
  const subtitleInput = await renderOverlay(imageDir, src, spec, cues, signal, captionBlock);
  const result = plan.buildExportArgs(src, spec, clip, output, { subtitleInput });
  for (const pass of result.passes) run(pass);
  const srt = await saveSidecar(output, cues);
  assert.equal(fs.readFileSync(srt, 'utf8'), [
    '1\n00:00:00,000 --> 00:00:00,250\nStart\n\n',
    '2\n00:00:01,000 --> 00:00:01,500\nВторая строка\n\n',
  ].join(''));
  const info = await probe(output);
  assert.equal(info.width, 96);
  assert.equal(info.height, 54);
  assert.equal(info.audioTracks.length, 3);

  const luma = run(['-i', output, '-vf', 'fps=30,crop=8:8:40:42,scale=1:1:flags=area,format=gray', '-f', 'rawvideo', 'pipe:1']);
  const burned = Array.from(luma).reduce((frames, value, frame) => value > 220 ? [...frames, frame] : frames, []);
  const expected = Array.from(luma).flatMap((_, frame) => frame < 8 || (frame >= 30 && frame < 45) ? [frame] : []);
  assert.deepEqual(burned, expected);
  assert.equal(heardSeconds(output).at(1.2), 4, 'the second cue plays over the correct source audio');
  assert.match(await saveSidecar(output, cues), /subtitled \(2\)\.srt$/);
  for (const format of ['gif', 'webm']) {
    const single = { ...spec, format, cuts: [] };
    const captions = plan.subtitleTimeline(src, single);
    const input = await renderOverlay(imageDir, src, single, captions, signal, captionBlock);
    const file = path.join(dir, `subtitled.${format}`);
    const args = plan.buildExportArgs(src, single, clip, file, { subtitleInput: input, palette: path.join(dir, 'subtitle-palette.png') });
    for (const pass of args.passes) run(pass);
    const output = await probe(file);
    assert.equal(output.width, 96);
    assert.equal(output.height, 54);
    const sample = (time) => run(['-ss', String(time), '-i', file, '-vf', 'crop=8:8:40:42,scale=1:1,format=gray',
      '-frames:v', '1', '-f', 'rawvideo', 'pipe:1'])[0];
    assert(sample(0.1) > 220, `${format}: first cue is visible`);
    assert(sample(0.5) < 140, `${format}: clear between cues`);
  }
});

test('burned subtitles appear on time over a still screen recorded at a variable rate', async () => {
  const { renderOverlay } = require('../src/main/recording/subtitles');
  const input = path.join(dir, 'still-captions.mp4');
  // One frame every three seconds: captions begin and end between two source frames.
  run(['-i', clip, '-map', '0:v', '-map', '0:a:0', '-vf', "select='not(mod(n,90))'", '-fps_mode', 'vfr', '-c:v', 'libx264', '-c:a', 'copy', input]);
  const src = await probe(input);
  for (const [name, edit] of Object.entries({ whole: {}, trimmed: { trim: { start: 0.7, end: 9 } }, fast: { speed: 2 }, cut: { cuts: CUTS, speed: 2 } })) {
    const spec = sanitizeSpec({ format: 'mp4', burnSubtitles: true, subtitles: [{ start: 1, end: 1.4, text: 'One' }, { start: 4, end: 5, text: 'Two' }], ...edit });
    const cues = plan.subtitleTimeline(src, spec);
    const imageDir = fs.mkdtempSync(path.join(dir, 'still-'));
    const subtitleInput = await renderOverlay(imageDir, src, spec, cues, new AbortController().signal, captionBlock);
    const output = path.join(dir, `still-${name}.mp4`);
    for (const pass of plan.buildExportArgs(src, spec, input, output, { subtitleInput }).passes) run(pass);
    const luma = run(['-i', output, '-vf', 'fps=100,crop=8:8:76:78,scale=1:1:flags=area,format=gray', '-f', 'rawvideo', 'pipe:1']);
    const shown = Array.from(luma).flatMap((value, i) => (value > 220 ? [i * 10] : []));
    for (const cue of cues) {
      const inside = shown.filter((ms) => ms > cue.startMs - 100 && ms < cue.endMs + 100);
      assert(inside.length && Math.abs(inside[0] - cue.startMs) <= 45 && Math.abs(inside.at(-1) - cue.endMs) <= 45, `${name}: ${cue.startMs}-${cue.endMs} shown ${inside[0]}-${inside.at(-1)}`);
    }
    assert(shown.every((ms) => cues.some((cue) => ms > cue.startMs - 50 && ms < cue.endMs + 50)), `${name}: nothing outside the cues`);
  }
});

test('subtitle mapping forces precise video timing even with a trim-only SRT', () => {
  const src = { durationMs: 4000, width: 160, height: 90, video: 'h264', audio: 'aac' };
  const spec = sanitizeSpec({
    format: 'mp4', trim: { start: 0.15, end: 3.2 },
    subtitles: [{ start: 1.25, end: 1.75, text: 'Hello' }],
  });
  assert.equal(plan.exportMode(src, spec), 'encode');
  assert.deepEqual(plan.subtitleTimeline(src, spec), [{ startMs: 1100, endMs: 1600, text: 'Hello' }]);
});

test('recognised words become readable lines: pauses divide them, a long phrase breaks at its longest pause', () => {
  const { groupWords } = require('../src/renderer/recorder/shared/subtitles.mjs');
  const lines = (words, duration = 60) => groupWords(words, duration).map(({ start, end, text }) => [start, end, text]);
  assert.deepEqual(lines([
    { start: 0.1, end: 0.3, text: ' The' }, { start: 0.3, end: 0.9, text: ' window.' },
    { start: 1, end: 1.7, text: 'Закройте ' }, { start: 1.7, end: 2, text: 'окно' },
  ], 1.9), [[0.1, 1, 'The window.'], [1, 1.9, 'Закройте окно']]);
  // Times measured on synthetic Russian speech, where the recogniser gives no punctuation.
  assert.deepEqual(lines([
    [0.96, 1.44, 'Добрый'], [1.44, 1.92, 'день'], [1.92, 2.52, 'сегодня'], [2.52, 2.64, 'я'], [2.64, 3.18, 'покажу'],
    [3.33, 3.6, 'как'], [3.6, 4.17, 'записать'], [4.17, 4.68, 'экран'], [5.19, 5.82, 'сначала'], [5.82, 6.3, 'откройте'], [6.3, 6.6, 'меню'],
  ].map(([start, end, text]) => ({ start, end, text }))), [
    [0.96, 4.68, 'Добрый день сегодня я покажу как записать экран'], [5.19, 6.6, 'сначала откройте меню'],
  ]);
  const steady = Array.from({ length: 14 }, (_, i) => ({ start: i * 0.5 + (i > 7 ? 0.2 : 0), end: i * 0.5 + 0.5 + (i > 7 ? 0.2 : 0), text: `w${i}` }));
  assert.deepEqual(lines(steady).map(([, , text]) => text), ['w0 w1 w2 w3 w4 w5 w6 w7', 'w8 w9 w10 w11 w12 w13']);
  assert.deepEqual(lines([{ start: 2, end: 2.2, text: 'Да' }]), [[2, 3, 'Да']], 'a short word stays long enough to read');
});

test('a cut inside a line drops only the words it removed and keeps one line', () => {
  const src = { durationMs: 10000, width: 160, height: 90, tbr: 30, video: 'h264', audio: 'aac' };
  const words = [[1, 1.5, 'Open'], [1.5, 2, 'um'], [2, 2.5, 'the'], [2.5, 3, 'menu']].map(([start, end, text]) => ({ start, end, text }));
  const line = { start: 1, end: 3, text: 'Open um the menu', words };
  const at = (cuts, cue = line) => plan.subtitleTimeline(src, sanitizeSpec({ format: 'mp4', speed: 2, cuts, subtitles: [cue] }));
  assert.deepEqual(at([]), [{ startMs: 500, endMs: 1500, text: 'Open um the menu' }]);
  assert.deepEqual(at([{ start: 1.5, end: 2 }]), [{ startMs: 500, endMs: 1250, text: 'Open the menu' }]);
  assert.deepEqual(at([{ start: 0, end: 2 }]), [{ startMs: 0, endMs: 500, text: 'the menu' }]);
  assert.deepEqual(at([{ start: 1.1, end: 3 }]), [], 'a tail without a whole word says nothing');
  assert.deepEqual(at([{ start: 1.5, end: 2 }], { start: 1, end: 3, text: 'Corrected line' }), [{ startMs: 500, endMs: 1250, text: 'Corrected line' }]);
});

test('speech comes from the microphone, or from the mix when the microphone is silent', async () => {
  const { generate } = require('../src/main/recording/subtitles');
  const src = await probe(clip);
  const signal = new AbortController().signal;
  const pitch = (file) => {
    const pcm = run(['-ss', '0.2', '-t', '0.5', '-i', file, '-f', 's16le', 'pipe:1']);
    let crossings = 0;
    for (let i = 2; i < pcm.length; i += 2) if (pcm.readInt16LE(i - 2) < 0 && pcm.readInt16LE(i) >= 0) crossings++;
    return crossings * 2;
  };
  const listen = async (audioTrack, speaks) => {
    const heard = [];
    const cues = await generate(clip, src, fs.mkdtempSync(path.join(dir, 'speech-')), { language: 'en', audioTrack }, {
      signal, onProgress() {},
      transcribe: async (args) => {
        heard.push(Math.round((pitch(args.path) - tone(0)) / 80));
        return heard.at(-1) === speaks ? [{ start: 1, end: 2.5, text: 'Hello' }] : [];
      },
    });
    return { heard, text: cues.map((cue) => cue.text).join() };
  };
  assert.deepEqual(await listen(0, 1), { heard: [1], text: 'Hello' });
  assert.deepEqual(await listen(0, 0), { heard: [1, 0], text: 'Hello' });
  assert.deepEqual(await listen(2, 1), { heard: [2], text: '' });
});

test('exporting again replaces the subtitles this editor wrote and never a file of the user', async () => {
  const { saveSidecar } = require('../src/main/recording/subtitles');
  const folder = fs.mkdtempSync(path.join(dir, 'sidecar-'));
  const srt = (name) => fs.readFileSync(path.join(folder, name), 'utf8');
  const own = new Set();
  const save = (name, text) => saveSidecar(path.join(folder, name), [{ startMs: 0, endMs: 10, text }], own);
  await save('a.mp4', 'first, longer');
  await save('a.mp4', 'second');
  assert.equal(srt('a.srt'), '1\n00:00:00,000 --> 00:00:00,010\nsecond\n\n');
  fs.writeFileSync(path.join(folder, 'b.srt'), 'mine');
  assert.equal(path.basename(await save('b.mp4', 'x')), 'b (2).srt');
  assert.equal(srt('b.srt'), 'mine');
});

test('zooming to clicks leaves the captions at their size, place and time', async () => {
  const { renderOverlay } = require('../src/main/recording/subtitles');
  const input = path.join(dir, 'zoom-captions.mp4');
  run(['-f', 'lavfi', '-i', 'color=gray:s=160x90:r=10:d=8', '-c:v', 'libx264', input]);
  const src = { ...await probe(input), clicks: [{ time: 2, x: 0.5, y: 0.9 }] };
  for (const [name, edit] of Object.entries({ whole: {}, cut: { cuts: [{ start: 4, end: 5 }] }, gif: { format: 'gif' } })) {
    const spec = sanitizeSpec({ format: 'mp4', clickZoom: { strength: 2, clicks: [0] }, burnSubtitles: true, subtitles: [{ start: 1.8, end: 3, text: 'One' }], ...edit });
    const imageDir = fs.mkdtempSync(path.join(dir, 'zoomed-'));
    const subtitleInput = await renderOverlay(imageDir, src, spec, plan.subtitleTimeline(src, spec), new AbortController().signal, captionBlock);
    const output = path.join(dir, `zoomed-${name}.${spec.format}`);
    for (const pass of plan.buildExportArgs(src, spec, input, output, { subtitleInput, palette: path.join(dir, 'zoomed-palette.png') }).passes) run(pass);
    // GIF rounds frame times to 0.01 s, so its stated rate says little.
    if (name !== 'gif') assert.equal(Math.round((await probe(output)).fps), 30, `${name}: the camera keeps its smooth rate`);
    // Rows 0-59 show the picture and rows 64-89 the caption, at any zoom.
    const [picture, caption] = ['160:58:0:0', '160:24:0:65'].map((area) => Array.from(
      run(['-i', output, '-vf', `fps=30,crop=${area},scale=1:1:flags=area,format=gray`, '-f', 'rawvideo', 'pipe:1'])));
    const shown = caption.flatMap((value, i) => (value > 220 ? [i / 30] : []));
    assert(Math.abs(shown[0] - 1.8) < 0.08 && Math.abs(shown.at(-1) - 3) < 0.08, `${name}: shown ${shown[0]}-${shown.at(-1)}`);
    assert(picture.every((value) => value < 160), `${name}: nothing spills into the picture`);
  }
});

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

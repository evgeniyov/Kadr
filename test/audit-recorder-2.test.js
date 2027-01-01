'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');
const { ffmpegPath } = require('../src/main/ffmpeg');
const { probe } = require('../src/main/recording/post');
const { sanitizeSpec } = require('../src/main/recording/export-spec');
const plan = require('../src/renderer/recorder/shared/export-plan.mjs');
const { playbackJump } = require('../src/renderer/recorder/editor/edits.mjs');

function section(file, start, end) {
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer', file), 'utf8');
  return source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));
}

test('trimmed video export keeps all three labelled sources and defaults to the mix', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadr-export-sources-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = ffmpegPath();
  const run = (args, inspection = false) => {
    const r = spawnSync(bin, ['-hide_banner', '-nostdin', '-y', ...args], { encoding: 'utf8', timeout: 20000 });
    assert.equal(r.status, inspection ? 1 : 0, r.stderr);
    return r.stderr;
  };
  const roles = ['mix', 'mic', 'system'];
  const titles = ['Kadr: mix', 'Kadr: microphone', 'Kadr: system'];
  const input = path.join(dir, 'input.mp4');
  run([
    '-f', 'lavfi', '-i', 'color=s=160x90:r=10:d=3',
    ...[440, 660, 880].flatMap((frequency) => ['-f', 'lavfi', '-i', `sine=frequency=${frequency}:duration=3`]),
    '-map', '0:v', '-map', '1:a', '-map', '2:a', '-map', '3:a',
    '-c:v', 'libx264', '-g', '5', '-bf', '0', '-c:a', 'aac',
    ...titles.flatMap((title, i) => [`-metadata:s:a:${i}`, `handler_name=${title}`, `-disposition:a:${i}`, i === 0 ? 'default' : '0']),
    input,
  ]);
  const src = await probe(input);
  assert.deepEqual(src.audioTracks.map((a) => a.role), roles);
  for (const [format, precise, copy] of [['mp4', false, true], ['mp4', true, false], ['mkv', false, true], ['webm', false, false], ['mov', false, true]]) {
    const output = path.join(dir, `output-${precise}.${format}`);
    const exportPlan = plan.buildExportArgs(src, sanitizeSpec({ format, precise, trim: { start: 0.5, end: 1.5 } }), input, output);
    assert.equal(exportPlan.copy, copy);
    for (const pass of exportPlan.passes) run(pass);
    const info = await probe(output);
    assert.deepEqual(info.audioTracks.map((a) => a.role), roles, format);
    assert.deepEqual(info.audioTracks.map((a) => a.title), titles, format);
    assert(info.durationMs >= 900 && info.durationMs <= 1500, `${format}: ${info.durationMs} ms`);
    const streams = run(['-i', output], true).match(/^\s*Stream .*: Audio: .*$/gm);
    assert.deepEqual(streams.map((line) => line.includes('(default)')), [true, false, false], format);
  }

  src.audioTracks[2].codec = 'opus';
  assert.equal(plan.willStreamCopy(src, sanitizeSpec({ format: 'mp4' })), false);
  assert.equal(plan.willStreamCopy(src, sanitizeSpec({ format: 'mp4', audioTrack: 1 })), true);
});

test('full video reaches its end while a trimmed clip loops', () => {
  const S = { dur: 8, trim: { start: 0, end: 8 }, cuts: [] };
  const video = { paused: false, currentTime: 7.98 };
  const context = { S, video, plan, playbackJump };
  vm.runInNewContext([
    section('recorder/editor/index.js', 'const trimmed =', 'const cropRect ='),
    section('recorder/editor/index.js', 'function wrapToClip()', 'function tick()'),
    'wrapToClip();',
  ].join('\n'), context);
  assert.equal(video.currentTime, 7.98);
  S.trim = { start: 1, end: 7 };
  video.currentTime = 6.98;
  context.wrapToClip();
  assert.equal(video.currentTime, 1);
});

test('library uses the local calendar for yesterday across daylight saving changes', () => {
  const previousTZ = process.env.TZ;
  process.env.TZ = 'America/New_York';
  try {
    for (const [now, yesterday] of [
      ['2026-03-09T00:30:00-04:00', '2026-03-08T14:00:00-04:00'],
      ['2026-11-01T23:30:00-05:00', '2026-10-31T14:00:00-04:00'],
    ]) {
      const context = { Date: class extends Date {
        constructor(value = now) { super(value); }
        static now() { return Date.parse(now); }
      }, t: (key) => key, getLang: () => 'en' };
      vm.runInNewContext(section('library/index.js', 'function dayLabel(', 'function timeLabel('), context);
      assert.equal(context.dayLabel(now), 'library.today');
      assert.equal(context.dayLabel(yesterday), 'library.yesterday', now);
    }
  } finally {
    if (previousTZ === undefined) delete process.env.TZ;
    else process.env.TZ = previousTZ;
  }
});

test('paused recorder drains and releases frames, stops polling and resumes both', async () => {
  let read, cmd, transforms = 0, writes = 0, released = 0;
  const timers = new Map();
  const activeIntervals = () => Array.from(timers.values());
  const events = [];
  const recorder = {
    state: 'inactive',
    start() { this.state = 'recording'; },
    pause() { this.state = 'paused'; },
    resume() { this.state = 'recording'; },
    addEventListener(event, listener) { if (event === 'stop') this.stopEvent = listener; },
    stop() { this.state = 'inactive'; this.stopEvent(); },
  };
  const context = {
    P: {}, clock: { resume() {}, pause() {} }, recorder: null, stemRecorders: [], micMeter: () => 0.5, levelTimer: null, stopping: false,
    chunkChain: Promise.resolve(), stemChains: {}, bytes: 0, writeFailed: false,
    teardown() { context.pipeline.stop(); },
    report: (event) => events.push(event),
    setInterval(fn) { const id = Symbol(); timers.set(id, fn); return id; },
    clearInterval: (id) => timers.delete(id),
    MediaStreamTrackProcessor: class {
      readable = { getReader: () => ({ read: () => new Promise((resolve) => { read = resolve; }),
        cancel: async () => read({ done: true }) }) };
    },
    MediaStreamTrackGenerator: class {
      writable = { getWriter: () => ({ write: async () => { writes++; }, close: async () => {} }) };
      stop() {}
    },
    frameTransform: () => () => { transforms++; return { displayWidth: 160, displayHeight: 90 }; },
    kadr: { on: (_, listener) => { cmd = listener; } },
  };
  vm.runInNewContext([
    section('recorder/worker/index.js', 'function framePipeline(', '// ---- Audio'),
    section('recorder/worker/index.js', 'function start()', 'function onSourceEnded('),
    section('recorder/worker/index.js', "kadr.on('recorder:cmd'", "window.addEventListener('beforeunload'"),
  ].join('\n'), context);
  context.pipeline = context.framePipeline({});
  const frame = async () => {
    read({ value: { close: () => { released++; } } });
    await new Promise(setImmediate);
  };
  await frame();
  assert.equal((await context.pipeline.first).width, 160);
  assert.equal(writes, 1);

  context.recorder = recorder;
  cmd({ cmd: 'start' });
  activeIntervals()[0]();
  cmd({ cmd: 'pause' });
  await frame();
  await frame();
  assert.deepEqual({ transforms, writes, released, timers: timers.size }, { transforms: 1, writes: 1, released: 3, timers: 0 });
  cmd({ cmd: 'resume' });
  assert.equal(timers.size, 1);
  activeIntervals()[0]();
  await frame();
  assert.deepEqual({ transforms, writes, released }, { transforms: 2, writes: 2, released: 4 });
  cmd({ cmd: 'pause' });
  await context.stop();
  assert.equal(timers.size, 0);
  assert.equal(recorder.state, 'inactive');
  assert.deepEqual(events, ['level', 'paused', 'resumed', 'level', 'paused', 'stopped']);
});

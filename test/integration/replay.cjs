'use strict';
// Checks the replay buffer with synthetic frames that carry a counter: npm run test:replay, about
// a minute. With --soak it only fills the buffer for 165 s and watches the memory. No desktop
// sources, hotkey registration, clipboard, or system audio are used.
const { app, powerMonitor, screen } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { setTimeout: wait } = require('node:timers/promises');

const root = path.join(__dirname, '../..');
const soak = process.argv.includes('--soak');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'kadr-replay-'));
function finish(code) {
  try { fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5 }); }
  catch (error) { console.warn('left behind', temp, error.code); }
  app.exit(code);
}
app.setPath('userData', path.join(temp, 'replay-profile'));
const protocol = require('../../src/main/protocol');
protocol.registerSchemeAsPrivileged();
app.on('window-all-closed', () => {});
setTimeout(() => { console.error('Replay integration timed out'); finish(1); }, 175_000).unref();

async function until(predicate, timeout = 10_000) {
  const end = Date.now() + timeout;
  while (!predicate()) {
    assert(Date.now() < end, 'timed out waiting for state');
    await wait(50);
  }
}

function inspect(file) {
  const { ffmpegPath } = require('../../src/main/ffmpeg');
  const result = spawnSync(ffmpegPath(), ['-hide_banner', '-nostdin', '-xerror', '-filter_threads', '1',
    '-i', file, '-vf', 'showinfo,crop=192:12:0:0,scale=16:1:flags=neighbor,format=gray',
    '-fps_mode', 'passthrough', '-f', 'rawvideo', '-'], { maxBuffer: 8 * 1024 * 1024 });
  assert.equal(result.status, 0, String(result.stderr));
  assert.match(String(result.stderr), /n:\s*0\s+pts:\s*0\b[^\n]*iskey:1/);
  const bytes = result.stdout;
  assert.equal(bytes.length % 16, 0);
  function frameAt(offset) {
    return bytes.subarray(offset, offset + 16).reduce((n, bit, i) => n + (bit > 128 ? 2 ** i : 0), 0);
  }
  return { first: frameAt(0), last: frameAt(bytes.length - 16), count: bytes.length / 16 };
}

app.whenReady().then(async () => {
  app.dock?.hide();
  const ctx = require('../../src/main/context');
  const recorder = require('../../src/main/recording');
  const basics = require('../../src/main/basics');
  const library = require('../../src/main/library');
  const windowsApi = require('../../src/main/recording/windows');
  const hotkeys = require('../../src/main/hotkeys');
  const editors = [];
  windowsApi.createEditor = (params) => {
    const win = ctx.createWindow('recorder', { page: 'recorder/editor', params, show: false });
    editors.push(win);
    return win;
  };
  const notifications = [];
  const folder = path.join(temp, 'replay-videos');
  ctx.applyLang();
  ctx.notify = (title, body) => notifications.push({ title, body });
  ctx.modules = { recording: recorder, basics, library };
  protocol.handle({ appRoot: root, userData: ctx.paths.userData });
  basics.register();
  library.register();
  ctx.handle('app:hotkey-status', () => ({}));
  assert.equal(ctx.settings.get('recording.replay'), false);
  assert.equal(ctx.settings.get('hotkeys.recordReplay'), '');
  ctx.settings.set({ recording: { replay: true, saveFolder: folder, afterRecording: 'none',
    countdown: 0, mic: false, systemAudio: false, indicator: 'none' } });
  recorder.register();
  assert.equal(ctx.settings.get('recording.replay'), false, 'must start off after app restart');
  let current;
  recorder.events.on('state', (state) => { current = state; });

  const [width, height] = soak ? [1920, 1080] : [1280, 720];
  recorder._dev.replayTest({ width, height });
  const settings = ctx.createWindow('settings', { show: false, params: { tab: 'recording' } });
  await settings.webContents.executeJavaScript(`new Promise((resolve) => {
    const timer = setInterval(() => {
      const field = document.querySelector('#recording-replay');
      if (!field) return;
      clearInterval(timer);
      field.click();
      resolve();
    }, 50);
  })`);
  await until(() => current?.replay === 'buffering');
  settings.destroy();
  const worker = recorder._dev.replayWorker();
  const began = Date.now();
  const windows = [];
  for (const mark of soak ? [36, 67, 98, 129, 163] : [36]) {
    await wait(Math.max(0, began + mark * 1000 - Date.now()));
    const ring = await worker.webContents.executeJavaScript('window.replayStats()');
    assert(ring.groups >= 28 && ring.groups <= 32, JSON.stringify(ring));
    assert(ring.bytes < 64 * 1024 * 1024, JSON.stringify(ring));
    const rss = app.getAppMetrics().reduce((sum, metric) => sum + (metric.memory?.workingSetSize || 0), 0) / 1024;
    windows.push({ seconds: mark, ...ring, rssMiB: Math.round(rss) });
    if (!soak) {
      assert(!fs.existsSync(folder), 'replay wrote to disk before save');
      assert.deepEqual(fs.readdirSync(ctx.paths.recordings), []);
      ctx.settings.set({ recording: { afterRecording: 'preview' } });
      const first = await hotkeys.ACTIONS.recordReplay();
      ctx.settings.set({ recording: { afterRecording: 'none' } });
      await wait(1250);
      const second = await recorder.saveReplay();
      assert.equal(first.video, 'h264');
      assert.equal(second.video, 'h264');
      assert.equal(first.audio, null);
      assert.equal(second.audio, null);
      assert.notEqual(first.path, second.path);
      const a = inspect(first.path);
      const b = inspect(second.path);
      for (const [info, frames] of [[first, a], [second, b]]) {
        assert.equal(path.dirname(info.path), folder);
        assert(info.durationMs >= 29_950 && info.durationMs <= 31_250, JSON.stringify(info));
        assert(frames.last - frames.first >= 885 && frames.last - frames.first <= 960, JSON.stringify(frames));
        assert(frames.count >= 880 && frames.count <= 960, JSON.stringify(frames));
      }
      assert(a.first < b.first && a.last < b.last, JSON.stringify({ a, b }));
      await library.flushForQuit();
      const items = JSON.parse(fs.readFileSync(path.join(ctx.paths.library, 'index.json'), 'utf8'));
      assert.deepEqual(items.map((item) => item.video).sort(), [first.path, second.path].sort());
      assert(items.every((item) => fs.existsSync(path.join(ctx.paths.library, item.thumb))));
      await until(() => editors.length === 1);
      const played = await editors[0].webContents.executeJavaScript(`new Promise((resolve) => {
        const timer = setInterval(() => {
          const video = document.querySelector('video');
          if (video?.error) { clearInterval(timer); resolve({ error: video.error.code }); }
          else if (video?.readyState >= 2) {
            clearInterval(timer);
            resolve({ width: video.videoWidth, time: video.currentTime });
          }
        }, 50);
      })`);
      assert.deepEqual(played, { width: 1280, time: 0 });
      editors[0].destroy();
      assert.equal(recorder._dev.replayWorker(), worker, 'saves must not replace the live buffer');
      console.log(JSON.stringify({ clips: [{ durationMs: first.durationMs, ...a }, { durationMs: second.durationMs, ...b }] }));
    }
    console.log(JSON.stringify(windows.at(-1)));
  }
  if (soak) {
    assert(Math.max(...windows.map((w) => w.bytes)) - Math.min(...windows.map((w) => w.bytes)) < 4 * 1024 * 1024);
    assert(windows.at(-1).rssMiB - windows[0].rssMiB < 60, JSON.stringify(windows));
    return finish(0);
  }

  const start = await recorder._dev.start({ mode: 'screen', displayId: screen.getPrimaryDisplay().id });
  assert.equal(start.ok, true, JSON.stringify(start));
  assert.equal(current.replay, 'paused');
  assert(worker.isDestroyed());
  await until(() => current.status === 'recording');
  await wait(1200);
  await recorder.stop();
  await until(() => current.replay === 'buffering');
  const resumed = recorder._dev.replayWorker();
  assert.notEqual(resumed, worker);

  powerMonitor.emit('lock-screen');
  assert.equal(current.replay, 'paused');
  assert(resumed.isDestroyed());
  powerMonitor.emit('unlock-screen');
  await until(() => current.replay === 'buffering');
  recorder.toggleReplay();
  assert.equal(current.replay, 'off');

  recorder._dev.replayTest({ width: 1280, height: 720, stillAfterMs: 200, endAfterMs: 2400 });
  recorder.toggleReplay();
  await until(() => current.replay === 'buffering');
  const failing = recorder._dev.replayWorker();
  await wait(1350);
  const still = await recorder.saveReplay();
  assert(still.durationMs >= 1200, JSON.stringify(still));
  await until(() => current.replay === 'paused');
  await until(() => current.replay === 'buffering');
  assert.notEqual(recorder._dev.replayWorker(), failing);
  recorder.toggleReplay();
  assert.deepEqual(notifications.filter((n) => n.title === ctx.t('recorder.replay.off')), []);
  console.log(JSON.stringify({ normalRecording: 'paused and resumed buffer', lock: 'discarded and restarted buffer',
    stillDurationMs: still.durationMs, sourceEnded: 'capture restarted' }));
  finish(0);
}).catch((error) => { console.error(error); finish(1); });

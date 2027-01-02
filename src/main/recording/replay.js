'use strict';

const { app, powerMonitor, screen, systemPreferences } = require('electron');
const ctx = require('../context');
const ui = require('./windows');
const windowCapture = require('./window-capture');
const { macosMajor } = require('../native/util');
const { fitScale } = require('../../renderer/recorder/shared/encoding.mjs');
const { REPLAY_MAX_BYTES } = require('../../renderer/recorder/shared/replay-buffer.mjs');

const FPS = 30;
const TIMEOUT = 8000;
// A capture can fail for a moment: after a wake, a new resolution or a reconnected display.
const RETRY_MS = 2000;
const RETRIES = 5;
const STABLE_MS = 10_000;
const SETTING = 'recording.replay';

function createReplay({ busy, changed, saveVideo }) {
  const available = process.platform === 'darwin' && macosMajor() >= 14;
  let state = 'off';
  let displayId;
  let session;
  let quitting = false;
  let failures = 0; // in a row
  let retryTimer;
  let test;
  let saves = 0;
  let saveTail = Promise.resolve();
  const suspended = new Set();

  function setState(next) {
    if (state === next) return;
    state = next;
    changed();
  }

  function stopWorker() {
    const s = session;
    if (!s) return;
    session = null;
    clearTimeout(s.timer);
    s.request?.finish({ error: 'interrupted' });
    s.stopCapture?.();
    ui.closeWindow(s.win);
  }

  function disable(notice) {
    ctx.settings.set({ recording: { replay: false } });
    ctx.notify(ctx.t('recorder.replay.off'), ctx.t(notice));
  }

  function pause() {
    stopWorker();
    setState('paused');
  }

  function retry(notice) {
    pause();
    if (++failures > RETRIES) disable(notice);
    else retryTimer = setTimeout(sync, RETRY_MS);
  }

  function failed(s, message) {
    if (s !== session) return;
    console.warn('[replay]', message);
    if (Date.now() - s.readyAt > STABLE_MS) failures = 0;
    retry('recorder.replay.interrupted');
  }

  const asleep = () => (test ? test.asleep : windowCapture.displayAsleep(displayId));

  function start(display) {
    setState('starting');
    const id = ctx.newId();
    const scaleFactor = display?.scaleFactor ?? 1;
    const width = test?.width ?? Math.round(display.size.width * scaleFactor);
    const height = test?.height ?? Math.round(display.size.height * scaleFactor);
    const s = { id, displayId: display?.id, scale: scaleFactor * fitScale(width, height, FPS) };
    session = s;
    try {
      s.win = ui.createWorker({
        replay: true,
        sessionId: id,
        fps: FPS,
        capture: { maxWidth: width, maxHeight: height },
        test: !!test,
        testStillAfterMs: test?.stillAfterMs,
        testEndAfterMs: test?.endAfterMs,
      });
      s.sender = s.win.webContents;
      s.win.once('close', () => { s.closing = true; });
      s.win.once('closed', () => {
        if (s !== session) return;
        if (s.closing) ctx.settings.set({ recording: { replay: false } });
        else failed(s, 'worker closed');
      });
      s.sender.on('render-process-gone', (_evt, details) => failed(s, details.reason));
      s.sender.on('did-fail-load', (_evt, _code, message, _url, isMainFrame) => {
        if (isMainFrame) failed(s, message);
      });
      s.timer = setTimeout(() => failed(s, 'worker start timed out'), TIMEOUT);
    } catch (error) {
      failed(s, error.message);
    }
  }

  function sync() {
    clearTimeout(retryTimer);
    if (quitting || ctx.settings.get(SETTING) !== true) {
      stopWorker();
      failures = 0;
      displayId = undefined;
      setState('off');
      return;
    }
    if (!test && (!available || !windowCapture.available())) {
      disable('recorder.replay.unsupported');
      return;
    }
    if (!test && systemPreferences.getMediaAccessStatus('screen') !== 'granted') {
      disable('recorder.replay.permission');
      return;
    }
    if (!test) displayId ??= ui.cursorDisplay().id;
    if (busy() || suspended.size) {
      failures = 0;
      pause();
      return;
    }
    if (session) return;
    if (asleep()) {
      failures = 0;
      pause();
      retryTimer = setTimeout(sync, RETRY_MS); // Electron does not report that a display woke up
      return;
    }
    const display = test ? null : screen.getAllDisplays().find((item) => item.id === displayId);
    if (!test && !display) {
      retry('recorder.replay.displayGone');
      return;
    }
    start(display);
  }

  function onWorkerEvent(sender, event) {
    const s = session;
    if (!s || sender !== s.sender || event?.sessionId !== s.id) return;
    if (event.type === 'replay-source' && s.displayId !== undefined && !s.stopCapture) {
      try {
        s.stopCapture = windowCapture.start(s.sender, {
          displayId: s.displayId, scale: s.scale, fps: FPS, hiddenWindowIds: [], stopWhenAsleep: true,
        }, (message) => failed(s, message));
      } catch (error) {
        failed(s, error.message);
      }
    } else if (event.type === 'replay-ready') {
      clearTimeout(s.timer);
      s.readyAt = Date.now();
      setState('buffering');
    } else if (event.type === 'replay-error') {
      if (event.unsupported) disable('recorder.replay.unsupported');
      else failed(s, event.message);
    } else if (event.type === 'replay-file' && s.request?.id === event.requestId) {
      const data = event.data;
      if (event.error || (data !== null && (!(data instanceof Uint8Array) || data.byteLength > REPLAY_MAX_BYTES + 128 * 1024))) {
        s.request.finish({ error: 'invalid snapshot' });
      } else {
        s.request.finish({ data });
      }
    }
  }

  function snapshot(s) {
    return new Promise((resolve) => {
      const id = ctx.newId();
      const finish = (result) => {
        clearTimeout(timer);
        s.request = null;
        resolve(result);
      };
      const timer = setTimeout(() => finish({ error: 'save timed out' }), TIMEOUT);
      s.request = { id, finish };
      try {
        s.sender.send('recorder:cmd', { cmd: 'replay-save', requestId: id });
      } catch (error) {
        finish({ error: error.message });
      }
    });
  }

  function save() {
    if (state !== 'buffering') {
      ctx.notify(ctx.t('recorder.replay.save'), ctx.t(state === 'off' ? 'recorder.replay.enableFirst' : 'recorder.replay.wait'));
      return Promise.resolve(null);
    }
    if (saves >= 2) return Promise.resolve(null);
    const s = session;
    saves++;
    const pending = saveTail.then(async () => {
      if (session !== s) throw new Error('interrupted');
      const { data, error } = await snapshot(s);
      if (error || !data?.byteLength) throw new Error(error || 'empty replay');
      return saveVideo(data);
    }).catch((error) => {
      console.warn('[replay] save:', error.message);
      ctx.notify(ctx.t('recorder.replay.save'), ctx.t('recorder.replay.saveFailed'));
      return null;
    }).finally(() => { saves--; });
    saveTail = pending;
    return pending;
  }

  function register() {
    // Background screen capture always starts with an explicit request in this launch.
    if (ctx.settings.get(SETTING) === true) ctx.settings.set({ recording: { replay: false } });
    ctx.settings.on('change', (_settings, patch) => {
      if (patch.recording && Object.hasOwn(patch.recording, 'replay')) sync();
    });
    function powerEvent(key, blocked) {
      if (blocked) suspended.add(key);
      else suspended.delete(key);
      sync();
    }
    powerMonitor?.on('suspend', () => powerEvent('suspend', true));
    powerMonitor?.on('resume', () => powerEvent('suspend', false));
    powerMonitor?.on('lock-screen', () => powerEvent('lock', true));
    powerMonitor?.on('unlock-screen', () => powerEvent('lock', false));
    screen?.on?.('display-removed', (_event, display) => {
      if (display.id !== displayId) return;
      stopWorker();
      sync();
    });
    screen?.on?.('display-metrics-changed', (_event, display, metrics) => {
      if (display.id !== displayId || !metrics.some((metric) => metric !== 'workArea')) return;
      stopWorker();
      sync();
    });
    app.on('before-quit', (event) => {
      if (!saves) return;
      event.preventDefault();
      saveTail.finally(() => app.quit());
    });
    app.on('will-quit', () => {
      quitting = true;
      sync();
    });
  }

  return {
    available,
    register,
    sync,
    save,
    state: () => state,
    onWorkerEvent,
    toggle: () => ctx.settings.set({ recording: { replay: ctx.settings.get(SETTING) !== true } }),
    setTest: (options) => { test = options; },
    testWorker: () => session?.win,
  };
}

module.exports = { createReplay };

'use strict';
// Records a real window of a second process on macOS and checks the pictures: no sharing badge,
// no foreign window, and the recording follows the window. Needs a graphical session, Screen
// Recording permission and `npm run build:helper:mac`. Run: npm run test:window-recording
const { app, BrowserWindow, session, screen } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert/strict');
const { spawn, spawnSync } = require('child_process');

const root = path.resolve(__dirname, '../..');
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const W = 600;
const H = 400;

app.on('window-all-closed', () => {}); // the default quits
if (process.argv.includes('--target')) target();
else main();

// The recorded window: green, with a box that keeps moving. Moves on commands from stdin.
function target() {
  app.setPath('userData', path.join(process.argv.at(-1), 'target'));
  app.whenReady().then(async () => {
    app.dock?.hide();
    const { x, y } = screen.getPrimaryDisplay().workArea;
    const win = new BrowserWindow({ x: x + 80, y: y + 80, width: W, height: H, title: 'Kadr window recording test', show: false, webPreferences: { backgroundThrottling: false } });
    await win.loadURL(`data:text/html,<title>Kadr window recording test</title><style>body{margin:0;background:rgb(0,160,0)}div{position:fixed;left:0;bottom:0;width:20px;height:20px;background:white;animation:a 1s linear infinite}@keyframes a{to{left:200px}}</style><div></div>`);
    win.showInactive();
    console.log(`id ${win.getMediaSourceId()}`);
    process.stdin.on('data', (d) => {
      for (const line of String(d).trim().split('\n')) {
        const [cmd, ...n] = line.split(' ');
        if (cmd === 'bounds') win.setBounds({ x: x + +n[0], y: y + +n[1], width: +n[2], height: +n[3] });
        else if (cmd === 'close') win.destroy();
        else if (cmd === 'minimize') win.minimize();
      }
    });
    process.stdin.on('end', () => app.exit(0));
  });
}

function main() {
  const { ffmpegPath } = require('../../src/main/ffmpeg');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kadr-window-recording-'));
  app.setPath('userData', path.join(tmp, 'profile'));
  const protocol = require('../../src/main/protocol');
  protocol.registerSchemeAsPrivileged();
  let child;
  const finish = (code) => {
    child?.kill('SIGKILL');
    try {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
    } catch (e) {
      console.warn('left behind', tmp, e.code); // Electron still writes its profile
    }
    app.exit(code);
  };
  setTimeout(() => { console.error('Window recording test timed out'); finish(1); }, 80000);

  app.whenReady().then(async () => {
    app.dock?.hide();
    const ctx = require('../../src/main/context');
    const security = require('../../src/main/security');
    ctx.applyLang();
    ctx.notify = (...args) => console.log('notify', ...args);
    session.defaultSession.setPermissionCheckHandler((wc, permission, requestingOrigin, details) =>
      security.permissionAllowed(wc, ctx.entryFor(wc), permission, { ...details, requestingOrigin }));
    session.defaultSession.setPermissionRequestHandler((wc, permission, cb, details) =>
      cb(security.permissionAllowed(wc, ctx.entryFor(wc), permission, details)));
    protocol.handle({ appRoot: root, userData: ctx.paths.userData });
    ctx.modules = { basics: require('../../src/main/basics'), native: require('../../src/main/native'), recording: require('../../src/main/recording') };
    await ctx.modules.native.init();
    ctx.modules.basics.register();
    ctx.modules.recording.register();
    const recorder = ctx.modules.recording;
    ctx.settings.set({ library: { enabled: false }, recording: { saveFolder: path.join(tmp, 'video'), afterRecording: 'none',
      indicator: 'none', mic: false, systemAudio: false, countdown: 0, fps: 60, resolution: 'original', highlightClicks: false } });

    child = spawn(process.execPath, [__filename, '--target', tmp], { stdio: ['pipe', 'pipe', 'inherit'] });
    const sourceId = await new Promise((resolve) => {
      let out = '';
      child.stdout.on('data', (d) => { out += d; const m = /^id (\S+)/m.exec(out); if (m) resolve(m[1]); });
    });
    const send = (line) => child.stdin.write(`${line}\n`);
    const { x, y } = screen.getPrimaryDisplay().workArea;
    const scale = screen.getPrimaryDisplay().scaleFactor;
    await wait(1000);

    async function record(during, source = { mode: 'window', sourceId }) {
      const recording = new Promise((resolve) => recorder.events.on('state', (s) => s.status === 'recording' && resolve()));
      const started = await recorder._dev.start(source);
      assert.deepEqual(started, { ok: true });
      await recording;
      const saved = await during();
      const w = 600;
      const h = 400;
      const r = spawnSync(ffmpegPath(), ['-v', 'error', '-i', saved.path, '-vf', `scale=${w}:${h}`, '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { maxBuffer: 2 ** 30 });
      assert.equal(r.status, 0, String(r.stderr));
      const frames = r.stdout.length / (w * h * 3);
      const pixel = (frame, px, py) => [...r.stdout.subarray((frame * w * h + py * w + px) * 3).subarray(0, 3)];
      return { saved, frames, pixel, w, h };
    }
    const green = ([r, g, b]) => r < 60 && g > 120 && b < 60;
    // The badge covers the gaps between the three buttons as well.
    const gapsAreTitleBar = ({ pixel }, frame) => {
      const bar = pixel(frame, 400, 16);
      return [27, 50].every((px) => pixel(frame, px, 16).every((v, i) => Math.abs(v - bar[i]) < 14));
    };

    try {
      let t0;
      const plain = await record(async () => { t0 = Date.now(); await wait(3000); return recorder.stop(); });
      const fps = plain.frames / ((Date.now() - t0) / 1000);
      assert.deepEqual([plain.saved.width, plain.saved.height], [W * scale, H * scale]);
      assert(gapsAreTitleBar(plain, plain.frames - 1), 'the title bar shows the sharing badge');
      assert(green(plain.pixel(plain.frames - 1, 300, 200)));
      console.log('PASS window without the badge,', plain.frames, 'frames in 3 s, at least', Math.round(fps), 'fps');

      let marks = [];
      const foreign = await record(async () => {
        await wait(700);
        const win = new BrowserWindow({ x: x + 200, y: y + 200, width: 300, height: 200, frame: false, alwaysOnTop: true, focusable: false, show: false, backgroundColor: '#ff00ff' });
        win.showInactive();
        await wait(1200);
        win.destroy();
        send(`bounds 300 160 ${W} ${H}`);
        await wait(700);
        send(`bounds 80 80 ${W - 200} ${H - 100}`);
        await wait(900);
        return recorder.stop();
      });
      for (let f = 0; f < foreign.frames; f++) {
        for (const [px, py] of [[300, 200], [240, 180], [360, 240]]) {
          const c = foreign.pixel(f, px, py);
          if (c[0] > 120 && c[2] > 120 && c[1] < 100) marks.push(f);
        }
      }
      assert.deepEqual([...new Set(marks)], [], 'a foreign window is in these frames');
      let shifted = 0;
      for (let f = 0; f < foreign.frames; f++) if (!green(foreign.pixel(f, 300, 240))) shifted++;
      assert.equal(shifted, 0, 'frames with a wrong crop');
      console.log('PASS foreign window stays out, moves and resizes are followed,', foreign.frames, 'frames');

      send(`bounds 80 80 ${W} ${H}`);
      await wait(300);
      const ended = await record(async () => {
        const saved = new Promise((resolve) => recorder.events.once('finished', resolve));
        await wait(800);
        const idle = new Promise((resolve) => recorder.events.on('state', (s) => s.status === 'idle' && resolve()));
        send('close');
        await Promise.race([idle, saved, wait(8000)]);
        const dir = path.join(tmp, 'video');
        const files = fs.readdirSync(dir).map((f) => path.join(dir, f)).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
        assert.equal(files.length, 3, 'closing the window ends and saves the recording');
        return { path: files[0] };
      });
      assert(ended.frames > 10);
      console.log('PASS closing the window ends and saves the recording');

      // Kadr's own window fills the recorded region, and the indicator lies over it.
      const area = screen.getPrimaryDisplay().workArea;
      const cover = new BrowserWindow({ x: area.x, y: area.y, width: W, height: H, frame: false, roundedCorners: false, alwaysOnTop: true, focusable: false, show: false, backgroundColor: '#00a000' });
      cover.setAlwaysOnTop(true, 'pop-up-menu');
      cover.showInactive();
      const region = { mode: 'region', region: { displayId: screen.getPrimaryDisplay().id, x: area.x - screen.getPrimaryDisplay().bounds.x, y: area.y - screen.getPrimaryDisplay().bounds.y, width: W, height: H } };
      const ownCapture = require('../../src/main/recording/window-capture');
      const { start } = ownCapture;
      for (const look of ['dot', 'bar']) {
        for (const leftOut of [true, false]) {
          ctx.settings.set({ recording: { indicator: look, indicatorPosition: 'top-left' } });
          ownCapture.start = (wc, options, onEnd) => start(wc, leftOut ? options : { ...options, hiddenWindowIds: [] }, onEnd);
          let seen;
          const video = await record(async () => {
            const { controls } = recorder._dev.session();
            controls.setContentProtection(false); // some systems leave a protected window out by themselves
            await wait(1200);
            assert(controls.isVisible() && controls.getOpacity() === 1);
            seen = await controls.webContents.executeJavaScript('document.querySelector("#led").getBoundingClientRect().toJSON()');
            if (leftOut && process.env.KADR_SHOTS) fs.writeFileSync(path.join(process.env.KADR_SHOTS, `${look}.png`), (await controls.webContents.capturePage()).toPNG());
            return recorder.stop();
          }, region);
          const [px, py] = [seen.x + seen.width / 2, seen.y + seen.height / 2].map(Math.round);
          assert(video.frames > 0);
          let visible = 0;
          for (let f = 0; f < video.frames; f++) if (!green(video.pixel(f, px, py))) visible++;
          if (leftOut) assert.equal(visible, 0, `the ${look} is in the video`);
          else assert(visible > 0, `this check cannot see the ${look}`);
          assert(green(video.pixel(video.frames - 1, 500, 300)), 'other windows of Kadr are recorded');
        }
      }
      cover.destroy();
      console.log('PASS the indicator lies in the recorded area and is not in the video');
      finish(0);
    } catch (e) {
      console.error(e);
      finish(1);
    }
  });
}

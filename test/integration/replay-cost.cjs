'use strict';
// Measures what the replay buffer costs on macOS: ScreenCaptureKit, the frame hand-off and the
// encoder. It captures only a window of its own, scaled to 1080p and to the size of the display.
// Needs Screen Recording permission and `npm run build:helper:mac`. About 75 s per run:
//   electron test/integration/replay-cost.cjs --dev [--still] [--disable-accelerated-video-encode]
// With --synthetic a drawn canvas replaces the capture. That works on a locked Mac too, and the
// numbers include the drawing.
const { app, BrowserWindow, screen } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const { setTimeout: wait } = require('node:timers/promises');

const root = path.join(__dirname, '../..');
const SECONDS = 21;
const still = process.argv.includes('--still');
const synthetic = process.argv.includes('--synthetic');
app.on('window-all-closed', () => {});
if (process.argv.includes('--target')) target();
else main();

function target() {
  app.setPath('userData', path.join(process.argv.at(-1), 'target'));
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
  app.whenReady().then(async () => {
    app.dock?.hide();
    const { workArea, size } = screen.getPrimaryDisplay();
    const width = Math.round(size.width / 2);
    const height = Math.round(size.height / 2);
    const win = new BrowserWindow({ x: workArea.x + 40, y: workArea.y + 40, width, height, frame: false, roundedCorners: false,
      show: false, focusable: false, webPreferences: { backgroundThrottling: false } });
    const page = path.join(process.argv.at(-1), 'target.html');
    fs.writeFileSync(page, `<meta charset=utf-8><style>body{margin:0;overflow:hidden;font:12px monospace}
      div{white-space:pre;width:200vw;height:10vh;${still ? '' : 'animation:a 3s linear infinite alternate'}}
      @keyframes a{to{transform:translateX(-100vw);filter:hue-rotate(360deg)}}</style><body><script>
      for (let i = 0; i < 10; i++) {
        const row = document.body.appendChild(document.createElement('div'));
        row.style.background = 'linear-gradient(90deg,hsl(' + i * 36 + ' 90% 50%),hsl(' + (i * 36 + 180) + ' 90% 60%))';
        row.style.animationDelay = -i * 0.4 + 's';
        row.textContent = ('Kadr replay cost ' + i + ' ').repeat(40) + String.fromCharCode(10) + '0123456789 '.repeat(60);
      }</script>`);
    await win.loadFile(page);
    win.showInactive();
    console.log(`id ${win.getMediaSourceId().split(':')[1]} ${width}`);
    process.stdin.resume().on('end', () => app.exit(0));
  });
}

function cpuTimes() {
  return new Map(execFileSync('ps', ['-A', '-o', 'pid=,time=,comm=']).toString().trim().split('\n').map((line) => {
    const [, pid, time, name] = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    return [Number(pid), { name: path.basename(name), seconds: time.split(':').reduce((sum, part) => sum * 60 + Number(part), 0) }];
  }));
}

function memory() {
  const units = { K: 1 / 1024, M: 1, G: 1024 };
  return new Map([...execFileSync('top', ['-l', '1', '-stats', 'pid,mem']).toString().matchAll(/^(\d+)\s+(\d+)([KMG])/gm)]
    .map(([, pid, value, unit]) => [Number(pid), value * units[unit]]));
}

function gpuBusy() {
  const busy = /"Device Utilization %"=(\d+)/.exec(execFileSync('ioreg', ['-r', '-c', 'IOAccelerator', '-w', '0']).toString());
  return busy ? Number(busy[1]) : NaN;
}

const round = (value) => Math.round(value * 10) / 10;

async function measure(label) {
  await wait(2500);
  const before = cpuTimes();
  const began = performance.now();
  const gpu = [];
  for (let i = 0; i < SECONDS; i++) {
    await wait(1000);
    gpu.push(gpuBusy());
  }
  const after = cpuTimes();
  const elapsed = (performance.now() - began) / 1000;
  const mem = memory();
  const percent = (match) => round([...after].filter(([pid, p]) => match(pid, p.name))
    .reduce((sum, [pid, p]) => sum + p.seconds - (before.get(pid)?.seconds ?? 0), 0) / elapsed * 100);
  const metrics = app.getAppMetrics();
  const own = new Set(metrics.map((m) => m.pid));
  const gpuPid = metrics.find((m) => m.type === 'GPU')?.pid;
  console.log(JSON.stringify({ label, kadrCpu: percent((pid) => own.has(pid)), ofItGpuProcess: percent((pid) => pid === gpuPid),
    windowServer: percent((_pid, name) => name === 'WindowServer'), replayd: percent((_pid, name) => name === 'replayd'),
    encoderService: percent((_pid, name) => name.startsWith('VTEncoder')), gpuBusy: round(gpu.reduce((a, b) => a + b) / gpu.length),
    kadrMiB: Math.round([...own].reduce((sum, pid) => sum + (mem.get(pid) ?? 0), 0)), gpuProcessMiB: Math.round(mem.get(gpuPid) ?? 0) }));
}

function main() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'kadr-replay-cost-'));
  app.setPath('userData', path.join(temp, 'profile'));
  const protocol = require('../../src/main/protocol');
  protocol.registerSchemeAsPrivileged();
  let child;
  const finish = (code) => {
    child?.kill('SIGKILL');
    try { fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5 }); }
    catch (error) { console.warn('left behind', temp, error.code); }
    app.exit(code);
  };
  setTimeout(() => { console.error('Replay cost timed out'); finish(1); }, 150_000);

  app.whenReady().then(async () => {
    app.dock?.hide();
    const ctx = require('../../src/main/context');
    const capture = require('../../src/main/recording/window-capture');
    const { fitScale } = require('../../src/renderer/recorder/shared/encoding.mjs');
    const { ffmpegPath } = require('../../src/main/ffmpeg');
    ctx.applyLang();
    const notices = [];
    ctx.notify = (...args) => notices.push(args.slice(0, 2).join(': '));
    protocol.handle({ appRoot: root, userData: ctx.paths.userData });
    const recorder = require('../../src/main/recording');
    const basics = require('../../src/main/basics');
    ctx.modules = { recording: recorder, basics };
    basics.register();
    ctx.settings.set({ library: { enabled: false }, recording: { saveFolder: path.join(temp, 'video'), afterRecording: 'none' } });
    recorder.register();
    let state;
    recorder.events.on('state', (s) => { state = s.replay; });
    const until = async (want) => {
      for (let i = 0; state !== want; i++) {
        assert(i < 200, `stuck in ${state}: ${notices}`);
        await wait(50);
      }
    };

    const display = screen.getPrimaryDisplay();
    const physical = { width: display.size.width * display.scaleFactor, height: display.size.height * display.scaleFactor };
    let width;
    if (!synthetic) await captureOwnWindow();

    async function captureOwnWindow() {
      child = spawn(process.execPath, [__filename, '--target', ...(still ? ['--still'] : []), temp], { stdio: ['pipe', 'pipe', 'inherit'] });
      const [windowId, windowWidth] = await new Promise((resolve) => {
        let out = '';
        child.stdout.on('data', (d) => { out += d; const m = /^id (\d+) (\d+)/m.exec(out); if (m) resolve([Number(m[1]), Number(m[2])]); });
      });
      const { start } = capture;
      capture.start = (wc, { fps }, onEnd) => start(wc, { windowId, fps, scale: width / windowWidth }, onEnd);
    }

    if (app.commandLine.hasSwitch('disable-accelerated-video-encode')) {
      width = 1920;
      recorder.toggleReplay();
      await until('off');
      assert.deepEqual(notices, [`${ctx.t('recorder.replay.off')}: ${ctx.t('recorder.replay.unsupported')}`]);
      console.log('PASS without a hardware encoder the mode turns itself off with a notice');
      return finish(0);
    }
    const kind = `${synthetic ? 'synthetic ' : ''}${still ? 'still' : 'moving'}`;
    await measure(`${kind}, buffer off`);
    for (const [label, size] of [['1080p', 1920], ['display', Math.round(physical.width * fitScale(physical.width, physical.height, 30))]]) {
      width = size;
      if (synthetic) recorder._dev.replayTest({ width, height: Math.round(size * physical.height / physical.width), stillAfterMs: still ? 300 : 0 });
      recorder.toggleReplay();
      await until('buffering');
      await measure(`${kind}, ${label}`);
      const clip = await recorder.saveReplay();
      const packets = spawnSync(ffmpegPath(), ['-v', 'error', '-i', clip.path, '-c', 'copy', '-f', 'framecrc', '-']).stdout.toString();
      const frames = packets.split('\n').filter((line) => /^0,/.test(line)).length;
      console.log(JSON.stringify({ clip: `${clip.width}x${clip.height}`, seconds: round(clip.durationMs / 1000), frames,
        fps: round(frames / clip.durationMs * 1000), MiB: round(clip.size / 1024 / 1024) }));
      if (process.env.KADR_SHOTS) spawnSync(ffmpegPath(), ['-y', '-v', 'error', '-i', clip.path, '-frames:v', '1', path.join(process.env.KADR_SHOTS, `replay-${kind}-${label}.png`)]);
      if (!still) assert(frames / clip.durationMs * 1000 > 25, 'frames are missing');
      recorder.toggleReplay();
      await until('off');
    }
    finish(0);
  }).catch((error) => { console.error(error); finish(1); });
}

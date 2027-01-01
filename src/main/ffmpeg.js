'use strict';
// In development, prefer the same build that is included in installers.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

function ffmpegPath() {
  const { platform, arch } = process;
  const binary = platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  if (process.versions.electron && require('electron').app?.isPackaged) {
    return path.join(process.resourcesPath, 'bin', 'ffmpeg', binary);
  }

  const bundled = path.join(__dirname, '../../resources/bin/ffmpeg', `${platform}-${arch}`, binary);
  return fs.existsSync(bundled) ? bundled : binary;
}

// run(['-i', in, out], { onStderr(line), signal }) → Promise<{ code, stderr }>
function run(args, { onStderr, signal, stdoutLimit = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const abortError = () => Object.assign(new Error('ffmpeg cancelled'), { name: 'AbortError' });
    if (signal?.aborted) return reject(abortError());
    const bin = ffmpegPath();
    const p = spawn(bin, ['-hide_banner', '-nostdin', '-y', ...args], { windowsHide: true });
    const stdout = [];
    let stdoutSize = 0;
    if (stdoutLimit) p.stdout.on('data', (data) => {
      const room = stdoutLimit - stdoutSize;
      if (room <= 0) return;
      const chunk = data.subarray(0, room);
      stdout.push(chunk);
      stdoutSize += chunk.length;
    });
    let head = '';
    let tail = '';
    let lineBuf = '';
    const HEAD_LIMIT = 12000;
    const TAIL_LIMIT = 12000;
    const collectStderr = () => (head.length < HEAD_LIMIT || !tail ? head : `${head}\n...\n${tail}`);
    p.stderr.on('data', (d) => {
      const s = d.toString();
      if (head.length < HEAD_LIMIT) {
        const room = HEAD_LIMIT - head.length;
        head += s.slice(0, room);
        if (s.length > room) tail = (tail + s.slice(room)).slice(-TAIL_LIMIT);
      } else {
        tail = (tail + s).slice(-TAIL_LIMIT);
      }
      if (onStderr) {
        lineBuf += s;
        const parts = lineBuf.split(/\r\n|\r|\n/);
        lineBuf = parts.pop();
        for (const l of parts) if (l) onStderr(l);
      }
    });
    const abort = () => p.kill('SIGKILL');
    const cleanup = () => signal?.removeEventListener('abort', abort);
    p.on('error', (err) => {
      cleanup();
      reject(signal?.aborted ? abortError() : err);
    });
    p.on('close', (code) => {
      cleanup();
      if (onStderr && lineBuf) onStderr(lineBuf);
      const stderr = collectStderr();
      if (signal?.aborted) reject(abortError());
      else if (code === 0) resolve({ code, stderr, ...(stdoutLimit ? { stdout: Buffer.concat(stdout).toString('utf8') } : {}) });
      else reject(Object.assign(new Error(`ffmpeg exited with ${code}: ${stderr.split(/\r\n|\r|\n/).slice(-4).join(' ')}`), { code, stderr }));
    });
    if (signal) {
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    }
  });
}

// Parse "time=00:01:02.34" progress lines into seconds.
function parseTime(line) {
  const m = /time=(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(line);
  return m ? +m[1] * 3600 + +m[2] * 60 + +m[3] : null;
}

module.exports = { ffmpegPath, run, parseTime };

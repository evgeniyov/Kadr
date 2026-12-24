'use strict';
// Error log: a packaged app has no console, so warnings and errors are also written to
// userData/logs/kadr.log. It never leaves the computer.

const fs = require('fs');
const path = require('path');
const { inspect } = require('util');
const { app, shell } = require('electron');

const MAX_BYTES = 1024 * 1024; // then it becomes kadr.old.log and a new one starts
const MAX_ENTRY = 4000;
const RENDERER_LEVELS = new Set(['warning', 'error']);

const dir = path.join(app.getPath('userData'), 'logs');
const file = path.join(dir, 'kadr.log');
let size = null; // bytes in the file, known after the first write

function write(level, args) {
  try {
    if (size === null) {
      fs.mkdirSync(dir, { recursive: true });
      size = fs.existsSync(file) ? fs.statSync(file).size : 0;
    }
    if (size > MAX_BYTES) {
      fs.renameSync(file, path.join(dir, 'kadr.old.log'));
      size = 0;
    }
    const text = args.map((a) => (typeof a === 'string' ? a : inspect(a, { depth: 3 }))).join(' ');
    const line = `${new Date().toISOString()} ${level} ${text.slice(0, MAX_ENTRY)}\n`;
    fs.appendFileSync(file, line, { mode: 0o600 });
    size += Buffer.byteLength(line);
  } catch {
    size = null; // a full disk or a removed folder must not break the app
  }
}

function start() {
  for (const level of ['warn', 'error']) {
    const print = console[level].bind(console);
    console[level] = (...args) => {
      print(...args);
      write(level, args);
    };
  }
  write('info', [`Kadr ${app.getVersion()}, ${process.platform} ${process.getSystemVersion()} ${process.arch}`]);
  // The monitor only observes: Electron still shows its own error dialog.
  process.on('uncaughtExceptionMonitor', (e) => write('error', ['uncaught exception', e]));
  process.on('unhandledRejection', (e) => console.error('unhandled rejection', e));
  app.on('child-process-gone', (e, d) => {
    if (d.reason !== 'clean-exit') write('error', ['process gone', d]);
  });
  app.on('render-process-gone', (e, wc, d) => {
    if (d.reason !== 'clean-exit') write('error', ['window process gone', wc.getURL(), d]);
  });
  app.on('web-contents-created', (e, wc) => {
    wc.on('console-message', (m) => {
      if (RENDERER_LEVELS.has(m.level)) write(m.level, [`[${path.basename(path.dirname(m.sourceId || ''))}]`, m.message]);
    });
  });
}

function register() {
  require('./context').handle('app:reveal-log', () => {
    if (!fs.existsSync(file)) write('info', ['log started']);
    shell.showItemInFolder(file);
  });
}

module.exports = { start, register };

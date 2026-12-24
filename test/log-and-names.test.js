'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

function sandbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadr-log-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const app = Object.assign(new EventEmitter(), { getPath: () => dir, getVersion: () => '1.0.0' });
  const load = (name, globals = {}) => {
    const file = path.resolve(__dirname, '../src/main', name), module = { exports: {} };
    const local = (id) => (id === 'electron' ? { app, BrowserWindow: { getAllWindows: () => [] } }
      : id.startsWith('./') ? require(path.resolve(path.dirname(file), id)) : require(id));
    vm.runInNewContext(fs.readFileSync(file, 'utf8'), { module, require: local, Buffer, structuredClone, setTimeout() {}, clearTimeout() {}, console, process, ...globals }, { filename: file });
    return module.exports;
  };
  return { dir, app, load };
}

function startLog(t) {
  const box = sandbox(t);
  const proc = Object.assign(new EventEmitter(), { platform: 'darwin', arch: 'arm64', getSystemVersion: () => '26.0' });
  const console = { log() {}, warn() {}, error() {} };
  const log = box.load('log.js', { process: proc, console });
  log.start();
  const file = path.join(box.dir, 'logs', 'kadr.log');
  return { ...box, log, console, proc, file, read: () => fs.readFileSync(file, 'utf8') };
}

test('errors of the main process and of windows reach the log file', (t) => {
  const { console, proc, app, read } = startLog(t);
  console.error('[library] save failed', new Error('disk full'));
  proc.emit('uncaughtExceptionMonitor', new Error('boom'));
  const wc = new EventEmitter();
  app.emit('web-contents-created', {}, wc);
  wc.emit('console-message', { level: 'error', message: 'copy failed', sourceId: 'kadr://app/renderer/editor/index.js' });
  wc.emit('console-message', { level: 'info', message: 'chatter', sourceId: '' });
  const text = read();
  for (const part of ['Kadr 1.0.0', '[library] save failed', 'disk full', 'boom', '[editor] copy failed']) assert.ok(text.includes(part), part);
  assert.equal(text.includes('chatter'), false);
});

test('the log stays bounded and survives a removed folder', (t) => {
  const { console, dir, file, read } = startLog(t);
  for (let i = 0; i < 700; i++) console.error('x'.repeat(10000));
  const sizes = fs.readdirSync(path.join(dir, 'logs')).map((name) => fs.statSync(path.join(dir, 'logs', name)).size);
  assert.equal(sizes.length, 2);
  assert.ok(sizes.every((n) => n < 1.1 * 1024 * 1024));
  fs.rmSync(path.join(dir, 'logs'), { recursive: true });
  console.error('lost');
  console.error('written again');
  assert.ok(fs.existsSync(file));
  assert.ok(read().includes('written again'));
});

test('default file names follow the language and typed names stay', (t) => {
  const { Settings } = sandbox(t).load('settings.js');
  const settings = new Settings();
  settings.localizeFileNames('ru');
  assert.match(settings.get('fileNameTemplate'), / в \{HH\}/);
  assert.match(settings.get('recording.fileNameTemplate'), /Запись/);
  settings.localizeFileNames('en');
  assert.doesNotMatch(settings.get('fileNameTemplate') + settings.get('recording.fileNameTemplate'), /[а-я]/i);
  settings.set({ fileNameTemplate: 'Снимок {n}' });
  settings.localizeFileNames('ru');
  settings.localizeFileNames('en');
  assert.equal(settings.get('fileNameTemplate'), 'Снимок {n}');
  settings.reset();
  assert.match(settings.get('fileNameTemplate'), / at \{HH\}/);
});

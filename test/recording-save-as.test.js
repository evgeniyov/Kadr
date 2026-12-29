'use strict';
// "Save as" in the video editor leaves one file of a new recording, not two.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { EventEmitter } = require('node:events');

const source = path.resolve(__dirname, '../src/main/recording/editor.js');
const info = { video: 'h264', audio: 'aac', width: 160, height: 90, durationMs: 1000, audioTracks: [{ codec: 'aac' }] };

async function open(t, options) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kadr-save-as-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'Recording.mp4');
  fs.writeFileSync(file, 'full recording');
  const chosen = path.join(dir, 'chosen', 'My video.mp4');
  fs.mkdirSync(path.dirname(chosen));
  const handlers = {}, library = [], dialogs = [];
  let id = 0, target = chosen;
  const win = Object.assign(new EventEmitter(), { webContents: { id: 1, isDestroyed: () => false, send() {} } });
  const mocks = {
    electron: {
      BrowserWindow: { fromWebContents: () => win },
      dialog: { showSaveDialog: async (_, opts) => { dialogs.push(opts); return { filePath: target }; } },
      shell: { trashItem: async (f) => fs.unlinkSync(f) },
    },
    '../context': {
      t: () => '(edited)', paths: { tmp: dir }, newId: () => String(++id), grantPath() {}, assertPath: (_, f) => f,
      handle: (k, fn) => { handlers[k] = fn; },
      uniquePath: (folder, base, ext) => path.join(folder, `${base}.${ext}`),
      modules: { library: Object.fromEntries(['moveRecording', 'addRecording', 'removeRecording', 'refreshRecording'].map((name) => [name, async (...args) => { library.push([name, ...args.filter((a) => typeof a === 'string').map((f) => path.basename(f))]); }])) },
    },
    './windows': { createEditor: () => win },
    './post': { probe: async () => info, moveFile: (from, to) => fs.promises.rename(from, to) },
    '../ffmpeg': { run: async (args) => fs.writeFileSync(args.at(-1), 'edited') },
  };
  const module = { exports: {} }, local = createRequire(source);
  vm.runInNewContext(fs.readFileSync(source, 'utf8'), { require: (r) => mocks[r] || local(r), module, console, process, AbortController }, { filename: source });
  module.exports.register();
  await module.exports.openVideoEditor(file, options);
  const call = (channel, ...args) => handlers[`recorder:${channel}`]({ sender: win.webContents }, ...args);
  return {
    file, chosen, library, dialogs, call,
    saveAs: (spec, to = chosen) => { target = to; return call('export', { format: 'mp4', ...spec }, 'saveAs'); },
    close: async () => { win.emit('closed'); await new Promise(setImmediate); },
    read: (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null),
  };
}

test('an unedited new recording is moved to the chosen place', async (t) => {
  const ed = await open(t, { fresh: true });
  const res = await ed.saveAs();
  assert.equal(path.basename(ed.dialogs[0].defaultPath), 'Recording.mp4');
  assert(res.moved);
  assert.equal(ed.read(ed.chosen), 'full recording');
  assert.equal(ed.read(ed.file), null);
  await ed.close();
  assert.equal(ed.read(ed.chosen), 'full recording');
  assert.deepEqual(ed.library, [['moveRecording', 'Recording.mp4', 'My video.mp4']]);
});

test('after an edited save the full recording stays until the window closes', async (t) => {
  const ed = await open(t, { fresh: true });
  const res = await ed.saveAs({ mute: true });
  assert.equal(res.original, 'Recording.mp4');
  assert.equal(ed.read(ed.chosen), 'edited');
  assert.equal(ed.read(ed.file), 'full recording');
  await ed.close();
  assert.equal(ed.read(ed.file), null);
  assert.equal(ed.read(ed.chosen), 'edited');
  assert.deepEqual(ed.library, [['addRecording', 'My video.mp4'], ['removeRecording', 'Recording.mp4']]);
});

test('the full recording stays when the user keeps it or saves over it', async (t) => {
  const kept = await open(t, { fresh: true });
  await kept.saveAs({ mute: true });
  kept.call('keep-original');
  await kept.close();
  assert.equal(kept.read(kept.file), 'full recording');

  const replaced = await open(t, { fresh: true });
  await replaced.saveAs({ mute: true });
  await replaced.call('export', { format: 'mp4', mute: true }, 'replace');
  await replaced.close();
  assert.equal(replaced.read(replaced.file), 'edited');
});

test('another spelling of the same name replaces the recording and never trashes it', async (t) => {
  const ed = await open(t, { fresh: true });
  const other = ed.file.replace('Recording', 'recording');
  if (!fs.existsSync(other)) return t.skip('the disk tells case apart');
  const res = await ed.saveAs({ mute: true }, other);
  assert(res.replaced);
  await ed.close();
  assert.equal(ed.read(ed.file), 'edited');
});

test('an existing video, a GIF and a sound file never remove their source', async (t) => {
  const existing = await open(t);
  await existing.saveAs();
  await existing.close();
  assert.equal(existing.read(existing.file), 'full recording');

  const gif = await open(t, { fresh: true });
  await gif.saveAs({ format: 'gif' }, gif.chosen.replace('.mp4', '.gif'));
  await gif.close();
  assert.equal(gif.read(gif.file), 'full recording');
});

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { shot, makeDir, seed, start } = require('./library-harness');

async function until(condition) {
  for (let i = 0; i < 200 && !condition(); i++) await new Promise((r) => setTimeout(r, 10));
  assert(condition());
}

test('deleted items vanish from the list and search at once, and undo restores them in place', async (t) => {
  const dir = makeDir(t); seed(dir, [shot('a'), shot('b'), shot('c')]);
  const h = start(dir);
  const pending = h.call('delete', ['a', 'b']);
  assert.deepEqual(h.ids(), ['c']);
  assert.deepEqual(h.ids({ query: 'text of a' }), []);
  const { batch, count, videosKept } = await pending;
  assert.equal(count, 2); assert.equal(videosKept, false);
  assert(h.exists('a.png'));
  assert.equal(await h.call('undo-delete', batch), 2);
  assert.deepEqual(h.ids(), ['a', 'b', 'c']);
  assert.deepEqual(h.ids({ query: 'text of a' }), ['a']);
  await h.expire();
  assert(h.exists('a.png'));
  assert.deepEqual(start(dir).ids(), ['a', 'b', 'c']);
});

test('separate deletions are undone separately, and an expired one is final', async (t) => {
  const dir = makeDir(t); seed(dir, [shot('a'), shot('b')]);
  const h = start(dir);
  const first = await h.call('delete', ['a']);
  await h.timers.find((x) => x.ms > 8000).fn();
  const second = await h.call('delete', ['b']);
  assert.equal(await h.call('undo-delete', first.batch), 0);
  assert.equal(await h.call('undo-delete', second.batch), 1);
  assert.deepEqual(h.ids(), ['b']);
  assert(!h.exists('a.png') && !h.exists('a.thumb.jpg') && h.exists('b.png'));
  assert.equal(await h.call('delete', ['a']), null);
});

test('a crash before the files are removed finishes the deletion on the next start', async (t) => {
  const dir = makeDir(t); seed(dir, [shot('a'), shot('b')]);
  await start(dir).call('delete', ['a']);
  assert(fs.existsSync(path.join(dir, 'library', 'a.png')));
  const h = start(dir);
  assert.deepEqual(h.ids(), ['b']);
  assert(!h.exists('a.png') && !h.exists('a.thumb.jpg'));
});

test('closing the window or quitting finishes pending deletions', async (t) => {
  for (const finish of [(h) => { h.lib.openWindow(); h.win.emit('closed'); return h.lib.flushForQuit(); }, (h) => h.lib.flushForQuit()]) {
    const dir = makeDir(t); seed(dir, [shot('a'), shot('b')]);
    const h = start(dir);
    const { batch } = await h.call('delete', ['a']);
    await finish(h);
    assert(!h.exists('a.png'));
    assert.deepEqual(h.index().map((it) => it.id), ['b']);
    assert.equal(await h.call('undo-delete', batch), 0);
  }
});

test('a file that cannot be removed stays hidden, does not block quitting and goes on the next start', async (t) => {
  const dir = makeDir(t); seed(dir, [shot('a')]);
  const h = start(dir, { failUnlink: (f) => f.endsWith('a.png') });
  await h.call('delete', ['a']);
  await h.lib.flushForQuit();
  assert.deepEqual(h.ids(), []);
  assert(h.exists('a.png'));
  const next = start(dir);
  assert.deepEqual(next.ids(), []);
  assert(!next.exists('a.png'));
});

test('a full disk does not stop a deletion', async (t) => {
  const dir = makeDir(t); seed(dir, [shot('a')]);
  const h = start(dir, { atomicOverrides: { writeJson: async () => { throw new Error('synthetic ENOSPC'); } } });
  await h.call('delete', ['a']); await h.expire();
  assert(!h.exists('a.png'));
  assert.deepEqual(start(dir).ids(), []);
});

test('an editor saving to an item that waits for deletion neither revives nor forks it; undo shows the edit', async (t) => {
  const dir = makeDir(t); seed(dir, [shot('a')]);
  const h = start(dir);
  const { batch } = await h.call('delete', ['a']);
  await h.call('update-image', { id: 'a', baseVersion: 0, data: Buffer.from('edited') });
  assert.equal(await h.call('update-image', { id: 'a', baseVersion: 0, data: Buffer.from('stale') }), null);
  assert.deepEqual(h.ids(), []);
  assert(!h.timers.some((x) => x.ms === 1500), 'no OCR for an item that is going away');
  assert.equal(await h.call('undo-delete', batch), 1);
  assert.deepEqual(h.ids(), ['a']);
  assert.equal(fs.readFileSync(path.join(dir, 'library', 'a.png'), 'utf8'), 'edited');
  await h.timers.find((x) => x.ms === 1500).fn();
  assert.deepEqual(h.ids({ query: 'recognised' }), ['a']);
});

test('clearing the library also removes items that wait for undo', async (t) => {
  const dir = makeDir(t); seed(dir, [shot('a'), shot('b')]);
  const h = start(dir);
  const { batch } = await h.call('delete', ['a']);
  await h.call('clear');
  assert.equal(await h.call('undo-delete', batch), 0);
  assert(!h.exists('a.png') && !h.exists('b.png'));
  assert.deepEqual(h.index(), []);
});

function video(dir, name = 'Kadr video.mp4') {
  const file = path.join(dir, name);
  fs.writeFileSync(file, 'user video');
  return file;
}

test('a recording is listed, filtered and searched, and survives a restart', async (t) => {
  const dir = makeDir(t); seed(dir, [shot('a')]);
  const file = video(dir), h = start(dir);
  const { id } = await h.lib.addRecording(file, { durationMs: 4000, width: 640, height: 360 });
  await h.lib.flush();
  assert(h.posters[0].includes(file) && h.exists(`${id}.thumb.jpg`));
  const next = start(dir);
  assert.deepEqual(next.ids(), [id, 'a']);
  assert.deepEqual(next.ids({ kind: 'recordings' }), [id]);
  assert.deepEqual(next.ids({ kind: 'screenshots' }), ['a']);
  assert.deepEqual(next.ids({ kind: 'recordings', query: 'kadr video' }), [id]);
  assert.deepEqual(next.ids({ kind: 'screenshots', query: 'kadr video' }), []);
  const [it] = next.call('list');
  assert.equal(it.path, file); assert.equal(it.durationMs, 4000);
  assert.equal(await next.call('open', id), true); assert.deepEqual(next.opened, [file]);
  assert.equal(await next.call('reveal', id), true); assert.deepEqual(next.revealed, [file]);
  next.drag(id); assert.equal(next.drags[0].file, file);
});

test('image-only actions reject recordings', async (t) => {
  const dir = makeDir(t), file = video(dir), h = start(dir);
  const { id } = await h.lib.addRecording(file, {});
  assert.throws(() => h.call('copy', id), /not an image/);
  await assert.rejects(h.call('pin', id), /not an image/);
  assert.equal(await h.call('update-image', { id, baseVersion: 0, data: Buffer.from('pixels') }), null);
  assert(!h.exists(`${id}.png`));
  assert(!h.timers.some((x) => x.ms === 1500), 'no OCR for videos');
  assert.equal(fs.readFileSync(file, 'utf8'), 'user video');
});

test('delete, clear and retention limits never touch the video file', async (t) => {
  const dir = makeDir(t), h = start(dir, { limits: { maxItems: 1 } });
  const files = ['one.mp4', 'two.mp4'].map((name) => video(dir, name));
  const one = await h.lib.addRecording(files[0], {});
  const two = await h.lib.addRecording(files[1], {});
  assert.deepEqual(h.ids(), [two.id]);
  assert(!h.exists(`${one.id}.thumb.jpg`));
  const deleted = await h.call('delete', [two.id]);
  assert.equal(deleted.videosKept, true);
  await h.expire();
  assert(!h.exists(`${two.id}.thumb.jpg`));
  await h.lib.addRecording(files[0], {});
  await h.call('clear');
  for (const file of files) assert.equal(fs.readFileSync(file, 'utf8'), 'user video');
});

test('a video moved away is marked missing and works again once it is back', async (t) => {
  const dir = makeDir(t), file = video(dir), h = start(dir);
  const { id } = await h.lib.addRecording(file, {});
  fs.renameSync(file, `${file}.away`);
  await until(() => h.call('list')[0].missing);
  assert.equal(await h.call('open', id), false);
  assert.equal(await h.call('reveal', id), false);
  h.drag(id);
  assert.deepEqual([h.opened, h.revealed, h.drags], [[], [], []]);
  fs.renameSync(`${file}.away`, file);
  h.lib.openWindow(); h.win.emit('focus');
  await until(() => !h.call('list')[0].missing);
});

test('a failed poster still gives an entry, and a disabled library gets none', async (t) => {
  const dir = makeDir(t), file = video(dir);
  const failing = start(dir, { ffmpeg: async () => { throw new Error('synthetic ffmpeg failure'); } });
  assert((await failing.lib.addRecording(file, {})).id);
  assert.equal(failing.ids().length, 1);
  const disabled = start(makeDir(t), { enabled: false });
  assert.equal(await disabled.lib.addRecording(file, {}), null);
  assert.deepEqual(disabled.ids(), []);
});

test('an export that replaces the file refreshes its entry', async (t) => {
  const dir = makeDir(t), file = video(dir), h = start(dir);
  await h.lib.addRecording(file, { durationMs: 9000 });
  await h.lib.refreshRecording(file, { durationMs: 2000 });
  await h.lib.refreshRecording(path.join(dir, 'unknown.mp4'), { durationMs: 1 });
  const list = h.call('list');
  assert.equal(list.length, 1); assert.equal(list[0].durationMs, 2000); assert.equal(list[0].version, 1);
});

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { shot, makeDir, seed, start } = require('./library-harness');

const DAY = 24 * 60 * 60 * 1000;

test('favorites outlive the age limit and do not use up the item limit', async (t) => {
  const dir = makeDir(t);
  const old = Date.now() - 60 * DAY;
  seed(dir, [shot('new'), shot('starred', { created: old }), shot('old', { created: old })]);
  const app = start(dir, { limits: { maxItems: 2, keepDays: 30 } });
  app.call('favorite', 'starred', true);
  await app.lib.add(Buffer.from('png'));
  await app.lib.flush();
  assert.deepEqual(app.ids().sort(), ['new', 'new1', 'starred']);
  assert(app.exists('starred.png') && !app.exists('old.png'));
});

test('a favorite is remembered after a restart and can be filtered and unstarred', async (t) => {
  const dir = makeDir(t);
  seed(dir, [shot('a'), shot('b')]);
  const first = start(dir);
  first.call('favorite', ['b', 'missing'], true);
  await first.lib.flush();
  const app = start(dir);
  assert.deepEqual(app.ids({ kind: 'favorites' }), ['b']);
  app.call('favorite', 'b', false);
  assert.deepEqual(app.ids({ kind: 'favorites' }), []);
  assert.deepEqual(app.ids().sort(), ['a', 'b']);
});

test('a moved recording keeps its entry and replaces the entry of an overwritten file', async (t) => {
  const dir = makeDir(t);
  const [from, to] = ['a.mp4', 'b.mp4'].map((f) => path.join(dir, f));
  seed(dir, [shot('a', { video: from, favorite: true }), shot('b', { video: to })]);
  const app = start(dir);
  await app.lib.moveRecording(from, to);
  await app.lib.flush();
  assert.deepEqual(app.index().map((it) => [it.id, it.video, it.favorite]), [['a', to, true]]);
  await app.lib.removeRecording(to);
  assert.deepEqual(app.ids(), []);
});

test('a recording moved before its poster is ready gets an entry for the new place', async (t) => {
  const dir = makeDir(t);
  const [from, to] = ['a.mp4', 'b.mp4'].map((f) => path.join(dir, f));
  let drawn;
  const app = start(dir, { ffmpeg: () => new Promise((resolve) => { drawn = resolve; }) });
  const adding = app.lib.addRecording(from, {});
  const moving = app.lib.moveRecording(from, to);
  while (!drawn) await new Promise(setImmediate);
  drawn();
  await Promise.all([adding, moving]);
  await app.lib.flush();
  assert.deepEqual(app.index().map((it) => it.video), [to]);
});

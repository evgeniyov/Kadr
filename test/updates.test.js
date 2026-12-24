'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

const PAGE = 'https://github.com/evgeniyov/Kadr/releases/tag/v1.0.19';
const release = (tag, url = PAGE) => () => Response.json({ tag_name: tag, html_url: url });

function harness({ respond, version = '1.0.18', updates = {}, online = true, response = 1 }) {
  const requests = [], opened = [], notices = [], dialogs = [], clock = { now: 1e12 };
  const data = { updates: { auto: false, lastCheck: 0, notified: '', ...updates } };
  const settings = Object.assign(new EventEmitter(), {
    get: (key) => key.split('.').reduce((o, k) => o[k], data),
    set(patch) { Object.assign(data.updates, patch.updates); settings.emit('change', data, patch); },
  });
  const electron = {
    app: { getVersion: () => version, focus() {} },
    dialog: { showMessageBox: async (opts) => { dialogs.push(opts); return { response }; } },
    net: { isOnline: () => online, fetch: async (url, init) => { requests.push({ url, init }); return respond(); } },
    shell: { openExternal: async (url) => { opened.push(url); } },
  };
  const ctx = { settings, handle() {}, t: (k, v) => (v?.v ? `${k} ${v.v}` : k), notify: (...args) => notices.push(args) };
  const file = path.resolve(__dirname, '../src/main/updates.js'), module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
    module, require: (id) => (id === 'electron' ? electron : ctx), URL, AbortSignal, console: { warn() {} },
    Date: { now: () => clock.now }, setTimeout() {}, setInterval() {},
  }, { filename: file });
  module.exports.register();
  return { api: module.exports, settings, data, requests, opened, notices, dialogs, clock };
}

for (const [tag, version, status] of [
  ['v1.0.19', '1.0.18', 'newer'],
  ['v1.0.10', '1.0.9', 'newer'], // not a string comparison
  ['v2.0.0', '1.9.9', 'newer'],
  ['v1.0.18', '1.0.18', 'current'],
  ['v1.0.9', '1.0.10', 'current'],
  ['v1.1.0', '1.1.0-beta.1', 'newer'],
  ['v1.1.0-beta.1', '1.1.0', 'current'],
  ['nightly', '1.0.18', 'error'],
]) test(`latest ${tag} on ${version} is ${status}`, async () => {
  const h = harness({ respond: release(tag), version });
  assert.equal((await h.api.check()).status, status);
});

test('the request goes to the Kadr releases and does not identify the app version or machine', async () => {
  const h = harness({ respond: release('v1.0.18') });
  await h.api.check();
  assert.equal(h.requests.length, 1);
  const [{ url, init }] = h.requests;
  assert.equal(url, 'https://api.github.com/repos/evgeniyov/Kadr/releases/latest');
  assert.equal(init.headers['User-Agent'], 'Kadr');
  assert.equal(init.credentials, 'omit');
  assert.equal(JSON.stringify(init).includes('1.0.18'), false);
});

for (const url of [
  'http://github.com/evgeniyov/Kadr/releases', 'https://github.com.evil.test/evgeniyov/Kadr/', 'https://evil.test/evgeniyov/Kadr/',
  'https://github.com/evgeniyov/Kadr-private/releases', 'https://github.com/evgeniyov/Kadr/../../evil/x', 'https://github.com/evgeniyov/Kadr/..%2f..%2fevil',
  'https://user@github.com/evgeniyov/Kadr/', 'https://github.com:8443/evgeniyov/Kadr/', 'file:///evgeniyov/Kadr/', undefined,
]) test(`a release page at ${url} is refused`, async () => {
  const h = harness({ respond: () => Response.json({ tag_name: 'v9.0.0', html_url: url }), response: 0 });
  await h.api.checkFromMenu();
  assert.equal(h.dialogs[0].message, 'updates.error');
  assert.deepEqual(h.opened, []);
});

test('rate limits, server errors and being offline have distinct results', async () => {
  const limited = { status: 403, headers: { 'x-ratelimit-remaining': '0' } };
  for (const [respond, status] of [
    [() => new Response('{}', limited), 'rateLimit'],
    [() => new Response('{}', { status: 429 }), 'rateLimit'],
    [() => new Response('{}', { status: 403 }), 'error'],
    [() => new Response('{}', { status: 500 }), 'error'],
    [() => new Response('<html>'), 'error'],
    [() => { throw new Error('net::ERR_INTERNET_DISCONNECTED'); }, 'error'],
  ]) assert.equal((await harness({ respond }).api.check()).status, status);
});

test('the menu offers the release page and opens it only when asked', async () => {
  for (const [response, opened] of [[0, [PAGE]], [1, []]]) {
    const h = harness({ respond: release('v1.0.19'), response });
    await h.api.checkFromMenu();
    assert.equal(h.dialogs[0].message, 'updates.newer 1.0.19');
    assert.equal(h.dialogs[0].detail, 'updates.installed 1.0.18');
    assert.deepEqual(h.opened, opened);
  }
});

test('the automatic check is off by default and runs at most once a day', async () => {
  const off = harness({ respond: release('v1.0.19') });
  await off.api.autoCheck();
  assert.equal(off.requests.length, 0);

  const h = harness({ respond: release('v1.0.18'), updates: { auto: true } });
  await h.api.autoCheck();
  h.clock.now += 86400000 - 1;
  await h.api.autoCheck();
  assert.equal(h.requests.length, 1);
  h.clock.now += 1;
  await h.api.autoCheck();
  assert.equal(h.requests.length, 2);
  assert.deepEqual(h.notices, []);
});

test('the automatic check tells about each version once and stays quiet on errors', async () => {
  let respond = release('v1.0.19');
  const h = harness({ respond: () => respond(), updates: { auto: true } });
  const nextDay = () => { h.clock.now += 86400000; return h.api.autoCheck(); };
  await nextDay(); await nextDay();
  assert.equal(h.notices.length, 1);
  h.notices[0][2].onClick();
  assert.deepEqual(h.opened, [PAGE]);
  respond = () => { throw new Error('offline'); };
  await nextDay();
  assert.equal(h.notices.length, 1);
  respond = release('v1.0.20');
  await h.api.check(); // the user has seen 1.0.20 in the settings window
  await nextDay();
  assert.equal(h.notices.length, 1);
  respond = release('v1.0.21');
  await nextDay();
  assert.equal(h.notices.length, 2);
});

test('being offline does not use up the daily check', async () => {
  const h = harness({ respond: release('v1.0.19'), updates: { auto: true }, online: false });
  await h.api.autoCheck();
  assert.equal(h.requests.length, 0);
  assert.equal(h.data.updates.lastCheck, 0);
});

test('turning the automatic check on checks right away', async () => {
  const h = harness({ respond: release('v1.0.18') });
  h.settings.set({ updates: { auto: true } });
  await new Promise(setImmediate);
  assert.equal(h.requests.length, 1);
});

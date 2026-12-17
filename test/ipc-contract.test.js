'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
const policy = require('../src/main/ipc-policy.json');

function collectFiles(dir, exts) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectFiles(full, exts));
    else if (exts.includes(path.extname(entry.name))) out.push(full);
  }
  return out;
}

function loadPreloadChannels() {
  let exposed = null;
  const src = fs.readFileSync(path.join(root, 'src/preload/preload.js'), 'utf8');
  vm.runInNewContext(
    `${src}\n;globalThis.__CHANNELS = CHANNELS;`,
    {
      require: (id) => {
        if (id !== 'electron') throw new Error(`unexpected require: ${id}`);
        return {
          contextBridge: { exposeInMainWorld: (_name, api) => (exposed = api) },
          ipcRenderer: { invoke: () => {}, send: () => {}, on: () => {}, removeListener: () => {} },
          webUtils: { getPathForFile: () => '' },
          webFrame: { clearCache: () => {} },
        };
      },
      process,
      globalThis: {},
    },
    { filename: 'preload.js' },
  );
  assert.ok(exposed, 'preload must expose window.kadr');
  // Parse CHANNELS directly from preload source via a thin sandbox return.
  const ctx = {
    require: () => ({
      contextBridge: { exposeInMainWorld: () => {} },
      ipcRenderer: {},
      webUtils: {},
      webFrame: {},
    }),
    process,
  };
  return vm.runInNewContext(`${src}\nCHANNELS;`, ctx, { filename: 'preload.js' });
}

test('preload CHANNELS matches the exact sorted union of ipc-policy.json', () => {
  const preload = loadPreloadChannels();
  for (const mode of ['invoke', 'send', 'on']) {
    const expected = [...new Set(Object.values(policy).flatMap((page) => page[mode] || []))].sort();
    assert.deepEqual(Array.from(preload[mode]), expected, `preload CHANNELS.${mode} drifted from ipc-policy.json`);
  }
});

test('every allowlisted IPC channel is referenced in main-process code', () => {
  const mainSource = collectFiles(path.join(root, 'src/main'), ['.js'])
    .map((f) => fs.readFileSync(f, 'utf8'))
    .join('\n');
  for (const [page, rules] of Object.entries(policy)) {
    for (const mode of ['invoke', 'send', 'on', 'internal']) {
      for (const ch of rules[mode] || []) {
        assert.ok(
          mainSource.includes(`'${ch}'`) || mainSource.includes(`"${ch}"`),
          `policy channel ${page}.${mode} -> ${ch} is not referenced in src/main/`,
        );
      }
    }
  }
});

'use strict';
// Runs the translation engine in a worker thread and stops it when it is not needed: loaded
// models take a few hundred megabytes.

const path = require('path');
const { Worker } = require('worker_threads');
const packs = require('./packs');

const IDLE_MS = 2 * 60 * 1000;

let running = null; // { worker, route }
let idle = null;
let queue = Promise.resolve();

// English is in every pack, so other pairs are translated through it.
function legs(from, to) {
  return [[from, 'en'], ['en', to]].filter(([a, b]) => a !== b)
    .map(([a, b]) => path.join(packs.dirOf(a === 'en' ? b : a), `${a}-${b}`));
}

function stop() {
  clearTimeout(idle);
  running?.worker.terminate();
  running = null;
}

function ask(worker, message) {
  return new Promise((resolve, reject) => {
    const done = (fn) => (value) => {
      worker.off('message', onMessage);
      worker.off('error', onError);
      worker.off('exit', onExit);
      fn(value);
    };
    const onMessage = done((res) => (res.error ? reject(new Error(res.error)) : resolve(res.texts)));
    const onError = done(reject);
    const onExit = done(() => reject(new Error('the translation engine stopped')));
    worker.on('message', onMessage);
    worker.on('error', onError);
    worker.on('exit', onExit);
    worker.postMessage(message);
  });
}

async function run(texts, from, to) {
  clearTimeout(idle);
  const route = legs(from, to);
  // The engine has room for one route, so another one gets a fresh worker.
  if (running && running.route !== route.join()) stop();
  if (!running) {
    const worker = new Worker(path.join(__dirname, 'worker.js'), { workerData: { route } });
    worker.on('error', () => {}); // reported by ask(), or idle and replaced below
    worker.on('exit', () => { if (running?.worker === worker) running = null; });
    running = { worker, route: route.join() };
  }
  try {
    return await ask(running.worker, { texts });
  } catch (e) {
    stop();
    throw e;
  } finally {
    idle = setTimeout(stop, IDLE_MS);
    idle.unref?.();
  }
}

// texts → translations in the same order. Blank ones stay as they are.
function translate(texts, from, to) {
  const wanted = texts.map((text, i) => (text.trim() ? i : -1)).filter((i) => i >= 0);
  if (!wanted.length) return Promise.resolve([...texts]);
  const job = queue.then(() => run(wanted.map((i) => texts[i]), from, to));
  queue = job.catch(() => {});
  return job.then((translated) => {
    const out = [...texts];
    wanted.forEach((i, k) => { out[i] = translated[k]; });
    return out;
  });
}

module.exports = { translate, stop: () => (queue = queue.then(stop)) };

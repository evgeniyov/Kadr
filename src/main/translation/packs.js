'use strict';
// Language packs for translation: Mozilla's open models, the ones Firefox uses, downloaded from
// its public storage (https://github.com/mozilla/translations) when the user asks for them.
// A pack translates between one language and English.
//
//   userData/translation/<code>/<from>-<to>/{model,lex,vocab|srcvocab+trgvocab}
//   userData/translation/<code>/pack.json   written last, so its presence means "complete"

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { createHash } = require('crypto');
const { promisify } = require('util');
const { net } = require('electron');
const ctx = require('../context');

const REGISTRY = 'https://storage.googleapis.com/moz-fx-translations-data--303e-prod-translations-data/db/models.json';
const REGISTRY_TTL = 60 * 60 * 1000;
const FILES = { model: 'model', lexicalShortlist: 'lex', vocab: 'vocab', srcVocab: 'srcvocab', trgVocab: 'trgvocab' };
// The registry knows only unpacked model sizes. A whole pack is about this part of them (0.78–0.91).
const PACKED = 0.83;

// Languages with models in both directions. Codes as in the `translateTo` setting.
const LANGUAGES = ['af', 'ar', 'be', 'bg', 'bn', 'bs', 'ca', 'cs', 'da', 'de', 'el', 'es', 'et', 'eu', 'fa', 'fi', 'fr', 'gl', 'gu', 'he', 'hi', 'hr', 'hu', 'id', 'is', 'it', 'ja', 'kn', 'ko', 'lt', 'lv', 'ml', 'mr', 'ms', 'nb', 'nl', 'pl', 'pt', 'ro', 'ru', 'sk', 'sl', 'sq', 'sr', 'sv', 'ta', 'te', 'th', 'tl', 'tr', 'ug', 'uk', 'ur', 'vi', 'zh', 'zh-TW'];
// Mozilla's names where they differ. One model reads Bosnian, Croatian and Serbian.
const READS = { bs: 'hbs', hr: 'hbs', sr: 'hbs', 'zh-TW': 'zh_hant' };
const WRITES = { 'zh-TW': 'zh_hant' };

const root = () => path.join(ctx.paths.userData, 'translation');
const dirOf = (code) => path.join(root(), code);
const downloads = new Map(); // code → { promise, abort, progress, cancelled, failure }
let registry = null; // { at, baseUrl, models }

// Any language tag → the code of its pack ('en' needs none), or null.
function codeOf(lang) {
  const [base] = String(lang || '').split('-');
  if (base === 'zh') return /TW|HK|MO|Hant/.test(lang) ? 'zh-TW' : 'zh';
  const code = { no: 'nb', nn: 'nb', iw: 'he', fil: 'tl' }[base] || base;
  return code === 'en' || LANGUAGES.includes(code) ? code : null;
}

function installed(code) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dirOf(code), 'pack.json'), 'utf8'));
  } catch {
    return null;
  }
}

async function fetchOk(url, signal) {
  const res = await net.fetch(url, { signal, credentials: 'omit' });
  if (!res.ok) throw new Error(`HTTP ${res.status} for a language pack`);
  return res;
}

async function loadRegistry() {
  if (registry && Date.now() - registry.at < REGISTRY_TTL) return registry;
  const { baseUrl, models } = await (await fetchOk(REGISTRY, AbortSignal.timeout(20000))).json();
  registry = { at: Date.now(), baseUrl, models: Object.values(models).flat() };
  return registry;
}

const quality = (model) => model.metrics?.['flores200-plus']?.comet22 || 0;

// The best released desktop model of one direction.
function modelFor({ models }, from, to) {
  const [source, target] = [READS[from] || from, WRITES[to] || to];
  const best = models
    .filter((m) => m.sourceLanguage === source && m.targetLanguage === target && ['Release', 'Release Desktop'].includes(m.releaseStatus))
    .sort((a, b) => quality(b) - quality(a))[0];
  if (!best) throw new Error(`no language pack for ${from}-${to}`);
  return { dir: `${from}-${to}`, files: best.files };
}
const packModels = (reg, code) => [modelFor(reg, code, 'en'), modelFor(reg, 'en', code)];
const sizeOf = (models) => Math.round(PACKED * models.reduce((sum, m) => sum + m.files.model.uncompressedSize, 0));

// → [{ code, installed, size, progress }]. Sizes are null while Mozilla cannot be reached.
async function list() {
  const reg = await loadRegistry().catch((e) => console.warn('[translate] pack list unavailable', e.message));
  return LANGUAGES.map((code) => {
    const pack = installed(code);
    let size = pack?.size || null;
    try {
      if (!size && reg) size = sizeOf(packModels(reg, code));
    } catch (e) {
      console.warn('[translate]', e.message);
    }
    const job = downloads.get(code);
    return { code, installed: !!pack, size, progress: job ? job.progress : null };
  });
}

// Bytes to download for a pack, or null when Mozilla does not answer soon.
async function sizeFor(code) {
  const late = new Promise((resolve) => { setTimeout(resolve, 3000, null).unref?.(); });
  return Promise.race([loadRegistry().then((reg) => sizeOf(packModels(reg, code))), late]).catch(() => null);
}

async function readAll(res, onChunk) {
  const chunks = [];
  for await (const chunk of res.body) {
    chunks.push(chunk);
    onChunk(chunk.length);
  }
  return Buffer.concat(chunks);
}

async function install(code, job, onProgress) {
  const { signal } = job.abort;
  const cancelled = new Promise((_, reject) => { signal.addEventListener('abort', () => reject(signal.reason), { once: true }); });
  cancelled.catch(() => {});
  const reg = await Promise.race([loadRegistry(), cancelled]);
  const files = packModels(reg, code).flatMap(({ dir, files }) => Object.entries(files).filter(([kind]) => FILES[kind]).map(([kind, file]) => ({ dir, name: FILES[kind], ...file })));
  const responses = await Promise.all(files.map((file) => fetchOk(`${reg.baseUrl}/${file.path}`, signal)));
  const total = responses.reduce((sum, res) => sum + Number(res.headers.get('content-length')), 0);
  let done = 0;
  const tmp = path.join(root(), `.${code}-${ctx.newId()}`);
  try {
    // The archive has a checksum of its own; the registry adds one for the model.
    const save = async ({ dir, name, uncompressedHash }, res) => {
      const packed = await readAll(res, (bytes) => {
        done += bytes;
        job.progress = Math.min(1, done / total);
        onProgress(code, job.progress);
      });
      const data = await promisify(zlib.gunzip)(packed);
      if ((name === 'model' || uncompressedHash) && createHash('sha256').update(data).digest('hex') !== uncompressedHash) throw new Error(`damaged download: ${dir}/${name}`);
      await fs.promises.mkdir(path.join(tmp, dir), { recursive: true });
      await fs.promises.writeFile(path.join(tmp, dir, name), data);
    };
    const saved = await Promise.allSettled(files.map((file, i) => save(file, responses[i]).catch((e) => {
      job.failure ||= e;
      job.abort.abort(); // no use in the other files
      throw e;
    })));
    if (saved.some((s) => s.status === 'rejected')) throw job.failure;
    await fs.promises.writeFile(path.join(tmp, 'pack.json'), JSON.stringify({ size: total }));
    signal.throwIfAborted();
    await fs.promises.rm(dirOf(code), { recursive: true, force: true });
    await fs.promises.rename(tmp, dirOf(code));
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true });
  }
}

// → true when the pack is ready, false when the download was cancelled.
function download(code, onProgress = () => {}) {
  if (!LANGUAGES.includes(code)) return Promise.reject(new Error(`unknown language ${code}`));
  if (installed(code)) return Promise.resolve(true);
  const running = downloads.get(code);
  if (running) return running.promise;
  const job = { abort: new AbortController(), progress: 0, cancelled: false, failure: null };
  downloads.set(code, job);
  job.promise = install(code, job, onProgress)
    .then(() => true, (e) => {
      if (job.cancelled) return false;
      throw e;
    })
    .finally(() => {
      downloads.delete(code);
      onProgress(code, null);
    });
  return job.promise;
}

function cancel(code) {
  const job = downloads.get(code);
  if (!job) return;
  job.cancelled = true;
  job.abort.abort();
}

async function remove(code) {
  if (!LANGUAGES.includes(code)) return;
  // Without pack.json a half-removed pack does not count as installed.
  await fs.promises.rm(path.join(dirOf(code), 'pack.json'), { force: true });
  await fs.promises.rm(dirOf(code), { recursive: true, force: true });
}

// Parts of downloads that the previous run did not finish.
async function removeLeftovers() {
  const names = await fs.promises.readdir(root()).catch(() => []);
  await Promise.all(names.filter((n) => n.startsWith('.')).map((n) => fs.promises.rm(path.join(root(), n), { recursive: true, force: true }).catch(() => {})));
}

module.exports = { LANGUAGES, codeOf, installed, dirOf, list, sizeFor, download, cancel, remove, removeLeftovers };

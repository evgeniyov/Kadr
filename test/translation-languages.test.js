'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const { createHash } = require('crypto');
const { gzipSync } = require('zlib');
const path = require('path');
const vm = require('vm');
const { createRequire } = require('module');
const flow = require('../src/shared/text-flow.mjs');

const { LANGUAGES } = packsModule({});

// src/main/translation/packs.js with a made-up registry and a real folder.
function packsModule({ userData = '/none', fetch }) {
  const file = path.join(__dirname, '../src/main/translation/packs.js');
  const local = createRequire(file), module = { exports: {} };
  let id = 0;
  const mocks = { electron: { net: { fetch } }, '../context': { paths: { userData }, newId: () => String(++id) } };
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), { require: (r) => mocks[r] || local(r), module, console: { warn() {} }, Buffer, AbortController, AbortSignal, setTimeout }, { filename: file });
  return module.exports;
}

function harness({ to = 'ru', detected = null, isWin = false, system = ['ru-RU'], ui = 'ru', installed = LANGUAGES } = {}) {
  const urls = [], routes = [];
  const ctx = {
    isWin, t: (k) => k, i18n: { getLang: () => ui }, settings: { get: () => to },
    modules: { native: { detectLanguage: async () => detected } },
  };
  const file = path.join(__dirname, '../src/main/translate.js');
  const local = createRequire(file), module = { exports: {} };
  const mocks = {
    './context': ctx,
    './translation/packs': { ...packsModule({}), installed: (code) => installed.includes(code), sizeFor: async () => 5e7 },
    './translation/engine': { translate: async (texts, from, target) => { routes.push(`${from}>${target}`); return texts.map((s) => `<${s}>`); } },
    electron: { app: { getPreferredSystemLanguages: () => system }, shell: { openExternal: (u) => urls.push(new URL(u)) }, dialog: { showMessageBox: async () => ({ response: 0 }) } },
  };
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), { require: (id) => mocks[id] || local(id), module, console });
  return { tr: module.exports, urls, routes };
}

test('text goes to the chosen language, text already in it to English, English to the own language', async () => {
  const target = async (opts) => (await harness(opts).tr.translateText('text')).to;
  assert.equal(await target({ to: 'ru', detected: 'en' }), 'ru');
  assert.equal(await target({ to: 'ru', detected: 'ru' }), 'en');
  assert.equal(await target({ to: 'de', detected: 'ru' }), 'de');
  assert.equal(await target({ to: 'zh-TW', detected: 'zh-Hant' }), 'en');
  assert.equal(await target({ to: 'pt-PT', detected: 'pt-BR' }), 'en');
  assert.equal(await target({ to: 'en', detected: 'ja' }), 'en');
  assert.equal(await target({ to: 'en', detected: 'en' }), 'ru');
  assert.equal(await target({ to: 'en-GB', detected: 'en', system: ['en-GB', 'uk-UA'], ui: 'en' }), 'uk');
  assert.equal(await target({ to: 'en', detected: 'en', system: ['zh-Hant-TW'], ui: 'en' }), 'zh-TW');
  assert.equal(await target({ to: 'en', detected: 'en', system: ['kk-KZ', 'en-US'], ui: 'en' }), 'ru');
});

test('a language without a pack goes to the online translator with codes Google knows', async () => {
  const url = async (to, detected) => {
    const h = harness({ to, detected });
    const res = await h.tr.translateText('text');
    assert.equal(res.error, 'unsupported');
    await h.tr.openWeb('text', res.to);
    return h.urls[0].searchParams.get('tl');
  };
  assert.equal(await url('ru', 'kk'), 'ru');
  assert.equal(await url('zh', 'kk'), 'zh-CN');
  assert.equal(await url('zh-TW', 'kk'), 'zh-TW');
  assert.equal(await url('nb', 'kk'), 'no');
});

test('without the system detector the language is told by the script', async () => {
  const from = async (text, isWin) => (await harness({ isWin, to: 'de' }).tr.translateText(text)).from;
  assert.equal(await from('Привет, мир', true), 'ru');
  assert.equal(await from('Привіт, світе', true), 'uk');
  assert.equal(await from('Hello world', true), 'en');
  assert.equal(await from('ファイルを保存', false), 'ja');
});

test('a translation names exactly the packs it lacks, and English never needs one', async () => {
  const lacks = async (opts) => (await harness(opts).tr.translateText('text')).missing?.map((p) => `${p.code} ${p.size}`).join();
  assert.equal(await lacks({ to: 'de', detected: 'uk', installed: ['de'] }), 'uk 50000000');
  assert.equal(await lacks({ to: 'de', detected: 'uk', installed: [] }), 'uk 50000000,de 50000000');
  assert.equal(await lacks({ to: 'de', detected: 'en', installed: [] }), 'de 50000000');
  const h = harness({ to: 'de', detected: 'zh-Hans', installed: ['de', 'zh'] });
  assert.equal((await h.tr.translateText('One.\nTwo.')).text, '<One.>\n<Two.>');
  assert.deepEqual(h.routes, ['zh>de']);
});

function registry(change = () => {}) {
  const files = new Map(), models = {};
  const add = (sourceLanguage, targetLanguage, name, releaseStatus, comet22) => {
    const entry = (kind) => {
      const plain = Buffer.from([sourceLanguage, targetLanguage, name, kind].join()), file = `${files.size}.gz`;
      files.set(file, gzipSync(plain));
      return { path: file, uncompressedSize: plain.length, uncompressedHash: createHash('sha256').update(plain).digest('hex') };
    };
    const strip = ({ path }) => ({ path });
    (models[`${sourceLanguage}-${targetLanguage}`] ||= []).push({ sourceLanguage, targetLanguage, releaseStatus, metrics: { 'flores200-plus': { comet22 } },
      files: { model: entry('model'), lexicalShortlist: strip(entry('lex')), vocab: strip(entry('vocab')) } });
  };
  for (const [a, b] of [['hbs', 'en'], ['en', 'hr']]) {
    add(a, b, 'weak', 'Release', 0.8); add(a, b, 'good', 'Release Desktop', 0.9); add(a, b, 'phone', 'Release Android', 0.95); add(a, b, 'trial', null, 0.99);
  }
  change(models, files);
  return async (url, { signal } = {}) => {
    signal?.throwIfAborted();
    if (url.endsWith('/models.json')) return Response.json({ baseUrl: 'https://models.test', models });
    const body = files.get(url.split('/').at(-1));
    return new Response(body, { headers: { 'content-length': String(body.length) } });
  };
}
function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadr-packs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('a pack is the best released desktop model in both directions', async (t) => {
  const userData = tempDir(t);
  const packs = packsModule({ userData, fetch: registry() });
  const progress = [];
  assert(await packs.sizeFor('hr') > 0);
  assert.equal(await packs.download('hr', (code, p) => progress.push(p)), true);
  const read = (file) => fs.readFileSync(path.join(userData, 'translation/hr', file), 'utf8');
  assert.equal(read('hr-en/model'), 'hbs,en,good,model');
  assert.equal(read('en-hr/vocab'), 'en,hr,good,vocab');
  assert.deepEqual(progress.slice(-2), [1, null]);
  assert.equal((await packs.list()).find((p) => p.code === 'hr').installed, true);
  await packs.remove('hr');
  assert.equal(packs.installed('hr'), null);
});

test('a damaged or cancelled download leaves nothing behind', async (t) => {
  const userData = tempDir(t);
  const swapped = registry((models, files) => files.set(models['en-hr'][1].files.model.path, gzipSync('other')));
  const cut = registry((models, files) => files.set(models['en-hr'][1].files.vocab.path, gzipSync('vocab').subarray(0, 12)));
  await assert.rejects(packsModule({ userData, fetch: swapped }).download('hr'), /damaged/);
  await assert.rejects(packsModule({ userData, fetch: cut }).download('hr'), /unexpected end/);
  const packs = packsModule({ userData, fetch: registry() });
  assert.equal(await packs.download('hr', () => packs.cancel('hr')), false);
  assert.equal(packs.installed('hr'), null);
  assert.deepEqual(fs.readdirSync(path.join(userData, 'translation')), []);
  assert.equal(await packs.download('hr'), true, 'a new attempt works');
});

test('wrapped lines are joined in any language while labels stay separate', () => {
  const { segments } = harness().tr;
  const join = (...lines) => Array.from(segments(lines.join('\n')));
  assert.deepEqual(join('Не удалось сохранить', 'файл на диск.', 'Повторить'), ['Не удалось сохранить файл на диск.', 'Повторить']);
  assert.deepEqual(join('Не вдалося зберегти', 'її файл'), ['Не вдалося зберегти її файл']);
  assert.deepEqual(join('Die Datei ist zu groß und', 'übermäßig lang gewor-', 'den.'), ['Die Datei ist zu groß und übermäßig lang geworden.']);
  assert.deepEqual(join('今天天气很好我们一起去公园散步然后', '回家吃饭。', '文件'), ['今天天气很好我们一起去公园散步然后回家吃饭。', '文件']);
  assert.deepEqual(join('文件', '编辑', '视图'), ['文件', '编辑', '视图']);
  assert.deepEqual(join('파일을 디스크에 저장할 수 없습니다 그래서', '다시 시도해 주세요'), ['파일을 디스크에 저장할 수 없습니다 그래서 다시 시도해 주세요']);
  assert.deepEqual(join('File', 'Edit', '', 'view'), ['File', 'Edit', '', 'view']);
});

test('text without spaces can be wrapped and keeps punctuation with its word', () => {
  const glue = (text) => flow.breakable(text).reduce((s, p) => s + (p.glue || !s ? '' : ' ') + p.text, '');
  for (const text of ['保存文件（无法完成），请再试一次。', 'Kadr は画面を保存します', 'ไม่สามารถบันทึกไฟล์ได้', 'plain words stay']) assert.equal(glue(text), text);
  const pieces = flow.breakable('保存文件（无法完成），请再试一次。').map((p) => p.text);
  assert(pieces.length > 3);
  assert(pieces.every((p) => !/^[，。）]/.test(p) && !/（$/.test(p)), pieces.join('|'));
  assert.deepEqual(flow.breakable('plain words').map((p) => p.text), ['plain', 'words']);
});

test('macOS recognition detects the language and keeps the Russian and English priority', () => {
  const calls = [];
  const src = fs.readFileSync(path.join(__dirname, '../src/main/native/mac.js'), 'utf8');
  const start = src.indexOf('async function ocr('), end = src.indexOf('async function barcodes(');
  const u = require('../src/main/native/util');
  const ocr = vm.runInNewContext(`${src.slice(start, end)};ocr`, { TIMEOUTS: {}, u: { ...u, materialize: async () => ({ file: '/synthetic.png' }) } });
  return ocr({ call: async (cmd, args) => { calls.push(args); return { lines: [] }; } }, Buffer.alloc(0), { languages: ['ru-RU', 'en-US'], fast: true })
    .then(() => assert.deepEqual(JSON.parse(JSON.stringify(calls)), [{ path: '/synthetic.png', languages: ['ru-RU', 'en-US'], autoDetect: true, fast: true }]));
});

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { createRequire } = require('module');
const flow = require('../src/shared/text-flow.mjs');

const missingModels = () => Object.assign(new Error('not downloaded'), { code: 'NOT_INSTALLED' });

function harness({ to = 'ru', detected = null, native = true, isWin = false, system = ['ru-RU'], ui = 'ru', languages = ['en', 'ru', 'de', 'uk', 'pt-PT', 'zh', 'zh-TW'], translate = async (texts) => texts, status = () => 'installed' } = {}) {
  const urls = [], prepared = [], prefs = { translateTo: to };
  const ctx = {
    isWin, t: (k) => k, i18n: { getLang: () => ui }, settings: { get: (k) => prefs[k] },
    modules: { native: {
      canTranslate: () => native,
      translation: {
        languages: async () => languages, detect: async () => ({ language: detected }), translate,
        status: async (from, target) => status(from, target),
        prepare: async (from, target) => { prepared.push(`${from}>${target}`); return true; },
      },
    } },
  };
  const file = path.join(__dirname, '../src/main/translate.js');
  const local = createRequire(file), module = { exports: {} };
  const mocks = {
    './context': ctx,
    electron: { app: { getPreferredSystemLanguages: () => system }, shell: { openExternal: (u) => urls.push(new URL(u)) }, dialog: { showMessageBox: async () => ({ response: 0 }) } },
  };
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), { require: (id) => mocks[id] || local(id), module, console });
  return { tr: module.exports, prefs, urls, prepared };
}

test('text goes to the chosen language, text already in it to English, English to the own language', async () => {
  const target = async (opts) => (await harness(opts).tr.translateText('text')).to;
  assert.equal(await target({ to: 'ru', detected: 'en' }), 'ru');
  assert.equal(await target({ to: 'ru', detected: 'ru' }), 'en');
  assert.equal(await target({ to: 'de', detected: 'ru' }), 'de');
  assert.equal(await target({ to: 'zh-TW', detected: 'zh-Hant' }), 'en');
  assert.equal(await target({ to: 'pt-PT', detected: 'pt' }), 'en');
  assert.equal(await target({ to: 'en', detected: 'ja' }), 'en');
  assert.equal(await target({ to: 'en', detected: 'en' }), 'ru');
  assert.equal(await target({ to: 'en-GB', detected: 'en', system: ['en-GB', 'uk-UA'], ui: 'en' }), 'uk');
  assert.equal(await target({ to: 'en', detected: 'en', system: ['zh-Hant-TW'], ui: 'en' }), 'zh-TW');
  assert.equal(await target({ to: 'en', detected: 'en', system: ['kk-KZ', 'en-US'], ui: 'en' }), 'ru');
});

test('the online translator follows the same rule and gets codes Google knows', async () => {
  const url = async (opts, text) => {
    const h = harness({ native: false, ...opts });
    const res = await h.tr.translateText(text);
    assert.equal(res.error, 'unsupported');
    await h.tr.openWeb(text, res.to);
    return h.urls[0].searchParams.get('tl');
  };
  assert.equal(await url({ isWin: true, to: 'ru' }, 'Привет, мир'), 'en');
  assert.equal(await url({ isWin: true, to: 'ru' }, 'Hello world'), 'ru');
  assert.equal(await url({ isWin: true, to: 'en' }, 'Hello world'), 'ru');
  assert.equal(await url({ isWin: true, to: 'de' }, 'Привет, мир'), 'de');
  assert.equal(await url({ to: 'zh' }, 'Hello'), 'zh-CN');
  assert.equal(await url({ to: 'zh-TW' }, 'Hello'), 'zh-TW');
  assert.equal(await url({ to: 'nb' }, 'Hello'), 'no');
  assert.equal(await url({ to: 'en-GB' }, 'Hallo Welt, wie geht es'), 'en', 'Latin text of an unknown language is not taken for English');
  assert.equal(await url({ to: 'ja' }, 'ファイルを保存'), 'en');
});

test('Settings offers to download the pair a translation has just missed', async () => {
  const have = new Set(['en', 'de']);
  const h = harness({
    to: 'de', detected: 'uk',
    translate: async () => { throw missingModels(); },
    status: (from, to) => (have.has(from) && have.has(to) ? 'installed' : 'supported'),
  });
  assert.equal(await h.tr.status(), 'installed');
  assert.deepEqual({ ...(await h.tr.translateText('Привіт')) }, { error: 'not-installed', from: 'uk', to: 'de' });
  assert.equal(await h.tr.status(), 'supported');
  await h.tr.prepare();
  assert.deepEqual(h.prepared, ['uk>de']);
  have.add('uk');
  assert.equal(await h.tr.status(), 'installed');
  h.prefs.translateTo = 'zh';
  assert.equal(await h.tr.status(), 'supported');
  await h.tr.prepare();
  assert.deepEqual(h.prepared, ['uk>de', 'en>zh']);
});

test('languages come from the Mac, or from a fixed list for the online translator', async () => {
  assert.deepEqual(Array.from(await harness().tr.languages()), ['en', 'ru', 'de', 'uk', 'pt-PT', 'zh', 'zh-TW']);
  const web = await harness({ native: false }).tr.languages();
  for (const code of ['ru', 'en', 'uk', 'de', 'zh', 'ja']) assert(web.includes(code), code);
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

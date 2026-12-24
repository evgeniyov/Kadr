'use strict';
// Translation of recognised text. macOS: Apple's on-device Translation framework via the
// native helper (offline, the text never leaves the Mac). Elsewhere, or for language pairs
// macOS can't translate, the text can be opened in an online translator instead.

const { shell, dialog, app } = require('electron');
const ctx = require('./context');
const { continues, join } = require('../shared/text-flow.mjs');

// Offered as targets where Apple Translation can't be asked (Windows, older macOS): the
// text is then opened in an online translator, which knows all of these.
const WEB_LANGUAGES = ['ar', 'de', 'en', 'es', 'fr', 'hi', 'id', 'it', 'ja', 'ko', 'nl', 'pl', 'pt', 'ru', 'th', 'tr', 'uk', 'vi', 'zh', 'zh-TW'];

// OCR returns visual lines, and prose wraps in the middle of sentences. Such lines are
// joined; every other break (UI labels, list items, headings) stays a separate segment.
function segments(text) {
  const out = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    const prev = out[out.length - 1];
    if (prev && continues(prev.last, line)) out[out.length - 1] = { text: join(prev.text, line), last: line };
    else out.push({ text: line, last: line });
  }
  return out.map((s) => s.text);
}

const base = (lang) => String(lang || '').split('-')[0];

// Languages the user can pick as a target.
let supported = null;
async function languages() {
  if (!supported && ctx.modules?.native?.canTranslate?.()) {
    const list = await ctx.modules.native.translation.languages().catch(() => []);
    if (list.length) supported = list;
  }
  return supported || WEB_LANGUAGES;
}

// The chosen language; text already in it goes to English instead, and English text to the
// user's own language (Russian unless the system prefers another one).
async function targetFor(lang) {
  const pref = ctx.settings.get('translateTo') || 'ru';
  if (base(lang) !== base(pref)) return pref;
  if (base(pref) !== 'en') return 'en';
  const list = await languages();
  for (const own of [...app.getPreferredSystemLanguages(), ctx.i18n.getLang()]) {
    if (base(own) === 'en') continue;
    const id = /^zh.*(Hant|TW|HK)/.test(own) ? 'zh-TW' : base(own);
    const known = list.find((l) => l === id) || list.find((l) => base(l) === id);
    if (known) return known;
  }
  return 'ru';
}

// Without the system language detector, tell languages apart by script. Latin text is only
// known to be English on Windows, where OCR reads nothing but Russian and English.
function guessLanguage(text) {
  const s = String(text || '');
  if (/[\u3040-\u30ff]/.test(s)) return 'ja';
  if (/\p{Script=Hangul}/u.test(s)) return 'ko';
  if (/\p{Script=Han}/u.test(s)) return 'zh';
  const cyrillic = (s.match(/\p{Script=Cyrillic}/gu) || []).length;
  const latin = (s.match(/\p{Script=Latin}/gu) || []).length;
  if (cyrillic > latin) return /[іїєґ]/i.test(s) ? 'uk' : 'ru';
  return latin && ctx.isWin ? 'en' : null;
}

async function detect(text) {
  const detected = await ctx.modules.native.translation.detect(text).catch(() => null);
  return detected?.language || guessLanguage(text) || 'en';
}

// Google's own codes: regional variants exist only for Chinese, Portuguese and French.
function webCode(lang) {
  if (base(lang) === 'zh') return /TW|HK|Hant/.test(lang) ? 'zh-TW' : 'zh-CN';
  if (lang === 'pt-PT' || lang === 'fr-CA') return lang;
  return base(lang) === 'nb' ? 'no' : base(lang);
}

function webUrl(text, to) {
  return `https://translate.google.com/?sl=auto&tl=${encodeURIComponent(webCode(to))}&text=${encodeURIComponent(String(text).slice(0, 5000))}&op=translate`;
}

// The last pair whose models turned out to be missing: Settings offers to download exactly it.
let missing = null;
function translationError(e, from, to) {
  if (e.code === 'NOT_INSTALLED') {
    missing = { from, to };
    return { error: 'not-installed', from, to };
  }
  if (e.code === 'UNSUPPORTED_PAIR' || e.code === 'UNSUPPORTED') return { error: 'unsupported', from, to };
  throw e;
}

/**
 * → { text, from, to }                               translated
 *   { error: 'not-installed', from, to }             languages must be downloaded first
 *   { error: 'unsupported', from?, to }              no on-device translation (use openWeb)
 */
async function translateText(text) {
  const src = String(text || '').trim();
  if (!src) return { text: '', from: null, to: null };
  const native = ctx.modules.native;
  if (!native?.canTranslate?.()) return { error: 'unsupported', to: await targetFor(guessLanguage(src)) };
  const from = await detect(src);
  const to = await targetFor(from);
  try {
    const out = await native.translation.translate(segments(src), from, to);
    return { text: out.join('\n'), from, to };
  } catch (e) {
    return translationError(e, from, to);
  }
}

/**
 * Translate separate fragments (e.g. the text blocks of an image), keeping their order.
 * → { texts, from, to } or { error, from?, to } like translateText.
 */
async function translateList(texts) {
  const list = (texts || []).map((s) => String(s || ''));
  const native = ctx.modules.native;
  if (!native?.canTranslate?.()) return { error: 'unsupported', to: await targetFor(guessLanguage(list.join('\n'))) };
  const from = await detect(list.join('\n'));
  const to = await targetFor(from);
  try {
    return { texts: await native.translation.translate(list, from, to), from, to };
  } catch (e) {
    return translationError(e, from, to);
  }
}

// What Settings checks and downloads: the pair that was just missing if it still applies,
// otherwise English (or the user's language) → the chosen language.
async function setupPair() {
  if (missing && (await targetFor(missing.from)) === missing.to) return missing;
  const pref = ctx.settings.get('translateTo') || 'ru';
  return { from: base(pref) === 'en' ? await targetFor(pref) : 'en', to: pref };
}

// macOS shows its own "download languages" prompt → true when ready.
async function prepare(from, to) {
  const native = ctx.modules.native;
  if (!native?.canTranslate?.()) return false;
  const pair = from && to ? { from, to } : await setupPair();
  return native.translation.prepare(pair.from, pair.to, 'Kadr', ctx.t('translate.downloading'));
}

async function openWeb(text, to) {
  const { response } = await dialog.showMessageBox({
    type: 'question', message: ctx.t('translate.webConfirm'), detail: ctx.t('translate.webDetail'),
    buttons: [ctx.t('translate.webSend'), ctx.t('common.cancel')], defaultId: 1, cancelId: 1,
  });
  if (response !== 0) return false;
  await shell.openExternal(webUrl(text, to || (await targetFor(guessLanguage(text)))));
  return true;
}

async function status() {
  const native = ctx.modules.native;
  if (!native?.canTranslate?.()) return 'unsupported';
  try {
    let pair = await setupPair();
    let state = await native.translation.status(pair.from, pair.to);
    if (state === 'installed' && pair === missing) {
      missing = null;
      pair = await setupPair();
      state = await native.translation.status(pair.from, pair.to);
    }
    return state;
  } catch {
    return 'unsupported';
  }
}

function register() {
  ctx.handle('native:translate', (e, { text } = {}) => translateText(text));
  ctx.handle('native:translate-list', (e, { texts } = {}) => translateList(texts));
  ctx.handle('native:prepare-translation', (e, { from, to } = {}) => prepare(from, to));
  ctx.handle('native:web-translate', (e, { text, to } = {}) => openWeb(text, to));
  ctx.handle('native:translation-languages', () => languages());
  ctx.handle('native:translation-status', () => status());
}

module.exports = { register, translateText, translateList, prepare, openWeb, status, segments, languages };

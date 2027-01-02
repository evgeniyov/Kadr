'use strict';
// Translation of recognised text on this computer, with language packs that the user downloads
// (src/main/translation). For other languages the text can be opened in an online translator.

const { shell, dialog, app } = require('electron');
const ctx = require('./context');
const packs = require('./translation/packs');
const engine = require('./translation/engine');
const { continues, join } = require('../shared/text-flow.mjs');
const { languageNameIn } = require('../shared/language-name.mjs');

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

// The chosen language; text already in it goes to English instead, and English text to the
// user's own language (Russian unless the system prefers another one).
function targetFor(lang) {
  const pref = packs.codeOf(ctx.settings.get('translateTo')) || 'ru';
  if (base(lang) !== base(pref)) return pref;
  if (pref !== 'en') return 'en';
  const own = [...app.getPreferredSystemLanguages(), ctx.i18n.getLang()].map(packs.codeOf);
  return own.find((code) => code && code !== 'en') || 'ru';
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
  const detected = await ctx.modules.native.detectLanguage(text).catch(() => null);
  return detected || guessLanguage(text) || 'en';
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

// Packs that a translation needs and the computer does not have → [{ code, size }].
async function missingPacks(codes) {
  const missing = codes.filter((code) => code !== 'en' && !packs.installed(code));
  return Promise.all(missing.map(async (code) => ({ code, size: await packs.sizeFor(code) })));
}

/**
 * Translate separate fragments (e.g. the text blocks of an image), keeping their order.
 * → { texts, from, to }                             translated
 *   { error: 'not-installed', from, to, missing }   packs must be downloaded first
 *   { error: 'unsupported', from, to }              no pack for this language (use openWeb)
 */
async function translateList(texts) {
  const list = (texts || []).map((s) => String(s || ''));
  const detected = await detect(list.join('\n'));
  const from = packs.codeOf(detected);
  const to = targetFor(from || detected);
  if (!from) return { error: 'unsupported', from: detected, to };
  const missing = await missingPacks([from, to]);
  if (missing.length) return { error: 'not-installed', from, to, missing };
  return { texts: await engine.translate(list, from, to), from, to };
}

// The same for running text → { text, from, to } or an error as above.
async function translateText(text) {
  const src = String(text || '').trim();
  if (!src) return { text: '', from: null, to: null };
  const { texts, ...res } = await translateList(segments(src));
  return texts ? { text: texts.join('\n'), ...res } : res;
}

// "Japanese (47 MB)"
function describePack({ code, size }) {
  const name = languageNameIn(ctx.i18n.getLang(), code);
  return size ? `${name} (${ctx.t('translate.size', { n: Math.round(size / 1e6) })})` : name;
}

// For translations without a window: ask, then download → true when the packs are ready.
async function offerPacks(missing) {
  const { response } = await dialog.showMessageBox({
    type: 'question', message: ctx.t('translate.needPacks', { packs: missing.map(describePack).join(', ') }), detail: ctx.t('translate.packsDetail'),
    buttons: [ctx.t('translate.download'), ctx.t('common.cancel')], defaultId: 0, cancelId: 1,
  });
  if (response !== 0) return false;
  ctx.notify(ctx.t('translate.downloading'));
  return (await Promise.all(missing.map(({ code }) => download(code)))).every(Boolean);
}

let lastStep = '';
function sendProgress(code, progress) {
  // A download arrives in thousands of pieces; the windows only show whole percents.
  const step = `${code} ${progress == null ? 'end' : Math.floor(progress * 100)}`;
  if (step === lastStep) return;
  lastStep = step;
  for (const kind of ['settings', 'editor']) {
    for (const win of ctx.windowsOfKind(kind)) win.webContents.send('translation:progress', { code, progress });
  }
}

const download = (code) => packs.download(code, sendProgress);

async function remove(code) {
  await engine.stop();
  await packs.remove(code);
}

async function openWeb(text, to) {
  const { response } = await dialog.showMessageBox({
    type: 'question', message: ctx.t('translate.webConfirm'), detail: ctx.t('translate.webDetail'),
    buttons: [ctx.t('translate.webSend'), ctx.t('common.cancel')], defaultId: 1, cancelId: 1,
  });
  if (response !== 0) return false;
  await shell.openExternal(webUrl(text, to || targetFor(guessLanguage(text))));
  return true;
}

function register() {
  ctx.handle('native:translate', (e, { text } = {}) => translateText(text));
  ctx.handle('native:translate-list', (e, { texts } = {}) => translateList(texts));
  ctx.handle('native:web-translate', (e, { text, to } = {}) => openWeb(text, to));
  ctx.handle('translation:packs', () => packs.list());
  ctx.handle('translation:download', (e, code) => download(code));
  ctx.handle('translation:cancel', (e, code) => packs.cancel(code));
  ctx.handle('translation:remove', (e, code) => remove(code));
  packs.removeLeftovers();
  // Earlier versions offered regional variants ('pt-PT') and a few more languages.
  const chosen = ctx.settings.get('translateTo');
  const code = packs.codeOf(chosen) || 'ru';
  if (code !== chosen) ctx.settings.set({ translateTo: code });
}

module.exports = { register, translateText, translateList, offerPacks, openWeb, segments };

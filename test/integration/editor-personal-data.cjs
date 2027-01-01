'use strict';
// Run with Electron from the repository, one --kind=… at a time or all. Pass --tesseract to exercise the offline fallback.
// The only windows are hidden synthetic fixtures and isolated editor windows.
const { app, BrowserWindow, nativeImage } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { mkdtempSync, rmSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const root = path.resolve(__dirname, '../..');
const tmp = mkdtempSync(path.join(os.tmpdir(), 'kadr-privacy-'));
process.on('exit', () => rmSync(tmp, { recursive: true, force: true }));
app.setPath('userData', path.join(tmp, 'profile'));
process.argv.push('--dev');
const protocol = require('../../src/main/protocol');
protocol.registerSchemeAsPrivileged();
app.on('window-all-closed', () => {});
const engine = process.argv.includes('--tesseract') || process.platform !== 'darwin' ? 'tesseract' : 'vision';
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let ctx, findPersonalData;

const fixture = [
  ['Email', 'Почта', 'sample.user@example.invalid'],
  ['Phone', 'Телефон', '+7 (495) 555-01-23'],
  ['Phone', 'Телефон', '+44 20 7946 0958'],
  ['Card', 'Карта', '4111 1111 1111 1111'],
  ['Card', 'Карта', '5555 5555'],
  ['', '', '5555 4444'],
  ['IBAN', 'Счёт IBAN', 'GB82 WEST 1234 5698 7654 32'],
  ['Key', 'Ключ', 'sk-synthetic9Example4Token'],
  ['GitHub', 'GitHub', 'ghp_SyntheticExample0123456789'],
  ['AWS', 'AWS', 'AKIAEXAMPLE012345678'],
  ['Slack', 'Slack', 'xoxb-12345-Synthetic'],
  ['JWT', 'JWT', 'eyJhbGciOi.testPayload.testSignature'],
  ['Password', 'Пароль', 'a5F!y6!rXW9zM3'],
  ['', '', '-----BEGIN OPENSSH PRIVATE KEY-----'],
  ['', '', 'ABCDEabcde12345+/ABCDEabcde12345+/=='],
  ['', '', '-----END OPENSSH PRIVATE KEY-----'],
  ['Date 2026-12-29', 'Дата 2026-12-29'],
  ['Price 12 345,00', 'Цена 12 345,00'],
  ['Version 1.24.57', 'Версия 1.24.57'],
  ['Order # 74951234567', 'Заказ № 74951234567'],
  ['Extraordinary vocabulary', 'Достопримечательность'],
];
// Text of ordinary windows: the system font at 13 px, tight rows, full-length keys that wrap,
// text after the value, and harmless rows between the others. [en, ru, value, en after, ru after]
const everyday = [
  ['Hi! Write to', 'Привет! Пишите на', 'anna.petrova-92@mail.example.com', 'before Friday', 'до пятницы'],
  ['The meeting moved to 29.12.2026 at 14:35', 'Встреча переносится на 29.12.2026 в 14:35'],
  ['Call', 'Звоните', '8 916 123-45-67', 'after 6 pm', 'после 18:00'],
  ['Total 12 345 678 ₽, order 100-200-3000', 'Итого 12 345 678 ₽, заказ 100-200-3000'],
  ['Office', 'Офис', '+7(495)765-43-21', 'ext. 12', 'доб. 12'],
  ['Tracking 80081234567890', 'Трек 80081234567890'],
  ['Pay to', 'Перевод на карту', '5555 5555 5555 4444', 'by Monday', 'до понедельника'],
  ['Paid with', 'Оплата картой', '4111-1111-1111-1111', '', ''],
  ['Kadr 1.0.21 (build 20261229.4), macOS 27.3', 'Kadr 1.0.21 (сборка 20261229.4), macOS 27.3'],
  ['Transfer to', 'Счёт', 'DE89 3704 0044 0532 0130 00', 'Commerzbank', 'Commerzbank'],
  ['Wi-Fi password:', 'Пароль от Wi-Fi:', 'Qwerty123!', '', ''],
  ['The password must contain at least 12 characters', 'Пароль должен содержать не менее 12 символов'],
  ['AWS_SECRET_ACCESS_KEY=', 'AWS_SECRET_ACCESS_KEY=', 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', '', ''],
  ['commit 7b5055d6dde720275c42ff25d41fe2cf6f48d956', 'commit 7b5055d6dde720275c42ff25d41fe2cf6f48d956'],
  ['', '', 'sk-ant-api03-Zk4vQ8mR2xW7nB5tY9cL3pH6jD1fG0sAqEuIoXyTzVbNwMrKhJgPdSaCeUi', '', ''],
  ['', '', '7LmQ2wE9rT4yU8iO3pA6sD1fG5hJ0kZxCvBnM-4RtYuIoPq8sDfGhJkL2zXAA', '', ''],
  ['Copy the key, it is shown only once', 'Скопируйте ключ, он показывается один раз'],
  ['', '', 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiw', '', ''],
  ['', '', 'ibmFtZSI6IlNhbXBsZSBVc2VyIiwiaWF0IjoxNzY3MDAwMDAwfQ.dBjftJeZ4CVP', '', ''],
  ['', '', 'mB92K27uhbUJU1p1r_wW1gFWFOEjXk', '', ''],
  ['Expires in 3 600 seconds', 'Истекает через 3 600 секунд'],
  ['', '', '-----BEGIN PRIVATE KEY-----', '', ''],
  ['', '', 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7VJTUt9Us8cKj', '', ''],
  ['', '', 'MzEfYyjiWA4R4/M2bS1GB4t7NXp98C3SC6dVMvDuictGeurT8jNbvJZHtCSuYEvu', '', ''],
  ['', '', 'NMoSfm76oqFvAp8Gy0iz5sxjZmSnXyCdPEovGhLa0VzMaQ8s+CLOyS56YyCFGeJZ', '', ''],
  ['', '', '-----END PRIVATE KEY-----', '', ''],
  ['Meeting notes, page 4 of 12', 'Заметки со встречи, страница 4 из 12'],
];
// Other values and rows, kept apart while the search was tuned on the rows above.
// Split where a secret scanner would take a made-up key for a real one.
const holdout = [
 ['From:','От:','Dmitry_K@corp-mail.example.org','(work)','(рабочая)'],
 ['Room 214, floor 3, 15 seats','Кабинет 214, этаж 3, 15 мест'],
 ['or','или','sales2026@example.io','','' ],
 ['Mobile','Моб.','+7 903 217 48 86','anytime','в любое время'],
 ['Rate 98,4512 for 10 000 units','Курс 98,4512 за 10 000 единиц'],
 ['Reception','Приёмная','8 (812) 640-77-19','weekdays','по будням'],
 ['London','Лондон','+44 7700 900123','Kate','Катя'],
 ['Invoice INV-2026-004518 of 03.11.2026','Счёт-фактура № 2026-004518 от 03.11.2026'],
 ['My card','Моя карта','2200 7045 1289 6300','Mir','Мир'],
 ['Amex','Amex','3782 822463 10005','expires soon','скоро истекает'],
 ['Resolution 2560 x 1440, 120 Hz','Разрешение 2560 x 1440, 120 Гц'],
 ['IBAN','IBAN','FR14 2004 1010 0505 0001 3M02 606','Paris','Париж'],
 ['login: guest','логин: guest'],
 ['password:','пароль:','Tr0ub4dor&3','','' ],
 ['GITHUB_TOKEN=','GITHUB_TOKEN=','ghp_r8K2mQ5vX1zL7nB4tY9cW3pH6jD0fGsAqEuI','','' ],
 ['Restart the service after 5 minutes','Перезапустите сервис через 5 минут'],
 ['AWS id','Ключ AWS','AKIAQ7RZ4TNW2LKJ5XDM','eu-west-1','eu-west-1'],
 ['Slack bot','Бот Slack','xoxb-' + '482910573846-5829104738291-Hq7Lw2Zx9Rk4Vt6Nb1Mc8Pds','','' ],
 ['Python 3.12.4, Node 24.1.0, port 8080','Python 3.12.4, Node 24.1.0, порт 8080'],
 ['secret:','секрет:','c0ffee7d1a9b4e53f2d86a07bb91e4d5','ok','ок'],
 ['Tasks done: 17 of 42 (40 %)','Готово задач: 17 из 42 (40 %)'],
];
const tall = [...Array.from({ length: 420 }, (_, i) => i % 20 === 7 ? ['Write to', 'Пишите на', `user${i}@example.com`, 'today', 'сегодня'] : ['Row number ' + i + ' of the long page', 'Строка ' + i + ' длинной страницы'])];
const fixtures = {
  plain: { rows: fixture, font: '23px Menlo, monospace', step: 36 },
  everyday: { rows: everyday, font: '13px -apple-system, "Segoe UI", sans-serif', step: 21 },
  holdout: { rows: holdout, font: '15px Helvetica, Arial, sans-serif', step: 30 },
  // A whole display and a scrolling screenshot: Vision alone finds next to nothing in them.
  display: { rows: [...everyday, ...holdout], font: '13px -apple-system, "Segoe UI", sans-serif', step: 24, width: 2560, height: 1440 },
  scrolling: {
    rows: Array.from({ length: 200 }, (_, i) => (i % 20 === 7
      ? ['Write to', 'Пишите на', `user${i}@example.com`, 'today', 'сегодня']
      : [`Row number ${i} of the long page`, `Строка ${i} длинной страницы`])),
    font: '14px -apple-system, "Segoe UI", sans-serif', step: 24, height: 4900,
  },
};
const x = 25, first = 41;
const sizeOf = (kind = 'plain') => ({ width: 870, height: 800, ...fixtures[kind] });

async function createFixture({ lang, dark, scale, kind = 'plain' }) {
  const { rows: source, font, step, width, height } = sizeOf(kind);
  const maker = new BrowserWindow({ show: false });
  try {
    await maker.loadURL('data:text/html,<html><body></body></html>');
    const rows = source.map(([en, ru, value, after, afterRu]) => [lang === 'ru' ? ru : en, value, (lang === 'ru' ? afterRu : after) || '']);
    const fixtureData = await maker.webContents.executeJavaScript(`(() => {
      const c = document.createElement('canvas'), k = ${scale};
      c.width = ${width} * k; c.height = ${height} * k;
      const g = c.getContext('2d'); g.scale(k, k);
      g.fillStyle = ${JSON.stringify(dark ? '#202124' : '#f6f7f8')}; g.fillRect(0, 0, c.width, c.height);
      g.fillStyle = ${JSON.stringify(dark ? '#f5f6f7' : '#13151a')};
      g.font = ${JSON.stringify(font)};
      const ranges = ${JSON.stringify(rows)}.map(([label, value, after], i) => {
        const y = ${first} + i * ${step};
        const gap = ${kind === 'plain'} ? ':  ' : label.endsWith('=') ? '' : ' ';
        const prefix = label ? label + (value ? gap : '') : '';
        const start = ${x} + g.measureText(prefix).width;
        const end = start + g.measureText(value || '').width;
        g.fillText(prefix + (value || '') + (after ? ' ' + after : ''), ${x}, y);
        const afterStart = after ? end + g.measureText(' ').width : 0;
        return value ? { start, end, afterStart, labelEnd: ${x} + g.measureText(prefix.trimEnd()).width, y } : { y };
      });
      return { png: c.toDataURL('image/png').split(',')[1], ranges };
    })()`);
    return { png: Buffer.from(fixtureData.png, 'base64'), ranges: fixtureData.ranges };
  } finally { maker.destroy(); }
}

// Reports every row that is wrong, not only the first one.
function checkPixels(source, target, ranges, scale, kind) {
  const { width, step } = sizeOf(kind);
  const wrong = [];
  const w = width * scale;
  const before = nativeImage.createFromBuffer(source).toBitmap();
  const after = nativeImage.createFromBuffer(target).toBitmap();
  assert.equal(after.length, before.length);
  const bg = before.readUInt32LE(0);
  const inkChanged = (top, bottom, from, to) => {
    for (let y = top; y < bottom; y++) {
      for (let px = Math.floor(from); px < Math.ceil(to); px++) {
        const offset = (y * w + px) * 4;
        const pixel = before.readUInt32LE(offset);
        if (pixel !== bg && after.readUInt32LE(offset) !== pixel) return true;
      }
    }
    return false;
  };
  const opaque = new Set([0xff30343b]);
  const counts = { concealedInkPixels: 0, benignRows: 0 };
  for (const [i, region] of ranges.entries()) {
    const top = Math.floor((region.y - step * 0.62) * scale), bottom = Math.ceil((region.y + step * 0.2) * scale);
    if (!region.start) {
      if (inkChanged(top, bottom, x * scale, w)) wrong.push(`harmless row ${i} changed`);
      counts.benignRows++;
      continue;
    }
    const start = Math.floor(region.start * scale), end = Math.ceil(region.end * scale);
    let ink = 0, open = 0;
    for (let y = top; y < bottom; y++) {
      for (let px = start; px < end; px++) {
        const offset = (y * w + px) * 4;
        if (before.readUInt32LE(offset) === bg) continue;
        if (!opaque.has(after.readUInt32LE(offset))) open++;
        ink++;
      }
    }
    assert(ink > 0);
    if (open) wrong.push(`${open} of ${ink} sensitive pixels remain on row ${i}`);
    counts.concealedInkPixels += ink;
    // A cover may touch the colon or the edge of the letter beside the value, and hides a name glued to it by "=".
    if (region.labelEnd < region.start && inkChanged(top, bottom, x * scale, (region.labelEnd - 5) * scale)) wrong.push(`the label on row ${i} changed`);
    if (region.afterStart && inkChanged(top, bottom, (region.afterStart + 3) * scale, w)) wrong.push(`the text after the value on row ${i} changed`);
  }
  assert.deepEqual(wrong, []);
  return counts;
}

async function sample(options, index) {
  const expected = sizeOf(options.kind);
  const { png, ranges } = await createFixture(options);
  const before = await ctx.modules.ocr.recognize(png, { details: true });
  assert.equal(before.engine, engine);
  const saved = await ctx.modules.library.add(png, { scale: options.scale });
  const win = ctx.modules.editor.openEditor({ imagePath: saved.path, scale: options.scale, meta: { libraryId: saved.id } });
  const js = (code) => win.webContents.executeJavaScript(code);
  try {
    for (let i = 0; i < 250 && !await js('!!window.__editor'); i++) await pause(20);
    await js(`(() => { const { app } = window.__editor; const run = app.ocrCanvas; app.ocrCanvas = async function (...args) { const r = await run.apply(this, args); (window.ocrPasses ||= []).push(r); return r; }; })()`);
    const start = performance.now();
    const label = options.lang === 'ru' ? 'Скрыть личные данные' : 'Hide personal data';
    if (index % 2 === 0) {
      await js(`[...document.querySelectorAll('#props-right button')].find((b) => b.ariaLabel === ${JSON.stringify(label)}).click()`);
    } else {
      await js(`document.querySelector('#actions button:last-child').click();
        [...document.querySelectorAll('.menu-item')].find((b) => b.textContent === ${JSON.stringify(label)}).click()`);
    }
    for (let i = 0; i < 1000 && !await js('!!window.__editor.app.doc.objects.length'); i++) await pause(20);
    const coverMs = Math.round(performance.now() - start);
    const objectCount = await js(`(() => {
      const { app } = window.__editor;
      const objects = app.doc.objects;
      if (objects.some((o) => o.type !== 'conceal' || !o.opaque)) throw Error('expected opaque conceal objects');
      const count = objects.length;
      app.undo();
      if (app.doc.objects.length || app.history.canUndo) throw Error('one undo must remove all covers');
      app.redo();
      app.select(app.doc.objects[0].id);
      const oldX = app.doc.objects[0].x;
      app.nudgeSelected(5, 0);
      if (app.doc.objects[0].x !== oldX + 5) throw Error('cover must be movable');
      app.deleteSelected();
      if (app.doc.objects.length !== count - 1) throw Error('deleting a cover must leave the others');
      app.undo(); app.undo();
      // Leave one benign annotation above the covers to require editable layer persistence.
      const o = app.newObject('rect', (${expected.width} - 65) * app.doc.scale, 8 * app.doc.scale);
      Object.assign(o, { w: 40 * app.doc.scale, h: 12 * app.doc.scale });
      app.doc.add(o); app.commit();
      return count;
    })()`);
    const told = await js(`document.querySelector('.toast:last-child')?.textContent || ''`);
    const file = await js('window.__editor.output.save({ format: "png" })');
    const exported = await fs.readFile(file);
    const layersPath = path.join(ctx.paths.library, saved.id + '.layers');
    const layers = JSON.parse(await fs.readFile(path.join(layersPath, 'layers.json'), 'utf8'));
    assert.equal(layers.assets, 0);
    assert.deepEqual(layers.objects.map((o) => o.type), ['rect']);
    const storedBase = await fs.readFile(path.join(layersPath, 'base.png'));
    if (process.argv.includes('--dump')) for (const l of await js('window.ocrPasses.flatMap((r, i) => [{ text: `pass ${i + 1}`, box: { x: 0, y: 0, width: 0, height: 0 } }, ...r.lines])')) console.log(Math.round(l.box.x), Math.round(l.box.y), Math.round(l.box.width), Math.round(l.box.height), l.text, (l.words || []).slice(1).map((w, i) => Math.round(w.box.x - l.words[i].box.x - l.words[i].box.width)).join());
    const counts = checkPixels(png, exported, ranges, options.scale, options.kind);
    assert.deepEqual(checkPixels(png, storedBase, ranges, options.scale, options.kind), counts);
    for (const image of [exported, storedBase]) {
      const after = await ctx.modules.ocr.recognize(image, { details: true });
      assert.equal(after.engine, engine);
      assert.equal(findPersonalData(after.lines).length, 0, after.text);
      // Not even a part of a value may be readable.
      const text = after.text.replace(/[\s-]/g, '');
      for (const [, , value] of expected.rows) {
        const secret = (value || '').replace(/[\s-]/g, '');
        for (let i = 0; i + 8 <= secret.length; i++) assert(!text.includes(secret.slice(i, i + 8)), `part of ${value} can be read: ${after.text}`);
      }
    }
    if (index === 0) {
      const empty = await js(`(async () => {
        const { app, actions } = window.__editor;
        const revision = app.doc.version;
        await actions.hidePersonalData();
        return [app.doc.version === revision, document.querySelector('.toast:last-child').textContent];
      })()`);
      assert.deepEqual(empty, [true, 'No personal data found. Check the image by eye because the search can miss things.']);

      const stale = await js(`(async () => {
        const { app, actions } = window.__editor;
        app.ocrCanvas = () => Promise.resolve(${JSON.stringify(before)});
        const attempt = actions.hidePersonalData();
        app.doc.changed();
        const revision = app.doc.version;
        await attempt;
        return [app.doc.version === revision, document.querySelector('.toast:last-child').textContent];
      })()`);
      assert.deepEqual(stale, [true, 'The image changed. Run the search again.']);
    }
    console.log(JSON.stringify({ engine, ...options, coverMs, passes: await js('window.ocrPasses.length'), told, objects: objectCount, ...counts }));
  } finally { win.destroy(); }
}

// A large image is read in parts. Lines that run across them must come back whole and once.
async function checkLongLines() {
  const maker = new BrowserWindow({ show: false });
  try {
    await maker.loadURL('data:text/html,<html><body></body></html>');
    const words = 'the quick brown horse jumps over the lazy dog while seven wizards quietly mix strong black coffee near an old stone bridge'.split(' ');
    const rows = Array.from({ length: 30 }, (_, i) => Array.from({ length: 48 }, (_, j) => words[(i * 5 + j) % words.length]).join(' '));
    const url = await maker.webContents.executeJavaScript(`(() => {
      const c = document.createElement('canvas'); c.width = 3420; c.height = 2224;
      const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, 3420, 2224);
      g.fillStyle = '#222'; g.font = '26px -apple-system, sans-serif';
      ${JSON.stringify(rows)}.forEach((row, i) => g.fillText(row, 40, 60 + i * 70));
      return c.toDataURL();
    })()`);
    const { lines } = await ctx.modules.ocr.recognize(Buffer.from(url.split(',')[1], 'base64'));
    assert.deepEqual(lines.map((l) => l.text), rows);

    // A key that is wider than any part, and two columns on one baseline.
    const key = 'sk-proj-' + Array.from({ length: 216 }, (_, i) => 'aB3dE5fG7hJ9kL2mN4pQ6rS8tU'[(i * 7 + (i >> 3)) % 26]).join('');
    const columns = words.slice(0, 12).map((word, i) => [`Sidebar ${word}`, `Editor text about ${words[i + 9]}`]);
    const wide = await maker.webContents.executeJavaScript(`(() => {
      const c = document.createElement('canvas'); c.width = 5120; c.height = 2880;
      const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, 5120, 2880);
      g.fillStyle = '#222'; g.font = '14px Menlo, monospace';
      g.fillText('${key}', 400, 900);
      const width = g.measureText('${key}').width;
      g.font = '26px -apple-system, sans-serif';
      ${JSON.stringify(columns)}.forEach(([a, b], i) => { g.fillText(a, 100, 1400 + i * 50); g.fillText(b, 900, 1400 + i * 50); });
      return [c.toDataURL(), width];
    })()`);
    const read = (await ctx.modules.ocr.recognize(Buffer.from(wide[0].split(',')[1], 'base64'), { details: true })).lines;
    const found = findPersonalData(read).flatMap((f) => f.ranges).map((r) => read[r.line].box);
    assert(Math.min(...found.map((b) => b.x)) <= 404 && Math.max(...found.map((b) => b.x + b.width)) >= 396 + wide[1], `the whole key is found: ${JSON.stringify(found)}`);
    const [first] = read;
    assert(Math.abs(first.text.length - key.length) <= 4, `the key is read once: ${first.text.length} of ${key.length} characters`);
    assert.deepEqual(read.slice(1).map((l) => l.text), columns.flat(), 'columns stay apart');
    console.log(JSON.stringify({ longLines: lines.length, widest: Math.round(Math.max(...lines.map((l) => l.box.width))) }));
  } finally { maker.destroy(); }
}

async function checkCustomBackdrop() {
  const options = { lang: 'en', dark: false, scale: 1 };
  const { png, ranges } = await createFixture(options);
  const backdrop = path.join(ctx.paths.tmp, 'synthetic-backdrop.png');
  await fs.writeFile(backdrop, png);
  const { width, height } = sizeOf();
  const transparent = nativeImage.createFromBitmap(Buffer.alloc(width * height * 4), { width, height });
  const saved = await ctx.modules.library.add(transparent.toPNG());
  const win = ctx.modules.editor.openEditor({ imagePath: saved.path, meta: { libraryId: saved.id } });
  const js = (code) => win.webContents.executeJavaScript(code);
  try {
    for (let i = 0; i < 250 && !await js('!!window.__editor'); i++) await pause(20);
    const file = await js(`(async () => {
      const { app, actions, output } = window.__editor;
      app.setBackdrop({ enabled: true, type: 'image', ratio: 'auto', padding: 0, shadow: 0,
        innerRadius: 0, outerRadius: 0, autocrop: false }, { persist: false });
      if (!await app.loadBackdropImage(${JSON.stringify(ctx.dataUrl(backdrop))})) throw Error('custom backdrop did not load');
      await actions.hidePersonalData();
      const o = app.newObject('rect', ${width} - 65, 8);
      Object.assign(o, { w: 40, h: 12 });
      app.doc.add(o); app.commit();
      return output.save({ format: 'png' });
    })()`);
    const folder = path.join(ctx.paths.library, saved.id + '.layers');
    assert.deepEqual((await fs.readdir(folder)).sort(), ['base.png', 'layers.json']);
    const state = JSON.parse(await fs.readFile(path.join(folder, 'layers.json'), 'utf8'));
    assert.equal(state.backdrop, null);
    assert.deepEqual(state.objects.map((o) => o.type), ['rect']);
    const counts = checkPixels(png, await fs.readFile(file), ranges, 1);
    assert.deepEqual(checkPixels(png, await fs.readFile(path.join(folder, 'base.png')), ranges, 1), counts);
    console.log(JSON.stringify({ customBackdropBaked: true, ...counts }));
  } finally { win.destroy(); }
}

const deadline = setTimeout(() => finish(1, new Error('Editor OCR verification timed out')), 210000);
app.whenReady().then(async () => {
  app.dock?.hide();
  ctx = require('../../src/main/context');
  const native = require('../../src/main/native');
  if (engine === 'vision') await native.init();
  ({ findPersonalData } = await import('../../src/renderer/editor/personal-data.mjs'));
  const create = ctx.createWindow;
  ctx.createWindow = (kind, options) => {
    const win = create(kind, { ...options, webPreferences: { ...options.webPreferences, backgroundThrottling: false } });
    win.show = win.showInactive = win.focus = () => {};
    return win;
  };
  ctx.settings.set({ saveFolder: path.join(tmp, 'exports'), library: { enabled: true }, editor: { backdrop: { enabled: false } } });
  ctx.notify = () => {};
  protocol.handle({ appRoot: root, userData: ctx.paths.userData });
  ctx.modules = { basics: require('../../src/main/basics'), editor: require('../../src/main/editor'),
    library: require('../../src/main/library'), ocr: require('../../src/main/ocr') };
  for (const module of Object.values(ctx.modules)) module.register();
  if (engine === 'vision') ctx.modules.native = native;
  const looks = [
    { lang: 'en', dark: false, scale: 1 },
    { lang: 'ru', dark: true, scale: 1 },
    { lang: 'ru', dark: false, scale: 2 },
    { lang: 'en', dark: true, scale: 2 },
  ];
  const only = process.argv.find((a) => a.startsWith('--kind='))?.slice(7);
  const samples = Object.keys(fixtures).filter((kind) => !only || kind === only).flatMap((kind) => looks.map((look) => ({ kind, ...look })));
  const failures = [];
  for (const [i, options] of samples.entries()) {
    ctx.settings.set({ language: options.lang });
    ctx.applyLang();
    await sample(options, i).catch((e) => failures.push(`${JSON.stringify(options)}: ${e.message}`));
  }
  if (engine === 'vision' && (!only || only === 'plain')) {
    await checkLongLines();
    await checkCustomBackdrop();
  }
  assert.equal(failures.length, 0, failures.join('\n\n'));
  await ctx.modules.library.flushForQuit();
}).then(() => finish(0), (error) => finish(1, error));

async function finish(code, error) {
  clearTimeout(deadline);
  if (error) console.error(error);
  for (const win of BrowserWindow.getAllWindows()) if (!win.isDestroyed()) win.destroy();
  await ctx?.modules?.native?.shutdown();
  app.exit(code);
}

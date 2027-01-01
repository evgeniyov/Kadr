'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');

const detector = import('../src/renderer/editor/personal-data.mjs');
const row = (text, y = 0, x = 0) => ({ text, box: { x, y, width: 800, height: 20 } });
const linesOf = (...texts) => texts.map((text, i) => row(text, i * 28));
const values = (lines, findings) => findings.map(({ kind, ranges }) => [
  kind, ranges.map(({ line, start, end }) => lines[line].text.slice(start, end)).join('\n'),
]);

test('detects personal data and preserves reference numbers, invalid checksums and ordinary words', async () => {
  const { findPersonalData } = await detector;
  const lines = linesOf(
    'Email: fake.user+test@example.invalid',
    'Телефон: 8 (495) 555-01-23',
    'Contact: +49 30 12345678',
    'Card: 4111-1111-1111-1111',
    'IBAN: GB82 WEST 1234 5698 7654 32',
    'OpenAI: sk-synthetic1Example987',
    'GitHub: ghp_SyntheticExample0123456789',
    'AWS: AKIAEXAMPLE012345678',
    'Slack: xoxb-12345-Synthetic',
    'JWT: eyJhbGciOi.testPayload.testSignature',
    'Пароль: a5F!y6!rXW9zM3',
    'token = "mCkUo87EZK7oYg7JP64bit"',
    'Date 2026-12-29 • Price 12 345,00 • Version 12.34.56',
    'Заказ № 74951234567',
    'Order # 4111111111111111',
    'IBAN: GB83WEST12345698765432',
    'Invalid card 4111 1111 1111 1112',
    'Password: electroencephalography',
    'Ключ: достопримечательность',
  );
  assert.deepEqual(values(lines, findPersonalData(lines)).sort(), [
    ['email', 'fake.user+test@example.invalid'],
    ['phone', '8 (495) 555-01-23'],
    ['phone', '+49 30 12345678'],
    ['card', '4111-1111-1111-1111'],
    ['iban', 'GB82 WEST 1234 5698 7654 32'],
    ['secret', 'sk-synthetic1Example987'],
    ['secret', 'ghp_SyntheticExample0123456789'],
    ['secret', 'AKIAEXAMPLE012345678'],
    ['secret', 'xoxb-12345-Synthetic'],
    ['secret', 'eyJhbGciOi.testPayload.testSignature'],
    ['secret', 'a5F!y6!rXW9zM3'],
    ['secret', 'mCkUo87EZK7oYg7JP64bit'],
  ].sort());
});

test('wraps values on adjacent lines and assigns one finding per value', async () => {
  const { findPersonalData } = await detector;
  const lines = [
    row('Email: fake.user@', 0), row('example.invalid', 27),
    row('Card: 4111 1111', 100), row('1111 1111', 127),
    row('IBAN: GB82 WEST 1234', 200), row('5698 7654 32', 227),
    row('Phone: +49 30', 300), row('12345678', 327),
    row('Token: ghp_Example', 400), row('0123456789', 427),
    row('-----BEGIN OPENSSH PRIVATE KEY-----', 500),
    row('ABCDEabcde12345+/ABCDEabcde12345+/==', 527),
    row('-----END OPENSSH PRIVATE KEY-----', 554),
    row('Do not join a@', 600), row('example.invalid', 627, 920),
    row('Already complete: contact@example.invalid', 700), row('Next row', 727),
  ];
  assert.deepEqual(values(lines, findPersonalData(lines)).sort(), [
    ['email', 'fake.user@\nexample.invalid'],
    ['card', '4111 1111\n1111 1111'],
    ['iban', 'GB82 WEST 1234\n5698 7654 32'],
    ['phone', '+49 30\n12345678'],
    ['secret', 'ghp_Example\n0123456789'],
    ['private-key', lines.slice(10, 13).map((l) => l.text).join('\n')],
    ['email', 'contact@example.invalid'],
  ].sort());
});

test('joins fragments on the same baseline and follows a wrapped value past other columns', async () => {
  const { findPersonalData } = await detector;
  const lines = [
    { ...row('a5F!y6!rXW9zM3', 1, 120), box: { x: 120, y: 1, width: 140, height: 20 } },
    { ...row('Пароль:'), box: { x: 0, y: 0, width: 85, height: 20 } },
    { ...row('Card: 4111 1111', 60), box: { x: 0, y: 60, width: 250, height: 20 } },
    row('Adjacent column', 60, 900),
    row('1111 1111', 90),
    row('Token:', 150),
    row('a9Ez7.x3S5Asf89', 180),
  ];
  assert.deepEqual(values(lines, findPersonalData(lines)).sort(), [
    ['secret', 'a5F!y6!rXW9zM3'],
    ['card', '4111 1111\n1111 1111'],
    ['secret', 'a9Ez7.x3S5Asf89'],
  ].sort());
});

test('uses supplied range bounds and expands to the full line if a matched word has no bounds', async () => {
  const { boxForRange } = await detector;
  const line = row('✅ Card: 4111 1111 1111 1111  confirmed');
  const start = line.text.indexOf('4111');
  const box = (x) => ({ x, y: 3, width: 47, height: 12 });
  line.words = [0, 5, 10, 15].map((n) => ({ start: start + n, end: start + n + 4, box: box(80 + n * 10) }));
  assert.deepEqual(boxForRange(line, start, start + 19), { x: 80, y: 0, width: 197, height: 20 });
  line.words.splice(2, 1);
  assert.deepEqual(boxForRange(line, start, start + 19), line.box);
});

test('covers what people really paste: named secrets, vendor keys, short passwords, URL logins', async () => {
  const { findPersonalData } = await detector;
  const hidden = {
    'AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY': 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    '"accessToken": "a9Ez7x3S5Asf89Q",': 'a9Ez7x3S5Asf89Q',
    'password: hunter2': 'hunter2',
    'Пароль от Wi-Fi: Qwerty123!': 'Qwerty123!',
    'Пароль: a5F!у6! rXW9zM3': 'a5F!у6! rXW9zM3',
    'Пароль от Wi-Fi: Qwerty 123!': 'Qwerty 123!',
    'Authorization: Bearer 9f8e7d6c5b4a39281706f5e4d3c2b1a0': '9f8e7d6c5b4a39281706f5e4d3c2b1a0',
    'postgres://admin:S3cretPass99@db.example.com/x': 'admin:S3cretPass99@db.example.com',
    'AIzaSyD-9tSrke72PouQMnMX-a7eZSW0jkFMBWY': 'AIzaSyD-9tSrke72PouQMnMX-a7eZSW0jkFMBWY',
    ['glpat-' + 'Zk4vQ8mR2xW7nB5tY9cL']: 'glpat-' + 'Zk4vQ8mR2xW7nB5tY9cL',
    '4111 1111 1111 1111 12/27 123': '4111 1111 1111 1111',
    '+7 916 123‑45‑67': '+7 916 123‑45‑67',
    'тел. 123-45-67': '123-45-67',
    '8 916 123 45 67 8 903 765 43 21': '8 916 123 45 67|8 903 765 43 21',
    'Write to anna@example. com now': 'anna@example. com',
    'или sales2026 @example.io': 'sales2026 @example.io',
    'IBAN FR14 2004 1010 0505 0001 ЗМО2 606 Париж': 'FR14 2004 1010 0505 0001 ЗМО2 606',
    'Счёт ОЕ89 3704 0044 0532 0130 00': 'ОЕ89 3704 0044 0532 0130 00',
  };
  for (const [text, expected] of Object.entries(hidden)) {
    assert.equal(findPersonalData([row(text)]).flatMap((f) => f.ranges).map((r) => text.slice(r.start, r.end)).join('|'), expected);
  }
});

test('joins a key that OCR split near its start', async () => {
  const { findPersonalData } = await detector;
  const text = 'eyJhbGciOiJIUzI1 NilsInR5cCI6lkpXVCJ9.eyJzdWIiOilxMjM0NTY30Dkwliw';
  const box = (x, width) => ({ x, y: 0, width, height: 20 });
  const line = { ...row(text), words: [{ start: 0, end: 16, box: box(0, 160) }, { start: 17, end: text.length, box: box(164, 500) }] };
  const [{ ranges }] = findPersonalData([line]);
  assert.deepEqual([ranges[0].start, ranges.at(-1).end], [0, text.length]);
});

test('leaves harmless lines alone', async () => {
  const { findPersonalData } = await detector;
  for (const text of [
    '2026-12-29 14:35:01', '12 345 678 ₽', '+12 345 678 ₽', '83 120 450 100 руб.', 'Всего 7 000 000 000 0',
    'Kadr 1.0.21 (build 20261229.4)', '192.168.100.200', 'Артикул 84951234567', 'Трек 80081234567890',
    'EAN 4601234567893', 'https://example.com/item/79161234567?ref=1', 'commit 7b5055d6dde720275c42ff25d41fe2cf6f48d956',
    '550e8400-e29b-41d4-a716-446655440000', 'pip install sk-learn-extension-package', 'git@github.com:org/repo.git',
    'Password changed: 29.12.2026', 'Password: required', 'Пароль: ********', 'Пароль должен содержать не менее 12 символов',
    'token expiration-date-2026', 'Primary key: user_account_identifier', 'ключ зажигания/запасной', 'Спросите @anna.petrova',
  ]) assert.deepEqual(findPersonalData([row(text)]), [], text);
  const rows = linesOf('Итого 7 916', '123 45 67', 'Wi-Fi password: abc', 'Then restart 2 devices');
  assert.deepEqual(findPersonalData(rows), []);
});

test('follows a key over many rows and joins what OCR split', async () => {
  const { findPersonalData } = await detector;
  const jwt = linesOf(
    'Bearer eyJhbGciOiJIUz|1Nils|nR5cC16|kpXVCJ9.eyJzdWIiOi', 'ibmFtZSI6IlNhbXBsZSBVc2VyIiwiaWF0IjoxNzY3MDAwMDAw(Q.dBjftJeZ4CVP',
    'mB92K27uhbUJU1p1r_wW1gFWFOEjXk', 'kxz', 'Copy the key',
  );
  assert.deepEqual(findPersonalData(jwt)[0].ranges.map((r) => [r.line, r.start, r.end]), [
    [0, 7, jwt[0].text.length], [1, 0, jwt[1].text.length], [2, 0, 30], [3, 0, 3],
  ]);
  const split = row('sk-ant-api03-Zk4vQ8mR2xW7nB5tY9cL3pH6jD1f{GOsAq TzZVbNwMrKhJ more');
  const gapAt = [split.text.indexOf(' T'), split.text.indexOf(' more')];
  const box = (x, width) => ({ x, y: 0, width, height: 20 });
  split.words = [{ start: 0, end: gapAt[0], box: box(0, 480) }, { start: gapAt[0] + 1, end: gapAt[1], box: box(484, 120) }, { start: gapAt[1] + 1, end: split.text.length, box: box(612, 40) }];
  assert.deepEqual(findPersonalData([split])[0].ranges.map((r) => [r.start, r.end]), [[0, gapAt[1]]]);
});

test('a private key is one block even when OCR loses or garbles a row', async () => {
  const { findPersonalData } = await detector;
  const lines = [row('-----BEGIN PRIVATE KEY-----', 0), row('MIIEvQIBADANBg • kqhkiG9w0', 28), row('-----END PRIVATE KEY-----', 196), row('Next page', 224)];
  const [key, ...others] = findPersonalData(lines);
  assert.equal(others.length, 0);
  assert.equal(key.block, true);
  assert.deepEqual(key.ranges.map((r) => r.line), [0, 1, 2]);
});

test('a caption claims the value beside or below it, but not the row under a covered value', async () => {
  const { findPersonalData, COVERED } = await detector;
  const cell = (text, x, y) => ({ text, box: { x, y, width: text.length * 10, height: 20 } });
  assert.deepEqual(findPersonalData([cell('Пароль', 0, 0), cell('Qwerty123!', 400, 0)]).map((f) => f.ranges[0].line), [1]);
  assert.deepEqual(findPersonalData([cell('Password', 0, 0), cell('Qwerty123!', 0, 30)]).map((f) => f.ranges[0].line), [1]);
  assert.deepEqual(findPersonalData([cell('Password', 0, 0), cell(COVERED, 400, 0), cell('Qwerty123!', 0, 30)]), []);
  assert.deepEqual(findPersonalData([cell('Password:', 0, 0), cell(COVERED, 110, 0), cell('Room 2026b', 0, 30)]), []);
});

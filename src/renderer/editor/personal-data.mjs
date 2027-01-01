// Findings contain only OCR line indices and UTF-16 ranges, never copies of the values.
const EMAIL = /(?<![\p{L}\p{N}._%+@-])(?!git@)[\p{L}\p{N}_%+-]+(?:\.[\p{L}\p{N}_%+-]+)*@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.[\p{L}]{2,63}(?![\p{L}\p{N}_@-])/giu;
// OCR adds a space: name@example. com, name @example.com
const SPLIT_EMAIL = /(?<![\p{L}\p{N}._%+@-])[\p{L}\p{N}._%+-]+(?:@[\p{L}\p{N}-]+\. [\p{L}]{2,63}| @[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.[\p{L}]{2,4})(?![\p{L}\p{N}_@-])/giu;
const URL_LOGIN = /(?<=:\/\/)[^\s/@:]*:[^\s/@]+(?=@)/g;
const SECRET = new RegExp(`(?<![A-Za-z0-9])(?:${[
  '(?:sk|rk|pk)[-_][\\w-]{12,}', // OpenAI, Anthropic, Stripe
  'gh[pousr]_\\w{16,}', 'github_pat_\\w{20,}', 'glpat-[\\w-]{16,}',
  '(?:AKIA|ASIA)[A-Z0-9@]{16}', 'AIza[\\w-]{30,}', 'ya29\\.[\\w-]{20,}',
  'xox[a-z]-[\\w-]{10,}', 'xapp-[\\w-]{10,}', '(?:npm|hf|shpat|whsec)_\\w{20,}',
  'SG\\.[\\w-]{16,}\\.[\\w-]{16,}', '\\d{8,10}:AA[\\w-]{30,}', // SendGrid, Telegram bots
  'eyJ[\\w-]{4,}\\.[\\w-]{6,}\\.[\\w-]{6,}', 'eyJ[\\w-]{20,}(?:\\.[\\w-]*){0,2}', // JWT, also cut off
].join('|')})`, 'g');
const PASSWORD_NAME = 'password|passwd|passphrase|passcode|pwd|парол[ья]';
const SECRET_NAME = 'token|secret|credentials?|key|токен|секрет|ключ';
// What stands before ":" or "=": AWS_SECRET_ACCESS_KEY, "accessToken", Пароль от Wi-Fi.
const LABEL_END = '\\w*(?:\\s+[\\p{L}\\p{N}-]+){0,3}["\'»]?\\s*$';
const PASSWORD_LABEL = new RegExp(`(?:${PASSWORD_NAME})${LABEL_END}`, 'iu');
const SECRET_LABEL = new RegExp(`(?:${SECRET_NAME})${LABEL_END}`, 'iu');
const SPOKEN_SECRET = new RegExp(`(?<![\\p{L}\\p{N}])(?:${PASSWORD_NAME}|${SECRET_NAME}|bearer|basic)["'»]?(?:\\s+-)?\\s+["'«\`]?(\\S{12,})`, 'giu');
// What can belong to a key, with the signs that OCR reads instead of letters.
const KEY_PART = /^[^\s"'`,;<>&«»█]*/;
const IBAN = /(?<![\p{L}\p{N}])[A-Z]{2}\d{2}(?: ?[A-Z0-9]){11,30}(?![\p{L}\p{N}])/gu;
// OCR can misread a character, then the checksum fails but the groups of four remain.
const IBAN_SHAPE = /(?<![\p{L}\p{N}])\p{Lu}{2}\d{2}(?: [A-Z0-9]{4}){4}(?: [A-Z0-9]{1,6}){0,4}(?![\p{L}\p{N}])/gu;
const NUMBER = /(?<![\p{L}\p{N}+]|\d\.)(?:\+ *)?\(?\d+(?: *[-.()]+ *\d+| *\) *\( *\d+| +\(?\d+)*(?![\p{L}\p{N}]|\.\d)/gu;
const PHONE_LABEL = /(?<!\p{L})(?:phone|mobile|tel|whatsapp|тел(?:ефон)?|моб(?:ильный)?|т)(?: number)?\.?\s*[:=]?\s*$/iu;
const CARD_LABEL = /(?<!\p{L})(?:card|карт[аыеу]|visa|mastercard|maestro|мир)(?: number| no)?[^\p{L}\p{N}]*$/iu;
const ORDER_LABEL = /(?<![\p{L}\p{N}])(?:order|invoice|version|build|id|sku|заказа?|сч[её]т|версия|артикул|трек|инн|огрн|снилс|№|#)(?:\s*(?:id|n[oº°]\.?|№|#|:))*\s*$/iu;
const PEM_BEGIN = /-+\s*BEGIN (?:[A-Z0-9]+ )*PRIVATE KE[Y\\](?: *-+)?/i;
const PEM_END = /(?:-+ *)?\bEND (?:[A-Z0-9]+ )*PRIVATE KE[Y\\](?: *-+)?/i;
const PEM_BODY = /^\s*(?:[A-Za-z0-9+/]{12,} ?)+={0,2}\s*$/;

// Stands for an area that is covered already, so that its caption does not claim another value.
export const COVERED = '█';

// OCR of mixed Russian and English text can return Cyrillic letters inside a Latin code,
// and a bar for I or l.
const LOOKALIKES = Object.fromEntries([...'АВЕЗКМНОРСТУХасеорух|'].map((c, i) => [c, 'ABE3KMHOPCTYXaceopyxI'[i]]));
const latin = (text) => text.replace(/[А-Яа-я|]/g, (c) => LOOKALIKES[c] || c);
// Both keep the length, so ranges stay valid.
const plain = (text) => text.replace(/[‐‑‒–—−]/g, '-').replace(/[\u00a0\u2000-\u200a\u202f\t]/g, ' ');

function luhn(digits) {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    const n = Number(digits[i]);
    sum += double ? n * 2 - (n > 4 ? 9 : 0) : n;
    double = !double;
  }
  return sum % 10 === 0;
}

function validIban(value) {
  if (value.length < 15 || value.length > 34 || !/^[A-Z]{2}(?:0[2-9]|[1-8]\d|9[0-8])[A-Z0-9]+$/.test(value)) return false;
  let remainder = 0;
  for (const char of value.slice(4) + value.slice(0, 4)) {
    const n = parseInt(char, 36);
    remainder = (remainder * (n < 10 ? 10 : 100) + n) % 97;
  }
  return remainder === 1;
}

// Built only from ordinary words, names in camel case and short numbers.
const wordy = (value) => value.split(/[^\p{L}\p{N}]+/u)
  .every((part) => /^(?:\p{Lu}?\p{Ll}*|(?:\p{Lu}?\p{Ll}{2,})(?:\p{Lu}\p{Ll}{2,})*|\p{Lu}+|\d{1,4})$/u.test(part));

function secretLike(value) {
  if (value.length < 12 || wordy(value) || /^https?:/i.test(value)) return false;
  const counts = new Map();
  for (const char of value) counts.set(char, (counts.get(char) || 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / value.length;
    entropy -= p * Math.log2(p);
  }
  const kinds = [/\p{Lu}/u, /\p{Ll}/u, /\d/, /[^\p{L}\p{N}]/u].filter((re) => re.test(value)).length;
  return entropy >= 3 && kinds >= 2;
}

// After an explicit "password:" a short value is enough, but not a date, a mask or a word.
function passwordLike(value) {
  if (value.length < 4 || /^\d{1,4}(?:[-./:]\d{1,4})+$/.test(value) || /^https?:/i.test(value)) return false;
  return /\d/.test(value) || (value.length >= 6 && /[\p{L}\p{N}]/u.test(value) && (!wordy(value) || /[!@#$%^&*+~?](?=.*[\p{L}\p{N}])/u.test(value)));
}

function isCard(digits, groups, prefix) {
  if (!/^[2-6]\d{14,18}$/.test(digits) || digits.length === 17 || !luhn(digits)) return false;
  return CARD_LABEL.test(prefix) || groups.every((g, i) => g.length >= (i && i === groups.length - 1 ? 1 : 4));
}

function isPhone(value, digits, groups, prefix) {
  if (value.startsWith('+') || /^00[1-9]/.test(digits)) {
    const number = digits.replace(/^00/, '');
    return number[0] === '7' ? number.length === 11 : number.length >= (PHONE_LABEL.test(prefix) ? 8 : 10) && number.length <= 15;
  }
  if (PHONE_LABEL.test(prefix) && digits.length >= 7 && digits.length <= 15) return true;
  if (/\/$/.test(prefix) && !/wa\.me\/$/.test(prefix)) return false; // a number in a URL
  // Thousands separators never leave a single 7 or 8 in front of ten more digits.
  if (/^[78][3-9]\d{9}$/.test(digits) && !value.includes('.')) {
    return groups.length === 1 || (/^(?:1|4)$/.test(groups[0].length) && groups.slice(1).every((g) => g.length > 1));
  }
  if (/^\(?[3489]\d{2}\)?[ -]*\d{3}-\d{2}-\d{2}$/.test(value) || /^\([3489]\d{2}\) *\d{3} \d{2} \d{2}$/.test(value)) return true;
  return /[(.-]/.test(value) && /^(?:1[ -]?)?(?:\([2-9]\d{2}\)|[2-9]\d{2})[ .-]+[2-9]\d{2}[ .-]+\d{4}$/.test(value);
}

// A run of digits can hold several numbers: a card with its expiry date, two phones.
function scanNumber(run, prefix, add) {
  const parts = [...run.matchAll(/(?:\+ *)?\(?\d+\)?/g)];
  const ordered = ORDER_LABEL.test(prefix) && !CARD_LABEL.test(prefix) && !PHONE_LABEL.test(prefix);
  if (ordered) return;
  for (let i = 0; i < parts.length; i++) {
    const start = parts[i].index;
    const before = i ? prefix + run.slice(0, start) : prefix;
    for (let j = Math.min(parts.length, i + 16) - 1; j >= i; j--) {
      const value = run.slice(start, parts[j].index + parts[j][0].length);
      const digits = value.replace(/\D/g, '');
      if (digits.length > 19) continue;
      const groups = value.match(/\d+/g);
      const kind = /^[\d -]+$/.test(value) && isCard(digits, groups, before) ? 'card' : isPhone(value, digits, groups, before) ? 'phone' : null;
      if (!kind) continue;
      add(kind, start, value.length);
      i = j;
      break;
    }
  }
}

function scan(source) {
  const text = plain(source);
  const code = latin(text);
  const found = [];
  const add = (kind, start, length) => found.push({ kind, start, end: start + length });
  for (const m of text.matchAll(EMAIL)) add('email', m.index, m[0].length);
  for (const m of text.matchAll(SPLIT_EMAIL)) add('email', m.index, m[0].length);
  for (const m of text.matchAll(URL_LOGIN)) add('secret', m.index, m[0].length);
  for (const m of code.matchAll(SECRET)) {
    if (!wordy(m[0])) add('secret', m.index, KEY_PART.exec(code.slice(m.index))[0].replace(/[.:!?)\]}]+$/, '').length);
  }
  for (const m of text.matchAll(/[:=]\s*["'«`]?(?=\S)/g)) {
    const label = text.slice(Math.max(0, m.index - 80), m.index);
    const start = m.index + m[0].length;
    const value = /^\S+/.exec(text.slice(start))[0].replace(/["'»`,;]+$/, '');
    if (PASSWORD_LABEL.test(label)) {
      // OCR may have split the password: "Qwerty 123!" is not a word and a number.
      const pair = /^(\S+ )(?=\S*\d)(?=\S*[^\s\d.,:;])\S{3,}$/.exec(text.slice(start).trimEnd());
      if (pair && passwordLike(pair[0].replace(' ', ''))) {
        add('secret', start, pair[0].length);
        continue;
      }
      if (!passwordLike(value)) continue;
      const rest = /^ (\S{4,})$/.exec(text.slice(start + value.length).trimEnd());
      add('secret', start, value.length + (rest && !wordy(rest[1]) ? rest[0].length : 0));
    } else if (SECRET_LABEL.test(label) && secretLike(value)) {
      add('secret', start, value.length);
    }
  }
  for (const m of text.matchAll(SPOKEN_SECRET)) {
    const value = m[1].replace(/["'»`,;]+$/, '');
    if (secretLike(value)) add('secret', m.index + m[0].length - m[1].length, value.length);
  }
  for (const m of code.matchAll(IBAN)) {
    // A following word can be inside the regex's candidate. Try word boundaries only.
    for (let end = m[0].length; end >= 15; end--) {
      if (end < m[0].length && (m[0][end] !== ' ' || m[0][end - 1] === ' ')) continue;
      if (!validIban(m[0].slice(0, end).replace(/ /g, ''))) continue;
      add('iban', m.index, end);
      break;
    }
  }
  for (const m of code.matchAll(IBAN_SHAPE)) {
    if (m[0].replace(/\D/g, '').length >= m[0].length * 0.55) add('iban', m.index, m[0].length);
  }
  for (const m of text.matchAll(NUMBER)) scanNumber(m[0], text.slice(0, m.index), (kind, start, length) => add(kind, m.index + start, length));
  return found;
}

function neighboring(a, b, leftSlack = 1.5) {
  if (!a || !b) return false;
  const h = Math.max(a.height, b.height);
  const gap = b.y - a.y - a.height;
  return Math.min(a.height, b.height) >= h * 0.6 && gap >= -h * 0.25 && gap <= h * 1.35 &&
    (Math.abs(b.x - a.x) <= h * leftSlack || (b.x >= a.x && b.x < a.x + a.width));
}

function nextRow(rows, index, leftSlack) {
  const box = rows[index].box;
  for (let i = index + 1; i < rows.length; i++) {
    if (rows[i].box.y - box.y > box.height * 3.3) break;
    if (neighboring(box, rows[i].box, leftSlack)) return i;
  }
  return -1;
}

const overlap = (a, b) => a.line === b.line && a.start < b.end && b.start < a.end;
const priority = ({ kind, ranges }) => (kind === 'private-key' ? 4 : kind === 'iban' || kind === 'card' ? 2 : 0) + (ranges.length > 1 ? 1 : 0);

// OCR can put a space inside a long key. Join its parts when the gap is not wider than a space
// and the second part looks random too, or is the short rest of the row.
function closeGaps({ text, box, words = [] }) {
  let result = text;
  const gap = (i) => words[i].box.x - words[i - 1].box.x - words[i - 1].box.width;
  const widest = words.every((w) => w.box) ? Math.max(0, ...words.slice(1).map((_, i) => gap(i + 1))) : 0;
  for (let i = 1; i < words.length; i++) {
    const a = words[i - 1];
    const b = words[i];
    if (b.start !== a.end + 1 || !a.box || !b.box) continue;
    // "first. last@example.com" with a gap clearly smaller than the real spaces of the line.
    if (/[\p{L}\p{N}]\.$/u.test(text.slice(a.start, a.end)) && /^[^@]+@/.test(text.slice(b.start, b.end)) && gap(i) < widest * 0.75) {
      result = result.slice(0, a.end) + '_' + result.slice(b.start);
      continue;
    }
    if (gap(i) > box.height * 0.45) continue;
    const key = text.slice(a.start, a.end);
    const rest = text.slice(b.start, b.end);
    if (key.length < (rest.length >= 24 ? 8 : 24) || wordy(key)) continue;
    const tail = i === words.length - 1 && key.length >= 40 && /^[\w-]*[A-Z\d][\w-]*$/.test(rest);
    if (!tail && (rest.length < 8 || wordy(rest))) continue;
    result = result.slice(0, a.end) + '_' + result.slice(b.start);
  }
  return result;
}

// Vision may return a label and its value as two observations on the same baseline.
// Use their positions to restore context, but keep the original OCR ranges for drawing.
function logicalRows(lines) {
  const ordered = lines.map((source, line) => ({ text: closeGaps(source), box: source.box, line }))
    .sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x);
  const baselines = [];
  for (const fragment of ordered) {
    const b = fragment.box;
    let baseline;
    for (let i = baselines.length - 1; i >= 0; i--) {
      const a = baselines[i].anchor;
      if (b.y - a.y > b.height) break;
      if (Math.min(a.y + a.height, b.y + b.height) - b.y >= Math.max(a.height, b.height) * 0.6) {
        baseline = baselines[i];
        break;
      }
    }
    if (baseline) baseline.fragments.push(fragment);
    else baselines.push({ anchor: b, fragments: [fragment] });
  }
  const rows = [];
  for (const { fragments } of baselines) {
    let row;
    for (const fragment of fragments.sort((a, b) => a.box.x - b.box.x)) {
      const b = fragment.box;
      const gap = row ? b.x - row.box.x - row.box.width : Infinity;
      if (gap < -2 || gap > Math.max(row?.box.height || 0, b.height) * 2) {
        row = { box: b, text: '', fragments: [] };
        rows.push(row);
      } else {
        const a = row.box;
        const y = Math.min(a.y, b.y);
        row.box = { x: a.x, y, width: b.x + b.width - a.x, height: Math.max(a.y + a.height, b.y + b.height) - y };
      }
      if (row.text) row.text += ' ';
      fragment.offset = row.text.length;
      row.text += fragment.text;
      row.fragments.push(fragment);
    }
  }
  return rows.sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x).map((row, line) => ({ ...row, line }));
}

// The next cell to the right on the same baseline, for "Password     hunter2" in a table.
function nextCell(rows, index) {
  const a = rows[index].box;
  let best = -1;
  for (let i = 0; i < rows.length; i++) {
    const b = rows[i].box;
    if (b.x < a.x + a.width || (best !== -1 && b.x > rows[best].box.x)) continue;
    if (Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y) >= Math.min(a.height, b.height) * 0.6) best = i;
  }
  return best;
}

// A row that is only a caption, such as "Пароль" or "API key:".
const isCaption = (text) => /^[^\d:=█]{2,40}[:=]?$/.test(text) && text.split(/\s+/).length <= 4;

function privateKey(rows, index) {
  const ranges = [];
  const { box, text: source, line } = rows[index];
  const text = plain(latin(source));
  const header = PEM_BEGIN.exec(text);
  const footer = PEM_END.exec(text);
  if (header) {
    // A key written in one line keeps its body after the header.
    ranges.push({ line, start: header.index, end: footer ? footer.index + footer[0].length : text.length });
    if (footer) return ranges;
    // Between the two markers everything is the key, also rows that OCR read badly or lost.
    const body = [];
    for (let j = index + 1; j < rows.length; j++) {
      const row = rows[j];
      if (Math.abs(row.box.x - box.x) > box.height * 4 || row.box.y < box.y + box.height * 0.5) continue;
      const rowText = plain(latin(row.text));
      if (PEM_BEGIN.test(rowText)) break;
      const last = PEM_END.exec(rowText);
      if (last) return [...ranges, ...body, { line: row.line, start: 0, end: last.index + last[0].length }];
      body.push({ line: row.line, start: 0, end: row.text.length });
    }
    // The end is outside the picture: keep the rows up to the first ordinary one.
    for (let j = nextRow(rows, index, 4); j !== -1 && PEM_BODY.test(latin(rows[j].text)); j = nextRow(rows, j, 4)) {
      ranges.push({ line: rows[j].line, start: 0, end: rows[j].text.length });
    }
    return ranges;
  }
  if (!footer) return ranges;
  ranges.push({ line: rows[index].line, start: footer.index, end: footer.index + footer[0].length });
  for (let j = index; ;) {
    const above = rows.findLastIndex((_, i) => i < j && nextRow(rows, i, 4) === j);
    if (above === -1 || !PEM_BODY.test(latin(rows[above].text))) return ranges;
    ranges.push({ line: rows[above].line, start: 0, end: rows[above].text.length });
    j = above;
  }
}

// A long key can wrap many times. Follow it while the next row starts with more of it.
function followSecret(rows, index, length) {
  const ranges = [];
  for (let j = nextRow(rows, index, 4); j !== -1; j = nextRow(rows, j, 4)) {
    const { text, line } = rows[j];
    const start = text.length - text.trimStart().length;
    const [part] = KEY_PART.exec(latin(plain(text.trimStart())));
    const alone = start + part.length === text.trimEnd().length;
    const looksRandom = part.length >= 4 && !wordy(part) && /\d|\p{Ll}\p{Lu}/u.test(part) && !/^\d+(?:[-./]\d+)*$/.test(part);
    // The short tail of a long key may have only small letters.
    if (!looksRandom && !(alone && length >= 40 && /^[a-z\d_=-]{1,8}$/.test(part))) break;
    ranges.push({ line, start, end: start + part.length });
    length += part.length;
    if (!alone) break;
  }
  return ranges;
}

// → [{ kind, ranges: [{ line, start, end, row }], block }]. A block is covered as one area,
// because OCR can lose a row in the middle of a private key.
export function findPersonalData(lines) {
  const ordered = logicalRows(lines);
  const matches = [];
  const single = ordered.map(({ line, text }) => scan(text).map(({ kind, start, end }) => ({ kind, ranges: [{ line, start, end }] })));
  for (let i = 0; i < ordered.length; i++) {
    const a = ordered[i];
    matches.push(...single[i]);
    const key = privateKey(ordered, i);
    if (key.length) matches.push({ kind: 'private-key', ranges: key, block: key.length > 1 });

    const left = a.text.trimEnd();
    for (const match of single[i]) {
      const { start, end } = match.ranges[0];
      if (match.kind === 'secret' && /^[.:!?)\]}]{0,2}$/.test(left.slice(end))) match.ranges.push(...followSecret(ordered, i, end - start));
    }

    // A caption with its value beside or below it.
    const cell = isCaption(left) ? nextCell(ordered, i) : -1;
    const covered = cell !== -1 && ordered[cell].text.startsWith(COVERED);
    for (const j of isCaption(left) && !covered ? [cell, nextRow(ordered, i)] : []) {
      if (j === -1) continue;
      const caption = left.replace(/[:=]$/, '') + ': ';
      const { line, text } = ordered[j];
      const offset = text.length - text.trimStart().length;
      for (const { kind, start, end } of scan(caption + text.trimStart())) {
        if (start !== caption.length || (kind !== 'secret' && kind !== 'phone')) continue;
        matches.push({ kind, ranges: [{ line, start: offset, end: offset + end - start }] });
      }
    }

    const next = nextRow(ordered, i);
    if (next === -1) continue;
    const b = ordered[next];
    const right = b.text.trimStart();
    const offset = b.text.length - right.length;
    for (const join of [' ', '']) {
      const seam = left.length + join.length;
      const joined = left + join + right;
      for (const { kind, start, end } of scan(joined)) {
        if (start >= left.length || end <= seam) continue;
        if (!join && kind !== 'email' && kind !== 'secret' && kind !== 'iban') continue;
        // A short value does not wrap: "Password: abc" and the first word of the next row.
        if (kind === 'secret' && left.length - start < 8) continue;
        // Two amounts under each other can look like one phone number.
        if (kind === 'phone' && !/[+(-]/.test(joined.slice(start, end)) && !PHONE_LABEL.test(joined.slice(0, start))) continue;
        // Don't extend an already complete value into unrelated text on the next row.
        if (single[i].some((m) => m.kind === kind && m.ranges[0].start === start && /^["'»]*$/.test(left.slice(m.ranges[0].end)))) continue;
        const match = { kind, ranges: [
          { line: a.line, start, end: left.length },
          { line: b.line, start: offset, end: offset + end - seam },
        ] };
        if (kind === 'secret' && end === joined.trimEnd().length) match.ranges.push(...followSecret(ordered, next, end - start));
        matches.push(match);
      }
    }
  }

  matches.sort((a, b) => priority(b) - priority(a));
  const result = [];
  for (const match of matches) {
    // When multiple recognizers agree on part of a value, retain their full combined extent.
    const group = result.find((existing) => existing.ranges.some((a) => match.ranges.some((b) => overlap(a, b))));
    if (!group) {
      result.push(match);
      continue;
    }
    for (const range of match.ranges) {
      const old = group.ranges.find((r) => overlap(r, range));
      if (old) {
        old.start = Math.min(old.start, range.start);
        old.end = Math.max(old.end, range.end);
      } else {
        group.ranges.push(range);
      }
    }
    group.ranges.sort((a, b) => a.line - b.line || a.start - b.start);
  }
  return result.map(({ kind, ranges, block = false }) => ({ kind, block, ranges: ranges.flatMap(({ line, start, end }) =>
    ordered[line].fragments.flatMap(({ line: source, offset, text }) => {
      const a = Math.max(0, start - offset);
      const b = Math.min(text.length, end - offset);
      return a < b ? [{ line: source, start: a, end: b, row: line }] : [];
    })) }));
}

const validBox = (b) => b && [b.x, b.y, b.width, b.height].every(Number.isFinite) && b.width > 0 && b.height > 0;

export function boxForRange(line, start, end) {
  const words = (line.words || []).filter((w) => w.start < end && w.end > start && validBox(w.box)).sort((a, b) => a.start - b.start);
  let cursor = start;
  for (const word of words) {
    if (line.text.slice(cursor, Math.max(cursor, word.start)).trim()) return line.box;
    cursor = Math.max(cursor, word.end);
  }
  if (!words.length || line.text.slice(cursor, Math.max(cursor, end)).trim()) return line.box;

  const left = Math.min(...words.map(({ box }) => box.x));
  const right = Math.max(...words.map(({ box }) => box.x + box.width));
  // Word bounds can be shorter than the ink (for example underscores and descenders).
  const top = Math.min(line.box.y, ...words.map(({ box }) => box.y));
  const bottom = Math.max(line.box.y + line.box.height, ...words.map(({ box }) => box.y + box.height));
  return { x: left, y: top, width: right - left, height: bottom - top };
}

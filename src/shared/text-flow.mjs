// How recognised text lines read on, in any language. Shared by the text translation (main)
// and the image translation (editor).

const SENTENCE_END = /[.!?:;…»"”)。！？：；」』）؟۔।]$/;
// Scripts written without spaces between words.
const UNSPACED = '\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}ー\\p{Script=Thai}\\p{Script=Lao}\\p{Script=Khmer}\\p{Script=Myanmar}';
const UNSPACED_END = new RegExp(`[${UNSPACED}、，]$`, 'u');
const UNSPACED_START = new RegExp(`^[${UNSPACED}]`, 'u');
const UNSPACED_ANY = new RegExp(`[${UNSPACED}]`, 'u');

// Is `next` the continuation of the sentence in the line `prev`? Where letters have case,
// it starts in lowercase. Chinese, Japanese, Korean, Arabic, … have none: there a line reads
// on when it is long enough to be wrapped prose, unlike a label, and the next is not longer.
export function continues(prev, next) {
  if (!prev || !next || SENTENCE_END.test(prev)) return false;
  if (/^[\p{Ll}(«"“]/u.test(next)) return true;
  return /^\p{Lo}/u.test(next) && /[\p{Lo}\p{M}ー、，،,]$/u.test(prev) && prev.length >= 12 && next.length <= prev.length + 2;
}

export function join(prev, next) {
  if (prev.endsWith('-')) return prev.slice(0, -1) + next;
  return UNSPACED_END.test(prev) && UNSPACED_START.test(next) ? prev + next : `${prev} ${next}`;
}

// Pieces a line may be broken between: [{ text, glue }], glue = no space before the piece.
export function breakable(text) {
  const out = [];
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (!UNSPACED_ANY.test(word)) {
      out.push({ text: word, glue: false });
      continue;
    }
    let first = true;
    for (const { segment } of new Intl.Segmenter(undefined, { granularity: 'word' }).segment(word)) {
      // Punctuation stays with the word before it; an opening bracket goes with the next one.
      const last = out[out.length - 1];
      if (!first && (/^[^\p{L}\p{N}\p{Ps}\p{Pi}]/u.test(segment) || /[\p{Ps}\p{Pi}]$/u.test(last.text))) last.text += segment;
      else out.push({ text: segment, glue: !first });
      first = false;
    }
  }
  return out;
}

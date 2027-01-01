// Subtitle lines: { start, end, text, words? } in seconds of the source video. `words` are the
// recognised words with their times. A line loses them when the user edits its text.

const MAX_CUES = 20000;
const MAX_TEXT = 600;
const MAX_CHARS = 78;
const MAX_SECONDS = 5;
const MIN_SECONDS = 1;
const LONG_PAUSE = 0.7;
const SHORT_PAUSE = 0.35;
const SPACE = /\s+/gu;

export function joinWords(words) {
  return words.reduce((line, { text }) => (!line || /^[,.!?…:;)]/u.test(text) ? line + text : `${line} ${text}`), '');
}

const timed = (item) => item && typeof item.text === 'string' && Number.isFinite(item.start) && Number.isFinite(item.end) && item.end > Math.max(0, item.start);
const clean = (text) => text.slice(0, MAX_TEXT).replace(SPACE, ' ').trim();

export function sanitizeCues(cues) {
  if (!Array.isArray(cues)) return [];
  return cues.slice(0, MAX_CUES).filter(timed).flatMap((cue) => {
    const text = clean(cue.text);
    if (!text) return [];
    const words = Array.isArray(cue.words) && cue.words.length <= MAX_TEXT && cue.words.every(timed)
      ? cue.words.map(({ start, end, text: word }) => ({ start, end, text: clean(word) })) : null;
    return [{ start: Math.max(0, cue.start), end: cue.end, text, ...(words?.length && { words }) }];
  }).sort((a, b) => a.start - b.start);
}

// A phrase that outgrew one line is divided at its longest pause, not at the last word that fits.
function longestPause(words) {
  let best = words.length - 1;
  let longest = -1;
  for (let i = Math.ceil(words.length / 3); i < words.length; i++) {
    const pause = words[i].start - words[i - 1].end;
    if (pause >= longest) [best, longest] = [i, pause];
  }
  return Math.max(1, best);
}

export function groupWords(input, duration) {
  const words = input
    .map(({ start, end, text }) => ({ start: Math.max(0, start), end: Math.min(end, duration), text: text.trim() }))
    .filter((word) => word.text && timed(word));
  const lines = [];
  let line = [];
  const flush = (count = line.length) => {
    if (count) lines.push(line.slice(0, count));
    line = line.slice(count);
  };
  for (const word of words) {
    if (line.length) {
      const text = joinWords(line);
      const pause = word.start - line.at(-1).end;
      // Russian comes without punctuation, so a shorter pause also ends a line that has a phrase.
      if (/[.!?…]$/u.test(text) || pause > LONG_PAUSE || (pause > SHORT_PAUSE && text.length > 20)) flush();
      else if (word.end - line[0].start > MAX_SECONDS || text.length + word.text.length >= MAX_CHARS) flush(longestPause([...line, word]));
    }
    line.push(word);
  }
  flush();
  // A one-word line would flash by: it may stay until the next one.
  return sanitizeCues(lines.map((part, i) => {
    const start = part[0].start;
    const next = lines[i + 1]?.[0].start ?? duration;
    const end = Math.max(...part.map((word) => word.end));
    return { start, end: Math.max(end, Math.min(start + MIN_SECONDS, next)), text: joinWords(part), words: part };
  }));
}

function timestamp(ms) {
  const pad = (time, digits = 2) => String(time).padStart(digits, '0');
  return `${pad(Math.floor(ms / 3600000))}:${pad(Math.floor(ms / 60000) % 60)}:${pad(Math.floor(ms / 1000) % 60)},${pad(ms % 1000, 3)}`;
}

export function formatSrt(cues) {
  return cues.map(({ startMs, endMs, text }, i) =>
    `${i + 1}\n${timestamp(startMs)} --> ${timestamp(endMs)}\n${text}\n\n`).join('');
}

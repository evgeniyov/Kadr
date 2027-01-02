// Clicks are { time, x, y }: seconds in the recorded video and fractions of its picture.
export const CLICK_ZOOM_STRENGTHS = [1.5, 2];
export const CLICK_TAG = 'kadr_clicks_v1';

const FULL = { x: 0, y: 0, span: 1 };
// Seconds of the finished video, so a faster video does not get a faster camera.
const ZOOM_IN = 0.6;
const PAN = 0.6;
const HOLD = 1.2;
const ZOOM_OUT = 0.7;
const RUSH = 0.35; // the shortest move, for clicks that follow each other quickly
// Without this much time to go back out and in again the camera stays close and pans.
const GROUP_GAP = HOLD + ZOOM_OUT + ZOOM_IN;

export function validClick(c) {
  return !!c && Number.isFinite(c.time) && c.time >= 0
    && Number.isFinite(c.x) && c.x >= 0 && c.x <= 1
    && Number.isFinite(c.y) && c.y >= 0 && c.y <= 1;
}

// A compact versioned container tag: triples in milliseconds and picture fractions.
export function encodeClicks(clicks) {
  return JSON.stringify(clicks.filter(validClick).map(({ time, x, y }) => [
    Math.round(time * 1000), +x.toFixed(5), +y.toFixed(5),
  ]));
}

export function decodeClicks(value, duration) {
  try {
    const rows = JSON.parse(value);
    if (!Array.isArray(rows)) return [];
    return rows.filter((row) => Array.isArray(row) && row.length === 3 && row.every(Number.isFinite))
      .map(([ms, x, y]) => ({ time: ms / 1000, x, y }))
      .filter((c) => validClick(c) && c.time < duration)
      .sort((a, b) => a.time - b.time);
  } catch {
    return [];
  }
}

// Rebase clicks to the image before zoom. A point outside the crop has no subject to zoom to.
export function clicksInCrop(clicks, src, crop) {
  if (!crop) return clicks;
  return clicks.map(({ time, x, y }) => ({
    time,
    x: (x * src.width - crop.x) / crop.width,
    y: (y * src.height - crop.y) / crop.height,
  })).filter(validClick);
}

function focus({ x, y }, strength) {
  const span = 1 / strength;
  const edge = (v) => Math.max(0, Math.min(1 - span, v - span / 2));
  return { x: edge(x), y: edge(y), span };
}

// In a burst the camera goes to the first and the last click and to those it has time for.
function reachable(group) {
  const kept = [];
  group.forEach((click, i) => {
    const rushed = i > 0 && click.time - kept.at(-1).time < RUSH;
    if (!rushed || i === group.length - 1 || group[i + 1].time - click.time >= RUSH) kept.push(click);
  });
  return kept;
}

function clickGroups(clicks) {
  const groups = [];
  clicks.forEach((click, i) => {
    if (i && click.time - clicks[i - 1].time <= GROUP_GAP) groups.at(-1).push(click);
    else groups.push([click]);
  });
  return groups;
}

// The camera as segments { start, end, from, to } between view rectangles, for clicks in
// time order. It arrives with the click; between segments the whole picture shows.
export function cameraPath(clicks, strength) {
  const segments = [];
  let now = 0;
  let view = FULL;
  const stay = (until) => {
    if (until > now) segments.push({ start: now, end: until, from: view, to: view });
    now = Math.max(now, until);
  };
  const move = (to, until) => {
    segments.push({ start: now, end: until, from: view, to });
    view = to;
    now = until;
  };
  for (const group of clickGroups(clicks)) {
    reachable(group).forEach((click, i) => {
      const to = focus(click, strength);
      if (i === 0) now = Math.max(now, click.time - ZOOM_IN);
      else if (to.x === view.x && to.y === view.y) return stay(click.time);
      else stay(click.time - PAN);
      move(to, Math.max(click.time, now + RUSH));
    });
    stay(now + HOLD);
    move(FULL, now + ZOOM_OUT);
  }
  return segments;
}

// Splits a long camera path into at most `max` parts that each start from the whole picture.
export function cameraParts(segments, max) {
  const least = Math.max(100, Math.ceil(segments.length / max));
  const parts = [];
  for (const segment of segments) {
    if (!parts.length || (parts.at(-1).length >= least && segment.from === FULL)) parts.push([]);
    parts.at(-1).push(segment);
  }
  return parts;
}

// Both consumers use the same rectangle and smoothstep interpolation. Represent the
// arithmetic once, as numbers in the preview and as AVExpr operations in the export.
const numeric = {
  mix: (a, b, t) => a + (b - a) * t,
  ease: (time, start, end) => {
    const u = (time - start) / (end - start);
    return u * u * (3 - 2 * u);
  },
};

function component(segment, key, time, math) {
  const a = segment.from[key];
  const b = segment.to[key];
  return a === b ? a : math.mix(a, b, math.ease(time, segment.start, segment.end));
}

export function viewRect(segments, time) {
  let lo = 0, hi = segments.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (time < segments[mid].end) hi = mid;
    else lo = mid + 1;
  }
  const segment = segments[lo];
  if (!segment || time < segment.start) return FULL;
  return {
    x: component(segment, 'x', time, numeric),
    y: component(segment, 'y', time, numeric),
    span: component(segment, 'span', time, numeric),
  };
}

const decimal = (n) => Number(n).toFixed(8).replace(/\.?0+$/, '');
const expression = {
  mix: (a, b, t) => `(${decimal(a)}+(${decimal(b - a)})*(${t}))`,
  ease: (time, start, end) => `st(0,(${time}-${decimal(start)})/${decimal(end - start)});ld(0)*ld(0)*(3-2*ld(0))`,
};

// Compile the same view to a balanced decision tree, so each output frame only
// looks up one segment even in recordings with a long click history.
export function viewExpression(segments, key, time) {
  const at = (lo, hi) => {
    if (lo === hi) return FULL[key];
    const mid = (lo + hi) >>> 1;
    const s = segments[mid];
    const before = at(lo, mid);
    const inside = component(s, key, time, expression);
    const after = at(mid + 1, hi);
    const untilEnd = inside === after ? after : `if(lt(${time},${decimal(s.end)}),${inside},${after})`;
    return before === untilEnd ? before : `if(lt(${time},${decimal(s.start)}),${before},${untilEnd})`;
  };
  return at(0, segments.length);
}

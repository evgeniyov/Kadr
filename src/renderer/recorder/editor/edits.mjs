// Timeline edits without DOM: removed parts, playback over them, undo history.
export const MIN_CLIP = 0.1; // s, the least that has to stay
export const MIN_CUT = 0.05; // s
const EARLY = 0.03; // s, act a little before a boundary: the player reports time in steps

// Adds a removed part; parts it overlaps become one with it.
export function addCut(cuts, { start, end }) {
  const rest = [];
  for (const c of cuts) {
    if (c.end <= start || c.start >= end) rest.push(c);
    else [start, end] = [Math.min(start, c.start), Math.max(end, c.end)];
  }
  return [...rest, { start, end }].sort((a, b) => a.start - b.start);
}

export const cutAt = (cuts, time) => cuts.findIndex((c) => time > c.start + 0.001 && time < c.end - 0.001);

// Where a playing video has to jump from `time`, or null to play on. Like the trim, a clip
// that does not reach the end of the file starts over.
export function playbackJump({ kept, cuts, duration }, time) {
  const first = kept[0];
  const last = kept[kept.length - 1];
  if (time >= last.end - EARLY) return first.start > 0.001 || last.end < duration - 0.001 ? first.start : null;
  const next = kept.findIndex((r) => time < r.start - 0.001);
  if (next > 0) return time >= kept[next - 1].end - EARLY ? kept[next].start : null;
  return next === 0 && cutAt(cuts, time) >= 0 ? first.start : null;
}

export class History {
  reset(state) {
    this.now = structuredClone(state);
    this.past = [];
    this.future = [];
  }

  commit(state) {
    if (JSON.stringify(state) === JSON.stringify(this.now)) return;
    this.past.push(this.now);
    this.now = structuredClone(state);
    this.future = [];
  }

  // → the state to show, or null when there is nothing to undo / redo.
  undo() {
    return this.step(this.past, this.future);
  }
  redo() {
    return this.step(this.future, this.past);
  }
  step(from, to) {
    if (!from.length) return null;
    to.push(this.now);
    this.now = from.pop();
    return structuredClone(this.now);
  }
}

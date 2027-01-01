export const REPLAY_DURATION_MS = 30_000;
export const REPLAY_KEY_INTERVAL_MS = 1_000;
export const REPLAY_MAX_BYTES = 64 * 1024 * 1024;

// Each GOP starts with a key frame and is evicted as a unit. The last GOP before
// the cutoff stays until the next key frame crosses it, so a warm clip has 30–31 s.
export class ReplayBuffer {
  constructor({ duration = REPLAY_DURATION_MS, maxBytes = REPLAY_MAX_BYTES } = {}) {
    this.duration = duration;
    this.maxBytes = maxBytes;
    this.groups = [];
    this.bytes = 0;
  }

  push(sample) {
    const { timestamp, key, data } = sample;
    if (key) this.groups.push({ timestamp, samples: [], bytes: 0 });
    const group = this.groups.at(-1);
    if (!group) return;
    group.samples.push(sample);
    group.bytes += data.byteLength;
    this.bytes += data.byteLength;

    const cutoff = timestamp - this.duration;
    while (this.groups[1]?.timestamp <= cutoff || this.bytes > this.maxBytes) {
      this.bytes -= this.groups.shift().bytes;
    }
  }

  snapshot(end) {
    const cutoff = end - this.duration;
    const index = this.groups.findLastIndex((g) => g.timestamp <= cutoff);
    const samples = this.groups.slice(Math.max(0, index)).flatMap((g) => g.samples);
    return samples.length ? { samples, end: Math.max(end, samples.at(-1).timestamp + 1) } : null;
  }
}

// Single-track, low-delay AVC MP4. WebCodecs supplies length-prefixed samples and
// the avcC record. Each sample's duration carries the original capture timing.
const TIMESCALE = 1000;
const MATRIX = [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000];

const zero = (size) => new Uint8Array(size);
const str = (value) => new TextEncoder().encode(value);

function numbers(size, values) {
  const data = zero(size * values.length);
  const view = new DataView(data.buffer);
  values.forEach((value, i) => {
    if (size === 2) view.setUint16(i * size, value);
    else view.setUint32(i * size, value);
  });
  return data;
}

const u16 = (...values) => numbers(2, values);
const u32 = (...values) => numbers(4, values);

function concat(parts) {
  const data = zero(parts.reduce((size, part) => size + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    data.set(part, offset);
    offset += part.byteLength;
  }
  return data;
}

function box(type, ...parts) {
  const size = 8 + parts.reduce((sum, part) => sum + part.byteLength, 0);
  return concat([u32(size), str(type), ...parts]);
}

const full = (type, flags, ...parts) => box(type, u32(flags), ...parts);

function sampleTable(samples, end, width, height, avcConfig, offset) {
  const durations = [];
  const keys = [];
  const sizes = [];
  for (const [i, sample] of samples.entries()) {
    const duration = (samples[i + 1]?.timestamp ?? end) - sample.timestamp;
    const run = durations.at(-1);
    if (run?.duration === duration) run.count++;
    else durations.push({ count: 1, duration });
    if (sample.key) keys.push(i + 1);
    sizes.push(sample.data.byteLength);
  }

  const avc1 = box('avc1', zero(6), u16(1), zero(16), u16(width, height),
    u32(0x480000, 0x480000, 0), u16(1), zero(32), u16(24, 0xffff), box('avcC', avcConfig));
  return box('stbl',
    full('stsd', 0, u32(1), avc1),
    full('stts', 0, u32(durations.length, ...durations.flatMap(({ count, duration }) => [count, duration]))),
    full('stsc', 0, u32(1, 1, samples.length, 1)),
    full('stsz', 0, u32(0, samples.length, ...sizes)),
    full('stco', 0, u32(1, offset)),
    full('stss', 0, u32(keys.length, ...keys)));
}

export function replayMp4({ samples, end }, { width, height, avcConfig }) {
  const duration = end - samples[0].timestamp;
  const ftyp = box('ftyp', str('isom'), u32(512), str('isomiso2avc1mp41'));
  const mvhd = full('mvhd', 0, u32(0, 0, TIMESCALE, duration, 0x10000), u16(0x100),
    zero(10), u32(...MATRIX), zero(24), u32(2));
  const tkhd = full('tkhd', 7, u32(0, 0, 1, 0, duration), zero(16),
    u32(...MATRIX, width * 0x10000, height * 0x10000));
  const mdhd = full('mdhd', 0, u32(0, 0, TIMESCALE, duration), u16(0x55c4, 0));
  const hdlr = full('hdlr', 0, u32(0), str('vide'), zero(12), str('Video\0'));
  const vmhd = full('vmhd', 1, zero(8));
  const dinf = box('dinf', full('dref', 0, u32(1), full('url ', 1)));
  function movie(offset) {
    const stbl = sampleTable(samples, end, width, height, avcConfig, offset);
    return box('moov', mvhd, box('trak', tkhd, box('mdia', mdhd, hdlr, box('minf', vmhd, dinf, stbl))));
  }
  const header = movie(0);
  const mdatSize = 8 + samples.reduce((sum, sample) => sum + sample.data.byteLength, 0);
  return concat([
    ftyp, movie(ftyp.byteLength + header.byteLength + 8),
    u32(mdatSize), str('mdat'), ...samples.map((sample) => sample.data),
  ]);
}

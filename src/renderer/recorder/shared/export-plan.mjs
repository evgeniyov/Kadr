// Video export planning, shared by the editor UI (to show what will happen) and the
// main process (which runs ffmpeg). Pure functions, no I/O.
//
// src:  { durationMs, width, height, fps, tbr, video, audio }   (from ffmpeg probe)
// spec: { format, trim:{start,end}|null (s), cuts:[{start,end}] removed parts (s), crop:{x,y,width,height}|null (source px),
//         size:{width,height}|null (output px), fps:null|number, quality, mute, speed, precise }

export const FORMATS = {
  mp4: { ext: 'mp4', kind: 'video', label: 'MP4', v: 'h264', a: 'aac', copyV: ['h264'], copyA: ['aac'], faststart: true },
  mov: { ext: 'mov', kind: 'video', label: 'MOV', v: 'h264', a: 'aac', copyV: ['h264', 'hevc'], copyA: ['aac'], faststart: true },
  webm: { ext: 'webm', kind: 'video', label: 'WebM', v: 'vp9', a: 'opus', copyV: ['vp8', 'vp9', 'av1'], copyA: ['opus', 'vorbis'] },
  mkv: { ext: 'mkv', kind: 'video', label: 'MKV', v: 'h264', a: 'aac', copyV: ['h264', 'hevc', 'vp8', 'vp9', 'av1'], copyA: ['aac', 'opus', 'vorbis', 'mp3'] },
  gif: { ext: 'gif', kind: 'gif', label: 'GIF' },
  m4a: { ext: 'm4a', kind: 'audio', label: 'M4A', a: 'aac', copyA: ['aac'] },
  mp3: { ext: 'mp3', kind: 'audio', label: 'MP3', a: 'mp3', copyA: ['mp3'] },
};

export const SPEEDS = [0.5, 1, 1.5, 2];
export const FPS_OPTIONS = [null, 60, 30, 24, 15];
export const QUALITIES = ['low', 'medium', 'high', 'max'];
export const SIZE_PRESETS = ['original', 2160, 1440, 1080, 720, 480, 360, 'half', 'custom'];

const X264_CRF = { low: 29, medium: 24, high: 20, max: 16 };
const X264_PRESET = { low: 'veryfast', medium: 'veryfast', high: 'fast', max: 'medium' };
const VP9_CRF = { low: 42, medium: 36, high: 31, max: 24 };
const AUDIO_BR = { low: '96k', medium: '128k', high: '192k', max: '256k' };
const MP3_Q = { low: 6, medium: 4, high: 2, max: 0 };
const GIF_COLORS = { low: 64, medium: 128, high: 256, max: 256 };

export const even = (v) => Math.max(2, Math.round(v / 2) * 2);
export const evenDown = (v) => Math.max(2, Math.floor(v / 2) * 2);
const num = (v, digits = 3) => Number(v).toFixed(digits);

// Size of the picture before resizing: the crop, or the whole frame.
export function baseSize(src, spec) {
  return spec.crop ? { width: spec.crop.width, height: spec.crop.height } : { width: src.width, height: src.height };
}

// Output size for a size preset (never upscales; always even).
export function presetSize(base, preset, custom) {
  if (preset === 'custom' && custom) return { width: even(custom.width), height: even(custom.height) };
  if (preset === 'half') return { width: even(base.width / 2), height: even(base.height / 2) };
  if (typeof preset === 'number') {
    const short = Math.min(base.width, base.height);
    if (preset < short) {
      const k = preset / short;
      return { width: even(base.width * k), height: even(base.height * k) };
    }
  }
  return { width: evenDown(base.width), height: evenDown(base.height) };
}

function outputSize(src, spec) {
  return spec.size || presetSize(baseSize(src, spec), 'original');
}

export function trimRange(src, spec) {
  const total = (src.durationMs || 0) / 1000;
  const start = Math.max(0, Math.min(total, spec.trim?.start ?? 0));
  const end = Math.max(start, Math.min(total, spec.trim?.end ?? total));
  return { start, end, total, trimmed: start > 0.001 || end < total - 0.001 };
}

// Parts of the source that stay, in order: the trim range minus the removed parts.
export function keptRanges(src, spec) {
  const { start, end } = trimRange(src, spec);
  const kept = [];
  let from = start;
  for (const cut of [...(spec.cuts || [])].sort((a, b) => a.start - b.start)) {
    if (cut.end <= from || cut.start >= end) continue;
    if (cut.start > from) kept.push({ start: from, end: cut.start });
    from = Math.max(from, cut.end);
  }
  if (from < end || !kept.length) kept.push({ start: Math.min(from, end), end });
  return kept;
}

export const rangesDuration = (ranges) => ranges.reduce((sum, r) => sum + r.end - r.start, 0);

function hasCuts(src, spec) {
  const { start, end } = trimRange(src, spec);
  return (spec.cuts || []).some((c) => c.end > start && c.start < end && c.end > c.start);
}

export function outputDuration(src, spec) {
  return rangesDuration(keptRanges(src, spec)) / (spec.speed || 1);
}

function needsVideoFilters(src, spec) {
  const natural = presetSize(baseSize(src, spec), 'original');
  const size = outputSize(src, spec);
  return !!spec.crop || size.width !== natural.width || size.height !== natural.height || (spec.speed || 1) !== 1 || !!spec.fps;
}

function selectedAudioTracks(src, spec) {
  const index = Number.isInteger(spec.audioTrack) && spec.audioTrack >= 0 ? spec.audioTrack : 0;
  const tracks = src.audioTracks;
  // Track zero selects the mix. Video containers can also keep its two sources.
  if (index === 0 && FORMATS[spec.format].kind === 'video' && tracks?.[0]?.role === 'mix') {
    const mic = tracks.findIndex((a) => a.role === 'mic');
    const system = tracks.findIndex((a) => a.role === 'system');
    if (mic >= 0 && system >= 0) return [0, mic, system];
  }
  return [index];
}

function selectedAudioCodecs(src, spec) {
  return selectedAudioTracks(src, spec).map((i) => src.audioTracks?.[i]?.codec || (i === 0 || !src.audioTracks ? src.audio : null));
}

function canCopyVideo(src, spec) {
  const f = FORMATS[spec.format];
  return f?.kind === 'video' && f.copyV.includes(src.video) && !needsVideoFilters(src, spec) && !hasCuts(src, spec);
}

// Stream copy (fast, keyframe-accurate cuts) is possible when nothing but trimming
// and muting changes and the source codecs fit the target container.
export function canStreamCopy(src, spec) {
  const f = FORMATS[spec.format];
  if (!f || f.kind === 'gif') return false;
  if ((spec.speed || 1) !== 1 || hasCuts(src, spec)) return false;
  const audio = selectedAudioCodecs(src, spec);
  if (f.kind === 'audio') return f.copyA.includes(audio[0]);
  return canCopyVideo(src, spec) && (spec.mute || audio.every((codec) => !codec || f.copyA.includes(codec)));
}

// 'copy' (every stream), 'copyVideo' (only the audio is encoded) or 'encode'.
// `fast` answers for the export without the precise option.
export function exportMode(src, spec, fast = false) {
  if (!fast && spec.precise && trimRange(src, spec).trimmed) return 'encode';
  if (canStreamCopy(src, spec)) return 'copy';
  return canCopyVideo(src, spec) ? 'copyVideo' : 'encode';
}

export const willStreamCopy = (src, spec) => exportMode(src, spec) === 'copy';

// Whether the export would have the same content as the file it is made from.
export function isUntouched(src, spec, file) {
  const { start, end } = trimRange(src, spec);
  return file.toLowerCase().endsWith(`.${FORMATS[spec.format].ext}`) && willStreamCopy(src, spec)
    && start <= 0.001 && end >= (src.durationMs || 0) / 1000 - 0.001
    && (!src.audio || (!spec.mute && !spec.audioTrack));
}

function videoFilterChain(src, spec) {
  const chain = [];
  const c = spec.crop;
  if (c) chain.push(`crop=${evenDown(c.width)}:${evenDown(c.height)}:${Math.round(c.x)}:${Math.round(c.y)}`);
  const base = c ? { width: evenDown(c.width), height: evenDown(c.height) } : { width: src.width, height: src.height };
  const size = outputSize(src, spec);
  if (size.width === evenDown(base.width) && size.height === evenDown(base.height)) {
    if (size.width !== base.width || size.height !== base.height) chain.push(`crop=${size.width}:${size.height}:0:0`); // drop an odd pixel
  } else {
    chain.push(`scale=${size.width}:${size.height}:flags=lanczos`);
  }
  if ((spec.speed || 1) !== 1) chain.push(`setpts=PTS/${spec.speed}`);
  if (spec.fps) chain.push(`fps=${spec.fps}`);
  return chain;
}

// Frame rate of the grid that joins snap to. Screen recordings have a variable rate, and
// their average can be far below the real one, so the probed base rate (tbr) comes first.
function joinRate(src) {
  let rate = src.tbr > 0 && src.tbr <= 240 ? src.tbr : src.fps > 31 ? 60 : 30;
  if (rate < 24) rate *= Math.ceil(24 / rate); // a coarse grid would move the cuts
  const ntsc = Math.round(rate * 1.001);
  return !Number.isInteger(rate) && Math.abs(rate * 1.001 - ntsc) < 0.01 ? { value: ntsc / 1.001, text: `${ntsc}000/1001` } : { value: rate, text: String(rate) };
}

const JOIN_FADE = 0.005; // s, hides the click where the waveform jumps

// Filter graph that joins the kept ranges → [jv] and [ja0], [ja1]… Video is brought to a
// constant rate first and every boundary is a whole frame, so the audio and video of each
// part are equally long and cannot drift apart. `origin` is the input seek position.
function joinGraph(src, ranges, origin, video, tracks) {
  const rate = joinRate(src);
  const parts = ranges
    .map((r) => ({ from: Math.round((r.start - origin) * rate.value), to: Math.round((r.end - origin) * rate.value) }))
    .filter((r) => r.to > r.from);
  const n = parts.length;
  const labels = (name) => parts.map((_, i) => `[${name}_${i}]`).join('');
  const graph = [];
  if (video) {
    graph.push(`[0:v:0]fps=${rate.text}:start_time=0,split=${n}${labels('v')}`);
    parts.forEach((r, i) => graph.push(`[v_${i}]trim=start_frame=${r.from}:end_frame=${r.to},setpts=PTS-STARTPTS[pv_${i}]`));
    graph.push(`${labels('pv')}concat=n=${n}[jv]`);
  }
  tracks.forEach((track, k) => {
    // Fill gaps and a short tail with silence: a missing piece would shift what follows.
    graph.push(`[0:a:${track}]aresample=async=1:first_pts=0,apad,asplit=${n}${labels(`a${k}`)}`);
    parts.forEach((r, i) => {
      const at = (frame) => num(frame / rate.value, 6);
      const fades = [
        ...(i > 0 ? [`afade=t=in:d=${JOIN_FADE}`] : []),
        ...(i < n - 1 ? [`afade=t=out:st=${num((r.to - r.from) / rate.value - JOIN_FADE, 6)}:d=${JOIN_FADE}`] : []),
      ];
      graph.push(`[a${k}_${i}]${[`atrim=start=${at(r.from)}:end=${at(r.to)}`, 'asetpts=PTS-STARTPTS', ...fades].join(',')}[pa${k}_${i}]`);
    });
    graph.push(`${labels(`pa${k}`)}concat=n=${n}:v=0:a=1[ja${k}]`);
  });
  return graph;
}

/**
 * ffmpeg invocations for an export → { passes: [args[]], durationSec, copy }.
 * GIF needs two passes (palettegen → paletteuse) and a temp palette path.
 */
export function buildExportArgs(src, spec, input, output, { palette } = {}) {
  const f = FORMATS[spec.format];
  if (!f) throw new Error(`unknown format ${spec.format}`);
  const ranges = keptRanges(src, spec);
  const { start } = ranges[0];
  const { end } = ranges[ranges.length - 1];
  const joined = ranges.length > 1;
  const trimmed = start > 0.001 || end < (src.durationMs || 0) / 1000 - 0.001;
  const q = QUALITIES.includes(spec.quality) ? spec.quality : 'high';
  const speed = SPEEDS.includes(spec.speed) ? spec.speed : 1;
  const mode = exportMode(src, spec);
  const copy = mode === 'copy';
  const inArgs = [...(start > 0.001 ? ['-ss', num(start)] : []), ...(trimmed ? ['-t', num(end - start)] : []), '-i', input];
  const durationSec = rangesDuration(ranges) / speed;
  const audioOn = !!src.audio && !spec.mute;
  const atempo = speed !== 1 ? ['-af', `atempo=${speed}`] : [];

  // → args that send the video and `tracks` through the joins and then `chain` / `af`.
  const joinArgs = (chain, tracks, af) => {
    const graph = joinGraph(src, ranges, start, !!chain, tracks);
    if (chain) graph.push(`[jv]${chain.join(',') || 'null'}[v]`);
    tracks.forEach((_, k) => graph.push(`[ja${k}]${af || 'anull'}[a${k}]`));
    return ['-filter_complex', graph.join(';'), ...(chain ? ['-map', '[v]'] : []), ...tracks.flatMap((_, k) => ['-map', `[a${k}]`])];
  };

  if (f.kind === 'gif') {
    const chain = videoFilterChain(src, { ...spec, fps: spec.fps || 15 }).join(',') || 'null';
    const colors = GIF_COLORS[q];
    const dither = q === 'low' || q === 'medium' ? 'bayer:bayer_scale=3' : 'bayer:bayer_scale=5';
    if (joined) {
      const graph = `${joinGraph(src, ranges, start, true, []).join(';')};[jv]${chain}`;
      return {
        copy: false,
        durationSec,
        passes: [
          [...inArgs, '-filter_complex', `${graph},palettegen=max_colors=${colors}:stats_mode=diff[p]`, '-map', '[p]', '-frames:v', '1', '-update', '1', palette],
          [...inArgs, '-i', palette, '-filter_complex', `${graph}[v];[v][1:v]paletteuse=dither=${dither}:diff_mode=rectangle[g]`, '-map', '[g]', '-loop', '0', output],
        ],
      };
    }
    return {
      copy: false,
      durationSec,
      passes: [
        [...inArgs, '-vf', `${chain},palettegen=max_colors=${colors}:stats_mode=diff`, '-frames:v', '1', '-update', '1', palette],
        [...inArgs, '-i', palette, '-lavfi', `${chain}[v];[v][1:v]paletteuse=dither=${dither}:diff_mode=rectangle`, '-an', '-loop', '0', output],
      ],
    };
  }

  const tracks = selectedAudioTracks(src, spec);

  if (f.kind === 'audio') {
    if (!src.audio) throw new Error('the video has no audio track');
    const enc = copy ? ['-c:a', 'copy'] : f.a === 'mp3' ? ['-c:a', 'libmp3lame', '-q:a', String(MP3_Q[q])] : ['-c:a', 'aac', '-b:a', AUDIO_BR[q]];
    if (joined) return { copy, durationSec, passes: [[...inArgs, ...joinArgs(null, [tracks[0]], atempo[1]), ...enc, output]] };
    return { copy, durationSec, passes: [[...inArgs, '-vn', '-map', `0:a:${tracks[0]}`, ...(copy ? [] : atempo), ...enc, output]] };
  }

  // Copied video starts at the keyframe before the cut, so the encoded audio has to start there
  // too. It gets its own input: -t would count from that keyframe and end the sound early.
  const preroll = mode === 'copyVideo' && start > 0.001;
  const audioIn = preroll ? ['-noaccurate_seek', '-ss', num(start), '-i', input] : [];
  const maps = ['-map', '0:v:0', ...(audioOn ? tracks.flatMap((i) => ['-map', `${preroll ? 1 : 0}:a:${i}${i === 0 && tracks.length === 1 ? '?' : ''}`]) : ['-an'])];
  // MP4/MOV use handler_name for track labels, while WebM/MKV use title.
  const tags = audioOn && tracks.length > 1 ? tracks.flatMap((i, out) => [
    `-metadata:s:a:${out}`, `title=${src.audioTracks[i].title}`,
    `-metadata:s:a:${out}`, `handler_name=${src.audioTracks[i].title}`,
    `-disposition:a:${out}`, out === 0 ? 'default' : '0',
  ]) : [];
  const a = !audioOn ? [] : f.a === 'opus' ? ['-c:a', 'libopus', '-b:a', AUDIO_BR[q]] : ['-c:a', 'aac', '-b:a', AUDIO_BR[q]];
  let codec;
  if (mode === 'copyVideo') {
    codec = ['-c:v', 'copy', ...(preroll ? ['-af', `atrim=end=${num(end - start)}`] : []), ...a, ...(trimmed ? ['-avoid_negative_ts', 'make_zero'] : [])];
  } else if (copy) {
    codec = ['-c', 'copy', '-avoid_negative_ts', 'make_zero'];
  } else {
    const chain = videoFilterChain(src, spec);
    const v =
      f.v === 'vp9'
        ? ['-c:v', 'libvpx-vp9', '-b:v', '0', '-crf', String(VP9_CRF[q]), '-deadline', 'good', '-cpu-used', '4', '-row-mt', '1', '-pix_fmt', 'yuv420p']
        : ['-c:v', 'libx264', '-preset', X264_PRESET[q], '-crf', String(X264_CRF[q]), '-pix_fmt', 'yuv420p'];
    if (joined) {
      const join = joinArgs(chain, audioOn ? tracks : [], atempo[1]);
      return { copy, durationSec, passes: [[...inArgs, ...join, ...v, ...a, ...tags, ...(f.faststart ? ['-movflags', '+faststart'] : []), output]] };
    }
    codec = [...(chain.length ? ['-vf', chain.join(',')] : []), ...v, ...(audioOn ? atempo : []), ...a];
  }
  return { copy, durationSec, passes: [[...inArgs, ...audioIn, ...maps, ...codec, ...tags, ...(f.faststart ? ['-movflags', '+faststart'] : []), output]] };
}

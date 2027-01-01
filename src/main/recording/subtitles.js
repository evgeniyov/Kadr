'use strict';

const fs = require('fs/promises');
const path = require('path');
const ffmpeg = require('../ffmpeg');
const native = require('../native').subtitles;
const { groupWords, formatSrt } = require('../../renderer/recorder/shared/subtitles.mjs');
const plan = require('../../renderer/recorder/shared/export-plan.mjs');

async function workspace(root) {
  await fs.mkdir(root, { recursive: true });
  return fs.mkdtemp(path.join(root, 'subtitles-'));
}

// The microphone alone is easier to recognise than the mix.
function sourceTrack(src, index) {
  if (index === 0 && src.audioTracks?.[0].role === 'mix') {
    const mic = src.audioTracks.findIndex((track) => track.role === 'mic');
    if (mic >= 0) return mic;
  }
  return index;
}

async function generate(file, src, dir, { language, download, audioTrack, job }, { signal, onProgress, transcribe = native.transcribe }) {
  const audio = path.join(dir, 'speech.wav');
  const duration = src.durationMs / 1000;
  const recognize = async (track) => {
    onProgress({ phase: 'prepare', fraction: 0 });
    await ffmpeg.run([
      '-i', file, '-vn', '-map', `0:a:${track}`, '-af', 'aresample=async=1:first_pts=0',
      '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', audio,
    ], {
      signal,
      onStderr(line) {
        const elapsed = ffmpeg.parseTime(line);
        if (elapsed !== null && duration > 0) onProgress({ phase: 'prepare', fraction: Math.min(1, elapsed / duration) });
      },
    });
    const words = await transcribe({ path: audio, language, download, job }, { signal, onProgress });
    return groupWords(words, duration);
  };
  const voice = sourceTrack(src, audioTrack);
  const cues = await recognize(voice);
  // Nobody spoke into the microphone: the speech may be in the computer's sound.
  return cues.length || voice === audioTrack ? cues : recognize(audioTrack);
}

async function renderOverlay(dir, src, spec, cues, signal, render = native.renderImage) {
  const { width, height: videoHeight } = plan.presetSize(plan.baseSize(src, spec), spec.size ? 'custom' : 'original', spec.size);
  const height = plan.evenDown(videoHeight * 0.32);
  const manifest = ['ffconcat version 1.0'];
  const images = new Map();
  async function image(text) {
    if (!images.has(text)) {
      signal.throwIfAborted();
      const name = `${images.size}.png`;
      await render({ path: path.join(dir, name), width, height, text });
      images.set(text, name);
    }
    return images.get(text);
  }
  function frame(name, ms) {
    manifest.push(`file '${name}'`, 'option framerate 1000', `duration ${(ms / 1000).toFixed(3)}`);
  }
  const blank = await image('');
  let time = 0;
  for (const { startMs, endMs, text } of cues) {
    if (startMs > time) frame(blank, startMs - time);
    frame(await image(text), endMs - startMs);
    time = endMs;
  }
  frame(blank, 1);
  const input = path.join(dir, 'overlay.ffconcat');
  await fs.writeFile(input, manifest.join('\n') + '\n', { mode: 0o600 });
  return input;
}

// `own` holds the files this editor wrote: exporting over the same video again replaces its
// subtitles. Any other .srt stays, and the new one gets a number.
async function saveSidecar(video, cues, own = new Set()) {
  const ext = path.extname(video);
  const base = video.slice(0, -ext.length);
  const contents = formatSrt(cues);
  for (let i = 1; ; i++) {
    const file = `${base}${i === 1 ? '' : ` (${i})`}.srt`;
    let handle;
    try {
      handle = await fs.open(file, own.has(file) ? 'w' : 'wx');
    } catch (error) {
      if (error.code === 'EEXIST') continue;
      throw error;
    }
    try {
      await handle.writeFile(contents);
      await handle.close();
      own.add(file);
      return file;
    } catch (error) {
      await handle.close().catch(() => {});
      await fs.unlink(file).catch(() => {});
      throw error;
    }
  }
}

module.exports = { workspace, generate, renderOverlay, saveSidecar, locales: () => native.locales() };

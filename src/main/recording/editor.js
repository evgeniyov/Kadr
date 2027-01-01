'use strict';
// Video editor / exporter windows (also used as the post-recording result window)
// and kadr:// URLs for arbitrary video files.

const fs = require('fs');
const path = require('path');
const { BrowserWindow, dialog, shell } = require('electron');
const ctx = require('../context');
const ffmpeg = require('../ffmpeg');
const post = require('./post');
const ui = require('./windows');
const plan = require('../../renderer/recorder/shared/export-plan.mjs');
const { sanitizeSpec } = require('./export-spec');
const subtitles = require('./subtitles');
const { VIDEO_EXT_SET } = require('../media-types');

const editors = new Map(); // webContents.id → { win, file, raw, job: AbortController | null }
const linksByOwner = new Map(); // webContents.id → Set<link path>

const t = (k, v) => ctx.t(k, v);
const unlinkQuiet = (f) => f && fs.promises.unlink(f).catch(() => {});
const videosDir = () => path.join(ctx.paths.tmp, 'videos');

// ---- kadr:// URLs for files outside userData ------------------------------------
// The protocol only serves userData, so the file is exposed through a symlink
// (hard link as a fallback on Windows without symlink rights) that lives as long as
// the renderer that asked for it. Range requests pass through net.fetch → seeking works.
function videoUrl(file, owner) {
  const ext = path.extname(file).toLowerCase();
  if (!VIDEO_EXT_SET.has(ext) || !fs.existsSync(file)) return null;
  fs.mkdirSync(videosDir(), { recursive: true });
  const link = path.join(videosDir(), `${ctx.newId()}${ext}`);
  let made = false;
  for (const make of [() => fs.symlinkSync(file, link, 'file'), () => fs.linkSync(file, link)]) {
    try {
      make();
      made = true;
      break;
    } catch {
      /* try the next way */
    }
  }
  if (!made) return null;
  if (owner) {
    let set = linksByOwner.get(owner.id);
    if (!set) {
      set = new Set();
      linksByOwner.set(owner.id, set);
      const id = owner.id;
      owner.once('destroyed', () => {
        for (const l of linksByOwner.get(id) || []) unlinkQuiet(l);
        linksByOwner.delete(id);
      });
    }
    set.add(link);
  }
  return ctx.dataUrl(link);
}

// ---- editor windows ----------------------------------------------------------------

async function describe(file) {
  const [info, st] = await Promise.all([post.probe(file), fs.promises.stat(file)]);
  return { file, name: path.basename(file), size: st.size, ...info };
}

// fresh: Kadr saved this recording by itself a moment ago, so "Save as" decides where it stays.
async function openVideoEditor(filePath, { raw = false, fresh = false } = {}) {
  const file = path.resolve(String(filePath || ''));
  let info;
  try {
    info = await describe(file);
  } catch (err) {
    info = null;
    console.error('[recorder] cannot open video', file, err.message);
  }
  if (!info?.video) {
    ctx.notify(t('recorder.editor.openFailed'), path.basename(file));
    return null;
  }
  const win = ui.createEditor({ ...info, raw, platform: process.platform });
  ctx.grantPath(win.webContents, file);
  const id = win.webContents.id;
  editors.set(id, { win, file, raw, fresh, original: null, job: null, sidecars: new Set() });
  win.on('closed', () => {
    const ed = editors.get(id);
    ed?.job?.abort();
    editors.delete(id);
    if (ed?.original) discardOriginal(ed.original);
  });
  return win;
}

// The full recording behind an edited "Save as". It can be restored from the Trash.
const discards = new Set(); // quitting waits for these
function discardOriginal(file) {
  const job = moveToTrash(file).finally(() => discards.delete(job));
  discards.add(job);
}
const pendingDiscards = () => (discards.size ? Promise.all(discards) : null);

async function moveToTrash(file) {
  try {
    await shell.trashItem(file);
    await ctx.modules.library?.removeRecording(file);
  } catch (err) {
    console.warn('[recorder] the original recording stays', err.message);
  }
}

function editorOf(sender) {
  return editors.get(sender.id) || null;
}

// ---- export --------------------------------------------------------------------------

// Also true for another spelling of the name on a disk that ignores case, and for links.
async function isSameFile(a, b) {
  const [x, y] = await Promise.all([a, b].map((f) => fs.promises.stat(f, { bigint: true }).catch(() => null)));
  return path.resolve(a) === path.resolve(b) || (!!x && !!y && x.ino === y.ino && x.dev === y.dev);
}

async function chooseTarget(sender, ed, format, target, untouched) {
  const f = plan.FORMATS[format];
  const dir = path.dirname(ed.file);
  const base = path.basename(ed.file, path.extname(ed.file));
  if (target === 'replace') {
    if (path.extname(ed.file).slice(1).toLowerCase() !== f.ext) return { error: 'replace-format' };
    return { final: ed.file, replace: true };
  }
  const copyBase = `${base} ${t('recorder.editor.suffix')}`;
  if (target !== 'saveAs') return { copyTo: { dir, base: copyBase, ext: f.ext } };
  const suggested = untouched ? path.join(dir, `${base}.${f.ext}`) : ctx.uniquePath(dir, copyBase, f.ext);
  const res = await dialog.showSaveDialog(BrowserWindow.fromWebContents(sender), {
    defaultPath: suggested,
    filters: [{ name: f.label, extensions: [f.ext] }],
  });
  if (res.canceled || !res.filePath) return { cancelled: true };
  const final = path.extname(res.filePath) ? res.filePath : `${res.filePath}.${f.ext}`;
  return { final, replace: await isSameFile(final, ed.file) };
}

async function publishCopy(tmp, { dir, base, ext }, signal) {
  for (let i = 1; ; i++) {
    signal.throwIfAborted();
    const name = i === 1 ? base : `${base} (${i})`;
    const file = path.join(dir, `${name}.${ext}`);
    try {
      // A hard link publishes the complete file atomically and fails if the name is taken.
      // Filesystems without hard links still get an exclusive copy.
      await fs.promises.link(tmp, file).catch((err) => {
        if (!['ENOTSUP', 'ENOSYS', 'EPERM', 'EACCES', 'EMLINK'].includes(err.code)) throw err;
        signal.throwIfAborted();
        return fs.promises.copyFile(tmp, file, fs.constants.COPYFILE_EXCL);
      });
      return file;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
  }
}

// Dozens of cuts can outgrow the Windows command line: ffmpeg reads a long graph from a file.
async function graphToFile(args, file) {
  const i = args.indexOf('-filter_complex') + 1;
  if (!i || args[i].length < 8000) return args;
  await fs.promises.writeFile(file, args[i]);
  return args.with(i - 1, '-/filter_complex').with(i, file);
}

async function generateSubtitles(sender, options) {
  const ed = editorOf(sender);
  if (!ed?.file || process.platform !== 'darwin') return { error: 'unsupported' };
  if (ed.job || ed.loading || ed.deleting) return { error: 'busy' };
  if (!['ru', 'en'].includes(options?.language)) return { error: 'unsupported' };
  const ac = new AbortController();
  ed.job = ac;
  ed.subtitleJob = true;
  let dir;
  try {
    const src = await post.probe(ed.file);
    if (!src.audio) return { error: 'no-audio' };
    const locales = await subtitles.locales();
    if (!locales[options.language]) return { error: 'unsupported' };
    if (locales[options.language] === 'download' && options.download !== true) return { error: 'model-required' };
    ac.signal.throwIfAborted();
    dir = await subtitles.workspace(ctx.paths.tmp);
    const onProgress = ({ phase, fraction }) => {
      if (!sender.isDestroyed() && !ac.signal.aborted) sender.send('recorder:subtitle-progress', { phase, fraction });
    };
    const cues = await subtitles.generate(ed.file, src, dir, {
      language: options.language,
      download: options.download === true,
      audioTrack: src.audioTracks?.[options.audioTrack] ? options.audioTrack : 0,
      job: ctx.newId(),
    }, { signal: ac.signal, onProgress });
    ac.signal.throwIfAborted();
    return { cues };
  } catch (error) {
    if (ac.signal.aborted || error.code === 'CANCELLED') return { cancelled: true };
    return { error: ({ UNSUPPORTED: 'unsupported', BUSY: 'busy', MODEL_REQUIRED: 'model-required', MODEL_FAILED: 'model-failed' })[error.code] || 'failed' };
  } finally {
    if (dir) await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
    ed.subtitleJob = false;
    ed.job = null;
  }
}

async function exportSubtitleFile(sender, video, cues) {
  if (!cues.length) return {};
  try {
    const subtitlePath = await subtitles.saveSidecar(video, cues, editorOf(sender)?.sidecars);
    ctx.grantPath(sender, subtitlePath);
    return { subtitlePath };
  } catch {
    return { subtitleError: true };
  }
}

async function runExport(sender, rawSpec, target) {
  const ed = editorOf(sender);
  if (!ed?.file) return { error: 'gone' };
  if (ed.job || ed.loading || ed.deleting) return { error: 'busy' };
  const ac = new AbortController();
  ed.job = ac;
  let tmp;
  let palette;
  let graph;
  let clickMetadata;
  let subtitleDir;
  try {
    const spec = sanitizeSpec(rawSpec);
    if (process.platform !== 'darwin' || plan.FORMATS[spec.format].kind === 'audio') {
      spec.subtitles = [];
      spec.burnSubtitles = false;
    }
    const src = await post.probe(ed.file);
    ac.signal.throwIfAborted();
    if (spec.audioTrack > 0 && !src.audioTracks?.[spec.audioTrack]) return { error: 'failed', message: t('recorder.error.audioTrack') };
    if (plan.FORMATS[spec.format].kind === 'audio' && !src.audio) return { error: 'no-audio' };
    const cues = plan.subtitleTimeline(src, spec);
    spec.burnSubtitles &&= cues.length > 0;
    const untouched = ed.fresh && plan.isUntouched(src, spec, ed.file);
    const dest = await chooseTarget(sender, ed, spec.format, target, untouched);
    ac.signal.throwIfAborted();
    if (dest.error || dest.cancelled) return dest;

    const moves = ed.fresh && target === 'saveAs' && !dest.replace && plan.FORMATS[spec.format].kind === 'video';
    if (moves && untouched) {
      const from = ed.file;
      await post.moveFile(from, dest.final);
      Object.assign(ed, { file: dest.final, fresh: false, original: null });
      ctx.grantPath(sender, dest.final);
      ctx.modules.library?.moveRecording(from, dest.final).catch((err) => console.warn('[recorder] library entry not moved', err));
      return { path: dest.final, name: path.basename(dest.final), size: (await fs.promises.stat(dest.final)).size, moved: true, ...src, ...await exportSubtitleFile(sender, dest.final, cues) };
    }

    // Encode next to the destination on the same volume, hidden while in progress.
    const dir = dest.copyTo?.dir ?? path.dirname(dest.final);
    const base = dest.copyTo?.base ?? path.basename(dest.final);
    tmp = path.join(dir, `.${base}.kadr-${ctx.newId()}.part.${plan.FORMATS[spec.format].ext}`);
    palette = path.join(ctx.paths.tmp, `palette-${ctx.newId()}.png`);
    graph = path.join(ctx.paths.tmp, `graph-${ctx.newId()}.txt`);
    const start = plan.trimRange(src, spec).start;
    const copied = src.clicks?.length && start > 0.001 && plan.exportMode(src, spec) !== 'encode';
    const clicks = plan.exportedClicks(src, spec, copied ? await post.keyframeBefore(ed.file, start) : null);
    if (src.clicks?.length) clickMetadata = path.join(ctx.paths.tmp, `clicks-${ctx.newId()}.txt`);
    let subtitleInput;
    if (spec.burnSubtitles) {
      subtitleDir = await subtitles.workspace(ctx.paths.tmp);
      subtitleInput = await subtitles.renderOverlay(subtitleDir, src, spec, cues, ac.signal)
        .catch(() => { throw Object.assign(new Error('subtitle overlay failed'), { overlay: true }); });
    }
    const { passes, durationSec, copy } = plan.buildExportArgs(src, spec, ed.file, tmp, { palette, subtitleInput });
    for (let i = 0; i < passes.length; i++) {
      // GIF: the palette pass is ~15% of the work.
      const [from, to] = passes.length === 2 ? (i === 0 ? [0, 0.15] : [0.15, 1]) : [0, 1];
      let last = -1;
      const pass = clickMetadata && i === passes.length - 1
        ? await post.withClickMetadata(passes[i], clickMetadata, clicks)
        : passes[i];
      await ffmpeg.run(await graphToFile(pass, graph), {
        signal: ac.signal,
        onStderr: (line) => {
          const sec = ffmpeg.parseTime(line);
          if (sec == null || sender.isDestroyed()) return;
          const p = from + (to - from) * Math.min(1, durationSec > 0 ? sec / durationSec : 0);
          if (p - last >= 0.005) sender.send('recorder:export-progress', (last = p));
        },
      });
      ac.signal.throwIfAborted();
      if (!sender.isDestroyed()) sender.send('recorder:export-progress', to);
    }
    const out = await post.probe(tmp);
    ac.signal.throwIfAborted();
    const kind = plan.FORMATS[spec.format].kind;
    if (kind === 'audio' ? !out.audio : !out.video) throw new Error('the exported file is empty');
    let file = dest.final;
    if (dest.copyTo) file = await publishCopy(tmp, dest.copyTo, ac.signal);
    else await fs.promises.rename(tmp, file);
    const sidecar = await exportSubtitleFile(sender, file, cues);
    ctx.grantPath(sender, file);
    const size = (await fs.promises.stat(file)).size;
    if (dest.replace) {
      Object.assign(ed, { raw: false, original: null });
      ctx.modules.library?.refreshRecording(file, out).catch((err) => console.warn('[recorder] library entry not refreshed', err));
    }
    if (moves) {
      // More versions may follow, so the full recording goes only when the window closes.
      ed.original = ed.file;
      ctx.modules.library?.addRecording(file, out).catch((err) => console.warn('[recorder] export not in the library', err));
    }
    return { path: file, name: path.basename(file), size, ...sidecar, replaced: !!dest.replace, copy, original: ed.original && path.basename(ed.original), ...out };
  } catch (err) {
    if (ac.signal.aborted) return { cancelled: true };
    if (err.overlay) return { error: 'subtitle-overlay' };
    console.error('[recorder] export failed', err);
    return { error: 'failed', message: String(err.message || err).slice(0, 300) };
  } finally {
    await Promise.all([tmp, palette, graph, clickMetadata].map(unlinkQuiet));
    if (subtitleDir) await fs.promises.rm(subtitleDir, { recursive: true, force: true }).catch(() => {});
    ed.job = null;
  }
}

async function deleteCurrent(sender) {
  const ed = editorOf(sender);
  if (!ed?.file || ed.loading || ed.deleting) return false;
  ed.deleting = true;
  ed.job?.abort();
  try {
    await shell.trashItem(ed.file);
    ed.file = null;
    return true;
  } catch (err) {
    console.error('[recorder] trash failed', err);
    return false;
  } finally {
    ed.deleting = false;
  }
}

function register() {
  const { handle } = ctx;
  // Generic: a kadr:// URL that plays a local video file (symlink in tmp/videos).
  handle('recorder:video-url', (e, file) => videoUrl(ctx.assertPath(e.sender, file), e.sender));
  handle('recorder:open-editor', (e, file) => openVideoEditor(ctx.assertPath(e.sender, file)).then((w) => !!w));
  handle('recorder:editor-open', async (e, file) => {
    const ed = editorOf(e.sender);
    if (!ed || ed.job || ed.loading || ed.deleting || typeof file !== 'string') return { error: 'busy' };
    // Reserve the document before probing. Otherwise an export can begin with
    // the old metadata and continue with a newly assigned input path.
    ed.loading = true;
    try {
      ctx.assertPath(e.sender, file);
      const info = await describe(path.resolve(file));
      if (editorOf(e.sender) !== ed || e.sender.isDestroyed()) return { error: 'gone' };
      if (!info.video) return { error: 'not-video' };
      if (ed.original) discardOriginal(ed.original);
      Object.assign(ed, { file: info.file, raw: false, fresh: false, original: null });
      return info;
    } catch {
      return { error: 'not-video' };
    } finally {
      ed.loading = false;
    }
  });
  handle('recorder:editor-info', async (e) => {
    const ed = editorOf(e.sender);
    return ed?.file ? { ...(await describe(ed.file).catch(() => ({}))), raw: ed.raw } : null;
  });
  handle('recorder:subtitle-locales', (e) => editorOf(e.sender) ? subtitles.locales().catch(() => ({})) : {});
  handle('recorder:subtitle-generate', (e, options) => generateSubtitles(e.sender, options));
  handle('recorder:subtitle-cancel', (e) => {
    const ed = editorOf(e.sender);
    if (ed?.subtitleJob) ed.job?.abort();
  });
  handle('recorder:export', (e, spec, target) => runExport(e.sender, spec, target));
  handle('recorder:keep-original', (e) => {
    const ed = editorOf(e.sender);
    if (ed) Object.assign(ed, { fresh: false, original: null });
  });
  handle('recorder:export-cancel', (e) => editorOf(e.sender)?.job?.abort());
  handle('recorder:delete', (e) => deleteCurrent(e.sender));
  handle('recorder:file-exists', (e) => {
    const f = editorOf(e.sender)?.file;
    return !!f && fs.existsSync(f);
  });
  // Links from a previous run are stale.
  fs.promises.rm(videosDir(), { recursive: true, force: true }).catch(() => {});
}

module.exports = { register, openVideoEditor, pendingDiscards };

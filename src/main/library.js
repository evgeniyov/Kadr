'use strict';
// Library: every screenshot is kept (if enabled) with a thumbnail and recognised text
// for search. Recordings are entries that point to the video in the user's folder.

const fs = require('fs');
const { readJson, writeJson, writeFileAtomic, writeFileAtomicSync } = require('./atomic-file');
const path = require('path');
const { nativeImage, shell, screen } = require('electron');
const clip = require('./clip');
const ffmpeg = require('./ffmpeg');
const { VIDEO_EXT_SET } = require('./media-types');
const ctx = require('./context');
const layerFiles = require('./library-layers');
const { toBuffer, startDrag } = require('./basics');

const dir = ctx.paths.library;
const searchDateFormats = ['ru-RU', 'en-US'].map((locale) => new Intl.DateTimeFormat(locale));
const indexFile = path.join(dir, 'index.json');
let items = [];
let saveTimer = null;
const ocrQueue = new Map();
let ocrTimer = null;
let ocrRunning = false;
const pendingOperations = new Set();
let mutationVersion = 0;
// Deleted items stay in `items` (and in the index) with a `deleted` time until their
// files are gone, so neither a crash nor the orphan recovery in load() brings them back.
const UNDO_MS = 8000;
const undoBatches = new Map(); // batch id → { ids, timer }
let missing = new Set(); // ids of recordings whose video was moved or deleted
let checkingFiles = false;
let checkAgain = false;

const updateChains = new Map();
let saveChain = Promise.resolve();
// Index paths must identify the item's own generated files. A malformed thumb
// must never alias an original PNG or the index during repair/deletion.
// Recordings keep the same shape (their id.png never exists) plus `video`, the path of
// the user's file: versions without recordings accept the index and skip these entries.
const validItems = (data) => Array.isArray(data) && data.every((it) => it &&
  typeof it.id === 'string' && /^[a-z0-9-]+$/i.test(it.id) &&
  it.file === `${it.id}.png` && it.thumb === `${it.id}.thumb.jpg` &&
  (it.video === undefined || (typeof it.video === 'string' && path.isAbsolute(it.video) &&
    VIDEO_EXT_SET.has(path.extname(it.video).toLowerCase()))));

function load() {
  const loaded = readJson(indexFile, validItems);
  items = (loaded.data || []).filter((it) => (it.deleted ? !finishDelete(it) : it.video || fs.existsSync(path.join(dir, it.file))));
  for (const it of items) {
    if (it.video || it.deleted) continue;
    const thumb = path.join(dir, it.thumb);
    if (it.updating || !fs.existsSync(thumb)) {
      // The new pixels may be in place already, with a backdrop of their own.
      if (it.updating) Object.assign(it, { text: '', edited: true });
      // Interrupted redaction must never show an older thumbnail than its PNG.
      try {
        fs.rmSync(thumb, { force: true });
        const img = nativeImage.createFromPath(path.join(dir, it.file));
        if (!img.isEmpty()) {
          writeFileAtomicSync(thumb, makeThumb(img));
          Object.assign(it, img.getSize());
        }
      } catch (e) { console.warn('[library] thumbnail recovery failed', e.message); }
    }
    delete it.updating;
  }
  // A crash can leave a completely valid but older index: pixels are committed
  // before the debounced index save. Look for orphans on every startup.
  const names = fs.readdirSync(dir);
  {
    const known = new Set(items.map((it) => it.file));
    for (const name of names) {
      if (!/^[a-z0-9-]+\.png$/i.test(name) || known.has(name)) continue;
      const file = path.join(dir, name);
      const st = fs.lstatSync(file);
      if (!st.isFile()) continue;
      const id = name.slice(0, -4);
      const img = nativeImage.createFromPath(file);
      if (img.isEmpty()) continue;
      const { width, height } = img.getSize();
      const thumb = `${id}.thumb.jpg`;
      if (!fs.existsSync(path.join(dir, thumb))) fs.writeFileSync(path.join(dir, thumb), makeThumb(img), { flag: 'wx' });
      items.push({ id, file: name, thumb, created: st.mtimeMs, width, height, scale: 1, source: 'recovered', text: '', version: 0 });
    }
    items.sort((a, b) => b.created - a.created);
  }
  layerFiles.removeStrays(dir, names, new Set(items.filter(hasLayers).map((it) => it.id)));
}

// Layers belong to one version of the pixels. An older Kadr replaces the image, moves the
// version on and leaves both the mark and the files behind.
const hasLayers = (it) => it.layers === (it.version || 0);

// A deletion that the previous run did not finish. Returns false if a file is still there.
function finishDelete(it) {
  try {
    layerFiles.removeSync(dir, it.id);
    for (const f of [it.file, it.thumb]) fs.rmSync(path.join(dir, f), { force: true });
    return true;
  } catch (e) {
    console.warn('[library] cannot remove a deleted item yet', e.message);
    return false;
  }
}

function flush() {
  clearTimeout(saveTimer);
  saveTimer = null;
  const snapshot = structuredClone(items);
  const job = saveChain.catch(() => {}).then(() => writeJson(indexFile, snapshot));
  saveChain = job;
  return job;
}
// A quit barrier is separate from flush: image updates call flush themselves.
function trackOperation(job) {
  mutationVersion++;
  pendingOperations.add(job);
  job.finally(() => pendingOperations.delete(job)).catch(() => {});
  return job;
}
// OCR stays in the background: quitting must never start or await native recognition.
async function flushForQuit() {
  await purgeDeleted();
  for (;;) {
    if (pendingOperations.size) {
      await Promise.all([...pendingOperations]);
      continue;
    }
    const version = mutationVersion;
    await flush();
    // Work may arrive (and even finish) while the final index is being written.
    if (version === mutationVersion && !pendingOperations.size) return;
  }
}
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => flush().catch((e) => console.error('[library] save failed', e)), 200);
}

function broadcast() {
  for (const w of ctx.windowsOfKind('library')) w.webContents.send('library:changed');
}

function makeThumb(img) {
  const { width, height } = img.getSize();
  const w = Math.min(480, width);
  return img.resize({ width: w, height: Math.max(1, Math.round((height * w) / width)), quality: 'good' }).toJPEG(80);
}

function publicItem(it) {
  const thumbUrl = `${ctx.dataUrl(path.join(dir, it.thumb))}?v=${it.version || 0}`;
  if (it.video) return { ...it, path: it.video, name: path.basename(it.video), thumbUrl, missing: missing.has(it.id) };
  return {
    ...it,
    path: path.join(dir, it.file),
    url: `${ctx.dataUrl(path.join(dir, it.file))}?v=${it.version || 0}`,
    thumbUrl,
  };
}

async function removeFiles(it) {
  await layerFiles.remove(dir, it.id);
  await Promise.all([it.file, it.thumb].map((f) => fs.promises.unlink(path.join(dir, f)).catch((e) => {
    if (e.code !== 'ENOENT') throw e;
  })));
}

function mutateItem(id, task) {
  const previous = updateChains.get(id) || Promise.resolve();
  const job = previous.catch(() => {}).then(task);
  updateChains.set(id, job);
  job.finally(() => { if (updateChains.get(id) === job) updateChains.delete(id); }).catch(() => {});
  return trackOperation(job);
}
// A full disk must not stop a deletion: it is what frees the space.
const flushSafe = () => flush().catch((e) => console.error('[library] save failed', e));

// Hide items at once. Their files stay until removeIds().
async function markDeleted(list) {
  for (const it of list) {
    it.deleted = Date.now();
    ocrQueue.delete(it.id);
  }
  broadcast();
  await flushSafe();
}

async function removeIds(ids) {
  const wanted = new Set(ids);
  const doomed = items.filter((it) => wanted.has(it.id));
  if (!doomed.length) return;
  const visible = doomed.filter((it) => !it.deleted);
  if (visible.length) await markDeleted(visible);
  await Promise.all(doomed.map((it) => mutateItem(it.id, async () => {
    it.version = (it.version || 0) + 1;
    try {
      await removeFiles(it);
    } catch (e) {
      console.warn('[library] cannot remove files, will retry on next start', e.message);
      return;
    }
    items = items.filter((x) => x !== it);
  })));
  await flushSafe();
}

// ---- Deleting with undo ----------------------------------------------------

async function deleteWithUndo(ids) {
  const wanted = new Set([].concat(ids));
  const list = items.filter((it) => !it.deleted && wanted.has(it.id));
  if (!list.length) return null;
  const batch = ctx.newId();
  // A little longer than the toast, so that a last-moment click still works.
  const timer = setTimeout(() => purgeDeleted(batch), UNDO_MS + 500);
  undoBatches.set(batch, { ids: list.map((it) => it.id), timer });
  const result = { batch, count: list.length, videosKept: list.some((it) => it.video && !missing.has(it.id)), ms: UNDO_MS };
  await trackOperation(markDeleted(list));
  return result;
}

// Returns the number of restored items: 0 when it is too late.
async function undoDelete(batch) {
  const entry = undoBatches.get(batch);
  if (!entry) return 0;
  clearTimeout(entry.timer);
  undoBatches.delete(batch);
  const list = items.filter((it) => it.deleted && entry.ids.includes(it.id));
  for (const it of list) {
    delete it.deleted;
    if (!it.text) queueOcr(it.id);
  }
  broadcast();
  await trackOperation(flushSafe());
  return list.length;
}

// Remove the files of one batch, or of every pending deletion.
function purgeDeleted(batch) {
  const batches = batch ? [batch] : [...undoBatches.keys()];
  const ids = batches.flatMap((key) => {
    const entry = undoBatches.get(key);
    clearTimeout(entry?.timer);
    undoBatches.delete(key);
    return entry?.ids || [];
  });
  return ids.length ? trackOperation(removeIds(ids)) : Promise.resolve();
}

function clearAll() {
  const ids = items.map((it) => it.id);
  for (const { timer } of undoBatches.values()) clearTimeout(timer);
  undoBatches.clear();
  return removeIds(ids);
}

async function prune(protectedId) {
  const { maxItems, keepDays } = ctx.settings.get('library');
  const now = Date.now();
  const kept = items.filter((it) => !it.deleted && !it.favorite);
  const candidates = kept.filter((it) => it.id !== protectedId);
  const reserved = kept.length - candidates.length;
  const drop = [];
  candidates.forEach((it, i) => {
    const tooOld = keepDays > 0 && now - it.created > keepDays * 86400000;
    const tooMany = maxItems > 0 && i >= Math.max(1, maxItems - reserved);
    if (tooOld || tooMany) drop.push(it);
  });
  if (drop.length) {
    await removeIds(drop.map((it) => it.id));
  }
}

// Add a capture. Returns { id, path }.
// Where add(…, { id }) will store the image (known before the PNG is written).
function pathFor(id) {
  return path.join(dir, `${id}.png`);
}

function reserve(id) {
  let resolveCommit;
  const gate = new Promise((resolve) => { resolveCommit = resolve; });
  let settled = false;
  const finish = (task) => {
    if (settled) return Promise.resolve(null);
    settled = true;
    resolveCommit(task);
    return job;
  };
  const job = mutateItem(id, async () => {
    const task = await gate;
    return task ? task() : null;
  });
  return {
    commit: (pngData, meta = {}) => finish(() => addCapture(pngData, meta, { id })),
    abort: () => finish(null),
  };
}

function add(pngData, meta = {}, options = {}) {
  return trackOperation(addCapture(pngData, meta, options));
}
async function addCapture(pngData, meta = {}, { id = ctx.newId(), protectedId, edited, layers } = {}) {
  const png = toBuffer(pngData);
  const img = nativeImage.createFromBuffer(png);
  if (img.isEmpty()) throw new Error('invalid image');
  const { width, height } = img.getSize();
  const it = {
    id,
    file: `${id}.png`,
    thumb: `${id}.thumb.jpg`,
    created: Date.now(),
    width,
    height,
    scale: meta.scale || 1,
    source: meta.source || 'area',
    appName: meta.appName || '',
    windowTitle: meta.windowTitle || '',
    text: '',
    version: 0,
    ...(edited && { edited }),
  };
  await writeFileAtomic(path.join(dir, it.file), png);
  await writeFileAtomic(path.join(dir, it.thumb), makeThumb(img));
  await storeLayers(it, layers);
  items.unshift(it);
  await prune(protectedId);
  save();
  broadcast();
  queueOcr(id);
  return { id, path: path.join(dir, it.file) };
}

// ---- Recordings --------------------------------------------------------------

// Draw the thumbnail from a frame near the start (the very first one is often blank).
async function makePoster(file, it) {
  const thumb = path.join(dir, it.thumb);
  const png = path.join(ctx.paths.tmp, `poster-${it.id}.png`);
  try {
    // After a replaced export the old frame may show what the user has cut out.
    await fs.promises.rm(thumb, { force: true });
    const at = Math.min(1000, (it.durationMs || 0) / 2) / 1000;
    await ffmpeg.run(['-ss', at.toFixed(3), '-i', file, '-frames:v', '1', '-vf', "scale='min(480,iw)':-2", png],
      { signal: AbortSignal.timeout(10000) });
    const img = nativeImage.createFromPath(png);
    if (!img.isEmpty()) await writeFileAtomic(thumb, makeThumb(img));
  } catch (e) {
    console.warn('[library] no poster for a recording', e.message);
  } finally {
    await fs.promises.unlink(png).catch(() => {});
  }
}

const videoInfo = ({ width, height, durationMs } = {}) => ({ width: width || 0, height: height || 0, durationMs: durationMs || 0 });

// Add an entry for a saved recording. The video itself is never copied, moved or deleted.
const adding = new Map(); // video → its running addVideo()
function addRecording(file, info) {
  if (!ctx.settings.get('library.enabled')) return Promise.resolve(null);
  const video = path.resolve(file);
  const job = addVideo(video, info).finally(() => adding.delete(video));
  adding.set(video, job);
  return trackOperation(job);
}
// The entry of a new recording appears only after its poster is drawn.
const added = (video) => adding.get(video)?.catch(() => {});
async function addVideo(video, info) {
  const id = ctx.newId();
  const it = {
    id,
    file: `${id}.png`,
    thumb: `${id}.thumb.jpg`,
    video,
    created: Date.now(),
    ...videoInfo(info),
    source: 'recording',
    text: '',
    version: 0,
  };
  await makePoster(video, it);
  // An older entry for the same path pointed to a file that has since been replaced.
  await removeIds(items.filter((x) => x.video === video).map((x) => x.id));
  items.unshift(it);
  await prune();
  save();
  broadcast();
  return { id };
}

// The video editor replaced the file in place.
function refreshRecording(file, info) {
  const it = items.find((x) => x.video === path.resolve(file));
  if (!it) return Promise.resolve();
  return mutateItem(it.id, async () => {
    Object.assign(it, videoInfo(info), { version: (it.version || 0) + 1 });
    await makePoster(it.video, it);
    save();
    broadcast();
  });
}

// "Save as" moved the video of a new recording.
async function moveRecording(from, to) {
  await added(path.resolve(from));
  const it = items.find((x) => x.video === path.resolve(from));
  if (!it) return;
  await mutateItem(it.id, async () => {
    const video = path.resolve(to);
    await removeIds(items.filter((x) => x !== it && x.video === video).map((x) => x.id));
    it.video = video;
    save();
    checkFiles();
    broadcast();
  });
}

async function removeRecording(file) {
  const video = path.resolve(file);
  await added(video);
  await trackOperation(removeIds(items.filter((x) => x.video === video).map((x) => x.id)));
}

const isFile = (file) => fs.promises.stat(file).then((st) => st.isFile(), () => false);

// In the background: a disconnected network disk must not block the list.
async function checkFiles() {
  checkAgain = true; // a check that is already running may have passed the changed file
  if (checkingFiles) return;
  checkingFiles = true;
  while (checkAgain) {
    checkAgain = false;
    const gone = new Set();
    for (const it of items) if (it.video && !it.deleted && !(await isFile(it.video))) gone.add(it.id);
    const changed = gone.size !== missing.size || [...gone].some((id) => !missing.has(id));
    missing = gone;
    if (changed) broadcast();
  }
  checkingFiles = false;
}

// Returns whether the video was there to act on.
async function withVideo(it, action) {
  if (await isFile(it.video)) {
    await action();
    return true;
  }
  checkFiles();
  return false;
}

// The flat image is already safe here: a failure only costs the editable objects.
async function storeLayers(it, layers) {
  if (!layers) return;
  try {
    await layerFiles.write(dir, it.id, it.version, layers);
    it.layers = it.version;
  } catch (e) {
    console.warn('[library] the image stays flat', e.message);
    await layerFiles.remove(dir, it.id).catch(() => {});
  }
}

function updateImage(id, pngData, baseVersion, layers) {
  return mutateItem(id, () => replaceImage(id, pngData, baseVersion, layers));
}
async function replaceImage(id, pngData, baseVersion, layers) {
  const it = items.find((x) => x.id === id);
  if (!it || it.video) return null;
  // Edits of an item that waits for its deletion are kept for Undo, but never fork a copy.
  if ((it.version || 0) !== baseVersion) return it.deleted ? null : { conflict: true, item: it };
  const png = toBuffer(pngData);
  const img = nativeImage.createFromBuffer(png);
  if (img.isEmpty()) throw new Error('invalid image');
  const { width, height } = img.getSize();
  // Invalidate in-flight OCR, then scrub both index copies before replacing pixels.
  it.version = (it.version || 0) + 1;
  it.text = '';
  it.updating = true;
  delete it.layers;
  broadcast();
  try {
    await flush();
    // Remove the old thumbnail before committing redacted pixels. If the next
    // write fails, a missing preview is safer than revealing concealed content.
    await fs.promises.unlink(path.join(dir, it.thumb)).catch((e) => { if (e.code !== 'ENOENT') throw e; });
    // The same goes for the old layers: their base may show what is concealed now.
    await layerFiles.remove(dir, id);
    await writeFileAtomic(path.join(dir, it.file), png);
    await writeFileAtomic(path.join(dir, it.thumb), makeThumb(img));
    Object.assign(it, { width, height, edited: true });
    await storeLayers(it, layers);
    delete it.updating;
    await flush();
    broadcast();
    queueOcr(id);
    return { id, version: it.version };
  } finally { delete it.updating; }
}

async function saveEditedImage(e, { id, data, baseVersion, layers }) {
  if (!Number.isSafeInteger(baseVersion) || baseVersion < 0) throw new Error('invalid base version');
  const result = await updateImage(id, data, baseVersion, layers);
  if (!result?.conflict) return result;
  // Adding can prune items, so let the original item's queue finish first.
  const copy = await add(data, result.item, { protectedId: id, edited: true, layers });
  ctx.notify(ctx.t('editor.libraryConflict.title'), ctx.t('editor.libraryConflict.detail'));
  return { id: copy.id, version: 0 };
}

// Background text indexing — only with the fast native engine (Vision).
function queueOcr(id) {
  if (!ctx.modules.native?.capabilities?.().ocr) return;
  const it = items.find((x) => x.id === id);
  if (!it || it.updating || it.video || it.deleted) return;
  ocrQueue.set(id, it.version || 0);
  // Not right away: a new capture is opening in the editor, let it have the CPU first.
  if (!ocrRunning && !ocrTimer) ocrTimer = setTimeout(() => { ocrTimer = null; return runOcrQueue(); }, 1500);
}

async function runOcrQueue() {
  if (ocrRunning) return;
  ocrRunning = true;
  let changed = false;
  while (ocrQueue.size) {
    const [id, version] = ocrQueue.entries().next().value;
    ocrQueue.delete(id);
    const it = items.find((x) => x.id === id);
    if (!it || it.updating || it.deleted || (it.version || 0) !== version) continue;
    try {
      const png = await fs.promises.readFile(path.join(dir, it.file));
      const res = await ctx.modules.native.ocr(png, { fast: true });
      if (!items.includes(it) || it.updating || (it.version || 0) !== version) continue;
      const text = (res.lines || []).map((l) => l.text).join('\n').slice(0, 20000);
      if (text === (it.text || '')) continue;
      it.text = text;
      changed = true;
      mutationVersion++; // Include resolved text if a quit snapshot is already being written.
      save();
    } catch (e) {
      console.warn('[library] OCR indexing failed', e.message);
    }
  }
  ocrRunning = false;
  if (changed) broadcast();
}

function matches(it, words) {
  if (!words.length) return true;
  const d = new Date(it.created);
  const dates = Number.isNaN(d.getTime()) ? ['Invalid Date'] : searchDateFormats.map((format) => format.format(d));
  const hay = [it.text, it.appName, it.windowTitle, it.source, it.video && path.basename(it.video), ...dates, `${it.width}x${it.height}`].join('\n').toLowerCase();
  return words.every((word) => hay.includes(word));
}

function setFavorite(ids, on) {
  const wanted = new Set([].concat(ids));
  for (const it of items) {
    if (!wanted.has(it.id)) continue;
    if (on) it.favorite = true;
    else delete it.favorite;
  }
  mutationVersion++;
  save();
  broadcast();
}

const KINDS = {
  all: () => true,
  screenshots: (it) => !it.video,
  recordings: (it) => !!it.video,
  favorites: (it) => !!it.favorite,
};

function byId(id) {
  const it = items.find((x) => x.id === id && !x.deleted);
  if (!it) throw new Error('not found');
  return it;
}
function imageById(id) {
  const it = byId(id);
  if (it.video) throw new Error('not an image');
  return it;
}

function openWindow() {
  const existing = ctx.windowsOfKind('library')[0];
  if (existing) {
    existing.show();
    existing.focus();
    return existing;
  }
  const d = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const w = Math.min(1100, Math.round(d.workArea.width * 0.8));
  const h = Math.min(760, Math.round(d.workArea.height * 0.8));
  const win = ctx.createWindow('library', {
    width: w,
    height: h,
    x: Math.round(d.workArea.x + (d.workArea.width - w) / 2),
    y: Math.round(d.workArea.y + (d.workArea.height - h) / 2),
    minWidth: 520,
    minHeight: 360,
    title: ctx.t('library.title'),
    titleBarStyle: ctx.isMac ? 'hiddenInset' : 'default',
  });
  win.on('focus', checkFiles);
  win.on('closed', () => purgeDeleted());
  win.once('ready-to-show', () => {
    win.show();
    if (ctx.isMac) require('electron').app.focus({ steal: true });
  });
  return win;
}

function register() {
  load();
  save();

  ctx.handle('library:list', (e, { query = '', kind = 'all' } = {}) => {
    checkFiles();
    const words = query ? query.toLowerCase().split(/\s+/).filter(Boolean) : [];
    const wanted = KINDS[kind] || KINDS.all;
    return items.filter((it) => !it.deleted && wanted(it) && matches(it, words)).map(publicItem);
  });
  // Replacement reserves the next version before writing pixels. Open after it finishes.
  // For recordings, open and reveal return false when the video is no longer there.
  ctx.handle('library:open', (e, id) => mutateItem(id, async () => {
    const it = byId(id);
    if (it.video) return withVideo(it, () => ctx.modules.recording?.openVideoEditor(it.video));
    const layers = hasLayers(it) ? await layerFiles.read(dir, it.id, it.version || 0) : null;
    ctx.modules.editor?.openEditor({
      imagePath: path.join(dir, it.file),
      scale: it.scale,
      layers,
      // The default backdrop is for new captures: an edited image may already have one in it.
      backdrop: it.edited ? layers?.backdrop || { enabled: false } : null,
      meta: {
        source: it.source, appName: it.appName, windowTitle: it.windowTitle,
        libraryId: it.id, libraryVersion: it.version || 0,
      },
    });
  }));
  ctx.handle('library:copy', (e, id) => {
    const it = imageById(id);
    return clip.writeImage(path.join(dir, it.file));
  });
  ctx.handle('library:reveal', (e, id) => {
    const it = byId(id);
    if (it.video) return withVideo(it, () => shell.showItemInFolder(it.video));
    shell.showItemInFolder(path.join(dir, it.file));
  });
  ctx.handle('library:pin', async (e, id) => {
    const it = imageById(id);
    const data = await fs.promises.readFile(path.join(dir, it.file));
    ctx.modules.pin?.create({ data, scale: it.scale });
  });
  ctx.handle('library:favorite', (e, ids, on) => setFavorite(ids, !!on));
  ctx.handle('library:delete', (e, ids) => deleteWithUndo(ids));
  ctx.handle('library:undo-delete', (e, batch) => undoDelete(batch));
  ctx.handle('library:clear', clearAll);
  ctx.handle('library:update-image', saveEditedImage);
  ctx.on('library:start-drag', (e, id) => {
    try {
      const it = byId(id);
      if (it.video && !fs.existsSync(it.video)) return void checkFiles();
      startDrag(e.sender, {
        ...(it.video ? { file: it.video } : { copyFrom: path.join(dir, it.file) }),
        iconPath: path.join(dir, it.thumb),
      });
    } catch (err) {
      console.error('[library] drag failed', err);
    }
  });
}

module.exports = { register, add, addRecording, refreshRecording, moveRecording, removeRecording, reserve, updateImage, openWindow, pathFor, flush, flushForQuit };

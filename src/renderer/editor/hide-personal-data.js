// "Hide personal data": recognise the text of the whole result, find emails, phones, cards,
// keys and IBANs, and cover each with an ordinary conceal object. One ⌘Z removes them all.
import { t, toast } from '../../shared/ui.js';
import { makeCanvas } from './doc.js';
import { union } from './geom.js';
import { dominantBorderColor } from './objects/effects.js';
import { COVERED, findPersonalData, boxForRange } from './personal-data.mjs';

const MAX_OCR_PIXELS = 48e6;
const MAX_PASSES = 4;

// OCR of the canvas with the known covers painted over, enlarged `zoom` times.
// Boxes come back in canvas pixels.
async function recognize(app, canvas, covers, pass) {
  // Small text of a 1× screenshot is read much better when enlarged.
  const zoom = (app.doc.scale < 2 ? 2 : 1) * (pass % 2 ? 1.4 : 1);
  const k = Math.max(1, Math.min(zoom, Math.sqrt(MAX_OCR_PIXELS / (canvas.width * canvas.height))));
  const source = makeCanvas(canvas.width * k, canvas.height * k);
  const g = source.getContext('2d');
  g.imageSmoothingQuality = 'high';
  g.drawImage(canvas, 0, 0, source.width, source.height);
  for (const c of covers) {
    // The colour around the cover: a visible patch would spoil the reading of the rows next to it.
    g.fillStyle = c.color;
    g.fillRect(c.x * k, c.y * k, c.w * k, c.h * k);
  }
  const { lines = [] } = (await app.ocrCanvas(source, { details: true })) || {};
  const place = (b) => b && { x: b.x / k, y: b.y / k, width: b.width / k, height: b.height / k };
  return lines.filter((line) => line.box?.width > 0 && line.box?.height > 0 && line.text?.trim())
    .map((line) => ({ text: line.text, box: place(line.box), words: line.words?.map((w) => ({ ...w, box: place(w.box) })) }));
}

function rangeRect(line, { start, end }, kind) {
  const box = boxForRange(line, start, end);
  const pad = Math.max(2, Math.ceil(box.height * 0.08));
  // OCR sometimes trims several of the dashes at the edges of PEM markers.
  const marker = kind === 'private-key' && /\b(?:BEGIN|END)\b/i.test(line.text.slice(start, end));
  const markerPad = marker ? Math.ceil(box.height * 3.8) : pad;
  const first = !line.text.slice(0, start).trim();
  const last = !line.text.slice(end).trim();
  const left = first ? markerPad : pad;
  const right = last ? markerPad : pad;
  const x = Math.floor(box.x) - left;
  const y = Math.floor(box.y) - pad;
  return { x, y, w: Math.ceil(box.x + box.width) + right - x, h: Math.ceil(box.y + box.height) + pad - y, first, last };
}

// `first` and `last`: OCR has reported nothing more on that side.
const joinRects = (a, b) => ({ ...union(a, b), first: (a.x <= b.x ? a : b).first, last: (a.x + a.w >= b.x + b.w ? a : b).last });

// → the areas to cover for one finding: one per row, or a single one for a block.
function coverRects({ kind, ranges, block }, lines, width) {
  const rows = new Map();
  for (const range of ranges) {
    const rect = rangeRect(lines[range.line], range, kind);
    rows.set(range.row, rows.has(range.row) ? joinRects(rows.get(range.row), rect) : rect);
  }
  const rects = [...rows.values()].sort((a, b) => a.y - b.y);
  if (!block) return rects;
  const all = rects.reduce(joinRects);
  // A gap means that OCR lost a row, and it can be longer than the known ones.
  const lost = rects.some((r, i) => i && r.y - rects[i - 1].y - rects[i - 1].h > r.h * 0.9);
  return [lost ? { ...all, w: width - all.x } : all];
}

// OCR can lose the sign at the start or end of a line, such as "+". → how far the ink beside the
// cover (dir -1 or 1) goes on before a gap as wide as a space. Next to other text only the
// rest of a letter under the edge counts.
function touchingInk(canvas, cover, bg, dir, alone) {
  const limit = Math.ceil(cover.h * (alone ? 1.5 : 0.12));
  const edge = dir > 0 ? cover.x + cover.w : cover.x;
  const w = Math.min(limit, dir > 0 ? canvas.width - edge : edge);
  // Without the outer parts, where the rows above and below can reach.
  const y = Math.round(cover.y + cover.h * 0.2);
  const h = Math.max(1, Math.round(cover.h * 0.6));
  if (w < 1 || y + h > canvas.height) return 0;
  const { data } = canvas.getContext('2d').getImageData(dir > 0 ? edge : edge - w, y, w, h);
  const gap = alone ? Math.max(2, cover.h * 0.18) : 1;
  let end = 0;
  for (let step = 0; step < w; step++) {
    const x = dir > 0 ? step : w - 1 - step;
    for (let row = 0; row < h; row++) {
      const i = (row * w + x) * 4;
      if (Math.abs(data[i] - bg[0]) + Math.abs(data[i + 1] - bg[1]) + Math.abs(data[i + 2] - bg[2]) > 48) {
        end = step + 1;
        break;
      }
    }
    if (step + 1 - end >= gap) return end;
  }
  return 0; // a border or a long word, not one lost sign
}

// OCR sometimes skips a row or misreads a value. So the covered picture is read again at another
// size until nothing new turns up. → { count, covers }
async function search(app, canvas) {
  const covers = [];
  let count = 0;
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const lines = await recognize(app, canvas, covers, pass);
    const known = covers.map((c) => ({ text: COVERED, box: { x: c.x, y: c.y, width: c.w, height: c.h } }));
    const all = [...lines, ...known];
    const findings = findPersonalData(all);
    if (pass && !findings.length) break;
    count += findings.length;
    for (const box of findings.flatMap((finding) => coverRects(finding, all, canvas.width))) {
      const x = Math.max(0, box.x);
      const y = Math.max(0, box.y);
      const cover = { x, y, w: Math.min(canvas.width, box.x + box.w) - x, h: Math.min(canvas.height, box.y + box.h) - y };
      const color = dominantBorderColor(canvas, cover) || 'rgb(128, 128, 128)';
      const bg = color.match(/\d+/g).map(Number);
      const left = touchingInk(canvas, cover, bg, -1, box.first);
      cover.w += left + touchingInk(canvas, cover, bg, 1, box.last);
      cover.x -= left;
      covers.push({ ...cover, color });
    }
  }
  return { count, covers };
}

export async function hidePersonalData(app, output) {
  const doc = app.doc;
  const hideWorking = toast(t('editor.redact.working'), 180000);
  let layout, found;
  let revision, backdropVersion, backdropImage;
  try {
    const canvas = output.renderCanvas();
    layout = app.renderer.layout(app.backdrop);
    revision = doc.version;
    backdropVersion = app.backdropVersion;
    backdropImage = app.renderer.bgImage;
    found = await search(app, canvas);
  } catch {
    // OCR failures may contain provider diagnostics. Keep recognized values out of logs.
    return toast(t('editor.toast.ocrUnavailable'), 6000);
  } finally {
    hideWorking();
  }
  app.textEditor?.commit();
  if (app.doc !== doc || doc.version !== revision || app.backdropVersion !== backdropVersion ||
      app.renderer.bgImage !== backdropImage || app.tool?.busy) {
    return toast(t('editor.redact.changed'), 6000);
  }

  if (!found.count) return toast(t('editor.redact.none'), 8000);
  for (const { x, y, w, h } of found.covers) {
    const cover = app.newObject('conceal', x - layout.ox, y - layout.oy, { concealType: 'pixelate', size: 2, opacity: 1 });
    Object.assign(cover, { w, h, opaque: true });
    // Place covers above existing annotations, including text and magnified pixels.
    doc.add(cover, doc.objects.length);
  }
  app.setTool('select', { persist: false });
  app.select(null);
  app.commit();
  toast(t('editor.redact.done', { n: found.count }), 8000);
}

// Trim timeline: filmstrip thumbnails, draggable in/out handles, removed parts, scrubbable playhead.
import { icon } from '../shared/icons.js';
import { MIN_CLIP, MIN_CUT } from './edits.mjs';

export class Timeline {
  constructor(root, { onSeek, onTrim, onCut, onRestore, onCommit, restoreLabel }) {
    this.root = root;
    Object.assign(this, { onSeek, onTrim, onCut, onRestore, onCommit, restoreLabel });
    this.cuts = [];
    this.cutNodes = [];
    this.mark = null; // start of a part that is being marked
    this.dragging = false;
    this.duration = 0;
    this.trim = { start: 0, end: 0 };
    this.time = 0;
    this.thumbToken = 0;
    root.replaceChildren();
    this.canvas = Object.assign(document.createElement('canvas'), { className: 'thumbs' });
    this.shadeL = div('shade left');
    this.shadeR = div('shade right');
    this.range = div('range');
    this.hIn = div('handle in');
    this.hOut = div('handle out');
    this.range.append(this.hIn, this.hOut);
    this.playhead = div('playhead');
    this.marked = div('marked');
    this.clickMarks = div('click-marks');
    root.append(this.canvas, this.shadeL, this.shadeR, this.range, this.marked, this.playhead, this.clickMarks);
    root.addEventListener('pointerdown', (e) => this.pointerDown(e));
  }

  timeAt(clientX) {
    const r = this.root.getBoundingClientRect();
    return Math.max(0, Math.min(1, (clientX - r.left) / r.width)) * this.duration;
  }

  pointerDown(e) {
    if (!this.duration || e.button !== 0 || e.target.closest('button')) return;
    e.preventDefault();
    const edge = e.target.dataset.edge;
    const index = this.cutNodes.indexOf(e.target.parentNode);
    const what = edge ? 'cut' : e.target === this.hIn ? 'in' : e.target === this.hOut ? 'out' : 'seek';
    this.dragging = true;
    this.root.setPointerCapture(e.pointerId);
    this.root.classList.add('dragging');
    const move = (ev) => {
      const t = this.timeAt(ev.clientX);
      if (what === 'in') {
        this.trim.start = Math.min(t, this.trim.end - MIN_CLIP);
        this.onTrim({ ...this.trim }, this.trim.start);
      } else if (what === 'out') {
        this.trim.end = Math.max(t, this.trim.start + MIN_CLIP);
        this.onTrim({ ...this.trim }, this.trim.end);
      } else if (what === 'cut') {
        const cut = { ...this.cuts[index] };
        if (edge === 'start') cut.start = Math.max(this.cuts[index - 1]?.end ?? 0, Math.min(t, cut.end - MIN_CUT));
        else cut.end = Math.min(this.cuts[index + 1]?.start ?? this.duration, Math.max(t, cut.start + MIN_CUT));
        this.onCut(index, cut, cut[edge]);
      } else {
        this.onSeek(t);
      }
      this.render();
    };
    const up = () => {
      this.root.removeEventListener('pointermove', move);
      this.root.removeEventListener('pointerup', up);
      this.root.removeEventListener('pointercancel', up);
      this.root.classList.remove('dragging');
      this.dragging = false;
      if (what !== 'seek') this.onCommit();
    };
    this.root.addEventListener('pointermove', move);
    this.root.addEventListener('pointerup', up);
    this.root.addEventListener('pointercancel', up);
    move(e);
  }

  set({ duration, trim, cuts, mark, time }) {
    if (duration != null) {
      this.duration = duration;
      this.clickMarks.style.setProperty('--duration', String(duration || 1));
    }
    if (trim) this.trim = { ...trim };
    if (cuts) this.setCuts(cuts);
    if (mark !== undefined) this.mark = mark;
    if (time != null) this.time = time;
    this.render();
  }

  setCuts(cuts) {
    this.cuts = cuts.map((c) => ({ ...c }));
    while (this.cutNodes.length > cuts.length) this.cutNodes.pop().remove();
    while (this.cutNodes.length < cuts.length) {
      const node = div('cut');
      const [from, to] = [div('edge start'), div('edge end')];
      from.dataset.edge = 'start';
      to.dataset.edge = 'end';
      const restore = Object.assign(document.createElement('button'), { type: 'button', className: 'restore' });
      restore.append(icon('close'));
      restore.addEventListener('click', () => this.onRestore(this.cutNodes.indexOf(node)));
      node.append(from, to, restore);
      this.marked.before(node);
      this.cutNodes.push(node);
    }
    this.cutNodes.forEach((node, i) => {
      const label = this.restoreLabel(cuts[i]);
      const button = node.lastChild;
      button.dataset.tip = label;
      button.dataset.tipPos = 'top';
      button.setAttribute('aria-label', label);
    });
  }

  setClickMarks(clicks, removeLabel, onRemove) {
    const focused = [...this.clickMarks.children].indexOf(document.activeElement);
    const buttons = clicks.map(({ id, time }) => {
      const button = Object.assign(document.createElement('button'), { type: 'button', className: 'click-mark' });
      const label = removeLabel(time);
      button.style.setProperty('--time', String(time));
      button.dataset.tip = label;
      button.dataset.tipPos = 'top';
      button.setAttribute('aria-label', label);
      button.append(icon('close'));
      button.addEventListener('click', () => onRemove(id));
      return button;
    });
    this.clickMarks.replaceChildren(...buttons);
    if (focused >= 0) buttons[Math.min(focused, buttons.length - 1)]?.focus();
  }

  render() {
    const pct = (v) => `${this.duration ? (v / this.duration) * 100 : 0}%`;
    const { start, end } = this.trim;
    this.shadeL.style.width = pct(start);
    this.shadeR.style.left = pct(end);
    Object.assign(this.range.style, { left: pct(start), width: `calc(${pct(end - start)})` });
    this.playhead.style.left = pct(this.time);
    this.cutNodes.forEach((node, i) => {
      const cut = this.cuts[i];
      Object.assign(node.style, { left: pct(cut.start), width: pct(cut.end - cut.start) });
    });
    const from = Math.min(this.mark ?? 0, this.time);
    this.marked.classList.toggle('hidden', this.mark == null);
    Object.assign(this.marked.style, { left: pct(from), width: pct(Math.max(this.mark ?? 0, this.time) - from) });
  }

  cancelThumbs() {
    this.thumbToken++;
  }

  // Filmstrip drawn from a hidden, muted copy of the video (sequential seeks).
  async buildThumbs(url, aspect) {
    const token = ++this.thumbToken;
    const dpr = window.devicePixelRatio || 1;
    const w = this.root.clientWidth;
    const h = this.root.clientHeight;
    if (!w || !h || !url) return;
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    const g = this.canvas.getContext('2d');
    const tw = Math.max(24, h * (aspect || 16 / 9));
    const count = Math.max(1, Math.ceil(w / tw));
    const v = Object.assign(document.createElement('video'), { muted: true, preload: 'auto', src: url });
    try {
      await once(v, 'loadeddata', 8000);
      for (let i = 0; i < count && token === this.thumbToken; i++) {
        v.currentTime = Math.min(this.duration - 0.05, ((i + 0.5) / count) * this.duration);
        await once(v, 'seeked', 3000);
        const k = Math.max(tw / v.videoWidth, h / v.videoHeight);
        const dw = v.videoWidth * k;
        const dh = v.videoHeight * k;
        g.save();
        g.beginPath();
        g.rect(i * tw * dpr, 0, tw * dpr, h * dpr);
        g.clip();
        g.drawImage(v, (i * tw + (tw - dw) / 2) * dpr, ((h - dh) / 2) * dpr, dw * dpr, dh * dpr);
        g.restore();
      }
    } catch {
      /* thumbnails are decoration only */
    } finally {
      v.removeAttribute('src');
      v.load();
    }
  }
}

function div(cls) {
  const d = document.createElement('div');
  d.className = cls;
  return d;
}

function once(target, event, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${event} timeout`)), ms);
    target.addEventListener(event, () => (clearTimeout(timer), resolve()), { once: true });
    target.addEventListener('error', () => (clearTimeout(timer), reject(new Error('media error'))), { once: true });
  });
}

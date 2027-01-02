import { el, getLang, kadr, t } from '../../../shared/ui.js';

const tr = (key, vars) => t(`recorder.subtitles.${key}`, vars);

export class SubtitlePanel {
  constructor(node, { onChange, audioTrack, seek }) {
    Object.assign(this, { node, onChange, audioTrack, seek });
    this.cues = [];
    this.locales = {};
    this.language = getLang();
    this.burn = false;
    this.show = false;
    this.pending = false;
    this.exporting = false;
    this.revision = 0;
    kadr.on('recorder:subtitle-progress', (progress) => this.progress(progress));
  }

  async reset(source) {
    const revision = ++this.revision;
    this.cues = [];
    this.language = getLang();
    this.duration = (source.durationMs || 0) / 1000;
    this.burn = false;
    this.show = false;
    this.locales = {};
    this.status = '';
    this.render();
    if (!source.audio) return;
    const locales = await kadr.invoke('recorder:subtitle-locales').catch(() => ({}));
    if (revision !== this.revision) return;
    this.locales = locales || {};
    this.render();
  }

  exportSpec(audioOnly) {
    return audioOnly ? {} : { subtitles: this.cues, burnSubtitles: this.burn };
  }

  setExporting(on) {
    this.exporting = on;
    this.node.inert = on;
  }

  render() {
    this.node.hidden = !Object.keys(this.locales).length;
    if (this.node.hidden) {
      this.node.replaceChildren();
      return;
    }
    const action = el('button.btn', {
      type: 'button', 'aria-expanded': String(this.show),
      onclick: () => { this.show = !this.show; this.render(); },
    }, tr('action'));
    this.node.replaceChildren(action);
    if (!this.show) return;
    const lang = el('select.input', {
      'aria-label': tr('language'),
      disabled: this.pending,
      onchange: (event) => {
        this.language = event.target.value;
        this.status = '';
        this.render();
      },
    }, [getLang(), getLang() === 'en' ? 'ru' : 'en'].map((value) => el('option', {
      value, selected: value === this.language,
    }, tr(value))));
    const availability = this.locales[this.language];
    const generate = el('button.btn', {
      type: 'button', disabled: this.pending || !availability, onclick: () => this.generate(),
    }, tr(availability === 'download' ? 'download' : 'generate'));
    const controls = el('div.subtitle-controls', lang, generate);
    if (this.pending) {
      controls.append(el('button.btn', {
        type: 'button', onclick: (event) => {
          event.currentTarget.disabled = true;
          kadr.invoke('recorder:subtitle-cancel').catch(() => {});
        },
      }, tr('cancel')));
    }
    this.message = el('div.hint', { role: 'status' },
      this.status ? tr(this.status) : !availability ? tr('unsupported') : availability === 'download' ? tr('downloadHint') : '');
    this.bar = el('progress', { max: 1, hidden: !this.pending, 'aria-label': tr('action') });
    this.node.append(controls, this.message, this.bar);
    if (!this.cues.length) return;
    const burn = el('input', {
      type: 'checkbox', checked: this.burn, disabled: this.pending,
      onchange: (event) => { this.burn = event.target.checked; this.onChange(); },
    });
    this.node.append(el('label.subtitle-burn', burn, tr('burn')), el('div.hint', tr('sidecar')));
    const list = el('ol.subtitle-list', { 'aria-label': tr('action') });
    for (const cue of this.cues) list.append(this.row(cue));
    this.node.append(list);
  }

  row(cue) {
    const time = (key, bound) => el('input.input', {
      type: 'number', step: '0.001', min: '0', max: String(this.duration), value: String(Number(cue[key].toFixed(3))),
      'aria-label': tr(key), disabled: this.pending,
      onchange: (event) => {
        const input = event.target;
        const value = input.valueAsNumber;
        if (input.validity.valid && Number.isFinite(value) && bound(value) && value !== cue[key]) {
          cue[key] = value;
          delete cue.words; // their times no longer fit
        }
        input.value = String(Number(cue[key].toFixed(3)));
      },
    });
    const text = el('textarea.input', {
      rows: 2, maxLength: 600, 'aria-label': tr('text'), disabled: this.pending,
      oninput: (event) => { cue.text = event.target.value; delete cue.words; },
    }, cue.text);
    return el('li', el('div.subtitle-times',
      time('start', (value) => value < cue.end), time('end', (value) => value > cue.start),
      el('button.btn.sm', { type: 'button', disabled: this.pending, onclick: () => this.seek(cue.start) }, tr('seek'))), text);
  }

  progress({ phase, fraction }) {
    if (!this.pending) return;
    this.status = phase === 'download' ? 'downloading' : phase;
    this.message.textContent = tr(this.status);
    if (Number.isFinite(fraction)) this.bar.value = fraction;
    else this.bar.removeAttribute('value');
  }

  async generate() {
    if (this.pending || this.exporting || !this.locales[this.language]) return;
    this.pending = true;
    const revision = this.revision;
    const language = this.language;
    const download = this.locales[language] === 'download';
    this.status = download ? 'downloading' : 'prepare';
    this.render();
    this.onChange();
    const res = await kadr.invoke('recorder:subtitle-generate', { language, download, audioTrack: this.audioTrack() })
      .catch(() => ({ error: 'failed' }));
    this.pending = false;
    if (revision !== this.revision) return;
    if (res?.cues) {
      this.cues = res.cues;
      this.locales[language] = 'ready';
      this.status = this.cues.length ? '' : 'empty';
    } else {
      this.status = res?.cancelled ? 'cancelled' : (res?.error || 'failed');
      if (this.status === 'model-required') this.locales[language] = 'download';
    }
    this.render();
    this.onChange();
  }
}

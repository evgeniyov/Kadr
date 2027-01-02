// Settings window: declarative schema → rows bound to settings keys.
import { initPage, kadr, t, el, $, getSettings, setSettings, formatAccelerator, isMac, toast, getLang, languageName } from '../../shared/ui.js';
import { resolutionSelect } from '../recorder/shared/resolution-select.js';
import { RECORDING_FORMATS, RECORDING_FPS, RECORDING_QUALITIES, enumerateMicrophones, formatMicrophoneOptions } from '../recorder/shared/options.mjs';

const ICONS = {
  general: '<path d="M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
  capture: '<path d="M4 8V6a2 2 0 0 1 2-2h2M16 4h2a2 2 0 0 1 2 2v2M20 16v2a2 2 0 0 1-2 2h-2M8 20H6a2 2 0 0 1-2-2v-2"/><circle cx="12" cy="12" r="3"/>',
  translate: '<path d="M4 5.5h8M8 3.5v2M6 5.5c.3 3.4 2.3 6 5 7.2M10.2 5.5c-.6 3.4-3 6.1-6.2 7.2"/><path d="M12.5 20.5l4-10 4 10M14 17h5"/>',
  hotkeys: '<rect x="2" y="6" width="20" height="12" rx="2"/><path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M8 14h8"/>',
  recording: '<rect x="3" y="6" width="13" height="12" rx="2"/><path d="M16 10l5-3v10l-5-3z"/>',
  editor: '<path d="M4 20h4L19 9l-4-4L4 16v4z"/><path d="M13.5 6.5l4 4"/>',
  library: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
  about: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5v.01"/>',
};

const COLOR_FORMATS = [
  ['hex', '#ff3b30'],
  ['HEX', '#FF3B30'],
  ['rgb', 'rgb(255, 59, 48)'],
  ['css-rgba', 'rgba(255, 59, 48, 1)'],
  ['hsl', 'hsl(3, 100%, 59%)'],
  ['swiftui', 'Color(red: 1, green: 0.231, blue: 0.188)'],
  ['uicolor', 'UIColor(red: 1, green: 0.231, …)'],
  ['android', '0xFFFF3B30'],
  ['csharp', 'Color.FromArgb(255, 59, 48)'],
  ['flutter', 'Color(0xFFFF3B30)'],
];

const HOTKEYS = [
  ['settings.group.hotCapture', ['area', 'fullscreen', 'window', 'activeWindow', 'repeatArea', 'scrolling', 'ocr', 'translate', 'colorPicker', 'delayed']],
  ['settings.group.hotRecord', ['record', 'recordStop', 'recordPauseResume', 'recordMuteUnmute', ...(kadr.platform === 'darwin' ? ['recordReplay'] : [])]],
  ['settings.group.hotOther', ['openClipboard', 'pinClipboard', 'library', 'settings']],
];

// Row builders --------------------------------------------------------------

const get = (key) => key.split('.').reduce((o, k) => o?.[k], getSettings());

function patchFor(key, value) {
  const patch = {};
  const parts = key.split('.');
  let o = patch;
  parts.slice(0, -1).forEach((p) => (o = o[p] = {}));
  o[parts.at(-1)] = value;
  return patch;
}
const set = (key, value) => setSettings(patchFor(key, value));

function row(labelKey, control, hintKey, vars) {
  return el('div.row', el('div.row-label', el('span', t(labelKey, vars)), hintKey ? el('small', t(hintKey)) : null), el('div.row-control', control));
}

function group(titleKey, rows) {
  return el('section.group', titleKey ? el('div.group-title', t(titleKey)) : null, el('div.group-body', rows.filter(Boolean)));
}

function toggle(key) {
  const input = el('input', { type: 'checkbox', checked: !!get(key), onchange: (e) => set(key, e.target.checked) });
  return el('label.switch', input, el('span'));
}

function select(key, options, { numeric = false } = {}) {
  const s = el(
    'select.input',
    { onchange: (e) => set(key, numeric ? Number(e.target.value) : e.target.value) },
    options.map(([v, label]) => el('option', { value: String(v), selected: String(get(key)) === String(v) }, label))
  );
  return s;
}

function segmented(key, options) {
  const wrap = el('div.seg');
  const render = () => {
    wrap.replaceChildren(
      ...options.map(([v, label]) =>
        el('button', { 'aria-pressed': String(get(key)) === String(v) ? 'true' : 'false', onclick: () => set(key, v).then(render) }, label)
      )
    );
  };
  render();
  return wrap;
}

function number(key, { min = 0, max = 100000, step = 1 } = {}) {
  return el('input.input', {
    type: 'number',
    min,
    max,
    step,
    value: get(key),
    onchange: (e) => {
      const v = Math.max(min, Math.min(max, Number(e.target.value) || 0));
      e.target.value = v;
      set(key, v);
    },
  });
}

function range(key, { min, max, step = 1 }) {
  const val = el('span.range-value', String(get(key)));
  const input = el('input', {
    type: 'range',
    min,
    max,
    step,
    value: get(key),
    oninput: (e) => (val.textContent = e.target.value),
    onchange: (e) => set(key, Number(e.target.value)),
  });
  return [input, val];
}

function text(key) {
  return el('input.input', { type: 'text', value: get(key) || '', onchange: (e) => set(key, e.target.value.trim()) });
}

function folder(key) {
  const label = el('span.folder-path', { title: get(key) }, get(key));
  return [
    label,
    el('button.btn', { onclick: () => kadr.invoke('app:open-path', get(key)) }, t('settings.open')),
    el(
      'button.btn',
      {
        onclick: async () => {
          const dir = await kadr.invoke('app:choose-folder', { defaultPath: get(key) });
          if (dir) {
            await set(key, dir);
            label.textContent = dir;
            label.title = dir;
          }
        },
      },
      t('settings.choose')
    ),
  ];
}

// Hotkey recorder ------------------------------------------------------------

let recordingField = null;

function keyToAccelerator(e) {
  const code = e.code;
  let key = null;
  if (/^Key[A-Z]$/.test(code)) key = code.slice(3);
  else if (/^Digit\d$/.test(code)) key = code.slice(5);
  else if (/^Numpad\d$/.test(code)) key = `num${code.slice(6)}`;
  else if (/^F\d{1,2}$/.test(code)) key = code;
  else
    key = {
      Space: 'Space',
      Enter: 'Enter',
      Tab: 'Tab',
      ArrowUp: 'Up',
      ArrowDown: 'Down',
      ArrowLeft: 'Left',
      ArrowRight: 'Right',
      Minus: '-',
      Equal: '=',
      BracketLeft: '[',
      BracketRight: ']',
      Backslash: '\\',
      Semicolon: ';',
      Quote: "'",
      Comma: ',',
      Period: '.',
      Slash: '/',
      Backquote: '`',
      Home: 'Home',
      End: 'End',
      PageUp: 'PageUp',
      PageDown: 'PageDown',
      Insert: 'Insert',
      Delete: 'Delete',
      PrintScreen: 'PrintScreen',
    }[code];
  if (!key) return null;
  const mods = [];
  if (e.ctrlKey) mods.push('Control');
  if (e.altKey) mods.push('Alt');
  if (e.shiftKey) mods.push('Shift');
  if (e.metaKey) mods.push(isMac ? 'Command' : 'Super');
  const fKey = /^F\d{1,2}$/.test(key) || key === 'PrintScreen';
  if (!mods.length && !fKey) return null;
  if (mods.length === 1 && mods[0] === 'Shift' && !fKey) return null;
  return [...mods, key].join('+');
}

function hotkeyField(name, status) {
  const key = `hotkeys.${name}`;
  const field = el('button.hotkey');
  const paint = () => {
    const acc = get(key);
    field.textContent = acc ? formatAccelerator(acc) : t('settings.hotkeyNone');
    field.classList.toggle('empty', !acc);
    field.classList.toggle('failed', status[name] === 'failed');
    field.title = status[name] === 'failed' ? t('settings.hotkeyTaken') : '';
  };
  const stop = async ({ refresh = false } = {}) => {
    if (!field.classList.contains('recording')) return;
    field.classList.remove('recording');
    if (recordingField === field) recordingField = null;
    await kadr.invoke('app:suspend-hotkeys', false);
    if (refresh) {
      Object.assign(status, (await kadr.invoke('app:hotkey-status').catch(() => null)) || {});
    }
    paint();
  };
  field.stopRecording = () => stop();
  field.addEventListener('click', () => {
    if (recordingField && recordingField !== field) recordingField.stopRecording?.();
    recordingField = field;
    field.classList.add('recording');
    field.textContent = t('settings.hotkeyPress');
    kadr.invoke('app:suspend-hotkeys', true);
  });
  field.addEventListener('blur', () => field.classList.contains('recording') && stop());
  field.onRecordKey = async (e) => {
    if (!field.classList.contains('recording')) return;
    if (!field.isConnected) return stop();
    e.preventDefault();
    e.stopPropagation();
    if (e.key === 'Escape') return stop();
    if (e.key === 'Backspace' || e.key === 'Delete') {
      await set(key, '');
      return stop({ refresh: true });
    }
    const acc = keyToAccelerator(e);
    if (!acc) return;
    // Remove the same shortcut from any other action.
    const all = getSettings().hotkeys;
    const clash = Object.keys(all).find((k) => k !== name && all[k] === acc);
    const patch = { hotkeys: { [name]: acc } };
    if (clash) patch.hotkeys[clash] = '';
    await setSettings(patch);
    await stop({ refresh: true });
    if (clash) renderTab('hotkeys');
  };
  paint();
  return field;
}

// Buttons don't always keep focus on click (macOS), so listen on the window.
addEventListener(
  'keydown',
  (e) => {
    if (recordingField?.onRecordKey) recordingField.onRecordKey(e);
  },
  true
);

// Tabs ---------------------------------------------------------------------------

async function permissionsGroup() {
  if (!isMac) return null;
  const p = await kadr.invoke('app:permissions');
  // "Allow…" asks macOS for the permission: Kadr then appears in the right System Settings
  // list (and the pane opens), so the user only has to flip the switch.
  const perm = (ok, kind) => [
    el(`span.perm${ok ? '.ok' : ''}`, el('i'), ok ? t('settings.permGranted') : t('settings.permDenied')),
    ok ? null : el('button.btn.primary', { onclick: () => kadr.invoke('app:request-permission', kind) }, t('settings.permRequest')),
  ];
  const node = group('settings.permissions', [
    row('settings.permScreen', perm(p.screen === 'granted', 'screen'), p.screen === 'granted' ? null : 'settings.permScreenHint'),
    row('settings.permAccessibility', perm(p.accessibility, 'accessibility')),
    row('settings.permMic', perm(p.microphone === 'granted', 'microphone')),
  ]);
  node.dataset.perms = JSON.stringify(p);
  return node;
}

// Keep the permission rows live while the user flips switches in System Settings.
setInterval(async () => {
  if (!isMac || currentTab !== 'general') return;
  const old = document.querySelector('[data-perms]');
  if (!old) return;
  const p = await kadr.invoke('app:permissions');
  if (JSON.stringify(p) !== old.dataset.perms) old.replaceWith(await permissionsGroup());
}, 2000);

// Language packs for translation.
const packRows = new Map(); // code → update(changes)

const capitalized = (code) => languageName(code).replace(/^./u, (c) => c.toUpperCase());

function packRow(pack) {
  const { code } = pack;
  const size = pack.size ? el('small', t('translate.size', { n: Math.round(pack.size / 1e6) })) : null;
  const bar = el('progress', { max: 1, 'aria-label': capitalized(code) });
  const control = el('div.row-control');
  const button = (label, onclick) => el('button.btn', { onclick }, label);
  const download = async () => {
    update({ progress: 0 });
    try {
      update({ installed: await kadr.invoke('translation:download', code), progress: null });
    } catch (error) {
      console.warn('language pack download failed', error);
      toast(t('settings.packs.failed'), 4000);
      update({ progress: null });
    }
  };
  const remove = async () => {
    await kadr.invoke('translation:remove', code);
    update({ installed: false });
  };
  let shown = null;
  function update(changes) {
    Object.assign(pack, changes);
    bar.value = pack.progress ?? 0;
    const state = pack.progress != null ? 'loading' : pack.installed ? 'installed' : 'absent';
    if (state === shown) return;
    shown = state;
    control.replaceChildren(...{
      loading: () => [bar, button(t('common.cancel'), () => kadr.invoke('translation:cancel', code))],
      installed: () => [el('span.perm.ok', el('i'), t('settings.packs.ready')), button(t('common.delete'), remove)],
      absent: () => [button(t('translate.download'), download)],
    }[state]());
  }
  update({});
  packRows.set(code, update);
  return el('div.row', { dataset: { name: `${code} ${languageName(code)}`.toLowerCase() } }, el('div.row-label', el('span', capitalized(code)), size), control);
}

// Downloads also start from the editor and from "Translate Text on Screen".
kadr.on('translation:progress', async ({ code, progress }) => {
  if (currentTab !== 'translate') return;
  if (progress != null) return packRows.get(code)?.({ progress });
  const pack = (await kadr.invoke('translation:packs')).find((p) => p.code === code);
  packRows.get(code)?.(pack);
});

async function micOptions() {
  const devices = await enumerateMicrophones();
  return formatMicrophoneOptions(devices, {
    defaultLabel: t('settings.rec.micDefault'),
    unnamedLabel: (n) => `${t('settings.rec.micDevice')} ${n}`,
    currentId: get('recording.micDeviceId'),
    keepUnknownCurrent: true,
  });
}

function updatesGroup() {
  const status = el('small.hidden', { role: 'status' });
  const open = el('button.btn.primary.hidden', { onclick: () => kadr.invoke('app:open-release') }, t('updates.open'));
  const check = el('button.btn', {
    onclick: async () => {
      check.disabled = true;
      open.classList.add('hidden');
      status.classList.remove('hidden');
      status.textContent = t('updates.checking');
      const result = await kadr.invoke('app:check-updates').catch(() => ({ status: 'error' }));
      status.textContent = t(`updates.${result.status}`, { v: result.version });
      open.classList.toggle('hidden', result.status !== 'newer');
      check.disabled = false;
    },
  }, t('updates.check'));
  return group(null, [
    el('div.row', el('div.row-label', el('span', t('updates.title')), status), el('div.row-control', open, check)),
    row('updates.auto', toggle('updates.auto'), 'updates.autoHint'),
    row('settings.log', el('button.btn', { onclick: () => kadr.invoke('app:reveal-log') }, t('settings.log.show')), 'settings.logHint'),
  ]);
}

const TABS = {
  async general() {
    return [
      group('settings.group.system', [
        row('settings.language', select('language', [['system', t('settings.language.system')], ['ru', t('settings.language.ru')], ['en', t('settings.language.en')]])),
        row('settings.launchAtLogin', toggle('launchAtLogin')),
        row(isMac ? 'settings.showTrayIconMac' : 'settings.showTrayIconWin', toggle('showTrayIcon'), 'settings.showTrayIconHint'),
        isMac ? row('settings.alwaysShowDockIcon', toggle('alwaysShowDockIcon'), 'settings.alwaysShowDockIconHint') : null,
        row('settings.playSound', toggle('playSound')),
        row('settings.deepLinks', toggle('deepLinks'), 'settings.deepLinksHint'),
      ]),
      group('settings.group.after', [
        row(
          'settings.afterCapture',
          select('afterCapture', [
            ['editor', t('settings.afterCapture.editor')],
            ['preview', t('settings.afterCapture.preview')],
            ['none', t('settings.afterCapture.none')],
          ])
        ),
        row('settings.copyAfterCapture', toggle('copyAfterCapture')),
        row('settings.saveAfterCapture', toggle('saveAfterCapture')),
        row('settings.previewTimeout', number('previewTimeout', { min: 0, max: 120 })),
      ]),
      group('settings.group.files', [
        row('settings.saveFolder', folder('saveFolder')),
        row('settings.fileNameTemplate', text('fileNameTemplate'), 'settings.fileNameHint'),
        row('settings.imageFormat', segmented('imageFormat', [['png', 'PNG'], ['jpg', 'JPG'], ['webp', 'WebP']])),
        row('settings.jpgQuality', range('jpgQuality', { min: 40, max: 100 })),
      ]),
      await permissionsGroup(),
      el('div', { style: { marginTop: '22px' } }, el('button.btn.danger', { onclick: resetAll }, t('settings.reset'))),
    ];
  },

  async capture() {
    return [
      group('settings.group.capture', [row('settings.captureCursor', toggle('captureCursor')), row('settings.detectBlocks', toggle('detectBlocks')), row('settings.downscaleRetina', toggle('downscaleRetina'))]),
      group('settings.group.delayed', [
        row('settings.delayed.seconds', segmented('delayedCapture.seconds', [3, 5, 10].map((n) => [n, t('recorder.options.seconds', { n })])), 'settings.delayed.secondsHint'),
        row('settings.delayed.mode', select('delayedCapture.mode', ['area', 'fullscreen', 'activeWindow'].map((m) => [m, t(`settings.delayed.${m}`)]))),
      ]),
      group('settings.group.window', [isMac ? row('settings.windowShadow', toggle('windowCapture.shadow')) : null, row('settings.windowBackdrop', toggle('windowCapture.backdrop'))]),
      group('settings.group.scrolling', [row('settings.scrollAuto', toggle('scrolling.auto')), row('settings.scrollMaxHeight', number('scrolling.maxHeight', { min: 2000, max: 32000, step: 1000 }))]),
      group('settings.group.color', [row('settings.colorFormat', select('colorFormat', COLOR_FORMATS.map(([v, ex]) => [v, ex]))) ]),
    ];
  },

  async translate() {
    const packs = await kadr.invoke('translation:packs');
    const byName = (a, b) => a[1].localeCompare(b[1], getLang());
    const targets = [...packs.map((p) => p.code), 'en'].map((code) => [code, capitalized(code)]).sort(byName);
    // Packs in use come first, then the one for the chosen language.
    const rank = (p) => (p.installed || p.progress != null ? 0 : p.code === get('translateTo') ? 1 : 2);
    packs.sort((a, b) => rank(a) - rank(b) || byName([0, languageName(a.code)], [0, languageName(b.code)]));
    packRows.clear();
    const rows = packs.map(packRow);
    const filter = el('input.input', {
      type: 'search', placeholder: t('settings.packs.search'), 'aria-label': t('settings.packs.search'),
      oninput: (e) => rows.forEach((r) => r.classList.toggle('hidden', !r.dataset.name.includes(e.target.value.trim().toLowerCase()))),
    });
    return [
      group(null, [row('settings.translateTo', select('translateTo', targets), 'settings.translateToHint')]),
      el('p.hint-text', t('settings.packs.hint')),
      group('settings.group.packs', [el('div.row.pack-search', filter), ...rows]),
    ];
  },

  async hotkeys() {
    const status = await kadr.invoke('app:hotkey-status');
    return [
      el('p.hint-text', t('settings.hotkeysHint')),
      ...HOTKEYS.map(([title, keys]) => group(title, keys.map((k) => row(`action.${k}`, hotkeyField(k, status), null, { n: get('delayedCapture.seconds') })))),
    ];
  },

  async recording() {
    const caps = await kadr.invoke('native:capabilities').catch(() => ({}));
    const sys = toggle('recording.systemAudio');
    if (!caps.systemAudio) sys.querySelector('input').disabled = true;
    return [
      group('settings.group.video', [
        row('settings.rec.format', segmented('recording.format', RECORDING_FORMATS)),
        row('settings.rec.fps', segmented('recording.fps', RECORDING_FPS)),
        row('recorder.options.resolution', resolutionSelect(), 'recorder.options.resolutionHint'),
        row(
          'settings.rec.quality',
          select(
            'recording.quality',
            RECORDING_QUALITIES.map((q) => [q, t(`settings.rec.quality.${q}`)])
          )
        ),
        row('settings.rec.countdown', number('recording.countdown', { min: 0, max: 10 })),
      ]),
      kadr.platform === 'darwin' && group(null, [
        row('recorder.replay.mode', el('label.switch', el('input', {
          id: 'recording-replay', type: 'checkbox', checked: !!get('recording.replay'),
          onchange: (e) => set('recording.replay', e.target.checked),
        }), el('span')), 'recorder.replay.hint'),
      ]),
      group('settings.group.indicator', [
        row('settings.rec.indicator', segmented('recording.indicator', ['bar', 'dot', 'none'].map((v) => [v, t(`settings.rec.indicator.${v}`)])), 'settings.rec.indicatorHint'),
        row('settings.rec.indicatorPosition', select('recording.indicatorPosition', ['bottom', 'bottom-left', 'bottom-right', 'top', 'top-left', 'top-right'].map((v) => [v, t(`settings.rec.indicatorPosition.${v}`)]))),
      ]),
      group('settings.group.audio', [
        row('settings.rec.mic', toggle('recording.mic')),
        row('settings.rec.micDevice', select('recording.micDeviceId', await micOptions())),
        row('settings.rec.systemAudio', sys, caps.systemAudio ? null : 'settings.rec.systemAudioHint'),
      ]),
      group('settings.group.files', [
        row('settings.rec.saveFolder', folder('recording.saveFolder')),
        row('settings.fileNameTemplate', text('recording.fileNameTemplate'), 'settings.fileNameHint'),
        row(
          'settings.rec.afterRecording',
          select('recording.afterRecording', [
            ['preview', t('settings.rec.after.preview')],
            ['reveal', t('settings.rec.after.reveal')],
            ['none', t('settings.rec.after.none')],
          ])
        ),
      ]),
    ];
  },

  async editor() {
    const PRESETS = ['#FF3B30', '#FF9500', '#FFCC00', '#34C759', '#00C7BE', '#0A84FF', '#5E5CE6', '#FF2D55', '#1D1D1F', '#FFFFFF'];
    const current = () => String(get('editor.color')).toUpperCase();
    const presetWrap = el('div.swatches');
    const paintPresets = () =>
      presetWrap.replaceChildren(
        ...PRESETS.map((c) =>
          el('button.swatch', {
            class: `swatch${current() === c ? ' selected' : ''}`,
            style: { background: c },
            onclick: async () => {
              await set('editor.color', c);
              paintPresets();
            },
          })
        )
      );
    paintPresets();

    const customWrap = el('div.swatches');
    const paintCustom = () => {
      const list = get('editor.customColors') || [];
      const picker = el('input.color-input', {
        type: 'color',
        value: '#0a84ff',
        title: t('settings.addColor'),
        onchange: async (e) => {
          const v = e.target.value.toUpperCase();
          if (!list.includes(v)) await setSettings({ editor: { customColors: [...list, v] } });
          paintCustom();
        },
      });
      customWrap.replaceChildren(
        ...list.map((c) =>
          el(
            'button.swatch',
            { style: { background: c }, title: c },
            el(
              'span.x',
              {
                onclick: async (e) => {
                  e.stopPropagation();
                  await setSettings({ editor: { customColors: list.filter((x) => x !== c) } });
                  paintCustom();
                },
              },
              '×'
            )
          )
        ),
        picker
      );
    };
    paintCustom();

    return [
      group('settings.group.editorBehavior', [row('settings.editor.closeOnCopy', toggle('editor.closeOnCopy'), 'settings.editor.closeOnCopyHint')]),
      group('settings.group.palette', [row('settings.editor.defaultColor', presetWrap), row('settings.editor.customColors', customWrap)]),
    ];
  },

  async library() {
    return [
      group('settings.group.library', [
        row('settings.libraryEnabled', toggle('library.enabled')),
        row('settings.libraryMax', number('library.maxItems', { min: 10, max: 100000, step: 10 })),
        row('settings.libraryKeepDays', number('library.keepDays', { min: 0, max: 3650 }), 'settings.libraryKeepHint'),
      ]),
      el(
        'div',
        { style: { marginTop: '18px', display: 'flex', gap: '8px' } },
        el('button.btn', { onclick: () => kadr.invoke('app:open-library') }, t('settings.openLibrary')),
        el(
          'button.btn.danger',
          {
            onclick: async () => {
              if (await kadr.invoke('app:confirm', { message: t('library.confirmDeleteAll'), ok: t('common.delete'), danger: true })) kadr.invoke('library:clear');
            },
          },
          t('library.deleteAll')
        )
      ),
    ];
  },

  async about() {
    const v = await kadr.invoke('app:version');
    return [
      el(
        'div.about',
        el('img', { src: '../../shared/icon.png', alt: '', onerror: (e) => e.target.remove() }),
        el('h2', 'Kadr'),
        el('p', t('settings.about.version', { v })),
        el('p', t('settings.about.text')),
        el('p', t('settings.about.github'))
      ),
      updatesGroup(),
    ];
  },
};

async function resetAll() {
  if (!(await kadr.invoke('app:confirm', { message: t('settings.confirmReset'), danger: true }))) return;
  await kadr.invoke('settings:reset');
  renderTab(currentTab);
}

let currentTab = 'general';
let renderGeneration = 0;

function renderNav() {
  $('#tabs').replaceChildren(
    ...Object.keys(TABS).map((id) =>
      el(
        'button.tab',
        { class: `tab${id === currentTab ? ' active' : ''}`, onclick: () => renderTab(id) },
        el('span', { html: `<svg viewBox="0 0 24 24">${ICONS[id]}</svg>`, style: { display: 'contents' } }),
        t(`settings.tab.${id}`)
      )
    )
  );
}

async function renderTab(id) {
  if (typeof recordingField !== 'undefined') recordingField?.stopRecording?.();
  const generation = ++renderGeneration;
  currentTab = TABS[id] ? id : 'general';
  renderNav();
  $('#title').textContent = t(`settings.tab.${currentTab}`);
  document.title = `${t('settings.title')} — Kadr`;
  const nodes = await TABS[currentTab]();
  if (generation !== renderGeneration) return;
  $('#content').replaceChildren(...nodes.filter(Boolean));
}

const { params } = await initPage({
  onSettings: (s, patch, { langChanged }) => {
    if (langChanged) renderTab(currentTab);
    else {
      if (patch?.recording?.resolution !== undefined) {
        const field = $('#recording-resolution');
        if (field) field.value = String(s.recording.resolution);
      }
      if (patch?.recording?.replay !== undefined) {
        const field = $('#recording-replay');
        if (field) field.checked = s.recording.replay === true;
      }
    }
  },
});
kadr.on('settings:tab', (tab) => renderTab(tab));
renderTab(params.tab || 'general');

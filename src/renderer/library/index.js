// Library of screenshots and recordings: search, filter, open, copy, pin, reveal, drag out,
// delete with undo.
import { initPage, kadr, t, el, $, $$, toast, getSettings, getLang, plural, formatDuration } from '../../shared/ui.js';

await initPage({ onSettings: (s, p, { langChanged }) => langChanged && load() });

const grid = $('#grid');
const search = $('#search');
let items = [];
let kind = 'all'; // all | screenshots | recordings | favorites
const undos = []; // deletions that can still be undone, newest last
let hideUndo = null;
const selected = new Set();
let searchTimer = 0;
let loadGeneration = 0;

const ICON = {
  star: '<path d="M12 3.8l2.5 5.2 5.7.8-4.1 4 1 5.7-5.1-2.7-5.1 2.7 1-5.7-4.1-4 5.7-.8z"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
  pin: '<path d="M9 4h6l-1 5 3 3v2H7v-2l3-3-1-5z"/><path d="M12 14v6"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>',
};

function dayLabel(ts) {
  const d = new Date(ts);
  const today = new Date();
  const y = new Date(today);
  y.setDate(y.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return t('library.today');
  if (d.toDateString() === y.toDateString()) return t('library.yesterday');
  return d.toLocaleDateString(getLang() === 'ru' ? 'ru-RU' : 'en-US', { day: 'numeric', month: 'long', year: d.getFullYear() === today.getFullYear() ? undefined : 'numeric' });
}

function timeLabel(ts) {
  return new Date(ts).toLocaleTimeString(getLang() === 'ru' ? 'ru-RU' : 'en-US', { hour: '2-digit', minute: '2-digit' });
}

function toolButton(name, tip, fn) {
  return el('button', { 'data-tip': tip, html: `<svg viewBox="0 0 24 24">${ICON[name]}</svg>`, onclick: (e) => (e.stopPropagation(), fn()) });
}

const favorite = (ids, on) => kadr.invoke('library:favorite', ids, on);
const favoriteLabel = (it) => t(it.favorite ? 'library.unfavorite' : 'library.favorite');

async function copy(it) {
  await kadr.invoke('library:copy', it.id);
  toast(t('notify.copied'));
}

// channel: library:open | library:reveal. Both report a video that is no longer there.
async function show(channel, id) {
  if ((await kadr.invoke(channel, id)) === false) toast(`${t('library.missing')}. ${t('library.missingHint')}`, 3000);
}

async function remove(ids) {
  const deleted = await kadr.invoke('library:delete', ids);
  if (!deleted) return;
  undos.push({ ...deleted, until: Date.now() + deleted.ms });
  showUndo();
}

// One toast for the latest deletion; after an undo it offers the one before.
function showUndo() {
  hideUndo?.();
  hideUndo = null;
  const last = undos.at(-1);
  const left = last ? last.until - Date.now() : 0;
  if (left <= 0) return void (undos.length = 0);
  const text = t(last.videosKept ? 'library.deletedVideosKept' : 'library.deleted', { n: last.count });
  hideUndo = toast(el('div.undo', el('span', text), el('button', { onclick: undo }, t('library.undo'))), left);
}

async function undo() {
  const last = undos.pop();
  if (!last || last.until <= Date.now()) return;
  const restored = await kadr.invoke('library:undo-delete', last.batch);
  showUndo();
  if (!restored) toast(t('library.undoLate'));
}

function thumb(it) {
  const img = el('img', { src: it.thumbUrl, loading: 'lazy', alt: '', onerror: () => img.remove() });
  if (!it.video) return el('div.thumb', img);
  return el(
    'div.thumb',
    img,
    it.missing
      ? el('div.missing', { title: it.path }, el('b', t('library.missing')), el('span', t('library.missingHint')))
      : el('div.play', { html: '<svg viewBox="0 0 24 24"><path d="M8 5.5v13l11-6.5z"/></svg>' }),
    it.durationMs > 0 && el('span.duration', formatDuration(it.durationMs))
  );
}

function tile(it) {
  const node = el(
    'div.tile',
    {
      class: `tile${selected.has(it.id) ? ' selected' : ''}${it.missing ? ' gone' : ''}${it.favorite ? ' favorite' : ''}`,
      draggable: String(!it.missing),
      onclick: (e) => {
        if (e.metaKey || e.ctrlKey) {
          selected.has(it.id) ? selected.delete(it.id) : selected.add(it.id);
          node.classList.toggle('selected', selected.has(it.id));
        } else {
          selected.clear();
          selected.add(it.id);
          grid.querySelectorAll('.tile.selected').forEach((n) => n.classList.remove('selected'));
          node.classList.add('selected');
        }
      },
      ondblclick: () => show('library:open', it.id),
      ondragstart: (e) => {
        e.preventDefault();
        kadr.send('library:start-drag', it.id);
      },
    },
    thumb(it),
    el('div.meta', el('span.app', it.name || it.appName || it.windowTitle || `${it.width} × ${it.height}`), el('span', timeLabel(it.created))),
    el(
      'div.tools',
      toolButton('star', favoriteLabel(it), () => favorite([it.id], !it.favorite)),
      !it.video && toolButton('copy', t('library.copy'), () => copy(it)),
      !it.video && toolButton('pin', t('library.pin'), () => kadr.invoke('library:pin', it.id)),
      it.video && !it.missing && toolButton('folder', t('library.reveal'), () => show('library:reveal', it.id)),
      toolButton('trash', t('library.delete'), () => remove([it.id]))
    )
  );
  node.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    showMenu(it);
  });
  return node;
}

function showMenu(it) {
  // Lightweight inline menu using native confirm-less actions.
  const actions = [
    !it.missing && [t('library.open'), () => show('library:open', it.id)],
    !it.video && [t('library.copy'), () => copy(it)],
    !it.video && [t('library.pin'), () => kadr.invoke('library:pin', it.id)],
    !it.missing && [t('library.reveal'), () => show('library:reveal', it.id)],
    [favoriteLabel(it), () => favorite([it.id], !it.favorite)],
    [t('library.delete'), () => remove([it.id])],
  ].filter(Boolean);
  const prev = document.querySelector('.ctx-menu');
  if (prev) prev.closeMenu ? prev.closeMenu() : prev.remove();
  let closed = false;
  const closeMenu = () => {
    if (closed) return;
    closed = true;
    menu.remove();
    removeEventListener('pointerdown', onOutside, true);
  };
  const onOutside = (e) => {
    if (!menu.contains(e.target)) closeMenu();
  };
  const menu = el(
    'div.ctx-menu.panel',
    { style: { position: 'fixed', left: `${lastPointer.x}px`, top: `${lastPointer.y}px`, padding: '5px', zIndex: 100, minWidth: '190px' } },
    actions.map(([label, fn]) =>
      el(
        'button.btn',
        {
          style: { display: 'flex', width: '100%', justifyContent: 'flex-start', border: 'none', boxShadow: 'none', background: 'transparent' },
          onclick: () => {
            closeMenu();
            fn();
          },
        },
        label
      )
    )
  );
  menu.closeMenu = closeMenu;
  document.body.append(menu);
  const r = menu.getBoundingClientRect();
  if (r.right > innerWidth) menu.style.left = `${innerWidth - r.width - 6}px`;
  if (r.bottom > innerHeight) menu.style.top = `${innerHeight - r.height - 6}px`;
  setTimeout(() => !closed && addEventListener('pointerdown', onOutside, true), 0);
}

const lastPointer = { x: 0, y: 0 };
addEventListener('pointerdown', (e) => Object.assign(lastPointer, { x: e.clientX, y: e.clientY }), true);
addEventListener('contextmenu', (e) => Object.assign(lastPointer, { x: e.clientX, y: e.clientY }), true);

function countLabel() {
  const videos = items.filter((it) => it.video).length;
  const prefix = !videos ? 'library' : videos === items.length ? 'library.recordings' : 'library.items';
  const word = plural(items.length, ['one', 'few', 'many'].map((form) => t(`${prefix}.${form}`)));
  return t('library.count', { n: items.length, word });
}

function emptyText() {
  if (search.value.trim()) return t('library.nothingFound');
  if (!getSettings().library.enabled) return t('library.disabled');
  return t({ all: 'library.empty', screenshots: 'library.emptyScreenshots', recordings: 'library.emptyRecordings', favorites: 'library.emptyFavorites' }[kind]);
}

function render() {
  const groups = new Map();
  for (const it of items) {
    const k = new Date(it.created).toDateString();
    if (!groups.has(k)) groups.set(k, { label: dayLabel(it.created), items: [] });
    groups.get(k).items.push(it);
  }
  grid.replaceChildren(...[...groups.values()].flatMap((g) => [el('div.day', g.label), el('div.tiles', g.items.map(tile))]));
  $('#count').textContent = items.length ? countLabel() : '';
  $('#empty').classList.toggle('hidden', items.length > 0);
  $('#empty-text').textContent = emptyText();
}

async function load() {
  const generation = ++loadGeneration;
  const query = search.value.trim();
  try {
    const result = await kadr.invoke('library:list', { query, kind });
    if (generation !== loadGeneration || query !== search.value.trim()) return;
    items = result;
    for (const id of [...selected]) if (!items.some((i) => i.id === id)) selected.delete(id);
    render();
  } catch (e) {
    if (generation === loadGeneration) toast(`${t('common.error')}: ${e.message}`);
  }
}

search.addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(load, 180);
});

$$('#filter button').forEach((button) =>
  button.addEventListener('click', () => {
    kind = button.dataset.kind;
    for (const b of $$('#filter button')) b.setAttribute('aria-pressed', String(b === button));
    load();
  })
);

addEventListener('keydown', async (e) => {
  const mod = e.metaKey || e.ctrlKey;
  if (e.target === search) {
    if (e.key === 'Escape' && search.value) {
      search.value = '';
      load();
    }
    return;
  }
  if ((e.key === 'Backspace' || e.key === 'Delete') && selected.size) remove([...selected]);
  else if (mod && !e.shiftKey && (e.code === 'KeyZ' || e.key?.toLowerCase() === 'z')) {
    e.preventDefault();
    undo();
  } else if (e.key === 'Enter' && selected.size) [...selected].forEach((id) => show('library:open', id));
  else if (mod && (e.code === 'KeyC' || e.key?.toLowerCase() === 'c') && selected.size === 1) {
    const it = items.find((i) => selected.has(i.id));
    if (it && !it.video) await copy(it);
  } else if (!mod && e.code === 'KeyF' && selected.size) {
    const chosen = items.filter((i) => selected.has(i.id));
    favorite([...selected], !chosen.every((i) => i.favorite));
  } else if (mod && (e.code === 'KeyF' || e.key?.toLowerCase() === 'f')) search.focus();
  else if (mod && (e.code === 'KeyA' || e.key?.toLowerCase() === 'a')) {
    items.forEach((i) => selected.add(i.id));
    render();
  } else if (e.key === 'Escape') {
    const openMenu = document.querySelector('.ctx-menu');
    if (openMenu) openMenu.closeMenu ? openMenu.closeMenu() : openMenu.remove();
    else kadr.invoke('win:close');
  }
});

kadr.on('library:changed', load);
load();
search.focus();

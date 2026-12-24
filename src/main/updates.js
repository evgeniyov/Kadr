'use strict';
// "Check for Updates…": asks GitHub for the latest release and offers to open its page.
// Nothing is ever downloaded or installed, and the request says nothing about the user.

const { app, dialog, net, shell } = require('electron');
const ctx = require('./context');

const LATEST = 'https://api.github.com/repos/evgeniyov/Kadr/releases/latest';
const DAY = 86400000;

let pending = null; // one request at a time, shared by the menu and the settings window
let releaseUrl = null; // page of the newest release found, already validated
let asking = false;

function parseVersion(text) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(-[\w.-]+)?$/.exec(String(text));
  // A pre-release (1.2.0-beta) comes before the release with the same number.
  return m && { text: m[0].replace(/^v/, ''), order: [Number(m[1]), Number(m[2]), Number(m[3]), m[4] ? 0 : 1] };
}

function isNewer(a, b) {
  const i = a.order.findIndex((n, k) => n !== b.order[k]);
  return i >= 0 && a.order[i] > b.order[i];
}

function safeReleaseUrl(value) {
  const u = new URL(value);
  if (u.origin !== 'https://github.com' || u.username || u.password || !/^\/evgeniyov\/Kadr\/[\w./-]*$/.test(u.pathname)) throw new Error('unexpected release URL');
  return u.origin + u.pathname;
}

async function request() {
  try {
    const res = await net.fetch(LATEST, {
      headers: { 'User-Agent': 'Kadr', Accept: 'application/vnd.github+json', 'Accept-Language': 'en' },
      credentials: 'omit',
      cache: 'no-store',
      signal: AbortSignal.timeout(15000),
    });
    if (res.status === 429 || (res.status === 403 && (res.headers.get('x-ratelimit-remaining') === '0' || res.headers.get('retry-after')))) return { status: 'rateLimit' };
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const release = await res.json();
    const latest = parseVersion(release.tag_name);
    const current = parseVersion(app.getVersion());
    if (!latest || !current) throw new Error('unexpected version');
    if (!isNewer(latest, current)) return { status: 'current' };
    releaseUrl = safeReleaseUrl(release.html_url);
    return { status: 'newer', version: latest.text };
  } catch (e) {
    console.warn('[updates] check failed', e.message);
    return { status: 'error' };
  }
}

function fetchLatest() {
  pending ||= request().finally(() => (pending = null));
  return pending;
}

function openRelease() {
  if (releaseUrl) return shell.openExternal(releaseUrl);
}

// Asked by the user: the answer is shown right away, so the automatic check need not repeat it.
async function check() {
  const result = await fetchLatest();
  if (result.status === 'newer') ctx.settings.set({ updates: { notified: result.version } });
  return result;
}

async function checkFromMenu() {
  if (asking) return;
  asking = true;
  try {
    const { status, version } = await check();
    const newer = status === 'newer';
    if (ctx.isMac) app.focus({ steal: true });
    const { response } = await dialog.showMessageBox({
      type: newer || status === 'current' ? 'info' : 'warning',
      message: ctx.t(`updates.${status}`, { v: version }),
      detail: ctx.t('updates.installed', { v: app.getVersion() }),
      buttons: newer ? [ctx.t('updates.open'), ctx.t('updates.later')] : [ctx.t('common.ok')],
      defaultId: 0,
      cancelId: newer ? 1 : 0,
    });
    if (newer && response === 0) await openRelease();
  } finally {
    asking = false;
  }
}

// Optional daily check. Silent unless there is a version the user has not been told about.
async function autoCheck() {
  const { auto, lastCheck, notified } = ctx.settings.get('updates');
  const since = Date.now() - lastCheck; // negative when the clock was moved back
  if (!auto || (since >= 0 && since < DAY) || !net.isOnline()) return;
  ctx.settings.set({ updates: { lastCheck: Date.now() } });
  const { status, version } = await fetchLatest();
  if (status !== 'newer' || version === notified || !ctx.settings.get('updates.auto')) return;
  ctx.settings.set({ updates: { notified: version } });
  ctx.notify(ctx.t('updates.newer', { v: version }), ctx.t('updates.notifyBody'), { onClick: openRelease });
}

function register() {
  ctx.handle('app:check-updates', check);
  ctx.handle('app:open-release', openRelease);
  ctx.settings.on('change', (s, patch) => {
    if (patch.updates?.auto) autoCheck();
  });
  setTimeout(autoCheck, 60000);
  setInterval(autoCheck, 3600000);
}

module.exports = { register, check, checkFromMenu, autoCheck };

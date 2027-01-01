// Entry point: session/login, hash router, navigation, theme, banner and footer.
import { api, bus } from './js/api.js';
import { store, refreshStatus, startPolling, stopPolling, onStatus, onBanner } from './js/store.js';
import { fmtReportTime } from './js/units.js';
import { cmdButton } from './js/widgets.js';
import { resumeActive } from './js/commands.js';
import { h, icon, clear, fmtTime, num, newScope, endScope } from './js/util.js';
import { NAV, more } from './js/pages.js';
import { loadSettings } from './js/settings.js';

const $ = (id) => document.getElementById(id);
const view = $('view');
const routes = Object.fromEntries(NAV.map(([k, label, fn]) => [k, { label, fn }]));
routes.more = { label: 'More', fn: more };
const TABS = [['dashboard', 'Dashboard'], ['controls', 'Controls'], ['charging', 'Charging'],
  ['surround-view', 'Camera'], ['trips', 'Trips'], ['more', 'More']];

// ---------- theme ----------
const root = document.documentElement;
const mq = window.matchMedia('(prefers-color-scheme: dark)');
const effectiveTheme = () => root.dataset.theme || (mq.matches ? 'dark' : 'light');
function paintThemeBtn() {
  const dark = effectiveTheme() === 'dark';
  clear($('theme-btn')).append(icon(dark ? 'sun' : 'moon'));
  $('theme-btn').title = dark ? 'Switch to light theme' : 'Switch to dark theme';
}
function themeChanged() { paintThemeBtn(); setTimeout(() => window.dispatchEvent(new Event('themechange')), 0); }
$('theme-btn').addEventListener('click', () => {
  const next = effectiveTheme() === 'dark' ? 'light' : 'dark';
  root.dataset.theme = next;
  try { localStorage.setItem('theme', next); } catch { /* storage may be blocked */ }
  themeChanged();
});
mq.addEventListener('change', () => { if (!root.dataset.theme) themeChanged(); });
paintThemeBtn();

// ---------- chrome ----------
const mark = () => h('span', { html: '<svg viewBox="0 0 24 24" width="100%" height="100%" aria-hidden="true"><path d="M13.5 3.5 6 13.5h5.2L10 20.5l8-10.5h-5.3z" fill="currentColor"/></svg>' });
$('brand-mark').append(mark());
$('login-mark').append(mark());
$('logout-btn').append(icon('logout'));
$('logout-btn').addEventListener('click', async () => {
  try { await api('/logout', { method: 'POST' }); location.reload(); }
  catch { showLogin(); $('login-error').textContent = 'Sign out failed. Close the browser and clear site cookies.'; }
});

const navEl = $('nav');
for (const [k, label] of NAV) navEl.append(h('a', { href: `#/${k}`, dataset: { route: k } }, icon(k), h('span', null, label)));
const tabEl = $('tabbar');
for (const [k, label] of TABS) tabEl.append(h('a', { href: `#/${k}`, dataset: { route: k } }, icon(k), h('span', null, label)));
const MORE_SET = new Set(NAV.map(([k]) => k).filter((k) => !TABS.some(([t]) => t === k)));

// ---------- router ----------
let pageScope = null;
function route() {
  if ($('app').hidden) return;
  let key = (location.hash.match(/^#\/([a-z-]+)/) || [])[1] || 'dashboard';
  if (!routes[key]) key = 'dashboard';
  if (pageScope) endScope(pageScope);
  pageScope = newScope();
  clear(view);
  const r = routes[key];
  $('page-title').textContent = r.label === 'More' ? 'More' : r.label;
  document.title = `${r.label} · Hyundai Portal`;
  document.querySelectorAll('[data-route]').forEach((a) => {
    const active = a.dataset.route === key || (a.dataset.route === 'more' && MORE_SET.has(key));
    a.classList.toggle('active', active);
    if (active) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  });
  view.className = `view page-${key}`;
  try { r.fn(view); } catch (e) { console.error(e); view.append(h('p', { class: 'muted' }, 'This page failed to load.')); }
  window.scrollTo(0, 0);
}
window.addEventListener('hashchange', route);
// Re-render the page and footer in the new units (the Settings page itself stays put).
window.addEventListener('unitschange', () => { paintFooter(store.status); });

// ---------- banner + footer ----------
const banner = $('banner');
onBanner((b) => {
  banner.hidden = !b;
  if (!b) return;
  const title = {
    holiday: 'Holiday mode is on', budget: 'Portal daily call budget reached',
    login: "The car's Hyundai login is broken", unavailable: 'Hyundai is unavailable',
  }[b.kind] || 'Portal service unreachable';
  banner.className = `banner k-${b.kind}`;
  const adjust = b.kind === 'budget' && h('a', { href: '#/settings/budget', onclick: event => {
    const input = $('daily-budget');
    if (input) {
      event.preventDefault();
      input.focus();
      input.scrollIntoView({ block: 'center' });
    }
  } }, 'Adjust budget');
  clear(banner).append(icon('alert'), h('div', null, h('b', null, title), h('div', null, b.message), adjust));
});

function paintFooter(s) {
  const f = $('footer');
  if (!s || !s.service) { f.textContent = store.loadError ? 'Status unavailable' : ''; return; }
  const q = (s.service.quota) || {};
  const hot = q.softLimitToday && q.usedToday / q.softLimitToday >= 0.8;
  clear(f).append(
    h('span', { class: hot ? 'warn' : '' }, `Estimated calls today ${num(q.usedToday)} / ${num(q.softLimitToday)}`),
    s.service.holiday?.active ? h('a', { href: '#/settings' }, 'Holiday mode · Checks paused')
      : q.exhausted ? h('span', null, 'Budget reached · Checks paused')
      : h('span', null, `Next poll ${fmtTime(s.service.nextPollAt)}`),
    h('span', null, `Portal checked ${fmtReportTime(s.fetchedAt)}`));
}

// ---------- session ----------
let started = false;
function showLogin() {
  stopPolling();
  $('app').hidden = true;
  $('login').hidden = false;
  $('passcode').value = '';
  $('login-error').textContent = '';
  setTimeout(() => $('passcode').focus(), 50);
}
async function start() {
  await loadSettings();
  $('login').hidden = true;
  $('app').hidden = false;
  if (!started) {
    started = true;
    newScope(); // Header and footer stay subscribed across page changes.
    onStatus(paintFooter);
    const refresh = cmdButton({ iconOnly: true, noStatus: true, resolve: () => ({
      action: 'refresh', label: 'Refresh from car', icon: 'refresh',
      title: 'Wake the car for a fresh report (once every 10 minutes)',
    }) });
    $('theme-btn').before(refresh.el);
  }
  refreshStatus();
  startPolling();
  resumeActive();
  route();
}
bus.addEventListener('unauthorized', () => { if ($('login').hidden) showLogin(); });

$('login-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const err = $('login-error');
  err.textContent = '';
  try {
    await api('/login', { method: 'POST', body: { passcode: $('passcode').value } });
    start();
  } catch (e) {
    err.textContent = e.status === 401 ? (e.message || 'Wrong passcode') : e.message;
    $('passcode').select();
  }
});

(async function boot() {
  try {
    const s = await api('/session');
    $('logout-btn').hidden = !(s && s.passcodeRequired);  // nothing to sign out of without a passcode
    if (s && s.authenticated) start(); else showLogin();
  } catch (e) {
    showLogin();
    $('login-error').textContent = e.message;
  }
})();

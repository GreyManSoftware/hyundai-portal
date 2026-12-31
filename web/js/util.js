// Small helpers: DOM builder, formatting (Europe/London), inline icons, toasts, confirm dialog.

export const TZ = 'Europe/London';
export const DASH = '–';

const dayFmt = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, weekday: 'short', day: 'numeric', month: 'short' });
const monthFmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', month: 'long', year: 'numeric' });
const shortDayFmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short' });

export { fmtTime, fmtDateTime } from './units.js';
// 'YYYY-MM-DD' calendar dates: format at noon UTC so no timezone can shift the day.
export const fmtDay = (d) => (d ? dayFmt.format(new Date(d + 'T12:00:00Z')) : DASH);
export const fmtShortDay = (d) => (d ? shortDayFmt.format(new Date(d + 'T12:00:00Z')) : DASH);
export const fmtMonth = (yyyymm) => monthFmt.format(new Date(Date.UTC(+yyyymm.slice(0, 4), +yyyymm.slice(4) - 1, 1)));

export function num(v, d = 0) {
  if (v === null || v === undefined || Number.isNaN(Number(v))) return DASH;
  return Number(v).toLocaleString('en-GB', { minimumFractionDigits: d, maximumFractionDigits: d });
}
export const withUnit = (v, unit, d = 0) => (v === null || v === undefined ? DASH : `${num(v, d)} ${unit || ''}`.trim());

export function todayLondon() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date()); // YYYY-MM-DD
}
export const currentMonth = () => todayLondon().slice(0, 4) + todayLondon().slice(5, 7);

/** h('div', {class:'x', onclick: fn, dataset:{a:1}, aria-label:'..'}, child, [children], 'text') */
export function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k === 'html') el.innerHTML = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, v);
  }
  append(el, children);
  return el;
}
export function append(el, children) {
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}
export const clear = (el) => { el.replaceChildren(); return el; };

// ---- icons (24x24, stroke, Tabler-like) ----
const ICONS = {
  dashboard: '<rect x="4" y="4" width="6" height="7" rx="1.5"/><rect x="14" y="4" width="6" height="4" rx="1.5"/><rect x="4" y="15" width="6" height="5" rx="1.5"/><rect x="14" y="12" width="6" height="8" rx="1.5"/>',
  controls: '<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>',
  charging: '<path d="M13 3 5 13.5h6L10 21l8-10.5h-6z"/>',
  climate: '<path d="M10 13.5V5a2 2 0 0 1 4 0v8.5a4 4 0 1 1-4 0z"/><path d="M12 9v6"/>',
  schedules: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
  trips: '<circle cx="6" cy="18" r="2"/><circle cx="18" cy="6" r="2"/><path d="M6 16V9.5A3.5 3.5 0 0 1 9.5 6H16M18 8v6.5a3.5 3.5 0 0 1-3.5 3.5H8"/>',
  energy: '<path d="M5 20v-7M12 20V4M19 20V9"/>',
  'battery-history': '<rect x="3" y="6" width="16" height="12" rx="2"/><path d="M22 10v4M7 12h8"/>',
  'surround-view': '<path d="M4 7h4l2-3h4l2 3h4a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1z"/><circle cx="12" cy="13" r="3.5"/>',
  location: '<path d="M12 21s-7-6-7-11a7 7 0 0 1 14 0c0 5-7 11-7 11z"/><circle cx="12" cy="10" r="2.5"/>',
  health: '<path d="M3 12h4l2.5-6 4 12 2.5-6H21"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3M5.3 5.3l2.1 2.1M16.6 16.6l2.1 2.1M5.3 18.7l2.1-2.1M16.6 7.4l2.1-2.1"/>',
  log: '<path d="M9 6h11M9 12h11M9 18h11"/><circle cx="4.5" cy="6" r=".8"/><circle cx="4.5" cy="12" r=".8"/><circle cx="4.5" cy="18" r=".8"/>',
  more: '<circle cx="5" cy="12" r="1.3"/><circle cx="12" cy="12" r="1.3"/><circle cx="19" cy="12" r="1.3"/>',
  lock: '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
  unlock: '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 7.6-1.7"/>',
  plug: '<path d="M9 3v5M15 3v5M6.5 8h11v3.5a5.5 5.5 0 0 1-11 0z"/><path d="M12 17v4"/>',
  refresh: '<path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3"/><path d="M19.5 4.5v4h-4"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6 7 7M17 17l1.4 1.4M5.6 18.4 7 17M17 7l1.4-1.4"/>',
  moon: '<path d="M20 14.5A8 8 0 0 1 9.5 4 8 8 0 1 0 20 14.5z"/>',
  logout: '<path d="M10 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h4M15 8l4 4-4 4M19 12H9"/>',
  hazard: '<path d="M12 4 3 19.5h18z"/><path d="M12 10v4M12 17h.01"/>',
  horn: '<path d="M4 10v4h3l6 4V6L7 10z"/><path d="M16.5 9a4 4 0 0 1 0 6M19 6.5a7.5 7.5 0 0 1 0 11"/>',
  alert: '<circle cx="12" cy="12" r="9"/><path d="M12 7.5v5M12 16h.01"/>',
  check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  x: '<path d="M6 6l12 12M18 6 6 18"/>',
  car: '<path d="M5 16V11l1.7-4.3A2 2 0 0 1 8.6 5.5h6.8a2 2 0 0 1 1.9 1.2L19 11v5z"/><path d="M5 11h14M5 16v2.5M19 16v2.5"/><circle cx="8" cy="14" r=".6"/><circle cx="16" cy="14" r=".6"/>',
  fan: '<path d="M12 12c0-4 1-7 4-7 2 0 2.5 3 0 4.5L12 12zM12 12c4 0 7 1 7 4 0 2-3 2.5-4.5 0L12 12zM12 12c0 4-1 7-4 7-2 0-2.5-3 0-4.5L12 12zM12 12c-4 0-7-1-7-4 0-2 3-2.5 4.5 0L12 12z"/>',
  bolt: '<path d="M13 3 5 13.5h6L10 21l8-10.5h-6z"/>',
  manuals: '<path d="M12 6c-3-2-6-2-9-1v14c3-1 6-1 9 1 3-2 6-2 9-1V5c-3-1-6-1-9 1zm0 0v14"/>',
  chevL: '<path d="m14.5 6-6 6 6 6"/>',
  chevR: '<path d="m9.5 6 6 6-6 6"/>',
  minus: '<path d="M6 12h12"/>',
  edit: '<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="m13.5 6.5 4 4"/>',
  trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3"/>',
  plus: '<path d="M12 6v12M6 12h12"/>',
  ext: '<path d="M14 5h5v5M19 5l-8 8M18 14v4a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h4"/>',
};

export function icon(name, cls = '') {
  const t = document.createElement('template');
  t.innerHTML = `<svg class="ico ${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${ICONS[name] || ''}</svg>`;
  return t.content.firstChild;
}

// ---- toasts ----
export function toast(message, kind = 'info', ms = 4500) {
  const host = document.getElementById('toasts');
  const t = h('div', { class: `toast ${kind}`, role: 'status' }, icon(kind === 'ok' ? 'check' : kind === 'error' ? 'x' : 'alert'), h('span', null, message));
  host.append(t);
  requestAnimationFrame(() => t.classList.add('in'));
  setTimeout(() => { t.classList.remove('in'); setTimeout(() => t.remove(), 300); }, ms);
}

// ---- confirm dialog ----
export function confirmDialog({ title, body, confirmLabel = 'Confirm' }) {
  const dlg = document.getElementById('confirm');
  return new Promise((resolve) => {
    clear(dlg);
    const done = (v) => { dlg.close(); resolve(v); };
    dlg.append(
      h('h3', null, title),
      h('p', { class: 'muted' }, body),
      h('div', { class: 'dialog-actions' },
        h('button', { class: 'btn', type: 'button', onclick: () => done(false) }, 'Cancel'),
        h('button', { class: 'btn primary', type: 'button', onclick: () => done(true) }, confirmLabel)),
    );
    dlg.addEventListener('cancel', () => resolve(false), { once: true });
    dlg.showModal();
  });
}

// ---- page scope: widgets register cleanups that run when the route changes ----
let scope = { fns: [], dead: false };
export function newScope() { scope = { fns: [], dead: false }; return scope; }
export function endScope(s) { s.dead = true; s.fns.forEach((f) => { try { f(); } catch (e) { console.error(e); } }); s.fns = []; }
export function onCleanup(fn) { scope.fns.push(fn); }
export function aliveFn() { const s = scope; return () => !s.dead; }

export const themeColors = () => {
  const cs = getComputedStyle(document.documentElement);
  const g = (n) => cs.getPropertyValue(n).trim();
  return { accent: g('--accent'), text: g('--text'), muted: g('--muted'), grid: g('--border'), surface: g('--surface'), ok: g('--ok'), plugged: g('--plugged'), warn: g('--warn') };
};

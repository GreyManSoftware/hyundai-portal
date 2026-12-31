// Reusable widgets: cards, command buttons, hold-to-unlock, battery ring, charge limits, map, charts.
import { h, icon, clear, confirmDialog, onCleanup, themeColors, DASH, fmtTime } from './util.js';
import { entryFor, isActive, onCommands, runCommand, STATUS_LABEL, blockedUntil } from './commands.js';
import { onStatus } from './store.js';
import { chargeEstimate } from './electricity.js';

// The port door and charging power don't prove a cable is attached.
export const pluggedIdle = state => state?.pluggedIn === true && state.charging === false;

// ---------- card ----------
export function card(title, { actions, cls = '', sub } = {}) {
  const body = h('div', { class: 'card-body' });
  const head = title || actions ? h('div', { class: 'card-head' }, h('h2', null, title), sub ? h('span', { class: 'muted small' }, sub) : null, actions ? h('div', { class: 'card-actions' }, actions) : null) : null;
  const el = h('section', { class: `card is-loading ${cls}` }, head, body);
  return { el, body, ready: () => el.classList.remove('is-loading'), loading: () => el.classList.add('is-loading') };
}

// ---------- command button ----------
/** spec.resolve(status) -> {action,label,icon,params,disabled,hidden,title} | spec.confirm async -> bool */
export function cmdButton(spec) {
  let status = null;
  const ico = h('span', { class: 'btn-ico' });
  const lab = h('span', { class: 'btn-label' });
  const btn = h('button', { type: 'button' }, ico, spec.iconOnly ? null : lab);
  const msg = h('div', { class: 'cmd-msg', 'aria-live': 'polite' });
  const el = h('div', { class: `cmd ${spec.cls || ''}` }, btn, spec.iconOnly ? null : msg);
  let cur = null;

  function render() {
    const r = spec.resolve(status);
    cur = r;
    el.hidden = !r || !!r.hidden;
    if (!r) return;
    const e = entryFor(r.action);
    const active = e && isActive(e.status);
    const blocked = blockedUntil(r.action) > Date.now();
    btn.className = `${spec.iconOnly ? 'icon-btn' : 'btn'} ${spec.variant || ''} ${e ? 'st-' + e.status : ''} ${active ? 'busy' : ''}`;
    btn.disabled = !!(active || r.disabled || blocked || (!status && !spec.noStatus));
    const text = e ? STATUS_LABEL[e.status] : r.label;
    lab.textContent = text;
    clear(ico).append(icon(active ? 'refresh' : e && e.status === 'confirmed' ? 'check' : e && e.status === 'failed' ? 'x' : r.icon || 'bolt', active ? 'spin' : ''));
    btn.setAttribute('aria-label', spec.iconOnly ? (e ? `${r.label}: ${text}` : r.label) : `${r.label}${e ? ': ' + text : ''}`);
    btn.title = blocked ? 'Refreshed recently, try again later' : r.title || r.label;
    msg.textContent = e && e.message ? e.message : '';
    msg.className = `cmd-msg ${e ? 'st-' + e.status : ''}`;
  }
  btn.addEventListener('click', async () => {
    if (!cur) return;
    if (spec.confirm && !(await spec.confirm(cur))) return;
    const p = typeof cur.params === 'function' ? cur.params() : cur.params;
    runCommand(cur.action, p || {});
  });
  onCommands(render);
  onStatus((s) => { status = s; render(); });
  render();
  return { el, update(s) { status = s; render(); } };
}

// ---------- hold to unlock ----------
export function holdButton({ action = 'unlock', label = 'Hold to unlock', hint = 'Press and hold for 1.5 seconds', cls = '' } = {}) {
  const HOLD_MS = 1500;
  const ring = h('span', { class: 'hold-ico' }, icon('unlock'));
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 36 36');
  svg.setAttribute('class', 'hold-ring');
  svg.innerHTML = '<circle class="hold-track" cx="18" cy="18" r="16"/>';
  const progC = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
  for (const [k, v] of Object.entries({ class: 'hold-prog', cx: 18, cy: 18, r: 16, pathLength: 100 })) progC.setAttribute(k, v);
  svg.append(progC);
  ring.prepend(svg);
  const lab = h('span', { class: 'btn-label' }, label);
  const btn = h('button', { type: 'button', class: 'btn hold', 'aria-label': `${label}. ${hint}.` }, ring, lab);
  const msg = h('div', { class: 'cmd-msg', 'aria-live': 'polite' });
  const el = h('div', { class: `cmd ${cls}` }, btn, msg);
  let holding = false, raf = 0, t0 = 0, status = null;

  const setProg = (p) => { progC.style.strokeDashoffset = String(100 - p * 100); };
  const cancel = () => {
    if (!holding) return;
    holding = false; clearInterval(raf); btn.classList.remove('holding'); setProg(0);
  };
  const start = () => {
    if (holding || btn.disabled) return;
    holding = true; t0 = performance.now(); btn.classList.add('holding');
    // A timer (not rAF) so a throttled background tab still completes the hold on time.
    raf = setInterval(() => {
      const p = Math.min(1, (performance.now() - t0) / HOLD_MS);
      setProg(p);
      if (p >= 1) { holding = false; clearInterval(raf); btn.classList.remove('holding'); setProg(0); runCommand(action, {}); }
    }, 30);
  };
  btn.addEventListener('pointerdown', (e) => { if (e.button === 0 || e.pointerType !== 'mouse') start(); });
  ['pointerup', 'pointerleave', 'pointercancel', 'blur'].forEach((t) => btn.addEventListener(t, cancel));
  btn.addEventListener('contextmenu', (e) => e.preventDefault());
  btn.addEventListener('keydown', (e) => { if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) { e.preventDefault(); start(); } });
  btn.addEventListener('keyup', (e) => { if (e.key === ' ' || e.key === 'Enter') cancel(); });
  onCleanup(cancel);

  function render() {
    const e = entryFor(action);
    const active = e && isActive(e.status);
    btn.disabled = !!(active || !status);
    btn.classList.toggle('busy', !!active);
    lab.textContent = e ? STATUS_LABEL[e.status] : label;
    btn.className = btn.className.replace(/\bst-\w+/g, '').trim() + (e ? ' st-' + e.status : '');
    msg.textContent = e && e.message ? e.message : '';
    msg.className = `cmd-msg ${e ? 'st-' + e.status : ''}`;
  }
  onCommands(render);
  onStatus((s) => { status = s; render(); });
  render();
  return { el };
}

// ---------- battery ring ----------
export function batteryRing() {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 200 200');
  svg.setAttribute('class', 'ring');
  svg.setAttribute('role', 'img');
  svg.innerHTML = '<circle class="ring-track" cx="100" cy="100" r="86" pathLength="100"/><circle class="ring-fill" cx="100" cy="100" r="86" pathLength="100" stroke-dasharray="0 100"/>';
  const fill = svg.querySelector('.ring-fill');
  const pct = h('div', { class: 'ring-pct' }, '–');
  const sub = h('div', { class: 'ring-sub' }, 'battery');
  const el = h('div', { class: 'ring-wrap' }, svg, h('div', { class: 'ring-center' }, pct, sub));
  return {
    el,
    update(soc, charging) {
      const v = soc === null || soc === undefined ? null : Math.max(0, Math.min(100, soc));
      pct.textContent = v === null ? DASH : `${Math.round(v)}%`;
      setTimeout(() => fill.setAttribute("stroke-dasharray", `${v || 0} 100`), 30);
      el.classList.toggle('low', v !== null && v < 20);
      el.classList.toggle('charging', !!charging);
      sub.textContent = charging ? 'charging' : 'battery';
      svg.setAttribute('aria-label', v === null ? 'Battery level unknown' : `Battery ${Math.round(v)} percent${charging ? ', charging' : ''}`);
    },
  };
}

// ---------- charge limits ----------
export function chargeLimits({ compact = false } = {}) {
  const vals = { ac: 100, dc: 80 };
  const server = { ac: null, dc: null };
  let touched = false;

  const mk = (key, label) => {
    const out = h('output', { class: 'lim-val', for: `lim-${key}` }, '–');
    const price = h('span', { class: 'lim-price small muted' });
    const input = h('input', { type: 'range', min: 50, max: 100, step: 10, id: `lim-${key}`, 'aria-label': `${label} charge limit`, disabled: true });
    input.addEventListener('input', () => { vals[key] = +input.value; touched = true; paint(); });
    const row = h('div', { class: 'lim-row' },
      h('label', { for: `lim-${key}` }, label),
      out, input,
      h('div', { class: 'lim-ticks', 'aria-hidden': 'true' }, [50, 60, 70, 80, 90, 100].map((n) => h('span', null, n))));
    row.append(price);
    return { row, out, input, price };
  };
  const ac = mk('ac', 'AC limit');
  const dc = mk('dc', 'DC limit');
  const dirty = () => server.ac !== null && (vals.ac !== server.ac || vals.dc !== server.dc);
  const apply = cmdButton({
    variant: 'primary',
    cls: 'apply',
    resolve: () => ({ action: 'set_charge_limits', label: 'Apply limits', icon: 'bolt', hidden: !dirty() && !entryFor('set_charge_limits'), params: () => ({ ac: vals.ac, dc: vals.dc }) }),
    confirm: () => confirmDialog({ title: 'Change charge limits?', body: `AC limit to ${vals.ac}% and DC limit to ${vals.dc}%. The car will be asked to apply them.`, confirmLabel: 'Change limits' }),
  });
  function paint() {
    for (const [k, w] of [['ac', ac], ['dc', dc]]) {
      w.input.value = vals[k];
      w.input.style.setProperty('--p', `${((vals[k] - 50) / 50) * 100}%`);
      w.out.textContent = `${vals[k]}%`;
      w.input.disabled = server.ac === null;
      w.price.textContent = server[k] == null ? '' : chargeEstimate(lastStatus?.battery?.soc, vals[k]);
    }
    apply.update(lastStatus);
  }
  let lastStatus = null;
  const el = h('div', { class: `limits ${compact ? 'compact' : ''}` }, ac.row, dc.row, apply.el);
  onStatus((s) => {
    lastStatus = s;
    const c = s && s.charging;
    if (!c) return;
    server.ac = c.limitAc; server.dc = c.limitDc;
    if (!touched || (vals.ac === server.ac && vals.dc === server.dc)) {
      vals.ac = c.limitAc ?? vals.ac; vals.dc = c.limitDc ?? vals.dc; touched = false;
    }
    paint();
  });
  paint();
  return { el };
}

// ---------- AC charging speed ----------
/** Hyundai offers three steps only. AC charging; rapid DC charging is unaffected. */
export function acChargeSpeed() {
  const ACTION = 'set_ac_charge_speed';
  const seg = h('div', { class: 'seg seg-fill', role: 'group', 'aria-label': 'AC charging speed' });
  const msg = h('p', { class: 'muted small', 'aria-live': 'polite' });
  let current = null, ready = false;
  const buttons = [[100, 'Maximum'], [90, 'Reduced'], [60, 'Minimum']].map(([percent, name]) => {
    const b = h('button', { type: 'button', onclick: async () => {
      if (percent === current) return;
      if (await confirmDialog({ title: 'Change AC charging speed?', body: `Limit AC charging to ${percent}% of maximum. Hyundai may wake the car to apply it.`, confirmLabel: `Set ${percent}%` })) runCommand(ACTION, { percent });
    } }, `${name} ${percent}%`);
    seg.append(b);
    return [percent, b];
  });
  function paint() {
    const e = entryFor(ACTION), busy = !!e && isActive(e.status);
    for (const [percent, b] of buttons) {
      b.setAttribute('aria-pressed', String(percent === current));
      b.disabled = !ready || busy;
    }
    msg.textContent = e ? `${STATUS_LABEL[e.status]}${e.message ? ` · ${e.message}` : ''}`
      : ready && current === null ? "The car hasn't reported its current setting."
        : 'AC charging only. Rapid (DC) charging is not affected.';
  }
  onCommands(paint);
  onStatus((s) => { ready = !!s; current = s?.charging?.acSpeedPercent ?? null; paint(); });
  paint();
  return h('div', { class: 'ac-speed' }, seg, msg);
}

// ---------- map ----------
const PIN = '<svg viewBox="0 0 40 48" width="34" height="41" aria-hidden="true"><path d="M20 46S4 31 4 18a16 16 0 0 1 32 0c0 13-16 28-16 28z" fill="var(--accent)" stroke="#fff" stroke-width="2.5"/><path d="M12 22v-4l2.2-5.2a1.8 1.8 0 0 1 1.7-1.1h8.2a1.8 1.8 0 0 1 1.7 1.1L28 18v4z" fill="#fff"/><circle cx="15.5" cy="24" r="2" fill="#fff"/><circle cx="24.5" cy="24" r="2" fill="#fff"/></svg>';

export function carMap({ zoom = 15, cls = '', pick } = {}) {
  const el = h('div', { class: `map ${cls}`, role: 'region', 'aria-label': 'Map showing the car location' });
  let map = null, marker = null, dots = null, pending = null, pendingHistory = null;
  function init() {
    if (map || !el.isConnected) return;
    if (!window.L) { el.append(h('p', { class: 'muted pad' }, 'Map library could not be loaded.')); return; }
    map = L.map(el, { zoomControl: true, attributionControl: true, scrollWheelZoom: false, preferCanvas: true });
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors' }).addTo(map);
    dots = L.layerGroup().addTo(map);
    if (pick) map.on('click', e => pick(e.latlng.lat, e.latlng.wrap().lng));
    if (pendingHistory) pendingHistory();
    if (pending) pending();
    pendingHistory = pending = null;
    setTimeout(() => map && map.invalidateSize(), 60);
  }
  function update(loc, resetZoom = false) {
    if (!map) { pending = () => update(loc, resetZoom); return; }
    if (marker) marker.remove();
    marker = null;
    if (loc?.lat == null || loc.lon == null) return;
    const pos = [loc.lat, loc.lon];
    map.setView(pos, resetZoom ? zoom : map.getZoom() ?? zoom, { animate: false });
    marker = L.marker(pos, { icon: L.divIcon({ className: 'car-pin', html: PIN, iconSize: [34, 41], iconAnchor: [17, 41] }), keyboard: false }).addTo(map);
  }
  function history(points, select, fit = true) {
    if (!map) { pending = null; pendingHistory = () => history(points, select, fit); return; }
    map.invalidateSize();
    dots.clearLayers();
    update(null);
    // Keep every sample in the list, but draw just one dot per coordinate, newest first.
    const places = new Map();
    for (const p of points) {
      const key = [p.lat, p.lon].join(',');
      if (places.has(key)) continue;
      const pos = [p.lat, p.lon];
      places.set(key, pos);
      L.circleMarker(pos, { radius: 7, weight: 2, color: '#fff', fillColor: '#1068dc', fillOpacity: 1 })
        .on('click', () => select(p)).addTo(dots);
    }
    if (fit && places.size) map.fitBounds([...places.values()], { maxZoom: zoom, padding: [25, 25], animate: false });
  }
  // Wait until attached to the DOM, then create the map.
  const t = setInterval(() => { if (el.isConnected) { clearInterval(t); init(); } }, 30);
  onCleanup(() => { clearInterval(t); if (map) map.remove(); map = null; });
  function area(lat, lon, radius) {
    if (!map) { pending = () => area(lat, lon, radius); return; }
    map.invalidateSize();
    dots.clearLayers();
    if (!radius) { map.setView([lat, lon], 2, { animate: false }); return; }
    map.setView([lat, lon], zoom, { animate: false });
    const circle = L.circle([lat, lon], { radius, weight: 2, fillOpacity: 0.18 }).addTo(dots);
    L.circleMarker([lat, lon], { radius: 5, color: '#fff', fillColor: '#1068dc', fillOpacity: 1 }).addTo(dots);
    map.fitBounds(circle.getBounds(), { padding: [18, 18], maxZoom: 18, animate: false });
  }
  return { el, update, history, area };
}

// ---------- charts ----------
export function themedChart(canvas, initialBuild) {
  let build = initialBuild;
  let chart = null;
  const make = () => {
    if (chart) chart.destroy();
    if (!window.Chart) return;
    const c = themeColors();
    Chart.defaults.font.family = getComputedStyle(document.body).fontFamily;
    Chart.defaults.color = c.muted;
    chart = new Chart(canvas, build(c));
  };
  make();
  const f = () => make();
  window.addEventListener('themechange', f);
  onCleanup(() => { window.removeEventListener('themechange', f); if (chart) chart.destroy(); chart = null; });
  return { set(b) { build = b; make(); } };
}

// Helper for a "last report" label
export const reportTime = (s) => fmtTime(s && (s.carUpdatedAt || s.fetchedAt));
